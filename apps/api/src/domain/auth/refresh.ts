import { randomBytes, randomUUID } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { refreshTokens, sessions, authEvents } from '../../db/schema.js';
import { deriveReplacementToken, replacementKeyVersions, sha256Hex } from './crypto.js';
import { loadEnv } from '../../lib/env.js';
import { isTabletRole } from '../../lib/roles.js';

const ENV = loadEnv();

/**
 * Предел поздних повторов (старше REFRESH_REUSE_GRACE_SECONDS) у планшета на
 * одну сессию. Без него копия токена и сам планшет, отставая друг от друга на
 * один шаг, продлевали бы вход бесконечно и незаметно.
 *
 * Числа — по боевой базе за 60 дней до 25.12.2026: исправный планшет терял ответ
 * не чаще 6 раз за сутки и 13 раз за 7 дней, а продлевает вход от 10 раз в сутки.
 * Копия вызывает поздний повтор почти на каждом продлении, то есть упирается в
 * предел за часы, на самом тихом планшете — примерно за сутки.
 */
const LATE_REPLAY_MAX_PER_DAY = 8;
const LATE_REPLAY_MAX_PER_WEEK = 20;

export type IssueResult = { token: string; sessionId: string; expiresAt: Date };

export type RotateResult = {
  userId: string;
  sessionId: string;
  newToken: string;
  expiresAt: Date;
  /** true — идемпотентный повтор (replay), новой ротации не было. */
  replayed: boolean;
  /** Срок access-токена, назначенный политикой сессии (SSO); нет — обычный. */
  accessTtlSec?: number;
};

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Политика продления (единый вход su10, domain/sso/oidc-session.ts).
 *
 * Вызывается ВНУТРИ транзакции ротации, после `sessions … FOR UPDATE` и ДО
 * replay и ротации — одна для всех путей. Так проверка режима, сроков и
 * результата перепроверки в Keycloak читает состояние под той же блокировкой,
 * под которой выдаётся токен, и replay её не обходит.
 *
 * - `allow` — продолжить как обычно (accessTtlSec — свой срок access-токена);
 * - `kill`  — погасить сессию в этой же транзакции и ответить status/error;
 * - `deny`  — временный отказ (503) без ротации и без отзыва: токен в браузере
 *             остаётся годным для повтора.
 */
export type SessionPolicyInput = {
  sessionId: string;
  userId: string;
  authMethod: 'password' | 'oidc';
};
export type SessionPolicyVerdict =
  | { kind: 'allow'; accessTtlSec?: number }
  | {
      kind: 'kill';
      status: 401 | 403;
      error: string;
      reason: string;
      /** id_token для кнопки «Выйти» на странице «Нет доступа» (прочитан до гашения). */
      logoutIdToken?: string | null;
    }
  | { kind: 'deny'; status: 503; error: string; retryAfterSec?: number };
export type SessionPolicy = (tx: Tx, s: SessionPolicyInput) => Promise<SessionPolicyVerdict>;
export type RotateDenied = { denied: Exclude<SessionPolicyVerdict, { kind: 'allow' }> };

export type RotateOptions = {
  sessionPolicy?: SessionPolicy;
  /** Веб-запрос от сборки без метки sso_v1 — отметить sessions.legacy_web_seen_at. */
  legacyWeb?: boolean;
};

export type CreateSessionOptions = {
  /** Транзакция вызывающего (вход su10 создаёт сессию вместе со связью и токенами). */
  tx?: Tx;
  authMethod?: 'password' | 'oidc';
  /** Событие входа в auth_events (по умолчанию login_success). */
  event?: string;
  legacyWeb?: boolean;
};

function generateOpaqueToken(): string {
  return randomBytes(32).toString('base64url');
}

