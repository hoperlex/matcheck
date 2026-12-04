/**
 * Стенд интеграционных наборов единого входа: боевая сборка плагинов и
 * маршрутов на реальном PostgreSQL (TEST_DATABASE_URL) + фейк Keycloak.
 *
 * Что настоящее: securityPlugin (CSRF-гард, cookie, rate-limit), authPlugin
 * (глобальный гард, authVia), ssoPlugin с createSsoService, маршруты auth,
 * sso, admin/users, admin/identity-requests, сброс пароля, health; модульный
 * db из db/client.ts (тот же пул, что у refresh.ts). Что подменено: Redis
 * (лимиты всегда пропускают; sso-лимит управляем), Keycloak (fetchImpl), а
 * фоновые таймеры сервиса не запускаются — сверку тесты зовут сами.
 *
 * Импортировать ТОЛЬКО после vi.hoisted с DATABASE_URL, COOKIE_SECURE,
 * PUBLIC_BASE_URL и APP_FIELD_ENCRYPTION_KEYS (см. ssoHoistedEnv в наборах).
 */
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import postgres from 'postgres';
import { pino } from 'pino';
import type { UserRole } from '@matcheck/contracts';
import { db } from '../../src/db/client.js';
import { loadEnv, type Env } from '../../src/lib/env.js';
import { registerErrorHandler } from '../../src/lib/error-handler.js';
import securityPlugin from '../../src/plugins/security.js';
import authPlugin from '../../src/plugins/auth.js';
import ssoPlugin from '../../src/plugins/sso.js';
import { healthRoutes } from '../../src/routes/health.js';
import { authRoutes } from '../../src/routes/auth.js';
import { ssoRoutes } from '../../src/routes/sso.js';
import { userAdminRoutes } from '../../src/routes/admin/users.js';
import { identityRequestRoutes } from '../../src/routes/admin/identity-requests.js';
import { publicPasswordResetRoutes } from '../../src/routes/public-password-reset.js';
import { passwordResetAdminRoutes } from '../../src/routes/admin/password-resets.js';
import { hashPassword } from '../../src/domain/auth/password.js';
import { signAccessToken } from '../../src/domain/auth/jwt.js';
import { sha256Hex } from '../../src/domain/auth/crypto.js';
import { REFRESH_COOKIE_NAME } from '../../src/domain/auth/refresh.js';
import { parseSsoConfig, type SsoConfig } from '../../src/domain/sso/config.js';
import { createSsoService, type SsoService } from '../../src/domain/sso/service.js';
import { createSsoSession, resetSsoRuntimeForTests } from '../../src/domain/sso/oidc-session.js';
import {
  createFakeKeycloak,
  KC_ISSUER,
  ssoEnv,
  type FakeKeycloak,
  type KcAccount,
} from './fake-keycloak.js';

export const PASSWORD = 'Correct-Horse-Battery-9!';
export type Mode = 'password' | 'mixed' | 'keycloak' | 'misconfigured';

export function configFor(mode: Mode, over: Record<string, string | undefined> = {}): SsoConfig {
  const base = ssoEnv(mode === 'misconfigured' ? 'keycloak' : mode);
  const broken = mode === 'misconfigured' ? { OIDC_SCOPES: 'email profile' } : {};
  const env = { ...loadEnv(), ...base, ...broken, ...over } as Env;
  const cfg = parseSsoConfig({ env });
  if (mode !== 'misconfigured' && cfg.status !== 'ok') {
    throw new Error(`стенд: конфигурация ${mode} не ok: ${cfg.problems.join('; ')}`);
  }
  return cfg;
}

/** Строка oidc_sessions, как её видит тест. */
export type OidcRow = {
  session_id: string;
  issuer: string;
  subject: string;
  refresh_token_enc: string;
  id_token_enc: string;
  kc_checked_at: Date;
  kc_outage_since: Date | null;
  kc_denied: string | null;
  recheck_requested_at: Date | null;
  recheck_lease_until: Date | null;
  recheck_lease_token: string | null;
  last_activity_at: Date;
  created_at: Date;
};

