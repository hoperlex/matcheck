/**
 * Разбор настроек единого входа (domain/sso/config.ts, parseSsoConfig).
 *
 * env передаётся явно через opts.env: loadEnv() кэширует process.env на весь
 * процесс, и правило, проверенное через process.env, зависело бы от порядка
 * тестов. Каждое правило — отдельный тест с одной поломкой на фоне полностью
 * исправной конфигурации: иначе «misconfigured» мог бы объясняться соседней
 * ошибкой, а проверяемое правило — молчать.
 */
import { describe, expect, it } from 'vitest';
import { loadEnv, type Env } from '../src/lib/env.js';
import {
  effectiveMode,
  oidcEnabled,
  parseSsoConfig,
  passwordAllowedForRole,
  type SsoConfig,
} from '../src/domain/sso/config.js';
import {
  KC_ADMIN_BASE,
  KC_ADMIN_CLIENT_SECRET,
  KC_CLIENT_SECRET,
  KC_ISSUER,
  PORTAL_URL,
  ssoEnv,
} from './helpers/fake-keycloak.js';

const BASE = loadEnv();
const SSO_KEYS = Object.keys(ssoEnv('keycloak'));

/** Чистый env без единого входа + переопределения. */
function envOf(over: Record<string, string | undefined>): Env {
  const clean: Record<string, unknown> = { ...BASE };
  for (const k of SSO_KEYS) delete clean[k];
  clean.APP_FIELD_ENCRYPTION_KEYS = BASE.APP_FIELD_ENCRYPTION_KEYS;
  clean.APP_FIELD_ENCRYPTION_ACTIVE_KEY_VERSION = BASE.APP_FIELD_ENCRYPTION_ACTIVE_KEY_VERSION;
  return { ...clean, ...over } as Env;
}

const good = (mode: 'password' | 'mixed' | 'keycloak' = 'keycloak', over: Record<string, string | undefined> = {}) =>
  parseSsoConfig({ env: envOf({ ...ssoEnv(mode), ...over }) });

/** Одна поломка на фоне исправной конфигурации: ровно одна причина, и про неё. */
function expectOnlyProblem(cfg: SsoConfig, fragment: string) {
  expect(cfg.status).toBe('misconfigured');
  expect(cfg.problems).toHaveLength(1);
  expect(cfg.problems[0]).toContain(fragment);
  // Причина без значений: ни секретов, ни адресов.
  for (const secret of [KC_CLIENT_SECRET, KC_ADMIN_CLIENT_SECRET, 'https://']) {
    expect(cfg.problems[0]).not.toContain(secret);
  }
}

describe('итог разбора', () => {
  it('исправная конфигурация keycloak — ok, поля разобраны', () => {
    const cfg = good('keycloak');
    expect(cfg.status).toBe('ok');
    expect(cfg.problems).toEqual([]);
    expect(cfg.mode).toBe('keycloak');
    expect(cfg.oidc).toMatchObject({
      issuer: KC_ISSUER,
      redirectUri: `${PORTAL_URL}/api/auth/oidc/callback`,
      recheckSec: 300,
      activityWindowSec: 1800,
      maxOfflineSec: 3600,
      accountUrl: `${KC_ISSUER}/account`,
      portalUrl: PORTAL_URL,
    });
    expect(cfg.kcAdmin).toMatchObject({ apiBase: KC_ADMIN_BASE, group: 'matcheck-access' });
    expect([...cfg.passwordRoles]).toEqual(['inspector_kpp']);
    expect(oidcEnabled(cfg)).toBe(true);
  });

  it('password без настроек su10 — off: вход su10 выключен, пароль у всех', () => {
    const cfg = parseSsoConfig({ env: envOf({}) });
    expect(cfg.status).toBe('off');
    expect(cfg.mode).toBe('password');
    expect(cfg.oidc).toBeNull();
    expect(effectiveMode(cfg)).toBe('password');
    expect(passwordAllowedForRole('manager', cfg)).toBe(true);
  });

  it('password с заданными настройками su10 — ok, но вход su10 закрыт режимом', () => {
    const cfg = good('password');
    expect(cfg.status).toBe('ok');
    expect(effectiveMode(cfg)).toBe('password');
    expect(oidcEnabled(cfg)).toBe(false);
  });

  it('modeOverride (preflight до переключения) проверяет как keycloak при AUTH_MODE=password', () => {
    const cfg = parseSsoConfig({ env: envOf({ ...ssoEnv('password') }), modeOverride: 'keycloak' });
    expect(cfg.mode).toBe('keycloak');
    expect(cfg.status).toBe('ok');
  });

  it('mixed без KC_ADMIN_* — ok с предупреждением: сверка выключена, вход работает', () => {
    const cfg = good('mixed', { KC_ADMIN_CLIENT_ID: '', KC_ADMIN_CLIENT_SECRET: '', KC_ADMIN_API: '' });
    expect(cfg.status).toBe('ok');
    expect(cfg.kcAdmin).toBeNull();
    expect(cfg.warnings.join(' ')).toContain('KC_ADMIN_*');
  });

  it('пароль ролей: keycloak — только роли планшета; mixed — все; misconfigured ведёт себя как password', () => {
    const kc = good('keycloak');
    expect(passwordAllowedForRole('inspector_kpp', kc)).toBe(true);
    expect(passwordAllowedForRole('manager', kc)).toBe(false);
    expect(passwordAllowedForRole('admin', kc)).toBe(false);
    const mixed = good('mixed');
    expect(passwordAllowedForRole('manager', mixed)).toBe(true);
    const broken = good('keycloak', { OIDC_SCOPES: 'email' });
    expect(broken.status).toBe('misconfigured');
    expect(effectiveMode(broken)).toBe('password');
    expect(oidcEnabled(broken)).toBe(false);
    expect(passwordAllowedForRole('manager', broken)).toBe(true);
  });
});

