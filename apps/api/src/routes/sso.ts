/**
 * Единый вход su10: переход на вход, возврат с кодом (callback), выход из su10,
 * а также публичная настройка страницы входа.
 *
 * `/api/auth/oidc/*` — навигации браузера, а не запросы SPA: ответ каждого —
 * 302. Ошибки возвращаются переходом на страницу портала (`/login?sso_error=…`
 * с кодом из белого списка SSO_ERROR_CODES), а не JSON. Пути фиксированы
 * контуром: плитка витрины ведёт на /api/auth/oidc/login, redirect в Keycloak —
 * /api/auth/oidc/callback. На hub nginx проксирует их в API отдельным
 * `location /api/auth/oidc/` (docs/SSO.md) с `access_log off`: в строке запроса
 * code и state.
 *
 * Сырые code, state, токены и тексты ошибок Keycloak не пишутся никуда; в
 * auth_events — короткая причина.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import * as oidc from 'openid-client';
import { AuthConfigResponseSchema, type SsoErrorCode } from '@matcheck/contracts';
import { asZod } from '../lib/fastify.js';
import { clientIpOf } from '../lib/client-ip.js';
import { signAccessToken } from '../domain/auth/jwt.js';
import {
  ACCESS_COOKIE_NAME,
  REFRESH_COOKIE_NAME,
  accessCookieOptions,
  refreshCookieOptions,
  revokeBySessionId,
} from '../domain/auth/refresh.js';
import { sha256Hex } from '../domain/auth/crypto.js';
import { effectiveMode, oidcEnabled } from '../domain/sso/config.js';
import {
  clearCookie,
  readTxCookie,
  setRefusalIdToken,
  setTxCookie,
  takeRefusalIdToken,
} from '../domain/sso/cookies.js';
import { recordSsoEvent, resolveLogin, rows } from '../domain/sso/identity.js';
import {
  emailFromClaims,
  fullNameFromClaims,
  hasPortalAccess,
  nonEmptyText,
  OidcTokenError,
  OidcUnavailableError,
} from '../domain/sso/oidc-client.js';
import { createSsoSession, takeLogoutHint } from '../domain/sso/oidc-session.js';
import { safeReturnUrl } from '../domain/sso/return-url.js';
import { CAPABILITIES_HEADER } from '../domain/groups/claim-scope.js';
import { SSO_CLIENT_CAPABILITY } from '@matcheck/contracts';
import { sql } from 'drizzle-orm';

export const OIDC_LOGIN_PATH = '/api/auth/oidc/login';
export const OIDC_CALLBACK_PATH = '/api/auth/oidc/callback';
export const OIDC_END_SESSION_PATH = '/api/auth/oidc/end-session';

/** Значение state в query ограничено: настоящий — 43 символа base64url. */
const STATE_MAX_LENGTH = 512;
const RATE_LIMIT_PER_MINUTE = 30;

function loginError(code: SsoErrorCode): string {
  return `/login?sso_error=${code}`;
}

function capabilitiesOf(req: FastifyRequest): string | undefined {
  const raw = req.headers[CAPABILITIES_HEADER];
  return Array.isArray(raw) ? raw.join(',') : raw;
}

/**
 * Не больше 30 переходов в минуту с одного адреса. Превышение — редирект на
 * страницу входа (это навигация, JSON остался бы в окне браузера). Redis
 * недоступен — пропускаем: вход важнее лимита.
 */
async function rateLimited(app: FastifyInstance, req: FastifyRequest): Promise<boolean> {
  try {
    const key = `sso:rl:${sha256Hex(clientIpOf(req))}:${Math.floor(Date.now() / 60_000)}`;
    const n = await app.redis.incr(key);
    if (n === 1) await app.redis.expire(key, 70);
    return n > RATE_LIMIT_PER_MINUTE;
  } catch {
    return false;
  }
}

