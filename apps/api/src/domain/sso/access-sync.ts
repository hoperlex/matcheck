/**
 * Сверка группы `matcheck-access` (раздел 3.3 шаблона): заявка появляется у
 * администратора сразу после выдачи доступа в su10, до первого входа.
 *
 * ЗАПУСК. Цикл в API: первый прогон через 30 с после старта, дальше раз в
 * KC_ACCESS_SYNC_INTERVAL_SEC; плюс вызов из админки (при открытии раздела и по
 * кнопке «Проверить доступы»). Внутри процесса — single-flight, ручной вызов не
 * чаще раза в 15 с (иначе отдаём прошлый итог). Между процессами —
 * pg_try_advisory_lock на выделенном соединении: занят — «сверка уже идёт».
 *
 * ПОРЯДОК. Полное чтение Admin API → каждый включённый участник (по возрастанию
 * id) в своей короткой транзакции под замком субъекта → чистка заявок →
 * «перепроверить» сессии связанных не из группы. Чистка и «перепроверить» —
 * только после полного чтения всех страниц, и пропускаются, если включённых
 * участников 0 при непустых связях (защита от пустой выгрузки).
 *
 * «ПЕРЕПРОВЕРИТЬ», А НЕ УБИТЬ. Выгрузка группы — косвенный признак доступа
 * (роль могут выдать и иначе, а пропуск записи не должен выкидывать человека).
 * Гасит сессию только ответ Keycloak без роли — на ближайшем продлении (≤ 300 с).
 *
 * ЖУРНАЛ — только числа: ни почт, ни ФИО, ни ответов Keycloak.
 */
import { sql as dsql } from 'drizzle-orm';
import type { AccessSyncResult, AccessSyncState } from '@matcheck/contracts';
import type { Db } from '../../db/client.js';
import { sql as pgClient } from '../../db/client.js';
import { effectiveMode, type SsoConfig } from './config.js';
import { applyMember, recordSsoEvent, rows, type MemberOutcome } from './identity.js';
import { cleanText, isUuid, type OidcLogger } from './oidc-client.js';
import type { KcAdminClient, KcMember } from './kc-admin.js';
import { requestRecheckForUsersNotIn } from './oidc-session.js';

export const ACCESS_SYNC_THROTTLE_MS = 15_000;
const FIRST_RUN_DELAY_MS = 30_000;
const LOCK_KEY = 'matcheck:kc-access-sync';

export type AccessSyncOutcome =
  | { kind: 'ok'; result: AccessSyncResult; ranAt: string; cached: boolean }
  | { kind: 'unavailable' }
  | { kind: 'busy' }
  | { kind: 'failed'; message: string };

export type AccessSyncDeps = {
  db: Db;
  config: () => SsoConfig;
  /** null — сверка не настроена (KC_ADMIN_* пусты). */
  kcAdmin: () => KcAdminClient | null;
  log: OidcLogger;
  now?: () => number;
  /** Межпроцессный замок; по умолчанию — advisory lock на выделенном соединении. */
  withLock?: <T>(fn: () => Promise<T>) => Promise<T | 'busy'>;
};

export interface AccessSyncRunner {
  run(opts?: { manual?: boolean }): Promise<AccessSyncOutcome>;
  state(): AccessSyncState;
  start(): void;
  stop(): void;
}

async function defaultWithLock<T>(fn: () => Promise<T>): Promise<T | 'busy'> {
  const reserved = await pgClient.reserve();
  try {
    const [row] = await reserved<{ ok: boolean }[]>`
      SELECT pg_try_advisory_lock(hashtext(${LOCK_KEY})) AS ok`;
    if (!row?.ok) return 'busy';
    try {
      return await fn();
    } finally {
      await reserved`SELECT pg_advisory_unlock(hashtext(${LOCK_KEY}))`;
    }
  } finally {
    reserved.release();
  }
}

function memberIdentity(issuer: string, m: KcMember) {
  const email = m.email ? m.email.trim().toLowerCase() : null;
  const name =
    cleanText(`${m.lastName ?? ''} ${m.firstName ?? ''}`) || cleanText(m.username) || null;
  return {
    issuer,
    subject: m.id.toLowerCase(),
    email: email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null,
    emailVerified: m.emailVerified,
    fullName: name,
  };
}

