/**
 * Настройки единого входа su10 (Keycloak, OIDC через BFF) — разбор и проверка.
 *
 * ПОЧЕМУ НЕ В env.ts. Env общий для api, worker и mail-worker (lib/env.ts), и
 * падение loadEnv() из-за опечатки в настройке единого входа выключило бы
 * планшеты и разбор документов. Поэтому в env.ts эти переменные — строки без
 * проверок, а здесь — разбор с честным итогом:
 *   status 'off'           — режим password и настроек нет: единый вход выключен;
 *   status 'ok'            — всё задано и согласовано;
 *   status 'misconfigured' — что-то не так: вход su10 закрыт, `/health` это
 *                            показывает, причины (без значений) — в `problems`.
 * Пароль ролей планшета работает при любом итоге.
 *
 * Гейт перед переключением режима — scripts/sso-preflight.ts: он прогоняет те же
 * проверки с `--mode keycloak`, пока на бою ещё прежний режим.
 */
import { UserRoleSchema, type AuthMode, type UserRole } from '@matcheck/contracts';
import { loadEnv, type Env } from '../../lib/env.js';
import { TABLET_ROLES } from '../../lib/roles.js';

export type OidcSettings = {
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  postLogoutRedirectUri: string;
  scopes: string;
  /** Срок access-токена SSO-сессии и наибольший шаг перепроверки в Keycloak. */
  recheckSec: number;
  /** Сколько можно не трогать вкладку, чтобы продление ещё ходило в Keycloak. */
  activityWindowSec: number;
  /** Сколько пускать без ответа Keycloak, считая от последней успешной проверки. */
  maxOfflineSec: number;
  /** Кабинет su10 (смена пароля). */
  accountUrl: string;
  /** Адрес портала без хвостового «/» (PUBLIC_BASE_URL). */
  portalUrl: string;
};

export type KcAdminSettings = {
  /** База Admin API realm: `https://host/admin/realms/<realm>`. */
  apiBase: string;
  clientId: string;
  clientSecret: string;
  group: string;
  intervalSec: number;
};

export type SsoConfig = {
  mode: AuthMode;
  status: 'off' | 'ok' | 'misconfigured';
  /** Причины misconfigured — по-русски, без значений переменных. */
  problems: string[];
  /** Предупреждения, не закрывающие вход (например, сверка группы не настроена). */
  warnings: string[];
  /** Роли с паролем в режиме keycloak: AUTH_PASSWORD_ROLES и всегда роли планшета. */
  passwordRoles: ReadonlySet<UserRole>;
  autolinkDomains: ReadonlySet<string>;
  requestPiiDays: number;
  oidc: OidcSettings | null;
  kcAdmin: KcAdminSettings | null;
};

const DEFAULTS = {
  scopes: 'openid email profile',
  recheckSec: 300,
  activityWindowSec: 1800,
  maxOfflineSec: 3600,
  group: 'matcheck-access',
  syncIntervalSec: 300,
  requestPiiDays: 180,
} as const;

/** Короче нельзя: веб продлевает за 60 с до истечения, а токен короче 120 с не выдаётся. */
const MIN_RECHECK_SEC = 120;

function text(v: string | undefined): string {
  return (v ?? '').trim();
}

function csv(v: string | undefined): string[] {
  return text(v)
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

function intIn(
  raw: string | undefined,
  name: string,
  def: number,
  min: number,
  max: number,
  problems: string[],
): number {
  const t = text(raw);
  if (t === '') return def;
  const n = Number(t);
  if (!Number.isInteger(n) || n < min || n > max) {
    problems.push(`${name}: ожидается целое число от ${min} до ${max}`);
    return def;
  }
  return n;
}

/**
 * Абсолютный адрес без логина/пароля, https (http — только localhost вне
 * production). Возвращает URL или null с записью в problems.
 */
function checkUrl(raw: string, name: string, production: boolean, problems: string[]): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    problems.push(`${name}: не абсолютный адрес`);
    return null;
  }
  if (url.username || url.password) {
    problems.push(`${name}: в адресе не должно быть логина и пароля`);
    return null;
  }
  const localHttp =
    url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
  if (url.protocol !== 'https:' && !(localHttp && !production)) {
    problems.push(`${name}: должен использовать https`);
    return null;
  }
  return url;
}