export async function createSessionAndRefresh(
  userId: string,
  ip: string | undefined,
  userAgent: string | undefined,
  /** Заголовок X-Matcheck-Capabilities — что умеет клиент (миграция 0155). */
  capabilities?: string,
  opts: CreateSessionOptions = {},
): Promise<IssueResult> {
  const ex = opts.tx ?? db;
  const token = generateOpaqueToken();
  const tokenHash = sha256Hex(token);
  const now = Date.now();
  const expiresAt = new Date(now + ENV.REFRESH_TOKEN_TTL_DAYS * 86400_000);
  const absoluteExpiresAt = new Date(now + ENV.REFRESH_TOKEN_ABSOLUTE_MAX_DAYS * 86400_000);

  const [session] = await ex
    .insert(sessions)
    .values({
      userId,
      lastSeenIp: ip,
      lastSeenUa: userAgent,
      lastSeenCapabilities: capabilities ?? null,
      ...(opts.authMethod ? { authMethod: opts.authMethod } : {}),
      ...(opts.legacyWeb ? { legacyWebSeenAt: new Date() } : {}),
    })
    .returning();
  if (!session) throw new Error('Failed to create session');

  await ex.insert(refreshTokens).values({
    sessionId: session.id,
    tokenHash,
    expiresAt,
    absoluteExpiresAt,
    ip,
    userAgent,
  });

  await ex.insert(authEvents).values({
    userId,
    ip,
    userAgent,
    event: opts.event ?? 'login_success',
  });

  return { token, sessionId: session.id, expiresAt };
}

/**
 * Ротация refresh-токена — вся целиком в одной транзакции.
 *
 * Порядок захвата блокировок ВЕЗДЕ один: sessions → refresh_tokens (тот же, что
 * в revokeBySessionId). Иначе параллельные logout и ротация встретились бы во
 * взаимной блокировке.
 *
 * Повторное предъявление уже отозванного токена больше не означает «кража»
 * автоматически: сначала пробуем идемпотентный повтор (см. tryReplay) — это
 * штатный исход потерянного ответа, а не атака.
 *
 * Планшет КПП (парольная сессия роли из TABLET_ROLES) живёт по своим правилам:
 * связь на объекте пропадает на часы, поэтому повтор принимается и позже окна
 * (с пределом LATE_REPLAY_MAX_*), а абсолютный срок отсчитывается заново при
 * каждом продлении — вход кончается, только если планшет молчал
 * REFRESH_TOKEN_TTL_DAYS. Роль берётся из базы, а не из X-Client-Type: заголовок
 * может прислать кто угодно.
 */
export async function rotateRefreshToken(
  presentedToken: string,
  ip: string | undefined,
  userAgent: string | undefined,
  /** Заголовок X-Matcheck-Capabilities — что умеет клиент (миграция 0155). */
  capabilities?: string,
): Promise<RotateResult | null> {
  // Без политики отказа «denied» не бывает: тип прежний для старых вызовов.
  return (await rotateRefreshTokenWithPolicy(presentedToken, ip, userAgent, capabilities, {})) as
    | RotateResult
    | null;
}

