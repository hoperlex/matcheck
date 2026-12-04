/**
 * SSO-сессия matcheck: создание, перепроверка в Keycloak, политика продления,
 * выход.
 *
 * Токены Keycloak живут только здесь, в oidc_sessions, зашифрованные ключами
 * APP_FIELD_ENCRYPTION_KEYS с AAD `kind:oidc_sessions:id:<id сессии>`: строку
 * нельзя подставить в чужую сессию. access token Keycloak не хранится. Строку
 * удаляет триггер при любом гашении сессии (миграция 0162).
 *
 * ПРОДЛЕНИЕ (POST /api/v1/auth/refresh) — две фазы:
 *  A. До транзакции, если пора перепроверять: refresh grant в Keycloak под
 *     лизом (CAS, без открытой транзакции на время HTTP). Результат пишется
 *     только своим лизом. Работает и для replay: проверка про сессию, а не про
 *     предъявленный токен.
 *  B. Внутри транзакции ротации, после `sessions FOR UPDATE` — sessionPolicy:
 *     режим, сроки, итог перепроверки, связь. Решает, можно ли выдать токен и
 *     на какой срок (не короче 120 с).
 */
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import * as oidc from 'openid-client';
import type { Db } from '../../db/client.js';
import { buildAad, decryptField, encryptToString, sha256Hex } from '../auth/crypto.js';
import {
  createSessionAndRefresh,
  type SessionPolicy,
  type SessionPolicyVerdict,
} from '../auth/refresh.js';
import { loadEnv } from '../../lib/env.js';
import { effectiveMode, type SsoConfig } from './config.js';
import { rows, recordSsoEvent, revokeSsoSessionsOfUser, type Tx } from './identity.js';
import {
  describeOidcFailure,
  hasPortalAccess,
  nonEmptyText,
  OidcTokenError,
  OidcUnavailableError,
  type OidcClient,
  type OidcLogger,
} from './oidc-client.js';

const ENV = loadEnv();

/** Короче не выдаём: веб продлевает за 60 с до истечения, иначе петля. */
export const MIN_ACCESS_TTL_SEC = 120;
/** Перепроверку, сделанную меньше минуты назад, не повторяем (соседняя вкладка). */
const RECHECK_DEBOUNCE_SEC = 60;
const LEASE_SEC = 10;
const SESSION_MAX_AGE_SEC = 30 * 86_400;
const SESSION_MAX_IDLE_SEC = 48 * 3600;
const LOGOUT_HINT_TTL_SEC = 600;
/** Сколько процесс помнит «Keycloak недоступен» и не ходит туда снова. */
const OUTAGE_MEMO_MS = 30_000;

const oidcAad = (sessionId: string) => buildAad('oidc_sessions', sessionId);
const hintAad = (sessionId: string) => buildAad('oidc_logout_hints', sessionId);

function tryDecrypt(envelope: string, aad: string): string | null {
  try {
    return decryptField(envelope, aad);
  } catch {
    return null;
  }
}

// ─── Состояние процесса (для /health) ─────────────────────────────────────

let outageUntil = 0;
let runtimeMisconfig: string | null = null;

/** Ошибка настройки, обнаруженная на ходу (перевыпущен секрет клиента). */
export function runtimeSsoProblem(): string | null {
  return runtimeMisconfig;
}

export function resetSsoRuntimeForTests(): void {
  outageUntil = 0;
  runtimeMisconfig = null;
}

// ─── Создание ─────────────────────────────────────────────────────────────

export type NewSsoSession = {
  userId: string;
  issuer: string;
  subject: string;
  kcSid: string | null;
  refreshToken: string;
  idToken: string;
  ip?: string;
  userAgent?: string;
  capabilities?: string;
  legacyWeb?: boolean;
};

