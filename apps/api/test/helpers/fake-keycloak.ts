/**
 * Keycloak su10 в памяти для тестов единого входа — без сети.
 *
 * Подставляется как `fetchImpl` в createSsoService / createOidcClient /
 * createKcAdminClient. Подпись токенов настоящая (RS256 из jose.generateKeyPair),
 * поэтому проверки iss, aud, azp, срока и подписи в коде идут по-настоящему, а
 * не по заглушке.
 *
 * Что умеет:
 *  - discovery (issuer, authorization/token/end_session endpoint, jwks_uri,
 *    S256, RFC 9207 `iss` в ответе авторизации);
 *  - JWKS с одним ключом `k1`;
 *  - token endpoint: authorization_code (с проверкой PKCE и redirect_uri),
 *    refresh_token, client_credentials. Управляемые сбои по каждому grant:
 *    invalid_grant, invalid_client, 5xx (JSON и HTML), таймаут, обрыв сети,
 *    «задержать до команды» (hold);
 *  - Admin API: `/groups?search=…&exact=true`, `/groups/:id/members?first&max`
 *    страницами; 401 по истёкшему токену, 403, «группы нет», таймаут.
 *
 * ЧЕГО НЕ ВИДИТ: настоящий состав claims Keycloak su10, сроки его сессий,
 * поведение за nginx. Это проверяется preflight и смоуком на стенде.
 */
import { createHash, randomUUID } from 'node:crypto';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';
import type { KcAdminSettings, OidcSettings } from '../../src/domain/sso/config.js';

export const KC_ISSUER = 'https://auth.su10.test/realms/su10';
export const KC_ADMIN_BASE = 'https://auth.su10.test/admin/realms/su10';
export const KC_CLIENT_ID = 'matcheck';
export const KC_CLIENT_SECRET = 'test-client-secret-0123456789abcdef';
export const KC_ADMIN_CLIENT_ID = 'matcheck-access-sync';
export const KC_ADMIN_CLIENT_SECRET = 'test-admin-secret-0123456789abcdef';
export const KC_GROUP = 'matcheck-access';
export const KC_GROUP_ID = '99999999-9999-4999-8999-999999999999';
export const PORTAL_URL = 'https://mat.su10.test';
export const REDIRECT_URI = `${PORTAL_URL}/api/auth/oidc/callback`;
export const POST_LOGOUT_URI = `${PORTAL_URL}/login`;

/** Учётка su10 в фейке. `roles` — роли клиента matcheck в access token (по умолчанию ['access']). */
export type KcAccount = {
  sub: string;
  email?: string | null;
  emailVerified?: boolean;
  firstName?: string;
  lastName?: string;
  username?: string;
  enabled?: boolean;
  roles?: string[];
  sid?: string;
};

/** Сбой ответа: что отдаёт endpoint вместо нормального ответа. */
export type Fault =
  | 'ok'
  | 'invalid_grant'
  | 'invalid_client'
  | '5xx'
  | '5xx_html'
  | 'timeout'
  | 'network'
  | 'hold';

/** Переопределения claims access token (для проверок отказа). */
export type AccessOverrides = {
  aud?: string | string[];
  azp?: string;
  iss?: string;
  sub?: string;
  exp?: number;
  roles?: string[] | null;
  key?: 'own' | 'foreign';
  extra?: Record<string, unknown>;
  omitSub?: boolean;
};

type CodeGrant = {
  account: KcAccount;
  nonce: string;
  challenge: string;
  redirectUri: string;
  overrides: AccessOverrides;
  idOverrides: Record<string, unknown>;
  omitRefreshToken: boolean;
};

type HeldCall = { release: () => void; promise: Promise<void> };
type SigningKey = Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];