/** Ротация с политикой сессии (единый вход su10). См. SessionPolicy. */
export async function rotateRefreshTokenWithPolicy(
  presentedToken: string,
  ip: string | undefined,
  userAgent: string | undefined,
  capabilities: string | undefined,
  opts: RotateOptions,
): Promise<RotateResult | RotateDenied | null> {
  const tokenHash = sha256Hex(presentedToken);

  return db.transaction(async (tx) => {
    // Потолок ожидания блокировки. На боевой БД statement_timeout, lock_timeout
    // и idle_in_transaction_session_timeout — нули, то есть без ограничения: если
    // event-loop API замрёт посреди этой транзакции (те самые «эпизоды», с
    // которых начался разбор), остальные refresh той же сессии ждали бы её
    // бесконечно.
    //
    // По таймауту Postgres бросит ошибку, и она обязана уйти наверх ИСКЛЮЧЕНИЕМ,
    // а не превратиться в null: null здесь означает «сессия мертва» и вызвал бы
    // ровно тот разлогин, который мы убираем. Исключение станет 500, а 500 ни
    // один клиент смертью сессии не считает — web помечает его транзиентом
    // (services/authRefresh.ts), мобильный TokenAuthenticator разлогинивает
    // только на 401.
    await tx.execute(sql`SET LOCAL lock_timeout = '3s'`);

    // Первое чтение — только чтобы узнать sessionId и взять блокировку в
    // правильном порядке. Состояние токена читаем повторно уже под блокировкой.
    const [found] = await tx
      .select({ id: refreshTokens.id, sessionId: refreshTokens.sessionId })
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, tokenHash))
      .limit(1);
    if (!found) return null;

    // Блокировка сессии сериализует ротации и повторы одного клиента: без неё
    // исход гонки «повтор старого токена против ротации нового» зависел бы от
    // случайного порядка внутри Postgres.
    const [session] = await tx
      .select({
        id: sessions.id,
        userId: sessions.userId,
        authMethod: sessions.authMethod,
        // Подзапрос вместо второго обращения к базе. Имя внешней колонки — полное:
        // голое "user_id" внутри подзапроса зависело бы от набора колонок users.
        role: sql<string>`(SELECT u.role::text FROM users u WHERE u.id = sessions.user_id)`,
      })
      .from(sessions)
      .where(and(eq(sessions.id, found.sessionId), isNull(sessions.invalidatedAt)))
      .limit(1)
      .for('update');
    // Сессия уже мертва — 401 без повторной записи reuse-события: серия
    // повторов от одного клиента иначе размножала бы одинаковые записи (на
    // проде такие серии по 3-4 события в минуту и наблюдались).
    if (!session) return null;
    const tablet = session.authMethod === 'password' && isTabletRole(session.role);

    const current = await readTokenState(tx, found.id);
    if (!current) return null;

    // Политика сессии — до replay и до ротации, под той же блокировкой. Только
    // для токена, который может привести к выдаче: живого (не отозван, не
    // просрочен) или родителя, повтор которого ещё допустим. Просроченный токен
    // и так даст 401, а отозванный вне окна обязан дойти до tryReplay →
    // killSession (refresh_reuse_detected): 503 «повторите» отложил бы гашение
    // украденной цепочки.
    const mayIssue = current.revokedAt ? replayAllowedByAge(current, tablet) : !current.expired;
    let accessTtlSec: number | undefined;
    if (opts.sessionPolicy && mayIssue) {
      const verdict = await opts.sessionPolicy(tx, {
        sessionId: session.id,
        userId: session.userId,
        authMethod: session.authMethod,
      });
      if (verdict.kind === 'kill') {
        await tx
          .update(sessions)
          .set({ invalidatedAt: sql`clock_timestamp()` })
          .where(eq(sessions.id, session.id));
        await tx
          .update(refreshTokens)
          .set({ revokedAt: sql`clock_timestamp()` })
          .where(and(eq(refreshTokens.sessionId, session.id), isNull(refreshTokens.revokedAt)));
        await tx.insert(authEvents).values({
          userId: session.userId,
          event: 'sso_recheck_denied',
          ip,
          userAgent,
          meta: { sessionId: session.id, reason: verdict.reason },
        });
        return { denied: verdict };
      }
      if (verdict.kind === 'deny') return { denied: verdict };
      accessTtlSec = verdict.accessTtlSec;
    }
    if (opts.legacyWeb) {
      await tx
        .update(sessions)
        .set({ legacyWebSeenAt: sql`clock_timestamp()` })
        .where(eq(sessions.id, session.id));
    }

    if (current.revokedAt) {
      const replayed = await tryReplay(tx, current, session.userId, presentedToken, tablet, ip, userAgent, capabilities);
      return replayed && accessTtlSec !== undefined ? { ...replayed, accessTtlSec } : replayed;
    }
    if (current.expired) return null;

    // Id замены известен ДО вставки — из него выводится сам токен. FK на
    // replaced_by_id нет, так что проставить его в CAS раньше вставки можно.
    const replacementId = randomUUID();
    const newToken = deriveReplacementToken(presentedToken, replacementId);
    const expiresAt = new Date(Date.now() + ENV.REFRESH_TOKEN_TTL_DAYS * 86400_000);

    // CAS: отзыв старого токена — единственная точка, где решается, кто из
    // параллельных запросов «победил». Вставлять замену раньше выигранного CAS
    // нельзя — проигравший закоммитил бы лишнюю активную строку.
    // clock_timestamp(), а не now(): последний равен времени НАЧАЛА транзакции,
    // и после ожидания блокировки grace-окно отсчитывалось бы от прошлого.
    const claimed = await tx
      .update(refreshTokens)
      .set({ revokedAt: sql`clock_timestamp()`, replacedById: replacementId })
      .where(and(eq(refreshTokens.id, current.id), isNull(refreshTokens.revokedAt)))
      .returning({ id: refreshTokens.id });

    if (claimed.length === 0) {
      // Отозвали в обход нашей блокировки сессии (например, logout). Перечитываем
      // и идём тем же путём, что и обычный повтор.
      const after = await readTokenState(tx, current.id);
      if (!after) return null;
      const replayed = await tryReplay(tx, after, session.userId, presentedToken, tablet, ip, userAgent, capabilities);
      return replayed && accessTtlSec !== undefined ? { ...replayed, accessTtlSec } : replayed;
    }

    const [newRow] = await tx
      .insert(refreshTokens)
      .values({
        id: replacementId,
        sessionId: current.sessionId,
        tokenHash: sha256Hex(newToken),
        expiresAt,
        absoluteExpiresAt: tablet
          ? new Date(Date.now() + ENV.REFRESH_TOKEN_ABSOLUTE_MAX_DAYS * 86400_000)
          : current.absoluteExpiresAt,
        ip,
        userAgent,
      })
      .returning({ id: refreshTokens.id });
    if (!newRow) throw new Error('Failed to create refresh row');

    await touchSession(tx, current.sessionId, ip, userAgent, capabilities);

    await tx.insert(authEvents).values({
      userId: session.userId,
      event: 'refresh_success',
      ip,
      userAgent,
      meta: { sessionId: current.sessionId },
    });

    return {
      userId: session.userId,
      sessionId: current.sessionId,
      newToken,
      expiresAt,
      replayed: false,
      ...(accessTtlSec !== undefined ? { accessTtlSec } : {}),
    };
  });
}