export function createAccessSyncRunner(deps: AccessSyncDeps): AccessSyncRunner {
  const now = deps.now ?? Date.now;
  const withLock = deps.withLock ?? defaultWithLock;
  let inflight: Promise<AccessSyncOutcome> | null = null;
  let last: { at: number; result: AccessSyncResult } | null = null;
  let lastError: string | null = null;
  let timer: NodeJS.Timeout | null = null;
  let firstTimer: NodeJS.Timeout | null = null;

  function available(cfg: SsoConfig): boolean {
    return effectiveMode(cfg) !== 'password' && cfg.oidc !== null && deps.kcAdmin() !== null;
  }

  async function once(): Promise<AccessSyncOutcome> {
    const cfg = deps.config();
    const client = deps.kcAdmin();
    if (!available(cfg) || !client || !cfg.oidc || !cfg.kcAdmin) return { kind: 'unavailable' };
    const issuer = cfg.oidc.issuer;
    const group = cfg.kcAdmin.group;

    const locked = await withLock(async (): Promise<AccessSyncOutcome> => {
      let members: KcMember[];
      try {
        members = await client.groupMembers(group);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'ошибка Admin API';
        lastError = message;
        deps.log.warn({ reason: message }, 'SSO: сверка группы не прочитала участников');
        return { kind: 'failed', message };
      }

      const enabled = members.filter((m) => m.enabled);
      const valid = enabled.filter((m) => isUuid(m.id)).sort((a, b) => (a.id < b.id ? -1 : 1));
      const result: AccessSyncResult = {
        members: valid.length,
        created: 0,
        linked: 0,
        updated: 0,
        withdrawn: 0,
        recheck: 0,
        skipped: enabled.length - valid.length,
        guarded: false,
      };

      for (const m of valid) {
        const outcome: MemberOutcome = await deps.db.transaction((tx) =>
          applyMember(tx, memberIdentity(issuer, m), cfg),
        );
        if (outcome === 'created') result.created += 1;
        else if (outcome === 'linked') result.linked += 1;
        else if (outcome === 'updated') result.updated += 1;
      }

      const subjects = valid.map((m) => m.id.toLowerCase());
      const [links] = await rows<{ n: number }>(
        deps.db,
        dsql`SELECT count(*)::int AS n FROM identity_links WHERE issuer = ${issuer}`,
      );
      if (subjects.length === 0 && (links?.n ?? 0) > 0) {
        result.guarded = true;
        deps.log.warn(
          { links: links?.n ?? 0 },
          'SSO: в группе 0 включённых участников при непустых связях — чистка и перепроверка пропущены',
        );
      } else {
        // Доступ выдали и сразу отозвали, человек не входил — заявка исчезает.
        // Условие проверяется в самом DELETE: вход, успевший проставить
        // first_seen_at, заявку сохраняет. Решения «не привязывать» лежат в
        // identity_autolink_blocks и чисткой не задеваются.
        const withdrawn = await rows<{ id: string }>(
          deps.db,
          dsql`DELETE FROM identity_requests
               WHERE issuer = ${issuer} AND status = 'pending' AND origin = 'kc_sync'
                 AND first_seen_at IS NULL
                 AND NOT (subject = ANY(${dsql.param(subjects)}::uuid[]))
               RETURNING id`,
        );
        result.withdrawn = withdrawn.length;
        if (withdrawn.length > 0) {
          await recordSsoEvent(deps.db, {
            event: 'sso_request_withdraw',
            meta: { count: withdrawn.length },
          });
        }
        result.recheck = await requestRecheckForUsersNotIn(deps.db, issuer, subjects);
        // Заявки от входа (или с входами) удалять нельзя (шаблон, раздел 7), но
        // если человека в группе давно нет — почта и ФИО больше не нужны.
        // Только не в группе: иначе следующая сверка вернула бы их обратно.
        await deps.db.execute(dsql`
          UPDATE identity_requests SET email = NULL, full_name = NULL
          WHERE issuer = ${issuer} AND status = 'pending'
            AND (email IS NOT NULL OR full_name IS NOT NULL)
            AND NOT (subject = ANY(${dsql.param(subjects)}::uuid[]))
            AND coalesce(last_seen_at, created_at) < now() - make_interval(days => ${cfg.requestPiiDays})`);
      }

      lastError = null;
      last = { at: now(), result };
      deps.log.info({ ...result }, 'SSO: сверка группы');
      await recordSsoEvent(deps.db, { event: 'sso_sync', meta: { ...result } });
      return { kind: 'ok', result, ranAt: new Date(last.at).toISOString(), cached: false };
    });
    return locked === 'busy' ? { kind: 'busy' } : locked;
  }

  const runner: AccessSyncRunner = {
    async run(opts = {}) {
      // Троттлинг — только когда сверка вообще доступна: иначе ручной вызов
      // получил бы прошлый итог вместо честного «не настроена».
      if (
        opts.manual &&
        available(deps.config()) &&
        last &&
        now() - last.at < ACCESS_SYNC_THROTTLE_MS &&
        !inflight
      ) {
        return {
          kind: 'ok',
          result: last.result,
          ranAt: new Date(last.at).toISOString(),
          cached: true,
        };
      }
      inflight ??= once()
        .catch((err: unknown): AccessSyncOutcome => {
          const message = err instanceof Error ? err.name : 'error';
          lastError = 'внутренняя ошибка сверки';
          deps.log.error({ reason: message }, 'SSO: сверка группы упала');
          return { kind: 'failed', message: lastError };
        })
        .finally(() => {
          inflight = null;
        });
      return inflight;
    },

    state() {
      const cfg = deps.config();
      return {
        available: available(cfg),
        mode: effectiveMode(cfg),
        lastRunAt: last ? new Date(last.at).toISOString() : null,
        lastResult: last?.result ?? null,
        lastError,
      };
    },

    start() {
      const cfg = deps.config();
      if (!cfg.kcAdmin) return;
      const tick = () => {
        if (!available(deps.config())) return;
        void runner.run();
      };
      firstTimer = setTimeout(tick, FIRST_RUN_DELAY_MS);
      firstTimer.unref();
      timer = setInterval(tick, cfg.kcAdmin.intervalSec * 1000);
      timer.unref();
    },

    stop() {
      if (firstTimer) clearTimeout(firstTimer);
      if (timer) clearInterval(timer);
      firstTimer = null;
      timer = null;
    },
  };
  return runner;
}