export type Harness = {
  app: FastifyInstance;
  /** Отдельное соединение теста: проверки, сдвиг времени, «чужие» замки. */
  sql: ReturnType<typeof postgres>;
  db: typeof db;
  kc: FakeKeycloak;
  service: SsoService;
  logLines: string[];
  /** Ответ sso-лимита Redis (n-й переход за минуту). */
  ssoRateCounter: { value: number };
  cfg(): SsoConfig;
  setMode(mode: Mode, over?: Record<string, string | undefined>): void;
  setConfig(cfg: SsoConfig): void;
  createUser(o?: {
    email?: string;
    role?: UserRole;
    active?: boolean;
    siteId?: string | null;
    fullName?: string | null;
  }): Promise<{ id: string; email: string }>;
  createSite(): Promise<string>;
  /** Парольная сессия + access-токен (Bearer) пользователя. */
  bearerFor(userId: string, role: UserRole): Promise<{ token: string; sessionId: string }>;
  account(o?: Partial<KcAccount>): KcAccount;
  link(userId: string, subject: string, source?: 'email' | 'request' | 'admin'): Promise<void>;
  /** SSO-сессия как после callback (без HTTP): связь — по желанию. */
  ssoSession(
    userId: string,
    account: KcAccount,
    o?: { link?: boolean },
  ): Promise<{ sessionId: string; token: string; kcRefresh: string; idToken: string }>;
  /** Поля oidc_sessions «столько-то секунд назад» (null — сбросить). */
  setOidc(
    sessionId: string,
    f: {
      checkedAgo?: number;
      recheckRequestedAgo?: number | null;
      outageAgo?: number | null;
      createdAgo?: number;
      lastActivityAgo?: number;
      leaseFor?: number | null;
    },
  ): Promise<void>;
  /** Сдвинуть все времена сессии в прошлое — «прошло N секунд». */
  shiftTime(sessionId: string, secs: number): Promise<void>;
  oidcRow(sessionId: string): Promise<OidcRow | null>;
  sessionAlive(sessionId: string): Promise<boolean>;
  tokenRevoked(token: string): Promise<boolean | null>;
  tokenCount(sessionId: string): Promise<number>;
  events(userId: string, event: string): Promise<Array<{ event: string; meta: { reason?: string; [k: string]: unknown } }>>;
  refresh(
    token: string,
    o?: { idle?: number | null; headers?: Record<string, string>; noSite?: boolean },
  ): Promise<LightMyRequestResponse>;
  trackSubject(subject: string): void;
  /**
   * Вход через su10 целиком, как браузер: /api/auth/oidc/login → страница su10
   * (фейк выдаёт code) → /api/auth/oidc/callback с cookie транзакции.
   */
  oidcLogin(
    account: KcAccount,
    o?: {
      returnUrl?: string;
      jar?: Record<string, string>;
      authorize?: Parameters<FakeKeycloak['authorize']>[2];
    },
  ): Promise<{
    login: LightMyRequestResponse;
    callback: LightMyRequestResponse | null;
    authUrl: string | null;
    tx: { name: string; value: string } | null;
  }>;
  /** Последнее событие sso_login_failed (meta.reason). */
  lastLoginFailure(): Promise<string | null>;
  close(): Promise<void>;
};

/**
 * Установленная cookie (непустая, путь «/»). refresh сначала очищает
 * одноимённую legacy-cookie с path=/api/v1/auth — её пропускаем.
 */
export function cookieOf(res: LightMyRequestResponse, name: string) {
  return (res.cookies as Array<{ name: string; value: string; maxAge?: number; path?: string }>).find(
    (c) => c.name === name && c.value !== '' && (c.path ?? '/') === '/',
  );
}

/** Строки Set-Cookie, очищающие cookie (пустое значение / Max-Age=0 / Expires в прошлом). */
export function clearedCookies(res: LightMyRequestResponse): string[] {
  return (res.cookies as Array<{ name: string; value: string; maxAge?: number; expires?: Date }>)
    .filter((c) => c.value === '' || c.maxAge === 0 || (c.expires !== undefined && c.expires.getTime() < Date.now()))
    .map((c) => c.name);
}

/** Срок жизни access-токена (exp − iat) из JWT без проверки подписи. */
export function ttlOf(accessToken: string): number {
  const payload = JSON.parse(Buffer.from(accessToken.split('.')[1]!, 'base64url').toString('utf8')) as {
    exp: number;
    iat: number;
  };
  return payload.exp - payload.iat;
}