type TokenState = {
  id: string;
  sessionId: string;
  revokedAt: Date | null;
  replacedById: string | null;
  tokenHash: string;
  expiresAt: Date;
  absoluteExpiresAt: Date;
  expired: boolean;
  revokedAgeSec: number | null;
};

/**
 * Состояние токена + производные величины, посчитанные Postgres по
 * clock_timestamp(). Возраст отзыва и срок годности намеренно считаются в БД,
 * а не в Node: обе точки времени должны браться с одних часов, иначе расхождение
 * между сервером приложения и Managed PG растянуло бы или урезало grace-окно.
 */
async function readTokenState(tx: Tx, id: string): Promise<TokenState | null> {
  const [row] = await tx
    .select({
      id: refreshTokens.id,
      sessionId: refreshTokens.sessionId,
      revokedAt: refreshTokens.revokedAt,
      replacedById: refreshTokens.replacedById,
      tokenHash: refreshTokens.tokenHash,
      expiresAt: refreshTokens.expiresAt,
      absoluteExpiresAt: refreshTokens.absoluteExpiresAt,
      expired: sql<boolean>`(${refreshTokens.expiresAt} <= clock_timestamp()
        OR ${refreshTokens.absoluteExpiresAt} <= clock_timestamp())`,
      // ::double precision — иначе EXTRACT отдаёт numeric, а postgres-js
      // возвращает numeric строкой, и сравнение с числом молча сломалось бы.
      revokedAgeSec: sql<
        number | null
      >`CASE WHEN ${refreshTokens.revokedAt} IS NULL THEN NULL
             ELSE EXTRACT(epoch FROM clock_timestamp() - ${refreshTokens.revokedAt})::double precision END`,
    })
    .from(refreshTokens)
    .where(eq(refreshTokens.id, id))
    .limit(1);
  return row ?? null;
}

