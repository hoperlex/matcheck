/**
 * Клиент Keycloak: discovery с повтором и проверка access token.
 *
 * Перенесено из EstiMat (server/src/lib/auth/oidc/client.ts) с одним отличием:
 * чужой issuer в ответе discovery НЕ останавливает процесс. В matcheck тот же
 * API обслуживает планшеты, и остановка из-за настройки единого входа выключила
 * бы КПП. Вместо этого вход su10 закрывается (`failed` → `sso: misconfigured`).
 *
 * СОСТОЯНИЯ.
 *   idle        — discovery ещё не пытались;
 *   ready       — настройки получены, можно входить и проверять токены;
 *   unavailable — Keycloak не ответил; повтор по расписанию и разовая попытка
 *                 при обращении к входу (`ensureReady`), всегда одна за раз;
 *   failed      — issuer в ответе не совпал с OIDC_ISSUER: вход закрыт.
 */
import * as oidc from 'openid-client';
import { createRemoteJWKSet, customFetch as joseCustomFetch, errors as joseErrors, jwtVerify, type JWTPayload } from 'jose';
import type { OidcSettings } from './config.js';

export type OidcStatus = 'idle' | 'ready' | 'unavailable' | 'failed';

export class OidcUnavailableError extends Error {
  constructor(message = 'Keycloak недоступен') {
    super(message);
    this.name = 'OidcUnavailableError';
  }
}

export type OidcTokenFailure = 'token_invalid' | 'azp_mismatch' | 'sub_not_uuid';

/** Токен получен от Keycloak, но не годится: подпись, issuer, aud, azp, срок или sub. */
export class OidcTokenError extends Error {
  constructor(
    readonly reason: OidcTokenFailure,
    options?: ErrorOptions,
  ) {
    super(`access token отклонён: ${reason}`, options);
    this.name = 'OidcTokenError';
  }
}

/** Проверенный access token. Бизнес-роли из него не берём: только sub, почта и роль access. */
export type VerifiedAccessToken = JWTPayload & { sub: string };

export interface OidcLogger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface OidcClient {
  readonly status: OidcStatus;
  /** Первая попытка discovery (фоном при старте). Ничего не бросает. */
  start(): Promise<OidcStatus>;
  /** Готовая конфигурация; если Keycloak ещё не готов — одна попытка сейчас. */
  ensureReady(): Promise<oidc.Configuration>;
  /** Готовая конфигурация без сети; не готов — OidcUnavailableError. */
  configuration(): oidc.Configuration;
  verifyAccessToken(token: string): Promise<VerifiedAccessToken>;
  close(): void;
}

export interface OidcClientDeps {
  settings: () => OidcSettings;
  log: OidcLogger;
  /** Подмена fetch (тесты): уходит и в openid-client, и в загрузку JWKS. */
  fetchImpl?: typeof fetch;
  schedule?: (fn: () => void, delayMs: number) => () => void;
}

/** Срок одного обращения к Keycloak (discovery, token endpoint). */
export const OIDC_HTTP_TIMEOUT_SECONDS = 4;
const JWKS_TIMEOUT_MS = 4_000;
export const OIDC_RETRY_DELAYS_MS: readonly number[] = [5_000, 15_000, 30_000, 60_000];
const CLOCK_TOLERANCE_SECONDS = 10;
const ISSUER_MISMATCH_CODE = 'OAUTH_JSON_ATTRIBUTE_COMPARISON_FAILED';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** Отказы проверки токена, за которыми стоит сам токен, а не недоступность ключей. */
const TOKEN_REJECTED_CODES = new Set<string>([
  joseErrors.JWTExpired.code,
  joseErrors.JWTClaimValidationFailed.code,
  joseErrors.JWTInvalid.code,
  joseErrors.JWSInvalid.code,
  joseErrors.JWSSignatureVerificationFailed.code,
  joseErrors.JOSEAlgNotAllowed.code,
  joseErrors.JOSENotSupported.code,
  joseErrors.JWKInvalid.code,
  joseErrors.JWKSNoMatchingKey.code,
  joseErrors.JWKSMultipleMatchingKeys.code,
]);