/** Новая SSO-сессия в транзакции callback (вместе со связью и заявкой). */
export async function createSsoSession(tx: Tx, s: NewSsoSession) {
  const issued = await createSessionAndRefresh(s.userId, s.ip, s.userAgent, s.capabilities, {
    tx,
    authMethod: 'oidc',
    event: 'sso_login',
    legacyWeb: s.legacyWeb,
  });
  await tx.execute(sql`
    INSERT INTO oidc_sessions
      (session_id, user_id, issuer, subject, kc_sid, refresh_token_enc, id_token_enc,
       kc_checked_at, last_activity_at)
    VALUES (${issued.sessionId}, ${s.userId}, ${s.issuer}, ${s.subject}, ${s.kcSid},
            ${encryptToString(s.refreshToken, oidcAad(issued.sessionId))},
            ${encryptToString(s.idToken, oidcAad(issued.sessionId))},
            clock_timestamp(), clock_timestamp())`);
  return issued;
}

// ─── Фаза А: перепроверка в Keycloak ─────────────────────────────────────

export type PhaseAResult = 'skip' | 'idle' | 'checked';

type PeekRow = {
  session_id: string;
  user_id: string;
  auth_method: string;
  session_dead: boolean;
  token_state: 'current' | 'replay' | 'dead';
  subject: string | null;
  refresh_token_enc: string | null;
  kc_denied: string | null;
  due: boolean | null;
};

/**
 * Пора ли перепроверять и может ли этот токен вести к выдаче (текущий или
 * родитель в grace-окне). Только чтение.
 */
async function peek(db: Db, presented: string, recheckSec: number): Promise<PeekRow | null> {
  const grace = ENV.REFRESH_REUSE_GRACE_SECONDS;
  const [row] = await rows<PeekRow>(
    db,
    sql`SELECT rt.session_id, s.user_id, s.auth_method,
               (s.invalidated_at IS NOT NULL) AS session_dead,
               CASE
                 WHEN rt.expires_at <= clock_timestamp() OR rt.absolute_expires_at <= clock_timestamp() THEN 'dead'
                 WHEN rt.revoked_at IS NULL THEN 'current'
                 WHEN ${grace} > 0 AND rt.revoked_at > clock_timestamp() - make_interval(secs => ${grace}) THEN 'replay'
                 ELSE 'dead'
               END AS token_state,
               o.subject, o.refresh_token_enc, o.kc_denied,
               (o.recheck_requested_at > o.kc_checked_at
                 OR o.kc_checked_at + make_interval(secs => ${recheckSec}) - clock_timestamp()
                    < make_interval(secs => ${MIN_ACCESS_TTL_SEC})) AS due
        FROM refresh_tokens rt
        JOIN sessions s ON s.id = rt.session_id
        LEFT JOIN oidc_sessions o ON o.session_id = s.id
        WHERE rt.token_hash = ${sha256Hex(presented)}`,
  );
  return row ?? null;
}

export type PhaseAInput = {
  db: Db;
  presented: string;
  /** Секунд без действий пользователя во вкладке; null — заголовка нет. */
  idleSec: number | null;
  cfg: SsoConfig;
  client: OidcClient;
  log: OidcLogger;
};