async function touchSession(
  tx: Tx,
  sessionId: string,
  ip: string | undefined,
  userAgent: string | undefined,
  capabilities?: string,
): Promise<void> {
  await tx
    .update(sessions)
    .set({
      lastSeenAt: new Date(),
      lastSeenIp: ip ?? null,
      lastSeenUa: userAgent ?? null,
      lastSeenCapabilities: capabilities ?? null,
    })
    .where(eq(sessions.id, sessionId));
}

/** Почему повтор сочтён кражей — `meta.reason` события refresh_reuse_detected. */
type ReuseReason =
  | 'replay_disabled'
  | 'outside_window'
  | 'no_replacement'
  | 'foreign_replacement'
  | 'two_steps_behind'
  | 'replacement_expired'
  | 'not_derived'
  | 'late_replay_limit';

/** Что писать в журнал о предъявленном токене: id строки (не сам токен) и возраст. */
function replayMeta(parent: TokenState): Record<string, unknown> {
  return {
    sessionId: parent.sessionId,
    tokenId: parent.id,
    ageSec: parent.revokedAgeSec === null ? null : Math.round(parent.revokedAgeSec),
  };
}

async function killSession(
  tx: Tx,
  parent: TokenState,
  reason: ReuseReason,
  userId: string,
  ip: string | undefined,
  userAgent: string | undefined,
): Promise<null> {
  await tx
    .update(sessions)
    .set({ invalidatedAt: new Date() })
    .where(eq(sessions.id, parent.sessionId));
  await tx.insert(authEvents).values({
    // userId раньше не писался (сессию читали уже после ветвления) — теперь он
    // известен, и расследование «чей аккаунт трогали» не требует join'а по meta.
    userId,
    event: 'refresh_reuse_detected',
    ip,
    userAgent,
    meta: { ...replayMeta(parent), reason },
  });
  return null;
}

/** Повтор старше окна — допустим только у планшета и только в пределах LATE_REPLAY_MAX_*. */
function isLateReplay(parent: TokenState): boolean {
  return parent.revokedAgeSec !== null && parent.revokedAgeSec > ENV.REFRESH_REUSE_GRACE_SECONDS;
}

/**
 * Допустим ли повтор по возрасту — одно условие для политики сессии и для
 * tryReplay: разойдись они, повтор обошёл бы политику режима.
 */
function replayAllowedByAge(parent: TokenState, tablet: boolean): boolean {
  // Явная проверка нуля, а не сравнение возраста: у только что отозванного
  // токена возраст округляется к нулю, и «age <= 0» пропустило бы replay даже
  // при выключенном рубильнике. Рубильник действует и на планшет.
  if (ENV.REFRESH_REUSE_GRACE_SECONDS === 0 || parent.revokedAgeSec === null) return false;
  return tablet || !isLateReplay(parent);
}

/**
 * Исчерпан ли предел поздних повторов сессии. Считаются разные токены, а не
 * запросы: при рвущейся связи планшет шлёт один и тот же токен много раз, и это
 * по-прежнему один потерянный ответ. Предъявленный токен из счёта исключён.
 * Гонки нет: строка сессии заблокирована до конца транзакции.
 */
