/**
 * Вход через su10 целиком: GET /api/auth/oidc/login → (фейк Keycloak выдаёт
 * code) → GET /api/auth/oidc/callback с cookie транзакции → cookie сессии →
 * POST /api/v1/auth/refresh. Реальный PostgreSQL; обмен кода, PKCE, nonce,
 * iss (RFC 9207) проверяет openid-client по-настоящему.
 *
 * Запуск: TEST_DATABASE_URL=… npx vitest run test/integration/sso-callback.int.test.ts
 */
import { randomUUID } from 'node:crypto';
import { vi, afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

vi.hoisted(() => {
  if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  process.env.COOKIE_SECURE = 'true';
  process.env.PUBLIC_BASE_URL = 'https://mat.su10.test';
  process.env.APP_FIELD_ENCRYPTION_KEYS = '{"v1":"bWF0Y2hlY2stc3NvLXRlc3Qta2V5LTAxMjM0NTY3ODk="}';
  process.env.AUTH_BACKOFF_BASE_MS = '1';
});

import { sha256Hex } from '../../src/domain/auth/crypto.js';
import { createSessionAndRefresh } from '../../src/domain/auth/refresh.js';
import { resetSsoRuntimeForTests } from '../../src/domain/sso/oidc-session.js';
import { KC_CLIENT_ID, KC_ISSUER, REDIRECT_URI } from '../helpers/fake-keycloak.js';
import { clearedCookies, cookieOf, createHarness, sidOf, ttlOf, type Harness } from '../helpers/sso-harness.js';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

const RT = '__Host-refresh';
const AT = '__Host-access';

suite('вход через su10: login → callback → refresh (реальный PostgreSQL, фейк Keycloak)', () => {
  let h: Harness;

  const linked = async (role: 'manager' | 'observer' | 'admin' = 'manager', active = true) => {
    const u = await h.createUser({ role, active, email: `cb.${randomUUID().slice(0, 8)}@su10.ru` });
    const account = h.account({ email: u.email, emailVerified: true });
    await h.link(u.id, account.sub);
    return { userId: u.id, account };
  };
  const sessionsOf = async (userId: string) =>
    h.sql<{ id: string; auth_method: string; invalidated_at: Date | null }[]>`
      SELECT id, auth_method, invalidated_at FROM sessions WHERE user_id = ${userId} ORDER BY created_at`;

  beforeAll(async () => {
    h = await createHarness('mixed');
  });

  afterAll(async () => {
    await h?.close();
  });

  beforeEach(() => {
    h.setMode('mixed');
    h.kc.reset();
    h.ssoRateCounter.value = 1;
    resetSsoRuntimeForTests();
  });

  it('полный поток: PKCE S256 → cookie сессии → returnUrl → refresh и /auth/me', async () => {
    const { userId, account } = await linked();
    const { login, callback, authUrl, tx } = await h.oidcLogin(account, { returnUrl: '/deliveries/42?tab=docs' });

    expect(login.statusCode).toBe(302);
    expect(login.headers['cache-control']).toBe('no-store');
    const auth = new URL(authUrl!);
    expect(`${auth.origin}${auth.pathname}`).toBe(`${KC_ISSUER}/protocol/openid-connect/auth`);
    expect(auth.searchParams.get('client_id')).toBe(KC_CLIENT_ID);
    expect(auth.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
    expect(auth.searchParams.get('response_type')).toBe('code');
    expect(auth.searchParams.get('code_challenge_method')).toBe('S256');
    expect(auth.searchParams.get('scope')).toBe('openid email profile');
    expect(auth.searchParams.get('state')).toBeTruthy();
    expect(auth.searchParams.get('nonce')).toBeTruthy();
    expect(tx!.name).toMatch(/^__Host-mc_oidc_[0-9a-f]{16}$/);

    expect(callback!.statusCode).toBe(302);
    expect(callback!.headers.location).toBe('/deliveries/42?tab=docs');
    expect(callback!.headers['cache-control']).toBe('no-store');
    expect(clearedCookies(callback!)).toContain(tx!.name);
    const refreshCookie = cookieOf(callback!, RT)!;
    const accessCookie = cookieOf(callback!, AT)!;
    expect(refreshCookie.value).toBeTruthy();
    expect(accessCookie.maxAge).toBe(300);
    expect(ttlOf(accessCookie.value)).toBe(300);

    const [s] = await sessionsOf(userId);
    expect(s).toMatchObject({ auth_method: 'oidc', invalidated_at: null });
    expect(sidOf(accessCookie.value)).toBe(s!.id);
    const row = (await h.oidcRow(s!.id))!;
    expect(row.subject).toBe(account.sub);
    expect(row.issuer).toBe(KC_ISSUER);
    // Токены Keycloak — только зашифрованные.
    expect(row.refresh_token_enc).not.toContain('kc-rt-');
    expect(row.id_token_enc).not.toContain('eyJ');
    expect(await h.events(userId, 'sso_login')).toHaveLength(1);

    const refreshed = await h.refresh(refreshCookie.value);
    expect(refreshed.statusCode).toBe(200);
    const access = refreshed.json().accessToken as string;
    const me = await h.app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { authorization: `Bearer ${access}` } });
    expect(me.statusCode).toBe(200);
    expect(me.json().id).toBe(userId);
  });

  it('две вкладки с формой su10: каждая доводит вход своим state', async () => {
    const { userId, account } = await linked();
    const tab1 = await h.app.inject({ method: 'GET', url: '/api/auth/oidc/login?returnUrl=/a' });
    const tx1 = (tab1.cookies as Array<{ name: string; value: string }>).find((c) => c.name.startsWith('__Host-mc_oidc_'))!;
    const tab2 = await h.app.inject({ method: 'GET', url: '/api/auth/oidc/login?returnUrl=/b', cookies: { [tx1.name]: tx1.value } });
    const tx2 = (tab2.cookies as Array<{ name: string; value: string }>).find(
      (c) => c.name.startsWith('__Host-mc_oidc_') && c.value !== '',
    )!;
    const jar = { [tx1.name]: tx1.value, [tx2.name]: tx2.value };
    const cb2 = await h.app.inject({
      method: 'GET',
      url: `/api/auth/oidc/callback${h.kc.authorize(String(tab2.headers.location), account)}`,
      cookies: jar,
    });
    const cb1 = await h.app.inject({
      method: 'GET',
      url: `/api/auth/oidc/callback${h.kc.authorize(String(tab1.headers.location), account)}`,
      cookies: jar,
    });
    expect(cb2.headers.location).toBe('/b');
    expect(cb1.headers.location).toBe('/a');
    expect((await sessionsOf(userId)).filter((s) => s.invalidated_at === null)).toHaveLength(2);
  });

  describe('отказы callback', () => {
    it('нет cookie транзакции → /login?sso_error=state', async () => {
      const { account } = await linked();
      const login = await h.app.inject({ method: 'GET', url: '/api/auth/oidc/login' });
      const query = h.kc.authorize(String(login.headers.location), account);
      const cb = await h.app.inject({ method: 'GET', url: `/api/auth/oidc/callback${query}` });
      expect(cb.headers.location).toBe('/login?sso_error=state');
      expect(await h.lastLoginFailure()).toBe('no_transaction');
    });

    it('error=access_denied от su10 → /login?sso_error=access_denied, транзакция погашена', async () => {
      const { account } = await linked();
      const { callback, tx } = await h.oidcLogin(account, { authorize: { error: 'access_denied' } });
      expect(callback!.headers.location).toBe('/login?sso_error=access_denied');
      expect(clearedCookies(callback!)).toContain(tx!.name);
      const other = await h.oidcLogin(account, { authorize: { error: 'temporarily_unavailable' } });
      expect(other.callback!.headers.location).toBe('/login?sso_error=login_failed');
    });

    it('повтор кода (та же ссылка и cookie ещё раз) → su10 отклоняет код → login_failed', async () => {
      const { account } = await linked();
      const login = await h.app.inject({ method: 'GET', url: '/api/auth/oidc/login' });
      const tx = (login.cookies as Array<{ name: string; value: string }>).find((c) => c.name.startsWith('__Host-mc_oidc_'))!;
      const query = h.kc.authorize(String(login.headers.location), account);
      const first = await h.app.inject({ method: 'GET', url: `/api/auth/oidc/callback${query}`, cookies: { [tx.name]: tx.value } });
      expect(first.headers.location).toBe('/');
      const replay = await h.app.inject({ method: 'GET', url: `/api/auth/oidc/callback${query}`, cookies: { [tx.name]: tx.value } });
      expect(replay.headers.location).toBe('/login?sso_error=login_failed');
      expect(await h.lastLoginFailure()).toBe('exchange_failed');
    });

    it('код чужой транзакции под своим state → PKCE не сходится → login_failed', async () => {
      const { account } = await linked();
      const a = await h.app.inject({ method: 'GET', url: '/api/auth/oidc/login' });
      const b = await h.app.inject({ method: 'GET', url: '/api/auth/oidc/login' });
      const txA = (a.cookies as Array<{ name: string; value: string }>).find((c) => c.name.startsWith('__Host-mc_oidc_'))!;
      const stateA = new URL(String(a.headers.location)).searchParams.get('state')!;
      const qB = new URLSearchParams(h.kc.authorize(String(b.headers.location), account).slice(1));
      qB.set('state', stateA);
      const cb = await h.app.inject({ method: 'GET', url: `/api/auth/oidc/callback?${qB}`, cookies: { [txA.name]: txA.value } });
      expect(cb.headers.location).toBe('/login?sso_error=login_failed');
    });

    it('нет iss в ответе авторизации (RFC 9207) → login_failed', async () => {
      const { account } = await linked();
      const { callback } = await h.oidcLogin(account, { authorize: { omitIss: true } });
      expect(callback!.headers.location).toBe('/login?sso_error=login_failed');
    });

    it('nonce id_token не тот → login_failed', async () => {
      const { account } = await linked();
      const { callback } = await h.oidcLogin(account, { authorize: { idOverrides: { nonce: 'чужой' } } });
      expect(callback!.headers.location).toBe('/login?sso_error=login_failed');
    });

    it.each([
      ['aud без matcheck', { aud: ['account'] }, 'token_invalid'],
      ['чужой azp', { aud: ['estimat', 'matcheck'], azp: 'estimat' }, 'azp_mismatch'],
      ['подпись чужим ключом', { key: 'foreign' as const }, 'token_invalid'],
    ])('access token: %s → login_failed, сессии нет', async (_name, overrides, reason) => {
      const { userId, account } = await linked();
      const { callback } = await h.oidcLogin(account, { authorize: { overrides } });
      expect(callback!.headers.location).toBe('/login?sso_error=login_failed');
      expect(await h.lastLoginFailure()).toBe(reason);
      expect(await sessionsOf(userId)).toHaveLength(0);
    });

    it('sub не UUID → login_failed с причиной sub_not_uuid', async () => {
      const account = h.account();
      const odd = 'f:ldap:ivanov';
      const { callback } = await h.oidcLogin(account, {
        authorize: { overrides: { sub: odd }, idOverrides: { sub: odd } },
      });
      expect(callback!.headers.location).toBe('/login?sso_error=login_failed');
      expect(await h.lastLoginFailure()).toBe('sub_not_uuid');
    });

    it('sub id_token и access token разные → login_failed', async () => {
      const { account } = await linked();
      const { callback } = await h.oidcLogin(account, { authorize: { idOverrides: { sub: randomUUID() } } });
      expect(callback!.headers.location).toBe('/login?sso_error=login_failed');
      expect(await h.lastLoginFailure()).toBe('sub_mismatch');
    });

    it('нет refresh-токена в ответе → login_failed (сессия умерла бы на первой перепроверке)', async () => {
      const { userId, account } = await linked();
      const { callback } = await h.oidcLogin(account, { authorize: { omitRefreshToken: true } });
      expect(callback!.headers.location).toBe('/login?sso_error=login_failed');
      expect(await h.lastLoginFailure()).toBe('no_tokens');
      expect(await sessionsOf(userId)).toHaveLength(0);
    });

    it('нет роли access → /no-access, одноразовая cookie подсказки выхода, сессии нет', async () => {
      const { userId, account } = await linked();
      const { callback } = await h.oidcLogin(account, { authorize: { overrides: { roles: null } } });
      expect(callback!.headers.location).toBe('/no-access');
      expect(cookieOf(callback!, '__Host-mc_sso_idt')?.value).toBeTruthy();
      expect(cookieOf(callback!, RT)).toBeUndefined();
      expect(await sessionsOf(userId)).toHaveLength(0);
      expect(await h.lastLoginFailure()).toBe('no_access');
    });

    it('пары нет → заявка (origin login, first_seen) и /access-requested; отклонённая → /no-access', async () => {
      const account = h.account({ email: `nobody.${randomUUID().slice(0, 6)}@gmail.com` });
      const { callback } = await h.oidcLogin(account);
      expect(callback!.headers.location).toBe('/access-requested');
      expect(cookieOf(callback!, '__Host-mc_sso_idt')?.value).toBeTruthy();
      const [req] = await h.sql`SELECT status, origin, first_seen_at FROM identity_requests
        WHERE issuer = ${KC_ISSUER} AND subject = ${account.sub}`;
      expect(req).toMatchObject({ status: 'pending', origin: 'login' });
      expect(req!.first_seen_at).not.toBeNull();

      await h.sql`UPDATE identity_requests SET status = 'rejected' WHERE issuer = ${KC_ISSUER} AND subject = ${account.sub}`;
      const again = await h.oidcLogin(account);
      expect(again.callback!.headers.location).toBe('/no-access');
    });

    it('пользователь выключен → /login?sso_error=inactive', async () => {
      const { account } = await linked('manager', false);
      const { callback } = await h.oidcLogin(account);
      expect(callback!.headers.location).toBe('/login?sso_error=inactive');
    });

    it.each([
      ['таймаут', 'timeout'],
      ['обрыв сети', 'network'],
      ['503 с JSON', '5xx'],
      ['502 с HTML от прокси', '5xx_html'],
    ] as const)('Keycloak недоступен при обмене кода (%s) → idp_unavailable, а не «не удалось войти»', async (_n, fault) => {
      const { account } = await linked();
      await h.service.client()!.ensureReady();
      h.kc.faults.authorization_code = fault;
      const { callback } = await h.oidcLogin(account);
      expect(callback!.headers.location).toBe('/login?sso_error=idp_unavailable');
    });

    it('discovery недоступен при переходе на вход → idp_unavailable', async () => {
      // Отдельный сервис: у общего discovery уже выполнен.
      const { createSsoService } = await import('../../src/domain/sso/service.js');
      const cold = createSsoService({ db: h.db, log: { info() {}, warn() {}, error() {} }, config: () => h.cfg(), fetchImpl: h.kc.fetch });
      const original = h.app.sso;
      (h.app as unknown as { sso: unknown }).sso = { ...cold, start() {} };
      try {
        h.kc.faults.discovery = 'network';
        const res = await h.app.inject({ method: 'GET', url: '/api/auth/oidc/login' });
        expect(res.headers.location).toBe('/login?sso_error=idp_unavailable');
      } finally {
        (h.app as unknown as { sso: unknown }).sso = original;
        cold.stop();
      }
    });
  });

  describe('прежняя сессия браузера', () => {
    it('парольная сессия того же человека отзывается; своя SSO-сессия соседней вкладки остаётся', async () => {
      const { userId, account } = await linked();
      const pw = await createSessionAndRefresh(userId, undefined, undefined);
      const first = await h.oidcLogin(account, { jar: { [RT]: pw.token } });
      expect(first.callback!.headers.location).toBe('/');
      expect(await h.sessionAlive(pw.sessionId)).toBe(false);
      const ssoToken = cookieOf(first.callback!, RT)!.value;
      const [ssoSession] = (await sessionsOf(userId)).filter((s) => s.auth_method === 'oidc');

      const second = await h.oidcLogin(account, { jar: { [RT]: ssoToken } });
      expect(second.callback!.headers.location).toBe('/');
      expect(await h.sessionAlive(ssoSession!.id)).toBe(true);
    });

    it('SSO-сессия ДРУГОГО человека в этом браузере отзывается', async () => {
      const a = await linked();
      const b = await linked();
      const la = await h.oidcLogin(a.account);
      const aToken = cookieOf(la.callback!, RT)!.value;
      const [aSession] = await h.sql<{ session_id: string }[]>`
        SELECT session_id FROM refresh_tokens WHERE token_hash = ${sha256Hex(aToken)}`;
      await h.oidcLogin(b.account, { jar: { [RT]: aToken } });
      expect(await h.sessionAlive(aSession!.session_id)).toBe(false);
    });
  });

  describe('режимы и ограничения', () => {
    it('password → /login?sso_error=oidc_disabled; misconfigured → config', async () => {
      h.setMode('password');
      for (const path of ['/api/auth/oidc/login', '/api/auth/oidc/callback?code=x&state=y']) {
        const res = await h.app.inject({ method: 'GET', url: path });
        expect(res.headers.location).toBe('/login?sso_error=oidc_disabled');
      }
      h.setMode('misconfigured');
      const res = await h.app.inject({ method: 'GET', url: '/api/auth/oidc/login' });
      expect(res.headers.location).toBe('/login?sso_error=config');
    });

    it('больше 30 переходов в минуту с адреса → /login?sso_error=rate_limited', async () => {
      h.ssoRateCounter.value = 31;
      const res = await h.app.inject({ method: 'GET', url: '/api/auth/oidc/login' });
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe('/login?sso_error=rate_limited');
      expect(h.kc.calls.discovery).toBe(0);
    });

    it('returnUrl на чужой сайт → после входа «/»', async () => {
      const { account } = await linked();
      const { callback } = await h.oidcLogin(account, { returnUrl: '//evil.example/steal' });
      expect(callback!.headers.location).toBe('/');
    });

    it('auth-config для страницы входа: режим, готовность и кабинет su10', async () => {
      await h.service.client()!.ensureReady();
      const mixed = await h.app.inject({ method: 'GET', url: '/api/v1/public/auth-config' });
      expect(mixed.json()).toEqual({ mode: 'mixed', ssoReady: true, accountUrl: `${KC_ISSUER}/account` });
      h.setMode('password');
      const pw = await h.app.inject({ method: 'GET', url: '/api/v1/public/auth-config' });
      expect(pw.json()).toEqual({ mode: 'password', ssoReady: false, accountUrl: null });
      h.setMode('misconfigured');
      const broken = await h.app.inject({ method: 'GET', url: '/api/v1/public/auth-config' });
      expect(broken.json()).toEqual({ mode: 'password', ssoReady: false, accountUrl: null });
    });
  });
});