export function sidOf(accessToken: string): string {
  return (JSON.parse(Buffer.from(accessToken.split('.')[1]!, 'base64url').toString('utf8')) as { sid: string }).sid;
}

export async function createHarness(initial: Mode = 'mixed'): Promise<Harness> {
  const url = process.env.TEST_DATABASE_URL!;
  const sql = postgres(url, { max: 8, onnotice: () => {} });
  const kc = await createFakeKeycloak();
  const passwordHash = await hashPassword(PASSWORD);
  let cfg = configFor(initial === 'misconfigured' ? 'mixed' : initial);
  const service0 = createSsoService({
    db,
    log: { info() {}, warn() {}, error() {} },
    config: () => cfg,
    fetchImpl: kc.fetch,
  });
  // Таймеры сверки и уборки не запускаем: тесты вызывают их сами.
  const service: SsoService = { ...service0, start() {}, stop: () => service0.stop() };
  if (initial === 'misconfigured') cfg = configFor('misconfigured');

  const logLines: string[] = [];
  const log = pino({ level: 'info' }, { write: (s: string) => void logLines.push(s) });
  const ssoRateCounter = { value: 1 };
  const app = Fastify({ loggerInstance: log, disableRequestLogging: true }) as unknown as FastifyInstance;
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorate('redis', {
    incr: async (key: string) => (key.startsWith('sso:rl:') ? ssoRateCounter.value : 1),
    expire: async () => 1,
    ttl: async () => -1,
    publish: async () => 0,
    defineCommand() {},
    // @fastify/rate-limit (RedisStore): всегда «первый запрос в окне».
    rateLimit(_k: string, tw: number, _m: number, _c: boolean, _e: boolean, cb: (e: null, r: [number, number]) => void) {
      cb(null, [1, tw]);
    },
  } as never);
  app.decorate('db', db as never);
  registerErrorHandler(app);
  await app.register(securityPlugin);
  await app.register(authPlugin);
  await app.register(ssoPlugin, { service });
  await app.register(healthRoutes);
  await app.register(authRoutes);
  await app.register(ssoRoutes);
  await app.register(userAdminRoutes);
  await app.register(identityRequestRoutes);
  await app.register(publicPasswordResetRoutes);
  await app.register(passwordResetAdminRoutes);
  await app.ready();

  const users: string[] = [];
  const sites: string[] = [];
  const subjects = new Set<string>();
  const startedAt = new Date();

  const h: Harness = {
    app,
    sql,
    db,
    kc,
    service,
    logLines,
    ssoRateCounter,
    cfg: () => cfg,
    setMode(mode, over = {}) {
      cfg = configFor(mode, over);
      resetSsoRuntimeForTests();
    },
    setConfig(next) {
      cfg = next;
    },

    async createUser(o = {}) {
      const id = randomUUID();
      const email = o.email ?? `u-${id.slice(0, 8)}@example.com`;
      await sql`INSERT INTO users (id, email, password_hash, role, is_active, site_id, full_name)
        VALUES (${id}, ${email}, ${passwordHash}, ${o.role ?? 'manager'}, ${o.active ?? true},
                ${o.siteId ?? null}, ${o.fullName ?? null})`;
      users.push(id);
      return { id, email };
    },

    async createSite() {
      const id = randomUUID();
      await sql`INSERT INTO sites (id, code, name)
        VALUES (${id}, ${`SSO${id.slice(0, 6)}`}, ${`Объект ${id.slice(0, 4)}`})`;
      sites.push(id);
      return id;
    },

    async bearerFor(userId, role) {
      const sessionId = randomUUID();
      await sql`INSERT INTO sessions (id, user_id) VALUES (${sessionId}, ${userId})`;
      const token = await signAccessToken({ sub: userId, role, sid: sessionId, aal: 'aal1' });
      return { token, sessionId };
    },

    account(o = {}) {
      const sub = o.sub ?? randomUUID();
      subjects.add(sub);
      return { sub, email: `kc-${sub.slice(0, 8)}@su10.ru`, emailVerified: true, ...o };
    },

    async link(userId, subject, source = 'admin') {
      subjects.add(subject);
      await sql`INSERT INTO identity_links (issuer, subject, user_id, source, linked_by)
        VALUES (${KC_ISSUER}, ${subject}, ${userId}, ${source}, 'test')`;
    },

    async ssoSession(userId, account, o = {}) {
      subjects.add(account.sub);
      if (o.link !== false) {
        await sql`INSERT INTO identity_links (issuer, subject, user_id, source, linked_by)
          VALUES (${KC_ISSUER}, ${account.sub}, ${userId}, 'admin', 'test') ON CONFLICT DO NOTHING`;
      }
      const kcRefresh = kc.issueRefreshToken(account);
      const idToken = await kc.idToken(account);
      const issued = await db.transaction((tx) =>
        createSsoSession(tx, {
          userId,
          issuer: KC_ISSUER,
          subject: account.sub,
          kcSid: 'kc-sid-1',
          refreshToken: kcRefresh,
          idToken,
        }),
      );
      return { sessionId: issued.sessionId, token: issued.token, kcRefresh, idToken };
    },

    async setOidc(sessionId, f) {
      const ago = (s: number) => sql`clock_timestamp() - make_interval(secs => ${s})`;
      if (f.checkedAgo !== undefined) {
        await sql`UPDATE oidc_sessions SET kc_checked_at = ${ago(f.checkedAgo)} WHERE session_id = ${sessionId}`;
      }
      if (f.recheckRequestedAgo !== undefined) {
        await sql`UPDATE oidc_sessions SET recheck_requested_at =
          ${f.recheckRequestedAgo === null ? null : ago(f.recheckRequestedAgo)} WHERE session_id = ${sessionId}`;
      }
      if (f.outageAgo !== undefined) {
        await sql`UPDATE oidc_sessions SET kc_outage_since =
          ${f.outageAgo === null ? null : ago(f.outageAgo)} WHERE session_id = ${sessionId}`;
      }
      if (f.createdAgo !== undefined) {
        await sql`UPDATE oidc_sessions SET created_at = ${ago(f.createdAgo)} WHERE session_id = ${sessionId}`;
      }
      if (f.lastActivityAgo !== undefined) {
        await sql`UPDATE oidc_sessions SET last_activity_at = ${ago(f.lastActivityAgo)} WHERE session_id = ${sessionId}`;
      }
      if (f.leaseFor !== undefined) {
        await sql`UPDATE oidc_sessions SET
          recheck_lease_until = ${f.leaseFor === null ? null : sql`clock_timestamp() + make_interval(secs => ${f.leaseFor})`},
          recheck_lease_token = ${f.leaseFor === null ? null : randomUUID()}
          WHERE session_id = ${sessionId}`;
      }
    },

    async shiftTime(sessionId, secs) {
      const d = sql`make_interval(secs => ${secs})`;
      await sql`UPDATE refresh_tokens SET issued_at = issued_at - ${d}, revoked_at = revoked_at - ${d}
        WHERE session_id = ${sessionId}`;
      await sql`UPDATE sessions SET created_at = created_at - ${d}, last_seen_at = last_seen_at - ${d}
        WHERE id = ${sessionId}`;
      await sql`UPDATE oidc_sessions SET kc_checked_at = kc_checked_at - ${d},
          last_activity_at = last_activity_at - ${d}, created_at = created_at - ${d},
          recheck_requested_at = recheck_requested_at - ${d}, kc_outage_since = kc_outage_since - ${d},
          recheck_lease_until = recheck_lease_until - ${d}
        WHERE session_id = ${sessionId}`;
    },

    async oidcRow(sessionId) {
      const [row] = await sql<OidcRow[]>`SELECT * FROM oidc_sessions WHERE session_id = ${sessionId}`;
      return row ?? null;
    },

    async sessionAlive(sessionId) {
      const [row] = await sql<{ invalidated_at: Date | null }[]>`
        SELECT invalidated_at FROM sessions WHERE id = ${sessionId}`;
      return row !== undefined && row.invalidated_at === null;
    },

    async tokenRevoked(token) {
      const [row] = await sql<{ revoked_at: Date | null }[]>`
        SELECT revoked_at FROM refresh_tokens WHERE token_hash = ${sha256Hex(token)}`;
      return row ? row.revoked_at !== null : null;
    },

    async tokenCount(sessionId) {
      const [row] = await sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM refresh_tokens WHERE session_id = ${sessionId}`;
      return row!.n;
    },

    async events(userId, event) {
      return sql<Array<{ event: string; meta: { reason?: string; [k: string]: unknown } }>>`
        SELECT event, meta FROM auth_events WHERE user_id = ${userId} AND event = ${event} ORDER BY id`;
    },

    refresh(token, o = {}) {
      return app.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        cookies: { [REFRESH_COOKIE_NAME]: token },
        headers: {
          ...(o.noSite ? {} : { 'sec-fetch-site': 'same-origin' }),
          'x-matcheck-capabilities': 'sso_v1',
          ...(o.idle !== undefined && o.idle !== null ? { 'x-matcheck-idle-sec': String(o.idle) } : {}),
          ...(o.headers ?? {}),
        },
      });
    },

    trackSubject(subject) {
      subjects.add(subject);
    },

    async oidcLogin(account, o = {}) {
      subjects.add(account.sub);
      const qs = o.returnUrl !== undefined ? `?returnUrl=${encodeURIComponent(o.returnUrl)}` : '';
      const login = await app.inject({ method: 'GET', url: `/api/auth/oidc/login${qs}`, cookies: o.jar ?? {} });
      const authUrl = login.statusCode === 302 ? String(login.headers.location) : null;
      if (!authUrl || !authUrl.startsWith(`${KC_ISSUER}/`)) return { login, callback: null, authUrl, tx: null };
      const txCookie = (login.cookies as Array<{ name: string; value: string }>).find(
        (c) => c.name.startsWith('__Host-mc_oidc_') && c.value !== '',
      );
      const tx = txCookie ? { name: txCookie.name, value: txCookie.value } : null;
      const query = kc.authorize(authUrl, account, o.authorize);
      const callback = await app.inject({
        method: 'GET',
        url: `/api/auth/oidc/callback${query}`,
        cookies: { ...(o.jar ?? {}), ...(tx ? { [tx.name]: tx.value } : {}) },
      });
      return { login, callback, authUrl, tx };
    },

    async lastLoginFailure() {
      const [row] = await sql<{ reason: string | null }[]>`
        SELECT meta->>'reason' AS reason FROM auth_events
        WHERE event = 'sso_login_failed' ORDER BY id DESC LIMIT 1`;
      return row?.reason ?? null;
    },

    async close() {
      await app.close();
      const subs = [...subjects];
      await sql`UPDATE identity_requests SET status = 'pending', linked_user_id = NULL
        WHERE issuer = ${KC_ISSUER} AND (subject = ANY(${subs}::uuid[]) OR linked_user_id = ANY(${users}::uuid[]))`;
      await sql`DELETE FROM identity_requests WHERE issuer = ${KC_ISSUER} AND subject = ANY(${subs}::uuid[])`;
      await sql`DELETE FROM identity_autolink_blocks WHERE issuer = ${KC_ISSUER} AND subject = ANY(${subs}::uuid[])`;
      await sql`DELETE FROM identity_links WHERE issuer = ${KC_ISSUER} AND subject = ANY(${subs}::uuid[])`;
      await sql`DELETE FROM auth_events WHERE user_id = ANY(${users}::uuid[])`;
      await sql`DELETE FROM auth_events WHERE user_id IS NULL AND ts >= ${startedAt}
        AND (event LIKE 'sso%' OR event = 'login_failure')`;
      await sql`DELETE FROM unauthorized_access_log WHERE ts >= ${startedAt}`.catch(() => {});
      await sql`DELETE FROM password_reset_tokens WHERE user_id = ANY(${users}::uuid[])`;
      await sql`DELETE FROM password_reset_requests WHERE user_id = ANY(${users}::uuid[])`;
      await sql`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
      await sql`DELETE FROM sites WHERE id = ANY(${sites}::uuid[])`;
      await sql.end({ timeout: 5 });
    },
  };
  return h;
}

/** Ждать, пока predicate() не станет истинным (или до таймаута — тогда false). */
export async function waitUntil(predicate: () => Promise<boolean> | boolean, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return false;
}