async function lateReplayLimitReached(tx: Tx, parent: TokenState, userId: string): Promise<boolean> {
  const [row] = await tx
    .select({
      day: sql<number>`(count(DISTINCT ${authEvents.meta}->>'tokenId')
        FILTER (WHERE ${authEvents.ts} > clock_timestamp() - interval '24 hours'))::int`,
      week: sql<number>`count(DISTINCT ${authEvents.meta}->>'tokenId')::int`,
    })
    .from(authEvents)
    .where(
      and(
        eq(authEvents.userId, userId),
        eq(authEvents.event, 'refresh_grace_replay'),
        sql`${authEvents.ts} > clock_timestamp() - interval '7 days'`,
        sql`${authEvents.meta}->>'sessionId' = ${parent.sessionId}`,
        sql`${authEvents.meta}->>'late' = 'true'`,
        sql`${authEvents.meta}->>'tokenId' <> ${parent.id}`,
      ),
    );
  return !row || row.day >= LATE_REPLAY_MAX_PER_DAY || row.week >= LATE_REPLAY_MAX_PER_WEEK;
}

/**
 * Повтор уже отозванного токена: потерянный ответ или кража?
 *
 * Трактуем как потерянный ответ только при совпадении ВСЕХ условий: отзыв был
 * только что (у планшета — когда угодно, но с пределом поздних повторов), у
 * токена есть ровно один шаг цепочки вперёд, замена жива, принадлежит той же
 * сессии и выводится из предъявленного токена серверным ключом. Иначе —
 * прежнее поведение: сессия убивается.
 *
 * Границы, принятые осознанно:
 *  - глубина цепочки ровно один шаг. Клиент, отставший на два шага (его замена
 *    уже ротирована дальше), получит 401 — редкий разлогин в обмен на то, что
 *    защита от кражи остаётся рабочей;
 *  - внутри окна вор со старым токеном тоже получит замену. Окно узкое,
 *    срок жизни не продлевается, событие пишется отдельным типом;
 *  - у планшета окна нет: старый токен действует, пока замену не использовали.
 *    Взамен считаются поздние повторы, и копия токена, работающая параллельно,
 *    гасит сессию у обоих (LATE_REPLAY_MAX_*).
 */
async function tryReplay(
  tx: Tx,
  parent: TokenState,
  userId: string,
  presentedToken: string,
  tablet: boolean,
  ip: string | undefined,
  userAgent: string | undefined,
  capabilities?: string,
): Promise<RotateResult | null> {
  const kill = (reason: ReuseReason) => killSession(tx, parent, reason, userId, ip, userAgent);

  if (ENV.REFRESH_REUSE_GRACE_SECONDS === 0) return kill('replay_disabled');
  if (!replayAllowedByAge(parent, tablet)) return kill('outside_window');
  if (!parent.replacedById) return kill('no_replacement');

  const replacement = await readTokenState(tx, parent.replacedById);
  if (!replacement) return kill('no_replacement');
  // Замена из другой сессии — цепочка нарушена, это не наш потерянный ответ.
  if (replacement.sessionId !== parent.sessionId) return kill('foreign_replacement');
  // Замена сама уже отозвана — клиент отстал на два шага (см. границы выше).
  if (replacement.revokedAt) return kill('two_steps_behind');
  if (replacement.expired) return kill('replacement_expired');

  // Выводим токен замены заново. Перебор версий keyring нужен, чтобы ротация
  // ключа не обрывала живые сессии: старая замена выведена прежней версией.
  let derived: string | null = null;
  for (const version of replacementKeyVersions()) {
    const candidate = deriveReplacementToken(presentedToken, replacement.id, version);
    if (sha256Hex(candidate) === replacement.tokenHash) {
      derived = candidate;
      break;
    }
  }
  // Не сошлось ни по одной версии: строка-замена выпущена не из этого токена
  // (чужой ключ, ручная правка БД, легаси-строка до этой схемы) — отдавать
  // нечего, поведение прежнее.
  if (!derived) return kill('not_derived');

  const late = isLateReplay(parent);
  if (late && (await lateReplayLimitReached(tx, parent, userId))) return kill('late_replay_limit');

  await touchSession(tx, parent.sessionId, ip, userAgent, capabilities);
  await tx.insert(authEvents).values({
    userId,
    event: 'refresh_grace_replay',
    ip,
    userAgent,
    // tokenId и late читает lateReplayLimitReached.
    meta: { ...replayMeta(parent), late },
  });

  // Ротации не было: TTL замены и её absolute_expires_at остаются как есть.
  return {
    userId,
    sessionId: parent.sessionId,
    newToken: derived,
    expiresAt: replacement.expiresAt,
    replayed: true,
  };
}