export type FakeKeycloak = {
  readonly issuer: string;
  /** Подставляемый fetch (customFetch openid-client, JWKS jose, Admin API). */
  fetch: typeof fetch;
  faults: {
    discovery: Fault | 'foreign_issuer';
    jwks: 'ok' | 'down';
    authorization_code: Fault;
    refresh_token: Fault;
    client_credentials: Fault;
    groups: 'ok' | 'missing' | 'partial_only' | '403' | 'timeout';
    members: 'ok' | '403' | '500' | 'timeout';
    /** reject_all — Admin API отвечает 401 на любой токен (у сервис-аккаунта отняли права). */
    adminAuth: 'ok' | 'reject_all';
  };
  /** Что вернёт refresh grant вместо обычного ответа. */
  refreshResponse: {
    roles?: string[];
    sub?: string;
    omitRefreshToken?: boolean;
    omitIdToken?: boolean;
  };
  /** Участники группы (сырые объекты Admin API: можно положить не-UUID id и т. п.). */
  members: Array<Record<string, unknown>>;
  calls: {
    discovery: number;
    jwks: number;
    authorizationCode: number;
    refresh: number;
    clientCredentials: number;
    groups: number;
    members: number[];
    adminUnauthorized: number;
    /** Был ли у каждого обращения signal (таймаут на стороне клиента). */
    withoutSignal: string[];
  };
  /** Отдать на следующие запросы Admin API 401: токен «истёк» раньше срока. */
  expireAdminTokens(): void;
  /** Ответ на следующий refresh grant задерживается до release() (гонки лиза). */
  holdNextRefresh(): HeldCall & { reached: Promise<void> };
  /** Страница su10: по адресу авторизации выдаёт строку запроса callback (`?code&state&iss`). */
  authorize(
    authorizationUrl: string,
    account: KcAccount,
    opts?: {
      overrides?: AccessOverrides;
      idOverrides?: Record<string, unknown>;
      omitRefreshToken?: boolean;
      /** Вместо кода — ошибка авторизации (`error=…`). */
      error?: string;
      /** Не передавать iss (RFC 9207). */
      omitIss?: boolean;
    },
  ): string;
  /** Refresh-токен Keycloak, который фейк примет в refresh grant. */
  issueRefreshToken(account: KcAccount): string;
  /** Отозвать refresh-токен: следующий refresh grant получит invalid_grant. */
  revokeRefreshToken(token: string): void;
  accessToken(account: KcAccount, overrides?: AccessOverrides): Promise<string>;
  idToken(account: KcAccount, extra?: Record<string, unknown>): Promise<string>;
  reset(): void;
};

export function memberOf(a: KcAccount): Record<string, unknown> {
  return {
    id: a.sub,
    username: a.username ?? a.email ?? a.sub,
    email: a.email ?? undefined,
    emailVerified: a.emailVerified ?? false,
    firstName: a.firstName,
    lastName: a.lastName,
    enabled: a.enabled ?? true,
  };
}

export function oidcSettings(overrides: Partial<OidcSettings> = {}): OidcSettings {
  return {
    issuer: KC_ISSUER,
    clientId: KC_CLIENT_ID,
    clientSecret: KC_CLIENT_SECRET,
    redirectUri: REDIRECT_URI,
    postLogoutRedirectUri: POST_LOGOUT_URI,
    scopes: 'openid email profile',
    recheckSec: 300,
    activityWindowSec: 1800,
    maxOfflineSec: 3600,
    accountUrl: `${KC_ISSUER}/account`,
    portalUrl: PORTAL_URL,
    ...overrides,
  };
}

export function kcAdminSettings(overrides: Partial<KcAdminSettings> = {}): KcAdminSettings {
  return {
    apiBase: KC_ADMIN_BASE,
    clientId: KC_ADMIN_CLIENT_ID,
    clientSecret: KC_ADMIN_CLIENT_SECRET,
    group: KC_GROUP,
    intervalSec: 300,
    ...overrides,
  };
}