export async function recheckBeforeRotate(input: PhaseAInput): Promise<PhaseAResult> {
  const { db, cfg, client, log } = input;
  const settings = cfg.oidc;
  if (!settings || effectiveMode(cfg) === 'password') return 'skip';
  const p = await peek(db, input.presented, settings.recheckSec);
  if (!p || p.session_dead || p.auth_method !== 'oidc' || p.token_state === 'dead') return 'skip';
  if (!p.subject || !p.refresh_token_enc || p.kc_denied || !p.due) return 'skip';

  // Брошенная вкладка не продлевает SSO во все порталы контура.
  if (input.idleSec !== null && input.idleSec > settings.activityWindowSec) return 'idle';

  const leaseToken = randomUUID();
  const [lease] = await rows<{ refresh_token_enc: string }>(
    db,
    sql`UPDATE oidc_sessions
        SET recheck_lease_until = clock_timestamp() + make_interval(secs => ${LEASE_SEC}),
            recheck_lease_token = ${leaseToken}
        WHERE session_id = ${p.session_id}
          AND (recheck_lease_until IS NULL OR recheck_lease_until < clock_timestamp())
          AND (recheck_requested_at > kc_checked_at
               OR kc_checked_at < clock_timestamp() - make_interval(secs => ${RECHECK_DEBOUNCE_SEC}))
        RETURNING refresh_token_enc`,
  );
  // Лиз у параллельного запроса — его результат решит фаза B (или 503 «повторите»).
  if (!lease) return 'skip';

  const write = async (set: ReturnType<typeof sql>) => {
    await db.execute(sql`
      UPDATE oidc_sessions SET ${set}, recheck_lease_until = NULL, recheck_lease_token = NULL
      WHERE session_id = ${p.session_id} AND recheck_lease_token = ${leaseToken}`);
  };
  const outage = async (reason: string, err?: unknown) => {
    outageUntil = Date.now() + OUTAGE_MEMO_MS;
    log.warn({ reason, err: err === undefined ? undefined : describeOidcFailure(err) }, 'SSO: перепроверка не дошла до Keycloak');
    await write(sql`kc_outage_since = COALESCE(kc_outage_since, clock_timestamp())`);
  };
  const deny = async (reason: string) => {
    await write(sql`kc_denied = ${reason}`);
  };

  if (Date.now() < outageUntil) {
    await outage('outage_memo');
    return 'checked';
  }

  const refreshToken = tryDecrypt(lease.refresh_token_enc, oidcAad(p.session_id));
  if (!refreshToken) {
    await deny('token_unreadable');
    return 'checked';
  }

  let configuration: oidc.Configuration;
  try {
    configuration = await client.ensureReady();
  } catch (err) {
    await outage('idp_unavailable', err);
    return 'checked';
  }

  let tokens: Awaited<ReturnType<typeof oidc.refreshTokenGrant>>;
  try {
    tokens = await oidc.refreshTokenGrant(configuration, refreshToken);
  } catch (err) {
    const code = (err as { error?: unknown }).error;
    if (err instanceof oidc.ResponseBodyError && code === 'invalid_grant') {
      await deny('invalid_grant');
      return 'checked';
    }
    if (err instanceof oidc.ResponseBodyError && code === 'invalid_client') {
      if (runtimeMisconfig !== 'invalid_client') {
        log.error({ reason: 'invalid_client' }, 'SSO: Keycloak отклонил секрет клиента — проверьте OIDC_CLIENT_SECRET');
      }
      runtimeMisconfig = 'invalid_client';
      await outage('invalid_client', err);
      return 'checked';
    }
    await outage('refresh_failed', err);
    return 'checked';
  }

  let claims: Record<string, unknown>;
  try {
    claims = await client.verifyAccessToken(tokens.access_token);
  } catch (err) {
    if (err instanceof OidcUnavailableError) {
      await outage('jwks_unavailable', err);
      return 'checked';
    }
    if (err instanceof OidcTokenError) {
      await deny(err.reason);
      return 'checked';
    }
    throw err;
  }
  if (claims.sub !== p.subject) {
    await deny('sub_mismatch');
    return 'checked';
  }
  if (!hasPortalAccess(claims, settings.clientId)) {
    await deny('no_access');
    return 'checked';
  }

  runtimeMisconfig = null;
  const newRefresh = nonEmptyText(tokens.refresh_token);
  const newId = nonEmptyText(tokens.id_token);
  await write(sql`
    kc_checked_at = clock_timestamp(),
    kc_outage_since = NULL
    ${newRefresh ? sql`, refresh_token_enc = ${encryptToString(newRefresh, oidcAad(p.session_id))}` : sql``}
    ${newId ? sql`, id_token_enc = ${encryptToString(newId, oidcAad(p.session_id))}` : sql``}`);
  return 'checked';
}

// ─── Фаза B: политика под блокировкой ─────────────────────────────────────

type PolicyRow = {
  o_session: string | null;
  issuer: string | null;
  subject: string | null;
  id_token_enc: string | null;
  kc_denied: string | null;
  too_old: boolean | null;
  too_idle: boolean | null;
  fresh_left: number | null;
  recheck_requested: boolean | null;
  outage: boolean | null;
  budget_left: number | null;
};

/**
 * Политика продления для rotateRefreshTokenWithPolicy. `isMobile` выбирает
 * только код ответа на отказ (планшету — прежний invalid_refresh).
 */