/** Активный ключ шифрования не должен быть нулевым ключом по умолчанию. */
function activeKeyIsZero(env: Env): boolean {
  try {
    const keys = JSON.parse(env.APP_FIELD_ENCRYPTION_KEYS) as Record<string, string>;
    const active = keys[env.APP_FIELD_ENCRYPTION_ACTIVE_KEY_VERSION];
    if (!active) return true;
    const bytes = Buffer.from(active, 'base64');
    return bytes.length === 0 || bytes.every((b) => b === 0);
  } catch {
    return true;
  }
}

export type LoadSsoOptions = {
  /** Проверить настройки так, будто режим уже такой (preflight до переключения). */
  modeOverride?: AuthMode;
  env?: Env;
};

export function parseSsoConfig(opts: LoadSsoOptions = {}): SsoConfig {
  const env = opts.env ?? loadEnv();
  const production = env.NODE_ENV === 'production';
  const problems: string[] = [];
  const warnings: string[] = [];

  // ── Режим ────────────────────────────────────────────────────────────────
  const rawMode = text(env.AUTH_MODE).toLowerCase();
  let mode: AuthMode = 'password';
  if (opts.modeOverride) {
    mode = opts.modeOverride;
  } else if (rawMode === 'mixed' || rawMode === 'keycloak' || rawMode === 'password') {
    mode = rawMode;
  } else if (rawMode !== '') {
    // Опечатка в режиме: остаёмся на пароле (вход офиса не ломается молча в
    // другую сторону), но честно показываем ошибку настройки.
    problems.push('AUTH_MODE: неизвестный режим (ожидается password, mixed или keycloak)');
  }

  // ── Роли с паролем (планшет) ─────────────────────────────────────────────
  const passwordRoles = new Set<UserRole>();
  const rawRoles = csv(env.AUTH_PASSWORD_ROLES);
  for (const r of rawRoles) {
    const parsed = UserRoleSchema.safeParse(r);
    if (parsed.success) passwordRoles.add(parsed.data);
    else problems.push('AUTH_PASSWORD_ROLES: неизвестная роль');
  }
  if (passwordRoles.has('admin')) {
    problems.push('AUTH_PASSWORD_ROLES: роль admin входит только через единый вход');
    passwordRoles.delete('admin');
  }
  // Роль планшета из набора не выпадает: su10 приложение не умеет, и список без
  // неё погасил бы все планшеты за 15 минут после включения keycloak. Это
  // предупреждение, а не problem: problem закрыл бы вход su10 офису.
  for (const r of TABLET_ROLES) {
    if (passwordRoles.has(r)) continue;
    passwordRoles.add(r);
    if (rawRoles.length > 0) {
      warnings.push(`AUTH_PASSWORD_ROLES: нет роли планшета ${r} — вход по паролю ей оставлен`);
    }
  }

  const autolinkDomains = new Set(csv(env.SSO_AUTOLINK_DOMAINS).map((d) => d.toLowerCase()));
  for (const d of autolinkDomains) {
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)) problems.push('SSO_AUTOLINK_DOMAINS: некорректный домен');
  }
  const requestPiiDays = intIn(
    env.SSO_REQUEST_PII_DAYS,
    'SSO_REQUEST_PII_DAYS',
    DEFAULTS.requestPiiDays,
    7,
    3650,
    problems,
  );

  // ── OIDC ─────────────────────────────────────────────────────────────────
  const anyOidc = [
    env.OIDC_ISSUER,
    env.OIDC_CLIENT_ID,
    env.OIDC_CLIENT_SECRET,
    env.OIDC_REDIRECT_URI,
    env.OIDC_POST_LOGOUT_REDIRECT_URI,
  ].some((v) => text(v) !== '');
  const needOidc = mode !== 'password';

  let oidc: OidcSettings | null = null;
  let issuerUrl: URL | null = null;
  if (needOidc || anyOidc) {
    const before = problems.length;
    const required: Array<[string, string]> = [
      ['OIDC_ISSUER', text(env.OIDC_ISSUER)],
      ['OIDC_CLIENT_ID', text(env.OIDC_CLIENT_ID)],
      ['OIDC_CLIENT_SECRET', text(env.OIDC_CLIENT_SECRET)],
      ['OIDC_REDIRECT_URI', text(env.OIDC_REDIRECT_URI)],
      ['OIDC_POST_LOGOUT_REDIRECT_URI', text(env.OIDC_POST_LOGOUT_REDIRECT_URI)],
    ];
    for (const [name, value] of required) if (value === '') problems.push(`${name}: не задан`);

    const portalRaw = text(env.PUBLIC_BASE_URL).replace(/\/+$/, '');
    if (portalRaw === '') problems.push('PUBLIC_BASE_URL: не задан (нужен для адреса возврата)');

    const issuer = text(env.OIDC_ISSUER);
    if (issuer !== '') {
      if (issuer.endsWith('/')) problems.push('OIDC_ISSUER не должен заканчиваться на «/»');
      issuerUrl = checkUrl(issuer, 'OIDC_ISSUER', production, problems);
      if (issuerUrl && !/^\/(?:auth\/)?realms\/[^/]+$/.test(issuerUrl.pathname)) {
        problems.push('OIDC_ISSUER: ожидается адрес вида …/realms/<realm>');
      }
    }
    const redirect = text(env.OIDC_REDIRECT_URI);
    if (redirect !== '' && portalRaw !== '' && redirect !== `${portalRaw}/api/auth/oidc/callback`) {
      problems.push('OIDC_REDIRECT_URI: должен быть ровно PUBLIC_BASE_URL + /api/auth/oidc/callback');
    }
    if (redirect !== '') checkUrl(redirect, 'OIDC_REDIRECT_URI', production, problems);
    const postLogout = text(env.OIDC_POST_LOGOUT_REDIRECT_URI);
    if (postLogout !== '' && portalRaw !== '' && !postLogout.startsWith(`${portalRaw}/`)) {
      problems.push('OIDC_POST_LOGOUT_REDIRECT_URI: должен начинаться с PUBLIC_BASE_URL');
    }
    const scopes = text(env.OIDC_SCOPES) || DEFAULTS.scopes;
    if (!scopes.split(/\s+/).includes('openid')) problems.push('OIDC_SCOPES: нужен scope openid');

    const recheckSec = intIn(env.OIDC_RECHECK_SEC, 'OIDC_RECHECK_SEC', DEFAULTS.recheckSec, MIN_RECHECK_SEC, 900, problems);
    const activityWindowSec = intIn(
      env.OIDC_ACTIVITY_WINDOW_SEC,
      'OIDC_ACTIVITY_WINDOW_SEC',
      DEFAULTS.activityWindowSec,
      300,
      86_400,
      problems,
    );
    const maxOfflineSec = intIn(
      env.OIDC_MAX_OFFLINE_SEC,
      'OIDC_MAX_OFFLINE_SEC',
      DEFAULTS.maxOfflineSec,
      0,
      86_400,
      problems,
    );
    if (activeKeyIsZero(env)) {
      problems.push('APP_FIELD_ENCRYPTION_KEYS: активный ключ нулевой — токены нельзя хранить');
    }
    if (problems.length === before) {
      oidc = {
        issuer,
        clientId: text(env.OIDC_CLIENT_ID),
        clientSecret: text(env.OIDC_CLIENT_SECRET),
        redirectUri: redirect,
        postLogoutRedirectUri: postLogout,
        scopes,
        recheckSec,
        activityWindowSec,
        maxOfflineSec,
        accountUrl: `${issuer}/account`,
        portalUrl: portalRaw,
      };
    }
  }

  // ── Admin API (сверка группы) ────────────────────────────────────────────
  let kcAdmin: KcAdminSettings | null = null;
  const adminId = text(env.KC_ADMIN_CLIENT_ID);
  const adminSecret = text(env.KC_ADMIN_CLIENT_SECRET);
  if ((adminId === '') !== (adminSecret === '')) {
    problems.push('KC_ADMIN_CLIENT_ID и KC_ADMIN_CLIENT_SECRET задаются вместе');
  } else if (adminId !== '' && oidc && issuerUrl) {
    const realm = /\/realms\/([^/]+)$/.exec(issuerUrl.pathname)?.[1] ?? '';
    const prefix = issuerUrl.pathname.replace(/\/realms\/[^/]+$/, '');
    const derived = `${issuerUrl.origin}${prefix}/admin/realms/${realm}`;
    const apiBase = text(env.KC_ADMIN_API).replace(/\/+$/, '') || derived;
    const apiUrl = checkUrl(apiBase, 'KC_ADMIN_API', production, problems);
    if (apiUrl && apiBase !== derived) {
      // Секрет служебного клиента уходит только туда же, куда и вход: тот же
      // хост и тот же realm, что в issuer.
      problems.push('KC_ADMIN_API: должен быть Admin API того же хоста и realm, что OIDC_ISSUER');
    }
    const group = text(env.KC_ACCESS_GROUP) || DEFAULTS.group;
    const intervalSec = intIn(
      env.KC_ACCESS_SYNC_INTERVAL_SEC,
      'KC_ACCESS_SYNC_INTERVAL_SEC',
      DEFAULTS.syncIntervalSec,
      60,
      3600,
      problems,
    );
    if (apiUrl && apiBase === derived) {
      kcAdmin = { apiBase, clientId: adminId, clientSecret: adminSecret, group, intervalSec };
    }
  } else if (adminId === '' && needOidc) {
    warnings.push('KC_ADMIN_* не заданы: сверка группы выключена, заявки появятся только при входе');
  }

  let status: SsoConfig['status'];
  if (problems.length > 0) status = 'misconfigured';
  else if (mode === 'password' && !oidc) status = 'off';
  else status = 'ok';

  return {
    mode,
    status,
    problems,
    warnings,
    passwordRoles,
    autolinkDomains,
    requestPiiDays,
    oidc,
    kcAdmin,
  };
}