/** Короткая причина сбоя для журнала: класс и код, без текста ответа Keycloak. */
export function describeOidcFailure(err: unknown): string {
  if (!(err instanceof Error)) return 'unknown';
  const own = (err as { code?: unknown }).code;
  const cause = (err as { cause?: unknown }).cause;
  const causeCode = (cause as { code?: unknown } | undefined)?.code;
  const code = [own, causeCode].find((value): value is string => typeof value === 'string');
  return code ? `${err.name}:${code}` : err.name;
}

function isIssuerMismatch(err: unknown): boolean {
  if (!(err instanceof oidc.ClientError) || err.code !== ISSUER_MISMATCH_CODE) return false;
  return (err.cause as { attribute?: unknown } | undefined)?.attribute === 'issuer';
}

function defaultSchedule(fn: () => void, delayMs: number): () => void {
  const timer = setTimeout(fn, delayMs);
  timer.unref();
  return () => clearTimeout(timer);
}

type Ready = {
  configuration: oidc.Configuration;
  issuer: string;
  jwks: ReturnType<typeof createRemoteJWKSet>;
};

type Outcome = 'ready' | 'unavailable' | 'mismatch';

export function createOidcClient(deps: OidcClientDeps): OidcClient {
  const schedule = deps.schedule ?? defaultSchedule;
  let status: OidcStatus = 'idle';
  let ready: Ready | null = null;
  let inflight: Promise<Outcome> | null = null;
  let cancelRetry: (() => void) | null = null;
  let failures = 0;
  let closed = false;

  async function discover(): Promise<Outcome> {
    const settings = deps.settings();
    try {
      const issuerUrl = new URL(settings.issuer);
      const options: oidc.DiscoveryRequestOptions = {
        timeout: OIDC_HTTP_TIMEOUT_SECONDS,
        execute: issuerUrl.protocol === 'http:' ? [oidc.allowInsecureRequests] : [],
      };
      if (deps.fetchImpl) options[oidc.customFetch] = deps.fetchImpl as oidc.CustomFetch;
      const configuration = await oidc.discovery(
        issuerUrl,
        settings.clientId,
        undefined,
        oidc.ClientSecretBasic(settings.clientSecret),
        options,
      );
      if (deps.fetchImpl) configuration[oidc.customFetch] = deps.fetchImpl as oidc.CustomFetch;
      configuration.timeout = OIDC_HTTP_TIMEOUT_SECONDS;
      const metadata = configuration.serverMetadata();
      if (!metadata.jwks_uri) {
        deps.log.warn({ reason: 'no_jwks_uri' }, 'OIDC discovery: в ответе нет jwks_uri');
        return 'unavailable';
      }
      ready = {
        configuration,
        issuer: metadata.issuer,
        jwks: createRemoteJWKSet(new URL(metadata.jwks_uri), {
          timeoutDuration: JWKS_TIMEOUT_MS,
          ...(deps.fetchImpl ? { [joseCustomFetch]: deps.fetchImpl } : {}),
        }),
      };
      return 'ready';
    } catch (err) {
      if (isIssuerMismatch(err)) return 'mismatch';
      deps.log.warn(
        { reason: describeOidcFailure(err), attempt: failures + 1 },
        'OIDC discovery не удался',
      );
      return 'unavailable';
    }
  }

  /** Одна попытка за раз: пока идёт запрос, остальные ждут его результата. */
  function attempt(): Promise<Outcome> {
    inflight ??= discover()
      .then((outcome) => {
        if (outcome === 'ready') {
          status = 'ready';
          failures = 0;
          deps.log.info({}, 'OIDC discovery выполнен');
        } else if (outcome === 'mismatch') {
          status = 'failed';
          ready = null;
          deps.log.error(
            { reason: 'issuer_mismatch' },
            'OIDC: issuer в ответе Keycloak не совпал с OIDC_ISSUER — вход su10 закрыт',
          );
        } else {
          status = 'unavailable';
          failures += 1;
          scheduleRetry();
        }
        return outcome;
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  }

  function scheduleRetry(): void {
    if (closed || cancelRetry) return;
    const delay =
      OIDC_RETRY_DELAYS_MS[Math.min(failures - 1, OIDC_RETRY_DELAYS_MS.length - 1)] ?? 60_000;
    cancelRetry = schedule(() => {
      cancelRetry = null;
      if (closed || status !== 'unavailable') return;
      void attempt();
    }, delay);
  }

  function requireReady(): Ready {
    if (status !== 'ready' || !ready) throw new OidcUnavailableError();
    return ready;
  }

  return {
    get status() {
      return status;
    },

    async start() {
      if (status === 'idle') await attempt();
      return status;
    },

    async ensureReady() {
      if (status === 'ready' && ready) return ready.configuration;
      if (status === 'failed') throw new OidcUnavailableError('OIDC: issuer не совпал');
      await attempt();
      return requireReady().configuration;
    },

    configuration() {
      return requireReady().configuration;
    },

    async verifyAccessToken(token) {
      const current = requireReady();
      const clientId = deps.settings().clientId;
      if (typeof token !== 'string' || token === '') throw new OidcTokenError('token_invalid');

      let payload: JWTPayload;
      try {
        ({ payload } = await jwtVerify(token, current.jwks, {
          issuer: current.issuer,
          // aud у Keycloak — массив; jose принимает токен, если наш клиент среди них.
          audience: clientId,
          algorithms: ['RS256'],
          requiredClaims: ['sub', 'exp'],
          clockTolerance: CLOCK_TOLERANCE_SECONDS,
        }));
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code;
        if (typeof code === 'string' && TOKEN_REJECTED_CODES.has(code)) {
          throw new OidcTokenError('token_invalid', { cause: err });
        }
        // Ключи не получены (сеть, таймаут, не 200): токен не виноват.
        throw new OidcUnavailableError('Keycloak недоступен: ключи подписи не получены');
      }

      if (payload.azp !== clientId) throw new OidcTokenError('azp_mismatch');
      // Шаблон контура: sub — UUID учётки. Иной вид — явный отказ, а не тихая привязка.
      if (!isUuid(payload.sub)) throw new OidcTokenError('sub_not_uuid');
      return payload as VerifiedAccessToken;
    },

    close() {
      closed = true;
      cancelRetry?.();
      cancelRetry = null;
    },
  };
}

/** Client-роль доступа к порталу: выдаёт её группа `<портал>-access` в su10. */
export const PORTAL_ACCESS_ROLE = 'access';

/** Есть ли в проверенном access token роль `access` у НАШЕГО клиента. */
export function hasPortalAccess(claims: Record<string, unknown>, clientId: string): boolean {
  const resourceAccess = claims.resource_access;
  if (typeof resourceAccess !== 'object' || resourceAccess === null) return false;
  const entry = (resourceAccess as Record<string, unknown>)[clientId];
  if (typeof entry !== 'object' || entry === null) return false;
  const roles = (entry as { roles?: unknown }).roles;
  return Array.isArray(roles) && roles.includes(PORTAL_ACCESS_ROLE);
}

/** Длина имени в символах: ФИО с запасом, но не поле для произвольного текста. */
export const FULL_NAME_MAX = 200;

/**
 * Текст без управляющих и форматирующих символов (направление письма, нулевой
 * ширины), с одиночными пробелами, обрезанный. Имя из su10 попадает в окно
 * администратора, где по нему решают, кого пускать.
 */
export function cleanText(value: unknown, max = FULL_NAME_MAX): string {
  if (typeof value !== 'string') return '';
  const collapsed = value
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  const points = [...collapsed];
  return points.length > max ? points.slice(0, max).join('').trim() : collapsed;
}

/** Имя для заявки: name, иначе «фамилия имя», иначе логин, иначе почта. */
export function fullNameFromClaims(claims: Record<string, unknown>): string {
  const direct = cleanText(claims.name);
  if (direct) return direct;
  const joined = cleanText(`${cleanText(claims.family_name)} ${cleanText(claims.given_name)}`);
  if (joined) return joined;
  return cleanText(claims.preferred_username) || cleanText(claims.email);
}

/** Почта из токена: нормализованная (`lower(trim)`), иначе null. */
export function emailFromClaims(claims: Record<string, unknown>): string | null {
  const raw = claims.email;
  if (typeof raw !== 'string') return null;
  const email = raw.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254 ? email : null;
}

export function nonEmptyText(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}