/** Ошибка Keycloak, за которой стоит недоступность сервиса, а не отказ по существу. */
function isOutage(err: unknown): boolean {
  if (err instanceof oidc.ResponseBodyError) return err.status >= 500;
  if (err instanceof oidc.ClientError) {
    // openid-client разбирает тело ошибки только у 4xx: таймаут и любой 5xx
    // (JSON Keycloak или HTML прокси) приходят ClientError с кодом — это тоже
    // недоступность, а не отказ по существу.
    if (err.code === 'OAUTH_TIMEOUT' || err.code === 'OAUTH_ABORT') return true;
    const cause = (err as { cause?: unknown }).cause;
    return err.code === 'OAUTH_RESPONSE_IS_NOT_CONFORM' && cause instanceof Response && cause.status >= 500;
  }
  return true;
}

export async function ssoRoutes(rawApp: FastifyInstance): Promise<void> {
  const app = asZod(rawApp);

  const disabledTarget = (): string => {
    const cfg = app.sso.config();
    return loginError(cfg.status === 'misconfigured' ? 'config' : 'oidc_disabled');
  };

  const failed = async (
    req: FastifyRequest,
    reply: FastifyReply,
    reason: string,
    code: SsoErrorCode,
    userId?: string | null,
  ) => {
    await recordSsoEvent(app.db, {
      event: 'sso_login_failed',
      userId: userId ?? null,
      meta: { reason },
      ip: clientIpOf(req),
      userAgent: req.headers['user-agent'] ?? null,
    });
    return reply.redirect(loginError(code));
  };

  // GET /api/auth/oidc/login?returnUrl=
  rawApp.get(OIDC_LOGIN_PATH, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    if (await rateLimited(rawApp, req)) return reply.redirect(loginError('rate_limited'));
    const cfg = app.sso.config();
    const client = app.sso.client();
    if (!oidcEnabled(cfg) || !client) return reply.redirect(disabledTarget());

    let configuration: oidc.Configuration;
    try {
      configuration = await client.ensureReady();
    } catch {
      return failed(req, reply, 'idp_unavailable', 'idp_unavailable');
    }

    const returnUrl = safeReturnUrl((req.query as { returnUrl?: unknown }).returnUrl);
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const codeVerifier = oidc.randomPKCECodeVerifier();
    const codeChallenge = await oidc.calculatePKCECodeChallenge(codeVerifier);
    const target = oidc.buildAuthorizationUrl(configuration, {
      redirect_uri: cfg.oidc.redirectUri,
      scope: cfg.oidc.scopes,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      state,
      nonce,
    });
    setTxCookie(req, reply, { state, nonce, codeVerifier, returnUrl, createdAt: Date.now() });
    return reply.redirect(target.href);
  });

  // GET /api/auth/oidc/callback
  rawApp.get(OIDC_CALLBACK_PATH, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    if (await rateLimited(rawApp, req)) return reply.redirect(loginError('rate_limited'));
    const cfg = app.sso.config();
    const client = app.sso.client();
    if (!oidcEnabled(cfg) || !client) return reply.redirect(disabledTarget());

    const query = req.query as Record<string, unknown>;
    const state =
      typeof query.state === 'string' && query.state.length <= STATE_MAX_LENGTH ? query.state : '';
    const read = readTxCookie(req, state);
    // Транзакция одноразовая: гасится при любом исходе, и только своя.
    if (read.name) clearCookie(reply, read.name);
    // Нет своей транзакции: вход завершила соседняя вкладка или ссылка устарела.
    // Страница входа при живой сессии сама уведёт в портал, автоперехода нет.
    if (!read.ok) return failed(req, reply, read.reason, 'state');
    const tx = read.tx;

    if (typeof query.error === 'string') {
      const denied = query.error === 'access_denied';
      return failed(req, reply, denied ? 'access_denied' : 'idp_error', denied ? 'access_denied' : 'login_failed');
    }

    let configuration: oidc.Configuration;
    try {
      configuration = await client.ensureReady();
    } catch {
      return failed(req, reply, 'idp_unavailable', 'idp_unavailable');
    }

    // Текущий адрес — из настройки, а не из заголовков (за nginx Host и
    // протокол чужие). От запроса — только строка запроса: iss из неё
    // openid-client сверяет по метаданным (RFC 9207).
    const queryAt = req.url.indexOf('?');
    const currentUrl = new URL(cfg.oidc.redirectUri);
    currentUrl.search = queryAt === -1 ? '' : req.url.slice(queryAt);

    let tokens: Awaited<ReturnType<typeof oidc.authorizationCodeGrant>>;
    try {
      tokens = await oidc.authorizationCodeGrant(configuration, currentUrl, {
        pkceCodeVerifier: tx.codeVerifier,
        expectedState: tx.state,
        expectedNonce: tx.nonce,
        idTokenExpected: true,
      });
    } catch (err) {
      return failed(req, reply, 'exchange_failed', isOutage(err) ? 'idp_unavailable' : 'login_failed');
    }

    let access: Record<string, unknown> & { sub: string };
    try {
      access = await client.verifyAccessToken(tokens.access_token);
    } catch (err) {
      if (err instanceof OidcUnavailableError) return failed(req, reply, 'jwks_unavailable', 'idp_unavailable');
      if (err instanceof OidcTokenError) return failed(req, reply, err.reason, 'login_failed');
      throw err;
    }
    const idClaims = (tokens.claims() ?? null) as Record<string, unknown> | null;
    if (!idClaims || idClaims.sub !== access.sub) return failed(req, reply, 'sub_mismatch', 'login_failed');
    const refreshToken = nonEmptyText(tokens.refresh_token);
    const idToken = nonEmptyText(tokens.id_token);
    // Без refresh-токена сессия умерла бы на первой перепроверке — честнее отказать сразу.
    if (!refreshToken || !idToken) return failed(req, reply, 'no_tokens', 'login_failed');

    if (!hasPortalAccess(access, cfg.oidc.clientId)) {
      setRefusalIdToken(reply, idToken);
      await recordSsoEvent(app.db, {
        event: 'sso_login_failed',
        meta: { reason: 'no_access' },
        ip: clientIpOf(req),
        userAgent: req.headers['user-agent'] ?? null,
      });
      return reply.redirect('/no-access');
    }

    const identity = {
      issuer: cfg.oidc.issuer,
      subject: access.sub.toLowerCase(),
      email: emailFromClaims(access) ?? emailFromClaims(idClaims),
      emailVerified: access.email_verified === true || idClaims.email_verified === true,
      fullName: fullNameFromClaims({ ...access, ...idClaims }) || null,
    };
    const ctx = { ip: clientIpOf(req), userAgent: req.headers['user-agent'] ?? null };
    const caps = capabilitiesOf(req);

    const outcome = await app.db.transaction(async (dbTx) => {
      const resolution = await resolveLogin(dbTx, identity, cfg, ctx);
      if (resolution.kind !== 'user') return { resolution, issued: null };
      const issued = await createSsoSession(dbTx, {
        userId: resolution.userId,
        issuer: identity.issuer,
        subject: identity.subject,
        kcSid: nonEmptyText(idClaims.sid) ?? nonEmptyText(access.sid),
        refreshToken,
        idToken,
        ip: ctx.ip,
        userAgent: ctx.userAgent ?? undefined,
        capabilities: caps,
        // Callback — навигация, заголовок возможностей она не несёт; старой
        // сборкой здесь ничего не отмечаем (её видно на продлении).
        legacyWeb: false,
      });
      return { resolution, issued };
    });

    const { resolution, issued } = outcome;
    if (resolution.kind === 'inactive') {
      return failed(req, reply, 'inactive', 'inactive', resolution.userId);
    }
    if (resolution.kind === 'rejected' || resolution.kind === 'request') {
      setRefusalIdToken(reply, idToken);
      if (resolution.kind === 'request' && resolution.created) {
        // событие sso_request_create записано в resolveLogin
      }
      return reply.redirect(resolution.kind === 'rejected' ? '/no-access' : '/access-requested');
    }
    if (!issued) return failed(req, reply, 'session_not_created', 'login_failed');

    // Прежняя сессия этого браузера: отзываем, только если она другого
    // пользователя или парольная. Свою же SSO-сессию из соседней вкладки не
    // трогаем — иначе «пинг-понг» cookie между вкладками. Фиксация сессии
    // невозможна: id новой сессии всегда новый.
    const previous = req.cookies?.[REFRESH_COOKIE_NAME];
    if (previous) {
      const [prev] = await rows<{ session_id: string; user_id: string; auth_method: string }>(
        app.db,
        sql`SELECT s.id AS session_id, s.user_id, s.auth_method FROM refresh_tokens rt
            JOIN sessions s ON s.id = rt.session_id
            WHERE rt.token_hash = ${sha256Hex(previous)} AND s.invalidated_at IS NULL`,
      );
      if (prev && prev.session_id !== issued.sessionId &&
          (prev.user_id !== resolution.userId || prev.auth_method === 'password')) {
        await revokeBySessionId(prev.session_id);
      }
    }

    const ttl = cfg.oidc.recheckSec;
    const accessToken = await signAccessToken(
      { sub: resolution.userId, role: resolution.role, sid: issued.sessionId, aal: 'aal1' },
      ttl,
    );
    reply.setCookie(REFRESH_COOKIE_NAME, issued.token, refreshCookieOptions());
    reply.setCookie(ACCESS_COOKIE_NAME, accessToken, accessCookieOptions(ttl));
    return reply.redirect(tx.returnUrl);
  });

  // GET /api/auth/oidc/end-session — переход на выход из su10 ПОСЛЕ локального
  // выхода. Сессий matcheck не гасит: подделать выход через него нельзя.
  rawApp.get(OIDC_END_SESSION_PATH, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const cfg = app.sso.config();
    const client = app.sso.client();
    if (!cfg.oidc || !client) return reply.redirect('/login');

    // Сначала Keycloak, потом одноразовые подсказки: если discovery не прошёл,
    // подсказка должна остаться для повтора (иначе su10 спросит подтверждение).
    let configuration: oidc.Configuration;
    try {
      configuration = await client.ensureReady();
    } catch {
      return reply.redirect(loginError('logout_incomplete'));
    }

    // Страницы «Нет доступа» и «Заявка»: сессии портала нет, подсказка — в cookie.
    let idToken = takeRefusalIdToken(req, reply);
    if (!idToken) {
      const cookie = req.cookies?.[REFRESH_COOKIE_NAME];
      if (cookie) {
        const hint = await takeLogoutHint(app.db, cookie);
        if (hint.kind === 'alive') return reply.redirect(loginError('logout_incomplete'));
        if (hint.kind === 'hint') idToken = hint.idToken;
      }
    }
    reply.clearCookie(REFRESH_COOKIE_NAME, refreshCookieOptions());
    reply.clearCookie(ACCESS_COOKIE_NAME, accessCookieOptions());
    const target = oidc.buildEndSessionUrl(configuration, {
      post_logout_redirect_uri: cfg.oidc.postLogoutRedirectUri,
      client_id: cfg.oidc.clientId,
      state: 'logged_out',
      ...(idToken ? { id_token_hint: idToken } : {}),
    });
    return reply.redirect(target.href);
  });

  // GET /api/v1/public/auth-config — что показывать на странице входа.
  app.get(
    '/api/v1/public/auth-config',
    { schema: { response: { 200: AuthConfigResponseSchema } } },
    async () => {
      const cfg = app.sso.config();
      const client = app.sso.client();
      const enabled = oidcEnabled(cfg) && client !== null && client.status !== 'failed';
      return {
        mode: effectiveMode(cfg),
        ssoReady: enabled,
        accountUrl: enabled ? cfg.oidc!.accountUrl : null,
      };
    },
  );
}

/** Метка «старая сборка веба» для продления (см. sessions.legacy_web_seen_at). */
export function isLegacyWebRequest(req: FastifyRequest, isMobile: boolean): boolean {
  if (isMobile) return false;
  const caps = capabilitiesOf(req) ?? '';
  return !caps
    .split(',')
    .map((s) => s.trim())
    .includes(SSO_CLIENT_CAPABILITY);
}