export async function revokeBySessionId(sessionId: string): Promise<void> {
  await db.update(sessions).set({ invalidatedAt: new Date() }).where(eq(sessions.id, sessionId));
  await db
    .update(refreshTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(refreshTokens.sessionId, sessionId), isNull(refreshTokens.revokedAt)));
}

export async function revokeByToken(presentedToken: string): Promise<string | null> {
  const tokenHash = sha256Hex(presentedToken);
  const [existing] = await db
    .select()
    .from(refreshTokens)
    .where(eq(refreshTokens.tokenHash, tokenHash))
    .limit(1);
  if (!existing) return null;
  await revokeBySessionId(existing.sessionId);
  return existing.sessionId;
}

export function refreshCookieOptions(): {
  path: string;
  httpOnly: true;
  sameSite: 'strict';
  secure: boolean;
  domain?: string;
  maxAge: number;
} {
  // __Host- prefix (prod) требует Path=/, Secure и запрещает Domain (RFC 6265bis).
  // В dev cookie без префикса — допускаем COOKIE_DOMAIN.
  const isHostPrefixed = ENV.COOKIE_SECURE;
  return {
    path: '/',
    httpOnly: true,
    sameSite: 'strict',
    secure: ENV.COOKIE_SECURE,
    ...(!isHostPrefixed && ENV.COOKIE_DOMAIN ? { domain: ENV.COOKIE_DOMAIN } : {}),
    maxAge: ENV.REFRESH_TOKEN_TTL_DAYS * 86400,
  };
}

// Legacy: до фикса refresh-cookie выпускалась с path=/api/v1/auth. На один-два
// релиза очищаем её в /auth/refresh и /auth/logout, чтобы не оставалось двух
// одноимённых cookie у пользователей.
export function legacyRefreshCookieOptions(): {
  path: string;
  httpOnly: true;
  sameSite: 'strict';
  secure: boolean;
  domain?: string;
} {
  return {
    path: '/api/v1/auth',
    httpOnly: true,
    sameSite: 'strict',
    secure: ENV.COOKIE_SECURE,
    ...(ENV.COOKIE_DOMAIN ? { domain: ENV.COOKIE_DOMAIN } : {}),
  };
}

export const REFRESH_COOKIE_NAME = ENV.COOKIE_SECURE ? '__Host-refresh' : 'refresh';

// Access-token-cookie выдаётся дополнительно к Bearer header — нужен только для тех
// клиентских механизмов, которые не умеют отправлять Authorization (нативный
// EventSource, <img>, multipart upload-formы и т.п.). Bearer header остаётся
// основным способом авторизации; cookie — fallback.
export const ACCESS_COOKIE_NAME = ENV.COOKIE_SECURE ? '__Host-access' : 'access';

export function accessCookieOptions(ttlSeconds?: number): {
  path: string;
  httpOnly: true;
  sameSite: 'strict';
  secure: boolean;
  maxAge: number;
} {
  return {
    path: '/',
    httpOnly: true,
    sameSite: 'strict',
    secure: ENV.COOKIE_SECURE,
    // SSO-сессия получает свой короткий срок (перепроверка в Keycloak).
    maxAge: ttlSeconds ?? ENV.ACCESS_TOKEN_TTL_SECONDS,
  };
}