/** Переменные окружения для parseSsoConfig({ env }) — согласованные с фейком. */
export function ssoEnv(mode: 'password' | 'mixed' | 'keycloak'): Record<string, string> {
  return {
    AUTH_MODE: mode,
    AUTH_PASSWORD_ROLES: 'inspector_kpp',
    SSO_AUTOLINK_DOMAINS: 'su10.ru,su-10.ru,mstroy.pro,zakupka.pro',
    PUBLIC_BASE_URL: PORTAL_URL,
    OIDC_ISSUER: KC_ISSUER,
    OIDC_CLIENT_ID: KC_CLIENT_ID,
    OIDC_CLIENT_SECRET: KC_CLIENT_SECRET,
    OIDC_REDIRECT_URI: REDIRECT_URI,
    OIDC_POST_LOGOUT_REDIRECT_URI: POST_LOGOUT_URI,
    OIDC_RECHECK_SEC: '300',
    OIDC_ACTIVITY_WINDOW_SEC: '1800',
    OIDC_MAX_OFFLINE_SEC: '3600',
    KC_ADMIN_API: KC_ADMIN_BASE,
    KC_ADMIN_CLIENT_ID: KC_ADMIN_CLIENT_ID,
    KC_ADMIN_CLIENT_SECRET: KC_ADMIN_CLIENT_SECRET,
    KC_ACCESS_GROUP: KC_GROUP,
    // Ненулевой ключ: с нулевым parseSsoConfig честно отвечает misconfigured.
    APP_FIELD_ENCRYPTION_KEYS: '{"v1":"bWF0Y2hlY2stc3NvLXRlc3Qta2V5LTAxMjM0NTY3ODk="}',
    APP_FIELD_ENCRYPTION_ACTIVE_KEY_VERSION: 'v1',
  };
}

/** Тот же ключ, что в ssoEnv: ставится в process.env в vi.hoisted интеграционных наборов. */
export const TEST_FIELD_KEYS = '{"v1":"bWF0Y2hlY2stc3NvLXRlc3Qta2V5LTAxMjM0NTY3ODk="}';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function timeoutError(): DOMException {
  return new DOMException('The operation was aborted due to timeout', 'TimeoutError');
}

function basicCredentials(headers: Headers): { id: string; secret: string } | null {
  const h = headers.get('authorization') ?? '';
  if (!/^Basic /i.test(h)) return null;
  const decoded = Buffer.from(h.slice(6), 'base64').toString('utf8');
  const at = decoded.indexOf(':');
  if (at < 0) return null;
  // oauth4webapi кодирует id и секрет как application/x-www-form-urlencoded.
  const dec = (s: string) => decodeURIComponent(s.replace(/\+/g, ' '));
  return { id: dec(decoded.slice(0, at)), secret: dec(decoded.slice(at + 1)) };
}