export function ssoSessionPolicy(cfg: SsoConfig, opts: { isMobile: boolean; idleSec: number | null }): SessionPolicy {
  return async (tx, s): Promise<SessionPolicyVerdict> => {
    const mode = effectiveMode(cfg);
    const required = (reason: string): SessionPolicyVerdict => ({
      kind: 'kill',
      status: 401,
      error: opts.isMobile ? 'invalid_refresh' : 'sso_required',
      reason,
    });
    const recheckSec = cfg.oidc?.recheckSec ?? 300;
    const maxOfflineSec = cfg.oidc?.maxOfflineSec ?? 0;
    const [u] = await rows<{ role: string; is_active: boolean }>(
      tx,
      sql`SELECT role, is_active FROM users WHERE id = ${s.userId}`,
    );
    if (!u) return required('user_missing');

    if (s.authMethod === 'password') {
      if (mode === 'keycloak' && !cfg.passwordRoles.has(u.role as never)) {
        return required('password_session_in_keycloak');
      }
      return { kind: 'allow' };
    }

    // SSO-сессия. Порядок блокировок: sessions (уже взята ротацией) → oidc_sessions.
    if (mode === 'password') return required('sso_disabled');
    const [r] = await rows<PolicyRow>(
      tx,
      sql`SELECT o.session_id AS o_session, o.issuer, o.subject, o.id_token_enc, o.kc_denied,
                 (o.created_at < clock_timestamp() - make_interval(secs => ${SESSION_MAX_AGE_SEC})) AS too_old,
                 (o.last_activity_at < clock_timestamp() - make_interval(secs => ${SESSION_MAX_IDLE_SEC})) AS too_idle,
                 EXTRACT(epoch FROM o.kc_checked_at + make_interval(secs => ${recheckSec}) - clock_timestamp())::double precision AS fresh_left,
                 (o.recheck_requested_at > o.kc_checked_at) AS recheck_requested,
                 (o.kc_outage_since IS NOT NULL) AS outage,
                 EXTRACT(epoch FROM o.kc_checked_at + make_interval(secs => ${maxOfflineSec}) - clock_timestamp())::double precision AS budget_left
          FROM oidc_sessions o
          WHERE o.session_id = ${s.sessionId}
          FOR UPDATE`,
    );
    if (!r) return required('no_oidc_row');
    const [link] = await rows<{ user_id: string }>(
      tx,
      sql`SELECT user_id FROM identity_links WHERE issuer = ${r.issuer} AND subject = ${r.subject}`,
    );
    if (!u.is_active) return required('user_inactive');
    if (r.too_old) return required('session_max_age');
    if (r.too_idle) return required('session_max_idle');
    if (link?.user_id !== s.userId) return required('link_changed');
    if (r.kc_denied) {
      if (r.kc_denied === 'no_access') {
        const idToken = r.id_token_enc ? tryDecrypt(r.id_token_enc, oidcAad(s.sessionId)) : null;
        return {
          kind: 'kill',
          status: 403,
          error: opts.isMobile ? 'invalid_refresh' : 'sso_no_access',
          reason: 'no_access',
          logoutIdToken: idToken,
        };
      }
      return required(r.kc_denied);
    }

    // Активность: учитываем, только если клиент сообщил простой.
    const idle = opts.idleSec ?? 0;
    await tx.execute(sql`
      UPDATE oidc_sessions
      SET last_activity_at = GREATEST(last_activity_at, clock_timestamp() - make_interval(secs => ${idle}))
      WHERE session_id = ${s.sessionId}`);

    const freshLeft = r.fresh_left ?? -1;
    if (!r.recheck_requested && freshLeft >= MIN_ACCESS_TTL_SEC) {
      return { kind: 'allow', accessTtlSec: Math.min(recheckSec, Math.floor(freshLeft)) };
    }
    const budgetLeft = r.budget_left ?? -1;
    if (r.outage && budgetLeft >= MIN_ACCESS_TTL_SEC) {
      return { kind: 'allow', accessTtlSec: Math.min(recheckSec, Math.floor(budgetLeft)) };
    }
    return r.outage
      ? { kind: 'deny', status: 503, error: 'sso_unavailable', retryAfterSec: 30 }
      : { kind: 'deny', status: 503, error: 'sso_recheck_pending', retryAfterSec: 1 };
  };
}

// ─── Сверка: «перепроверить» ─────────────────────────────────────────────