describe('каждое правило — отдельно', () => {
  it('AUTH_MODE с опечаткой → misconfigured, режим password', () => {
    const cfg = good('keycloak', { AUTH_MODE: 'keycloack' });
    expectOnlyProblem(cfg, 'AUTH_MODE');
    expect(cfg.mode).toBe('password');
  });

  it('AUTH_MODE регистр не важен', () => {
    expect(good('keycloak', { AUTH_MODE: 'KeyCloak' }).mode).toBe('keycloak');
  });

  it('AUTH_PASSWORD_ROLES: неизвестная роль', () => {
    expectOnlyProblem(good('keycloak', { AUTH_PASSWORD_ROLES: 'inspector_kpp,kpp' }), 'AUTH_PASSWORD_ROLES');
  });

  it('AUTH_PASSWORD_ROLES: admin запрещён и из набора убирается', () => {
    const cfg = good('keycloak', { AUTH_PASSWORD_ROLES: 'inspector_kpp,admin' });
    expectOnlyProblem(cfg, 'admin');
    expect(cfg.passwordRoles.has('admin')).toBe(false);
  });

  it('AUTH_PASSWORD_ROLES пусто → по умолчанию inspector_kpp', () => {
    expect([...good('keycloak', { AUTH_PASSWORD_ROLES: '' }).passwordRoles]).toEqual(['inspector_kpp']);
  });

  it('AUTH_PASSWORD_ROLES без роли планшета: пароль у планшета остаётся, вход su10 не закрывается', () => {
    const cfg = good('keycloak', { AUTH_PASSWORD_ROLES: 'contractor' });
    expect(cfg.status).toBe('ok');
    expect(cfg.problems).toEqual([]);
    expect([...cfg.passwordRoles].sort()).toEqual(['contractor', 'inspector_kpp']);
    expect(passwordAllowedForRole('inspector_kpp', cfg)).toBe(true);
    expect(passwordAllowedForRole('manager', cfg)).toBe(false);
    expect(cfg.warnings.filter((w) => w.startsWith('AUTH_PASSWORD_ROLES'))).toHaveLength(1);
  });

  it.each(['', 'inspector_kpp', 'contractor,inspector_kpp'])(
    'AUTH_PASSWORD_ROLES=%j — без предупреждения о планшете',
    (value) => {
      const cfg = good('keycloak', { AUTH_PASSWORD_ROLES: value });
      expect(cfg.passwordRoles.has('inspector_kpp')).toBe(true);
      expect(cfg.warnings.filter((w) => w.startsWith('AUTH_PASSWORD_ROLES'))).toEqual([]);
    },
  );

  it('SSO_AUTOLINK_DOMAINS: не домен', () => {
    expectOnlyProblem(good('keycloak', { SSO_AUTOLINK_DOMAINS: 'su10.ru,@gmail' }), 'SSO_AUTOLINK_DOMAINS');
  });

  it('SSO_AUTOLINK_DOMAINS: регистр и пробелы нормализуются', () => {
    const cfg = good('keycloak', { SSO_AUTOLINK_DOMAINS: ' SU10.ru , Mstroy.PRO ' });
    expect([...cfg.autolinkDomains].sort()).toEqual(['mstroy.pro', 'su10.ru']);
  });

  it('SSO_REQUEST_PII_DAYS вне 7…3650', () => {
    expectOnlyProblem(good('keycloak', { SSO_REQUEST_PII_DAYS: '3' }), 'SSO_REQUEST_PII_DAYS');
  });

  it.each([
    'OIDC_ISSUER',
    'OIDC_CLIENT_ID',
    'OIDC_CLIENT_SECRET',
    'OIDC_REDIRECT_URI',
    'OIDC_POST_LOGOUT_REDIRECT_URI',
  ])('mixed без %s → misconfigured', (name) => {
    const cfg = good('mixed', { [name]: '' });
    expect(cfg.status).toBe('misconfigured');
    expect(cfg.problems.some((p) => p.startsWith(`${name}: не задан`))).toBe(true);
    expect(cfg.oidc).toBeNull();
  });

  it('PUBLIC_BASE_URL не задан', () => {
    const cfg = good('keycloak', { PUBLIC_BASE_URL: undefined });
    expect(cfg.status).toBe('misconfigured');
    expect(cfg.problems.some((p) => p.startsWith('PUBLIC_BASE_URL'))).toBe(true);
  });

  it('issuer с «/» в конце', () => {
    // Вторая причина — путь «…/realms/su10/» уже не вида …/realms/<realm>; обе про issuer.
    const cfg = good('keycloak', { OIDC_ISSUER: `${KC_ISSUER}/`, KC_ADMIN_API: '' });
    expect(cfg.status).toBe('misconfigured');
    expect(cfg.problems.some((p) => p.startsWith('OIDC_ISSUER не должен'))).toBe(true);
    expect(cfg.problems.every((p) => p.startsWith('OIDC_ISSUER'))).toBe(true);
    expect(cfg.oidc).toBeNull();
  });

  it('issuer не https', () => {
    const cfg = good('keycloak', {
      OIDC_ISSUER: 'http://auth.su10.test/realms/su10',
      KC_ADMIN_CLIENT_ID: '',
      KC_ADMIN_CLIENT_SECRET: '',
    });
    expectOnlyProblem(cfg, 'https');
  });

  it('http допустим только для localhost вне production', () => {
    const local = good('keycloak', {
      OIDC_ISSUER: 'http://localhost:8080/realms/su10',
      KC_ADMIN_API: '',
    });
    expect(local.status).toBe('ok');
    const prod = parseSsoConfig({
      env: envOf({ ...ssoEnv('keycloak'), OIDC_ISSUER: 'http://localhost:8080/realms/su10', KC_ADMIN_API: '', NODE_ENV: 'production' } as never),
    });
    expect(prod.status).toBe('misconfigured');
    expect(prod.problems.some((p) => p.includes('https'))).toBe(true);
  });

  it('issuer не вида …/realms/<realm>', () => {
    expectOnlyProblem(
      good('keycloak', { OIDC_ISSUER: 'https://auth.su10.test/su10', KC_ADMIN_CLIENT_ID: '', KC_ADMIN_CLIENT_SECRET: '' }),
      'realms',
    );
  });

  it('redirect не равен PUBLIC_BASE_URL + /api/auth/oidc/callback', () => {
    expectOnlyProblem(
      good('keycloak', { OIDC_REDIRECT_URI: `${PORTAL_URL}/api/auth/oidc/cb` }),
      'OIDC_REDIRECT_URI',
    );
  });

  it('post-logout на чужом хосте с тем же префиксом строки', () => {
    expectOnlyProblem(
      good('keycloak', { OIDC_POST_LOGOUT_REDIRECT_URI: `${PORTAL_URL}.evil.example/login` }),
      'OIDC_POST_LOGOUT_REDIRECT_URI',
    );
  });

  it('scopes без openid', () => {
    expectOnlyProblem(good('keycloak', { OIDC_SCOPES: 'email profile' }), 'openid');
  });

  it.each([
    ['OIDC_RECHECK_SEC', '119'],
    ['OIDC_RECHECK_SEC', '901'],
    ['OIDC_RECHECK_SEC', '300.5'],
    ['OIDC_ACTIVITY_WINDOW_SEC', '60'],
    ['OIDC_MAX_OFFLINE_SEC', '-1'],
    ['KC_ACCESS_SYNC_INTERVAL_SEC', '10'],
  ])('%s=%s вне допустимого', (name, value) => {
    expectOnlyProblem(good('keycloak', { [name]: value }), name);
  });

  it('активный ключ шифрования нулевой — токены хранить нельзя', () => {
    expectOnlyProblem(
      good('keycloak', { APP_FIELD_ENCRYPTION_KEYS: '{"v1":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="}' }),
      'APP_FIELD_ENCRYPTION_KEYS',
    );
  });

  it('активной версии ключа нет в наборе', () => {
    expectOnlyProblem(good('keycloak', { APP_FIELD_ENCRYPTION_ACTIVE_KEY_VERSION: 'v2' }), 'APP_FIELD_ENCRYPTION_KEYS');
  });

  it('KC_ADMIN_CLIENT_ID без секрета (и наоборот)', () => {
    expectOnlyProblem(good('keycloak', { KC_ADMIN_CLIENT_SECRET: '' }), 'KC_ADMIN_CLIENT_ID');
    expectOnlyProblem(good('keycloak', { KC_ADMIN_CLIENT_ID: '' }), 'KC_ADMIN_CLIENT_ID');
  });

  it('KC_ADMIN_API другого хоста — секрет служебного клиента туда не уходит', () => {
    const cfg = good('keycloak', { KC_ADMIN_API: 'https://evil.example/admin/realms/su10' });
    expectOnlyProblem(cfg, 'KC_ADMIN_API');
    expect(cfg.kcAdmin).toBeNull();
  });

  it('KC_ADMIN_API другого realm', () => {
    expectOnlyProblem(good('keycloak', { KC_ADMIN_API: 'https://auth.su10.test/admin/realms/master' }), 'KC_ADMIN_API');
  });

  it('KC_ADMIN_API пуст — выводится из issuer', () => {
    const cfg = good('keycloak', { KC_ADMIN_API: '' });
    expect(cfg.status).toBe('ok');
    expect(cfg.kcAdmin?.apiBase).toBe(KC_ADMIN_BASE);
  });
});
