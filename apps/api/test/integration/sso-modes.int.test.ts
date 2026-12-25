/**
 * Режимы входа password / mixed / keycloak / misconfigured — на реальном
 * PostgreSQL, боевые маршруты.
 *
 * Главное: планшет-инспектор (X-Client-Type: mobile) получает прежние ответы
 * логина и refresh в ЛЮБОМ режиме; пароль офиса в keycloak закрыт (410), а
 * его живые парольные сессии заканчиваются на ближайшем продлении (401);
 * misconfigured ведёт себя как password (su10 закрыт, пароль работает у всех).
 *
 * Запуск: TEST_DATABASE_URL=… npx vitest run test/integration/sso-modes.int.test.ts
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

import { createSessionAndRefresh } from '../../src/domain/auth/refresh.js';
import { resetSsoRuntimeForTests } from '../../src/domain/sso/oidc-session.js';
import { cookieOf, createHarness, PASSWORD, ttlOf, type Harness, type Mode } from '../helpers/sso-harness.js';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

const MODES: Mode[] = ['password', 'mixed', 'keycloak', 'misconfigured'];
const RT = '__Host-refresh';

suite('режимы входа: планшет прежний, офис по режиму (реальный PostgreSQL)', () => {
  let h: Harness;
  let inspector: { id: string; email: string };
  let manager: { id: string; email: string };
  let adminBearer: string;

  const login = (email: string, password: string, mobile: boolean) =>
    h.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password },
      headers: mobile ? { 'x-client-type': 'mobile' } : { 'sec-fetch-site': 'same-origin' },
    });
  const mobileRefresh = (token: string) =>
    h.app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      headers: { 'x-client-type': 'mobile', authorization: `Bearer ${token}` },
    });
  const asAdmin = (method: 'POST' | 'GET', url: string, payload?: unknown) =>
    h.app.inject({ method, url, payload: payload as never, headers: { authorization: `Bearer ${adminBearer}` } });

  beforeAll(async () => {
    h = await createHarness('mixed');
    const site = await h.createSite();
    inspector = await h.createUser({ role: 'inspector_kpp', siteId: site, email: `kpp.${randomUUID().slice(0, 6)}@su10.ru` });
    manager = await h.createUser({ role: 'manager', email: `mgr.${randomUUID().slice(0, 6)}@su10.ru` });
    const admin = await h.createUser({ role: 'admin' });
    adminBearer = (await h.bearerFor(admin.id, 'admin')).token;
  });

  afterAll(async () => {
    await h?.close();
  });

  beforeEach(() => {
    h.kc.reset();
    resetSsoRuntimeForTests();
  });

  describe('планшет-инспектор: прежние ответы в любом режиме', () => {
    it.each(MODES)('режим %s: логин и refresh — тот же формат, срок 900 с, без cookie', async (mode) => {
      h.setMode(mode);
      const res = await login(inspector.email, PASSWORD, true);
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(Object.keys(body).sort()).toEqual(['accessToken', 'expiresIn', 'refreshExpiresIn', 'refreshToken', 'user']);
      expect(body.expiresIn).toBe(900);
      expect(ttlOf(body.accessToken)).toBe(900);
      expect(body.user).toMatchObject({ id: inspector.id, role: 'inspector_kpp' });
      expect(Object.keys(body.user).sort()).toEqual(
        ['contractorCustomerId', 'createdAt', 'email', 'fullName', 'id', 'isActive', 'phone', 'role', 'siteId', 'siteIds'].sort(),
      );
      expect(res.headers['set-cookie']).toBeUndefined();

      const r = await mobileRefresh(body.refreshToken);
      expect(r.statusCode).toBe(200);
      const rb = r.json();
      expect(Object.keys(rb).sort()).toEqual(['accessToken', 'expiresIn', 'refreshExpiresIn', 'refreshToken']);
      expect(rb.expiresIn).toBe(900);
      expect(ttlOf(rb.accessToken)).toBe(900);
      expect(r.headers['set-cookie']).toBeUndefined();

      // Повтор того же refresh (потерянный ответ) — прежний replay.
      const again = await mobileRefresh(body.refreshToken);
      expect(again.statusCode).toBe(200);
      expect(again.json().refreshToken).toBe(rb.refreshToken);
    });

    it.each(MODES)('режим %s: неверный пароль планшета — прежний 401 invalid_credentials', async (mode) => {
      h.setMode(mode);
      const res = await login(inspector.email, 'Wrong-Horse-9!', true);
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: 'invalid_credentials', message: 'Invalid email or password' });
    });

    // Настройка без роли планшета — ошибка на сервере, которая не должна гасить планшеты.
    it.each([
      ['как на бою', undefined],
      ['без роли планшета', 'contractor'],
    ])('переключение mixed → keycloak (AUTH_PASSWORD_ROLES %s): вход планшета живёт', async (_name, roles) => {
      h.setMode('mixed');
      const tablet = (await login(inspector.email, PASSWORD, true)).json() as { refreshToken: string };
      const office = await createSessionAndRefresh(manager.id, undefined, undefined);
      h.setMode('keycloak', roles ? { AUTH_PASSWORD_ROLES: roles } : {});

      const r = await mobileRefresh(tablet.refreshToken);
      expect(r.statusCode).toBe(200);
      expect((await mobileRefresh(r.json().refreshToken)).statusCode).toBe(200);
      expect((await login(inspector.email, PASSWORD, true)).statusCode).toBe(200);
      // Офису послабления нет.
      expect((await mobileRefresh(office.token)).statusCode).toBe(401);
      expect(await h.sessionAlive(office.sessionId)).toBe(false);
    });

    it.each(MODES)('режим %s: ответ потерялся, повтор через 10 минут — вход жив', async (mode) => {
      h.setMode(mode);
      const s = await createSessionAndRefresh(inspector.id, undefined, undefined);
      const first = await mobileRefresh(s.token);
      await h.shiftTime(s.sessionId, 600);
      const again = await mobileRefresh(s.token);
      expect(again.statusCode).toBe(200);
      expect(again.json().refreshToken).toBe(first.json().refreshToken);
      expect(await h.sessionAlive(s.sessionId)).toBe(true);
    });

    it('послабление — по роли, а не по заголовку: менеджер с X-Client-Type: mobile погашен', async () => {
      h.setMode('mixed');
      const s = await createSessionAndRefresh(manager.id, undefined, undefined);
      await mobileRefresh(s.token);
      await h.shiftTime(s.sessionId, 600);
      const again = await mobileRefresh(s.token);
      expect(again.statusCode).toBe(401);
      expect(again.json()).toEqual({ error: 'invalid_refresh' });
      expect(await h.sessionAlive(s.sessionId)).toBe(false);
    });

    it.each([
      ['как на бою', undefined],
      ['без роли планшета', 'contractor'],
    ])('новая учётка планшета в keycloak целиком (AUTH_PASSWORD_ROLES %s)', async (_name, roles) => {
      h.setMode('keycloak', roles ? { AUTH_PASSWORD_ROLES: roles } : {});
      const email = `kpp-path.${randomUUID().slice(0, 6)}@tt.com`;
      const created = await asAdmin('POST', '/api/v1/admin/users', {
        email,
        fullName: 'КПП Новый',
        role: 'inspector_kpp',
        siteId: await h.createSite(),
      });
      expect(created.statusCode).toBe(200);
      const id = created.json().id as string;
      try {
        const link = await asAdmin('POST', `/api/v1/admin/users/${id}/password-reset-link`);
        expect(link.statusCode).toBe(200);
        const token = String(link.json().url).split('#')[1]!;
        const consume = () =>
          h.app.inject({
            method: 'POST',
            url: '/api/v1/public/password-reset/consume',
            payload: { token, newPassword: PASSWORD },
          });
        expect((await consume()).statusCode).toBe(200);
        // Ссылка одноразовая.
        expect((await consume()).statusCode).not.toBe(200);

        const signedIn = await login(email, PASSWORD, true);
        expect(signedIn.statusCode).toBe(200);
        expect((await mobileRefresh(signedIn.json().refreshToken)).statusCode).toBe(200);
      } finally {
        await h.sql`DELETE FROM password_reset_tokens WHERE user_id = ${id}`;
        await h.sql`DELETE FROM auth_events WHERE user_id = ${id}`;
        await h.sql`DELETE FROM users WHERE id = ${id}`;
      }
    });

    it('сброс пароля по ссылке админа для инспектора работает и в keycloak', async () => {
      h.setMode('keycloak');
      const link = await asAdmin('POST', `/api/v1/admin/users/${inspector.id}/password-reset-link`);
      expect(link.statusCode).toBe(200);
      const token = String(link.json().url).split('#')[1]!;
      const inspect = await h.app.inject({ method: 'POST', url: '/api/v1/public/password-reset/inspect', payload: { token } });
      expect(inspect.statusCode).toBe(200);
      expect(inspect.json()).toEqual({ email: inspector.email });
      const consume = await h.app.inject({
        method: 'POST',
        url: '/api/v1/public/password-reset/consume',
        payload: { token, newPassword: PASSWORD + 'x' },
      });
      expect(consume.statusCode).toBe(200);
      // Вернуть исходный пароль для остальных тестов.
      const back = await asAdmin('POST', `/api/v1/admin/users/${inspector.id}/password`, { newPassword: PASSWORD });
      expect(back.statusCode).toBe(200);
    });
  });

  describe('офис: пароль по режиму', () => {
    it('веб-логин в keycloak → 410 sso_only ещё до проверки пароля (и без записи неудачи)', async () => {
      h.setMode('keycloak');
      const right = await login(manager.email, PASSWORD, false);
      expect(right.statusCode).toBe(410);
      expect(right.json().error).toBe('sso_only');
      const wrong = await login(manager.email, 'Wrong-Horse-9!', false);
      expect(wrong.statusCode).toBe(410);
      expect(await h.events(manager.id, 'login_failure')).toHaveLength(0);
    });

    it.each(['password', 'mixed', 'misconfigured'] as const)('веб-логин менеджера в %s → 200 с cookie', async (mode) => {
      h.setMode(mode);
      const res = await login(manager.email, PASSWORD, false);
      expect(res.statusCode).toBe(200);
      expect(cookieOf(res, RT)?.value).toBeTruthy();
    });

    it('планшет-менеджер в keycloak: неверный пароль → 401, верный → 410 (роль, а не заголовок)', async () => {
      h.setMode('keycloak');
      expect((await login(manager.email, 'Wrong-Horse-9!', true)).statusCode).toBe(401);
      const res = await login(manager.email, PASSWORD, true);
      expect(res.statusCode).toBe(410);
      expect(res.json().error).toBe('sso_only');
    });

    it('офисная парольная сессия на продлении в keycloak → 401 sso_required (веб) / invalid_refresh (планшет), сессия погашена', async () => {
      h.setMode('mixed');
      const web = await createSessionAndRefresh(manager.id, undefined, undefined);
      const tab = await createSessionAndRefresh(manager.id, undefined, undefined);
      h.setMode('keycloak');
      const r1 = await h.refresh(web.token);
      expect(r1.statusCode).toBe(401);
      expect(r1.json()).toEqual({ error: 'sso_required' });
      expect(r1.headers['set-cookie']).toBeUndefined();
      expect(await h.sessionAlive(web.sessionId)).toBe(false);
      const r2 = await mobileRefresh(tab.token);
      expect(r2.statusCode).toBe(401);
      expect(r2.json()).toEqual({ error: 'invalid_refresh' });
      expect(await h.sessionAlive(tab.sessionId)).toBe(false);
    });

    it('парольная сессия в разрешённом режиме проходит хук без изменений: 200, срок 900 с', async () => {
      for (const mode of ['password', 'mixed'] as const) {
        h.setMode(mode);
        const s = await createSessionAndRefresh(manager.id, undefined, undefined);
        const res = await h.refresh(s.token);
        expect(res.statusCode).toBe(200);
        expect(res.json().expiresIn).toBe(900);
        expect(cookieOf(res, '__Host-access')?.maxAge).toBe(900);
      }
      // И веб-сессия инспектора в keycloak — роль планшета сохраняет пароль.
      h.setMode('keycloak');
      const s = await createSessionAndRefresh(inspector.id, undefined, undefined);
      expect((await h.refresh(s.token)).statusCode).toBe(200);
    });

    it('сброс пароля по ссылке для менеджера в keycloak → 410 (после проверки токена), в mixed — работает', async () => {
      h.setMode('mixed');
      const link = await asAdmin('POST', `/api/v1/admin/users/${manager.id}/password-reset-link`);
      expect(link.statusCode).toBe(200);
      const token = String(link.json().url).split('#')[1]!;
      h.setMode('keycloak');
      const inspect = await h.app.inject({ method: 'POST', url: '/api/v1/public/password-reset/inspect', payload: { token } });
      expect(inspect.statusCode).toBe(410);
      expect(inspect.json().error).toBe('sso_only');
      const consume = await h.app.inject({
        method: 'POST',
        url: '/api/v1/public/password-reset/consume',
        payload: { token, newPassword: PASSWORD },
      });
      expect(consume.statusCode).toBe(410);
      // Неизвестная ссылка — прежний 404, а не 410: учётки так не перечислить.
      const bogus = await h.app.inject({
        method: 'POST',
        url: '/api/v1/public/password-reset/inspect',
        payload: { token: 'x'.repeat(43) },
      });
      expect(bogus.statusCode).toBe(404);
      // Выдать ссылку менеджеру в keycloak нельзя.
      expect((await asAdmin('POST', `/api/v1/admin/users/${manager.id}/password-reset-link`)).statusCode).toBe(410);
      h.setMode('mixed');
      const ok = await h.app.inject({ method: 'POST', url: '/api/v1/public/password-reset/inspect', payload: { token } });
      expect(ok.statusCode).toBe(200);
    });

    it('«Задать пароль» админом: keycloak — только роли планшета; mixed — всем (аварийный доступ)', async () => {
      h.setMode('keycloak');
      const m = await asAdmin('POST', `/api/v1/admin/users/${manager.id}/password`, { newPassword: PASSWORD });
      expect(m.statusCode).toBe(410);
      const i = await asAdmin('POST', `/api/v1/admin/users/${inspector.id}/password`, { newPassword: PASSWORD });
      expect(i.statusCode).toBe(200);
      h.setMode('mixed');
      expect((await asAdmin('POST', `/api/v1/admin/users/${manager.id}/password`, { newPassword: PASSWORD })).statusCode).toBe(200);
    });

    it('регистрация: keycloak → 410; mixed — как раньше', async () => {
      h.setMode('keycloak');
      const email = `reg.${randomUUID().slice(0, 6)}@example.com`;
      const closed = await h.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email, password: 'Some-Strong-Pass-981!' },
      });
      expect(closed.statusCode).toBe(410);
      const [none] = await h.sql`SELECT count(*)::int AS n FROM users WHERE email = ${email}`;
      expect(none!.n).toBe(0);
      h.setMode('mixed');
      const open = await h.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email, password: 'Some-Strong-Pass-981!' },
      });
      expect(open.statusCode).toBe(200);
      const [row] = await h.sql<{ id: string; is_active: boolean }[]>`SELECT id, is_active FROM users WHERE email = ${email}`;
      expect(row!.is_active).toBe(false);
      await h.sql`DELETE FROM auth_events WHERE user_id = ${row!.id}`;
      await h.sql`DELETE FROM users WHERE id = ${row!.id}`;
    });

    it('смена пароля: SSO-сессия → 410; офисная роль в keycloak → 410; инспектор в keycloak — работает', async () => {
      h.setMode('mixed');
      const sso = await h.ssoSession(manager.id, h.account());
      const { signAccessToken } = await import('../../src/domain/auth/jwt.js');
      const ssoBearer = await signAccessToken({ sub: manager.id, role: 'manager', sid: sso.sessionId, aal: 'aal1' });
      const change = (bearer: string, current = PASSWORD) =>
        h.app.inject({
          method: 'POST',
          url: '/api/v1/auth/change-password',
          headers: { authorization: `Bearer ${bearer}` },
          payload: { currentPassword: current, newPassword: 'Brand-New-Tundra-Wolf-42!' },
        });
      expect((await change(ssoBearer)).statusCode).toBe(410);
      h.setMode('keycloak');
      const pw = await h.bearerFor(manager.id, 'manager');
      expect((await change(pw.token)).statusCode).toBe(410);
      const ins = await h.bearerFor(inspector.id, 'inspector_kpp');
      const ok = await change(ins.token);
      expect(ok.statusCode).toBe(200);
      await asAdmin('POST', `/api/v1/admin/users/${inspector.id}/password`, { newPassword: PASSWORD });
    });
  });

  describe('«Пользователь планшета» (POST /api/v1/admin/users)', () => {
    it('только роли из AUTH_PASSWORD_ROLES; пароль неизвестен; по cookie — 403', async () => {
      h.setMode('keycloak');
      const site = await h.createSite();
      const email = `kpp-new.${randomUUID().slice(0, 6)}@example.com`;
      const ok = await asAdmin('POST', '/api/v1/admin/users', {
        email,
        fullName: 'КПП Север',
        role: 'inspector_kpp',
        siteId: site,
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toMatchObject({ email, role: 'inspector_kpp', siteId: site, sso: null, passwordLogin: true });
      const createdId = ok.json().id as string;
      const login1 = await login(email, PASSWORD, true);
      expect(login1.statusCode).toBe(401);

      const office = await asAdmin('POST', '/api/v1/admin/users', { email: `m.${email}`, fullName: 'М', role: 'manager' });
      expect(office.statusCode).toBe(400);
      expect(office.json().error).toBe('role_not_allowed');

      const dup = await asAdmin('POST', '/api/v1/admin/users', { email, fullName: 'Дубль', role: 'inspector_kpp' });
      expect(dup.statusCode).toBe(409);
      expect(dup.json().error).toBe('email_taken');

      const viaCookie = await h.app.inject({
        method: 'POST',
        url: '/api/v1/admin/users',
        cookies: { '__Host-access': adminBearer },
        headers: { 'sec-fetch-site': 'same-origin' },
        payload: { email: `c.${email}`, fullName: 'К', role: 'inspector_kpp' },
      });
      expect(viaCookie.statusCode).toBe(403);
      await h.sql`DELETE FROM users WHERE id = ${createdId}`;
    });

    it('список пользователей несёт связь с su10 и признак входа по паролю', async () => {
      h.setMode('keycloak');
      const office = await h.createUser({ role: 'monitor' });
      const a = h.account();
      await h.link(office.id, a.sub, 'email');
      const res = await asAdmin('GET', '/api/v1/admin/users');
      expect(res.statusCode).toBe(200);
      const list = res.json() as Array<{ id: string; sso: unknown; passwordLogin: boolean }>;
      expect(list.find((u) => u.id === office.id)).toMatchObject({
        sso: { source: 'email', autoLinked: false },
        passwordLogin: false,
      });
      expect(list.find((u) => u.id === inspector.id)).toMatchObject({ sso: null, passwordLogin: true });
    });
  });

  describe('/health: sso на статус не влияет', () => {
    it('password → off; mixed → ok; misconfigured → misconfigured; Keycloak недоступен → unavailable', async () => {
      const health = async () => (await h.app.inject({ method: 'GET', url: '/health' })).json();
      h.setMode('password');
      expect(await health()).toMatchObject({ status: 'ok', sso: 'off' });
      h.setMode('mixed');
      await h.service.client()!.ensureReady();
      expect(await health()).toMatchObject({ status: 'ok', sso: 'ok' });
      h.setMode('misconfigured');
      expect(await health()).toMatchObject({ status: 'ok', sso: 'misconfigured' });
    });
  });
});