/**
 * Связанным пользователям не из группы — пометка «перепроверить» на их SSO-сессии.
 * Не убийство: гасит только ответ Keycloak без роли (выгрузка группы — косвенный
 * признак). kc_checked_at и офлайн-бюджет не трогаются.
 */
export async function requestRecheckForUsersNotIn(
  db: Db,
  issuer: string,
  enabledSubjects: string[],
): Promise<number> {
  const marked = await rows<{ session_id: string }>(
    db,
    sql`UPDATE oidc_sessions o SET recheck_requested_at = clock_timestamp()
        FROM sessions s
        WHERE s.id = o.session_id AND s.invalidated_at IS NULL
          AND o.issuer = ${issuer}
          AND NOT (o.subject = ANY(${sql.param(enabledSubjects)}::uuid[]))
          AND (o.recheck_requested_at IS NULL OR o.recheck_requested_at <= o.kc_checked_at)
        RETURNING o.session_id`,
  );
  return marked.length;
}

// ─── Выход ────────────────────────────────────────────────────────────────

export type LogoutOutcome =
  | { kind: 'ok'; sso: boolean; userId: string; sessionId: string }
  | { kind: 'session_changed' }
  | { kind: 'unknown' };

/**
 * Выход веба. Гасим ТОЛЬКО сессию, из которой начат выход: ей принадлежит
 * refresh-cookie, и её id совпадает с `sessionId` из тела (и с `sid` Bearer).
 * Повтор после потерянного ответа (сессия уже погашена) подтверждает тот же
 * выход. Для SSO-сессии id_token переносится в oidc_logout_hints на 10 минут —
 * до гашения, в одной транзакции (строку oidc_sessions удалит триггер).
 */
export async function logoutWebSession(
  db: Db,
  input: {
    refreshToken: string;
    sessionId: string | undefined;
    bearerSid: string | undefined;
    everywhere: boolean;
    ip?: string;
    userAgent?: string;
  },
): Promise<LogoutOutcome> {
  return db.transaction(async (tx) => {
    const [found] = await rows<{ session_id: string }>(
      tx,
      sql`SELECT session_id FROM refresh_tokens WHERE token_hash = ${sha256Hex(input.refreshToken)}`,
    );
    if (!found) return { kind: 'unknown' };
    const [s] = await rows<{ id: string; user_id: string; auth_method: string; invalidated_at: Date | null }>(
      tx,
      sql`SELECT id, user_id, auth_method, invalidated_at FROM sessions WHERE id = ${found.session_id} FOR UPDATE`,
    );
    if (!s) return { kind: 'unknown' };
    // В браузере уже вошёл другой человек: cookie чужая — ничего не гасим.
    if (input.sessionId && input.sessionId !== s.id) return { kind: 'session_changed' };
    if (input.bearerSid && input.bearerSid !== s.id) return { kind: 'session_changed' };
    const sso = s.auth_method === 'oidc';

    if (!s.invalidated_at) {
      if (sso) {
        const [o] = await rows<{ id_token_enc: string }>(
          tx,
          sql`SELECT id_token_enc FROM oidc_sessions WHERE session_id = ${s.id}`,
        );
        const idToken = o ? tryDecrypt(o.id_token_enc, oidcAad(s.id)) : null;
        if (idToken) {
          await tx.execute(sql`
            INSERT INTO oidc_logout_hints (session_id, id_token_enc, expires_at)
            VALUES (${s.id}, ${encryptToString(idToken, hintAad(s.id))},
                    clock_timestamp() + make_interval(secs => ${LOGOUT_HINT_TTL_SEC}))
            ON CONFLICT (session_id) DO NOTHING`);
        }
      }
      await tx.execute(sql`UPDATE sessions SET invalidated_at = clock_timestamp() WHERE id = ${s.id}`);
      await tx.execute(sql`
        UPDATE refresh_tokens SET revoked_at = clock_timestamp()
        WHERE session_id = ${s.id} AND revoked_at IS NULL`);
      await tx.execute(sql`
        INSERT INTO auth_events (user_id, event, ip, user_agent, meta)
        VALUES (${s.user_id}, 'logout', ${input.ip ?? null}, ${input.userAgent ?? null},
                ${JSON.stringify({ sessionId: s.id, sso })}::jsonb)`);
    }
    if (input.everywhere) await revokeSsoSessionsOfUser(tx, s.user_id, 'logout_everywhere');
    return { kind: 'ok', sso, userId: s.user_id, sessionId: s.id };
  });
}