let cached: SsoConfig | null = null;

/** Настройки процесса (кэш). Тесты сбрасывают кэш через resetSsoConfigForTests. */
export function getSsoConfig(): SsoConfig {
  cached ??= parseSsoConfig();
  return cached;
}

export function resetSsoConfigForTests(next?: SsoConfig | null): void {
  cached = next ?? null;
}

/**
 * Действующий режим. При ошибке настройки портал ведёт себя как `password`:
 * su10 закрыт, пароль работает у всех. Иначе ошибка в env заперла бы офис с
 * обеих сторон (su10 не настроен, пароль отключён). Ошибку видно в /health
 * (`sso: misconfigured`) и в preflight; переключение режима гейтится preflight.
 */
export function effectiveMode(cfg: SsoConfig = getSsoConfig()): AuthMode {
  return cfg.status === 'ok' ? cfg.mode : 'password';
}

/** Вход su10 включён режимом и настройки в порядке. */
export function oidcEnabled(cfg: SsoConfig = getSsoConfig()): cfg is SsoConfig & { oidc: OidcSettings } {
  return effectiveMode(cfg) !== 'password' && cfg.oidc !== null;
}

/** Роль сохраняет вход по паролю в текущем режиме. */
export function passwordAllowedForRole(role: UserRole, cfg: SsoConfig = getSsoConfig()): boolean {
  return effectiveMode(cfg) !== 'keycloak' || cfg.passwordRoles.has(role);
}