export async function createFakeKeycloak(): Promise<FakeKeycloak> {
  const issuer = KC_ISSUER;
  const realmPath = new URL(issuer).pathname;
  const adminPath = new URL(KC_ADMIN_BASE).pathname;
  const host = new URL(issuer).host;

  const own = await generateKeyPair('RS256', { extractable: true });
  const foreign = await generateKeyPair('RS256', { extractable: true });
  const jwk: JWK = { ...(await exportJWK(own.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };

  const codes = new Map<string, CodeGrant>();
  const refreshTokens = new Map<string, KcAccount>();
  const adminTokens = new Set<string>();
  let held: Array<{ resolveReached: () => void; promise: Promise<void> }> = [];

  const nowSec = () => Math.floor(Date.now() / 1000);

  const sign = (claims: Record<string, unknown>, key: SigningKey) =>
    new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'k1', typ: 'JWT' }).sign(key);

  const fake: FakeKeycloak = {
    issuer,
    fetch: undefined as unknown as typeof fetch,
    faults: {
      discovery: 'ok',
      jwks: 'ok',
      authorization_code: 'ok',
      refresh_token: 'ok',
      client_credentials: 'ok',
      groups: 'ok',
      members: 'ok',
      adminAuth: 'ok',
    },
    refreshResponse: {},
    members: [],
    calls: {
      discovery: 0,
      jwks: 0,
      authorizationCode: 0,
      refresh: 0,
      clientCredentials: 0,
      groups: 0,
      members: [],
      adminUnauthorized: 0,
      withoutSignal: [],
    },

    expireAdminTokens() {
      adminTokens.clear();
    },

    holdNextRefresh() {
      let release!: () => void;
      let resolveReached!: () => void;
      const promise = new Promise<void>((r) => {
        release = r;
      });
      const reached = new Promise<void>((r) => {
        resolveReached = r;
      });
      held.push({ resolveReached, promise });
      return { release, promise, reached };
    },

    authorize(authorizationUrl, account, opts = {}) {
      const url = new URL(authorizationUrl);
      const p = url.searchParams;
      if (url.origin + url.pathname !== `${issuer}/protocol/openid-connect/auth`) {
        throw new Error(`не адрес авторизации фейка: ${url.origin}${url.pathname}`);
      }
      if (p.get('client_id') !== KC_CLIENT_ID) throw new Error('чужой client_id');
      if (p.get('response_type') !== 'code') throw new Error('response_type не code');
      if (p.get('code_challenge_method') !== 'S256') throw new Error('PKCE не S256');
      const state = p.get('state') ?? '';
      const out = new URLSearchParams();
      if (opts.error) {
        out.set('error', opts.error);
        out.set('state', state);
      } else {
        const code = `code-${randomUUID()}`;
        codes.set(code, {
          account,
          nonce: p.get('nonce') ?? '',
          challenge: p.get('code_challenge') ?? '',
          redirectUri: p.get('redirect_uri') ?? '',
          overrides: opts.overrides ?? {},
          idOverrides: opts.idOverrides ?? {},
          omitRefreshToken: opts.omitRefreshToken ?? false,
        });
        out.set('state', state);
        out.set('session_state', randomUUID());
        out.set('code', code);
      }
      if (!opts.omitIss) out.set('iss', issuer);
      return `?${out.toString()}`;
    },

    issueRefreshToken(account) {
      const rt = `kc-rt-${randomUUID()}`;
      refreshTokens.set(rt, account);
      return rt;
    },

    revokeRefreshToken(token) {
      refreshTokens.delete(token);
    },

    async accessToken(account, o = {}) {
      const claims: Record<string, unknown> = {
        iss: o.iss ?? issuer,
        aud: o.aud ?? [KC_CLIENT_ID, 'account'],
        azp: o.azp ?? KC_CLIENT_ID,
        typ: 'Bearer',
        exp: o.exp ?? nowSec() + 300,
        iat: nowSec(),
        sid: account.sid ?? 'kc-sid-1',
        preferred_username: account.username ?? account.email ?? undefined,
        email: account.email ?? undefined,
        email_verified: account.emailVerified ?? false,
        given_name: account.firstName,
        family_name: account.lastName,
        resource_access:
          o.roles === null
            ? { account: { roles: ['view-profile'] } }
            : {
                [KC_CLIENT_ID]: { roles: o.roles ?? account.roles ?? ['access'] },
                account: { roles: ['view-profile'] },
              },
        ...(o.extra ?? {}),
      };
      if (!o.omitSub) claims.sub = o.sub ?? account.sub;
      return sign(claims, o.key === 'foreign' ? foreign.privateKey : own.privateKey);
    },

    async idToken(account, extra = {}) {
      return sign(
        {
          iss: issuer,
          sub: account.sub,
          aud: KC_CLIENT_ID,
          azp: KC_CLIENT_ID,
          exp: nowSec() + 300,
          iat: nowSec(),
          sid: account.sid ?? 'kc-sid-1',
          email: account.email ?? undefined,
          email_verified: account.emailVerified ?? false,
          given_name: account.firstName,
          family_name: account.lastName,
          ...extra,
        },
        own.privateKey,
      );
    },

    reset() {
      fake.faults.discovery = 'ok';
      fake.faults.jwks = 'ok';
      fake.faults.authorization_code = 'ok';
      fake.faults.refresh_token = 'ok';
      fake.faults.client_credentials = 'ok';
      fake.faults.groups = 'ok';
      fake.faults.members = 'ok';
      fake.faults.adminAuth = 'ok';
      fake.refreshResponse = {};
      fake.members = [];
      fake.calls = {
        discovery: 0,
        jwks: 0,
        authorizationCode: 0,
        refresh: 0,
        clientCredentials: 0,
        groups: 0,
        members: [],
        adminUnauthorized: 0,
        withoutSignal: [],
      };
      held = [];
    },
  };

  async function failWith(fault: Fault): Promise<Response> {
    switch (fault) {
      case 'invalid_grant':
        return json({ error: 'invalid_grant', error_description: 'Token is not active' }, 400);
      case 'invalid_client':
        return json({ error: 'invalid_client', error_description: 'Invalid client credentials' }, 401);
      case '5xx':
        return json({ error: 'server_error' }, 503);
      case '5xx_html':
        return new Response('<html>502 Bad Gateway</html>', {
          status: 502,
          headers: { 'content-type': 'text/html' },
        });
      case 'timeout':
        throw timeoutError();
      case 'network':
        throw new TypeError('fetch failed');
      default:
        throw new Error(`неожиданный сбой ${fault}`);
    }
  }

  async function tokenEndpoint(body: URLSearchParams, headers: Headers): Promise<Response> {
    const grant = body.get('grant_type');
    const creds = basicCredentials(headers);
    if (grant === 'client_credentials') {
      fake.calls.clientCredentials += 1;
      if (fake.faults.client_credentials !== 'ok') return failWith(fake.faults.client_credentials);
      if (!creds || creds.id !== KC_ADMIN_CLIENT_ID || creds.secret !== KC_ADMIN_CLIENT_SECRET) {
        return json({ error: 'invalid_client' }, 401);
      }
      const token = `admin-${randomUUID()}`;
      adminTokens.add(token);
      return json({ access_token: token, token_type: 'Bearer', expires_in: 300 });
    }
    if (!creds || creds.id !== KC_CLIENT_ID || creds.secret !== KC_CLIENT_SECRET) {
      return json({ error: 'invalid_client' }, 401);
    }
    if (grant === 'authorization_code') {
      fake.calls.authorizationCode += 1;
      if (fake.faults.authorization_code !== 'ok') return failWith(fake.faults.authorization_code);
      const code = body.get('code') ?? '';
      const c = codes.get(code);
      codes.delete(code); // код одноразовый
      if (!c) return json({ error: 'invalid_grant', error_description: 'Code not valid' }, 400);
      const challenge = createHash('sha256')
        .update(body.get('code_verifier') ?? '')
        .digest('base64url');
      if (challenge !== c.challenge) {
        return json({ error: 'invalid_grant', error_description: 'PKCE verification failed' }, 400);
      }
      if (body.get('redirect_uri') !== c.redirectUri) {
        return json({ error: 'invalid_grant', error_description: 'Incorrect redirect_uri' }, 400);
      }
      const rt = fake.issueRefreshToken(c.account);
      return json({
        access_token: await fake.accessToken(c.account, c.overrides),
        id_token: await fake.idToken(c.account, { nonce: c.nonce, ...c.idOverrides }),
        ...(c.omitRefreshToken ? {} : { refresh_token: rt }),
        token_type: 'Bearer',
        expires_in: 300,
        refresh_expires_in: 1800,
        scope: 'openid email profile',
      });
    }
    if (grant === 'refresh_token') {
      fake.calls.refresh += 1;
      const h = held.shift();
      if (h) {
        h.resolveReached();
        await h.promise;
      }
      if (fake.faults.refresh_token !== 'ok') return failWith(fake.faults.refresh_token);
      const presented = body.get('refresh_token') ?? '';
      const account = refreshTokens.get(presented);
      if (!account) return json({ error: 'invalid_grant', error_description: 'Token is not active' }, 400);
      const r = fake.refreshResponse;
      const next = fake.issueRefreshToken(account);
      return json({
        access_token: await fake.accessToken(account, {
          ...(r.roles ? { roles: r.roles } : {}),
          ...(r.sub ? { sub: r.sub } : {}),
        }),
        ...(r.omitIdToken ? {} : { id_token: await fake.idToken(account) }),
        ...(r.omitRefreshToken ? {} : { refresh_token: next }),
        token_type: 'Bearer',
        expires_in: 300,
      });
    }
    return json({ error: 'unsupported_grant_type' }, 400);
  }

  async function adminApi(url: URL, headers: Headers): Promise<Response> {
    const auth = headers.get('authorization') ?? '';
    const token = auth.replace(/^Bearer /, '');
    if (!adminTokens.has(token) || fake.faults.adminAuth === 'reject_all') {
      fake.calls.adminUnauthorized += 1;
      return json({ error: 'HTTP 401 Unauthorized' }, 401);
    }
    const p = url.pathname.slice(adminPath.length);
    if (p === '/groups') {
      fake.calls.groups += 1;
      if (url.searchParams.get('exact') !== 'true') return json({ error: 'exact required' }, 400);
      switch (fake.faults.groups) {
        case '403':
          return json({ error: 'HTTP 403 Forbidden' }, 403);
        case 'timeout':
          throw timeoutError();
        case 'missing':
          return json([]);
        case 'partial_only':
          // Keycloak ищет и по частичному совпадению: такая группа — не наша.
          return json([{ id: randomUUID(), name: `${KC_GROUP}-old`, subGroups: [] }]);
        default:
          return json([
            { id: randomUUID(), name: `${KC_GROUP}-archive`, subGroups: [] },
            { id: KC_GROUP_ID, name: KC_GROUP, path: `/${KC_GROUP}`, subGroups: [] },
          ]);
      }
    }
    if (p === `/groups/${KC_GROUP_ID}/members`) {
      const first = Number(url.searchParams.get('first') ?? 0);
      const max = Number(url.searchParams.get('max') ?? 100);
      fake.calls.members.push(first);
      if (fake.faults.members === '403') return json({ error: 'HTTP 403 Forbidden' }, 403);
      if (fake.faults.members === '500') return json({ error: 'unknown_error' }, 500);
      if (fake.faults.members === 'timeout') throw timeoutError();
      return json(fake.members.slice(first, first + max));
    }
    return json({ error: 'Could not find resource' }, 404);
  }

  fake.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url);
    if (url.host !== host) throw new TypeError(`fetch failed: неизвестный хост ${url.host}`);
    const headers = new Headers(init?.headers as ConstructorParameters<typeof Headers>[0]);
    if (!init?.signal) fake.calls.withoutSignal.push(url.pathname);
    const method = (init?.method ?? 'GET').toUpperCase();

    if (url.pathname === `${realmPath}/.well-known/openid-configuration`) {
      fake.calls.discovery += 1;
      const d = fake.faults.discovery;
      if (d !== 'ok' && d !== 'foreign_issuer') return failWith(d);
      const iss = d === 'foreign_issuer' ? 'https://auth.su10.test/realms/other' : issuer;
      return json({
        issuer: iss,
        authorization_endpoint: `${issuer}/protocol/openid-connect/auth`,
        token_endpoint: `${issuer}/protocol/openid-connect/token`,
        end_session_endpoint: `${issuer}/protocol/openid-connect/logout`,
        jwks_uri: `${issuer}/protocol/openid-connect/certs`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['plain', 'S256'],
        token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
        authorization_response_iss_parameter_supported: true,
      });
    }
    if (url.pathname === `${realmPath}/protocol/openid-connect/certs`) {
      fake.calls.jwks += 1;
      if (fake.faults.jwks === 'down') throw new TypeError('fetch failed');
      return json({ keys: [jwk] });
    }
    if (url.pathname === `${realmPath}/protocol/openid-connect/token` && method === 'POST') {
      const raw = init?.body;
      const body = raw instanceof URLSearchParams ? raw : new URLSearchParams(String(raw ?? ''));
      return tokenEndpoint(body, headers);
    }
    if (url.pathname.startsWith(`${adminPath}/`)) return adminApi(url, headers);
    return json({ error: 'not_found' }, 404);
  }) as typeof fetch;

  return fake;
}