/**
 * Подсказка выхода из su10 для уже погашенной выходом сессии этой cookie.
 * `alive` — сессия ещё жива (локальный выход не выполнен): в su10 не идём.
 */
export async function takeLogoutHint(
  db: Db,
  refreshToken: string,
): Promise<{ kind: 'alive' } | { kind: 'hint'; idToken: string | null } | { kind: 'none' }> {
  return db.transaction(async (tx) => {
    const [s] = await rows<{ id: string; invalidated_at: Date | null }>(
      tx,
      sql`SELECT s.id, s.invalidated_at FROM refresh_tokens rt JOIN sessions s ON s.id = rt.session_id
          WHERE rt.token_hash = ${sha256Hex(refreshToken)}`,
    );
    if (!s) return { kind: 'none' };
    if (!s.invalidated_at) return { kind: 'alive' };
    const [h] = await rows<{ id_token_enc: string }>(
      tx,
      sql`DELETE FROM oidc_logout_hints WHERE session_id = ${s.id} AND expires_at > clock_timestamp()
          RETURNING id_token_enc`,
    );
    return { kind: 'hint', idToken: h ? tryDecrypt(h.id_token_enc, hintAad(s.id)) : null };
  });
}

// ─── Уборка (независимо от Admin API) ─────────────────────────────────────

/**
 * SSO-сессии с простоем больше 48 ч или старше 30 дней — гасим; просроченные
 * подсказки выхода — удаляем; почту и ФИО отклонённых заявок обнуляем через
 * SSO_REQUEST_PII_DAYS (статус и запрет автопривязки остаются). Ожидающие не
 * трогаем: человек ещё в группе, и сверка вернула бы почту обратно; заявки, у
 * которых доступ отозван до входа, сверка удаляет сама.
 */
export async function ssoHousekeeping(db: Db, cfg: SsoConfig): Promise<{ sessions: number; pii: number }> {
  const stale = await rows<{ session_id: string }>(
    db,
    sql`SELECT o.session_id FROM oidc_sessions o JOIN sessions s ON s.id = o.session_id
        WHERE s.invalidated_at IS NULL
          AND (o.last_activity_at < clock_timestamp() - make_interval(secs => ${SESSION_MAX_IDLE_SEC})
               OR o.created_at < clock_timestamp() - make_interval(secs => ${SESSION_MAX_AGE_SEC}))
        LIMIT 500`,
  );
  if (stale.length > 0) {
    const ids = stale.map((r) => r.session_id);
    await db.transaction(async (tx) => {
      await tx.execute(sql`
        SELECT id FROM sessions WHERE id = ANY(${sql.param(ids)}::uuid[]) AND invalidated_at IS NULL
        ORDER BY id FOR UPDATE`);
      await tx.execute(sql`
        UPDATE sessions SET invalidated_at = clock_timestamp()
        WHERE id = ANY(${sql.param(ids)}::uuid[]) AND invalidated_at IS NULL`);
      await tx.execute(sql`
        UPDATE refresh_tokens SET revoked_at = clock_timestamp()
        WHERE session_id = ANY(${sql.param(ids)}::uuid[]) AND revoked_at IS NULL`);
    });
    await recordSsoEvent(db, { event: 'sso_housekeeping', meta: { sessions: ids.length } });
  }
  await db.execute(sql`DELETE FROM oidc_logout_hints WHERE expires_at <= clock_timestamp()`);
  const pii = await rows<{ id: string }>(
    db,
    sql`UPDATE identity_requests SET email = NULL, full_name = NULL
        WHERE (email IS NOT NULL OR full_name IS NOT NULL)
          AND status = 'rejected'
          AND coalesce(decided_at, last_seen_at, created_at)
              < now() - make_interval(days => ${cfg.requestPiiDays})
        RETURNING id`,
  );
  return { sessions: stale.length, pii: pii.length };
}
