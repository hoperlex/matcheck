/**
 * Выход: POST /api/v1/auth/logout (веб и планшет) и GET /api/auth/oidc/end-session
 * — на реальном PostgreSQL и фейке Keycloak.
 *
 * Требования плана: выход идемпотентен и сам опознаёт сессию по refresh-cookie;
 * гасит только сессию, из которой начат (иначе 409 session_changed); повтор
 * после потерянного ответа подтверждает тот же выход; в su10 уходим только
 * после локального выхода; id_token — из серверной записи о выходе, найденной
 * по cookie, и одноразовый; выход планшета — прежний побайтно.
 *
 * Запуск: TEST_DATABASE_URL=… npx vitest run test/integration/sso-logout.int.test.ts
 */
import { vi, afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

vi.hoisted(() => {
  if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  process.env.COOKIE_SECURE = 'true';
  process.env.PUBLIC_BASE_URL = 'https://mat.su10.test';
  process.env.APP_FIELD_ENCRYPTION_KEYS = '{"v1":"bWF0Y2hlY2stc3NvLXRlc3Qta2V5LTAxMjM0NTY3ODk="}';
  process.env.AUTH_BACKOFF_BASE_MS = '1';
});

import { randomBytes } from 'node:crypto';
import { signAccessToken } from '../../src/domain/auth/jwt.js';
import { createSessionAndRefresh } from '../../src/domain/auth/refresh.js';
import { resetSsoRuntimeForTests } from '../../src/domain/sso/oidc-session.js';
import { createSsoService, type SsoService } from '../../src/domain/sso/service.js';
import { KC_CLIENT_ID, KC_ISSUER, POST_LOGOUT_URI } from '../helpers/fake-keycloak.js';
import { clearedCookies, createHarness, type Harness } from '../helpers/sso-harness.js';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

const RT = '__Host-refresh';
const AT = '__Host-access';

suite('выход из портала и su10 (реальный PostgreSQL, фейк Keycloak)', () => {
  let h: Harness;

  const logout = (o: {
    cookie?: string;
    body?: Record<string, unknown>;
    bearer?: string;
    site?: boolean;
    mobile?: boolean;
  }) =>
    h.app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      cookies: o.cookie ? { [RT]: o.cookie } : {},
      headers: {
        ...(o.site === false ? {} : { 'sec-fetch-site': 'same-origin' }),
        ...(o.bearer ? { authorization: `Bearer ${o.bearer}` } : {}),
        ...(o.mobile ? { 'x-client-type': 'mobile' } : {}),
      },
      ...(o.body !== undefined ? { payload: o.body } : {}),
    });

  const endSession = (cookies: Record<string, string> = {}) =>
    h.app.inject({ method: 'GET', url: '/api/auth/oidc/end-session', cookies });

  const hintCount = async (sessionId: string) => {
    const [r] = await h.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM oidc_logout_hints WHERE session_id = ${sessionId}`;
    return r!.n;
  };

  const sso = async () => {
    const u = await h.createUser();
    const account = h.account();
    const s = await h.ssoSession(u.id, account);
    return { userId: u.id, account, ...s };
  };

  beforeAll(async () => {
    h = await createHarness('mixed');
  });

  afterAll(async () => {
    await h?.close();
  });

  beforeEach(() => {
    h.setMode('mixed');
    h.kc.reset();
    resetSsoRuntimeForTests();
  });

  describe('веб: POST /api/v1/auth/logout', () => {
    it('живая SSO-сессия: ok + endSessionUrl, сессия и oidc_sessions погашены, подсказка выхода записана, cookie очищены', async () => {
      const s = await sso();
      const res = await logout({ cookie: s.token, body: { sessionId: s.sessionId } });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true, endSessionUrl: '/api/auth/oidc/end-session' });
      expect(await h.sessionAlive(s.sessionId)).toBe(false);
      expect(await h.oidcRow(s.sessionId)).toBeNull();
      expect(await hintCount(s.sessionId)).toBe(1);
      const [hint] = await h.sql<{ ttl: number; enc: string }[]>`
        SELECT EXTRACT(epoch FROM expires_at - clock_timestamp())::float AS ttl, id_token_enc AS enc
        FROM oidc_logout_hints WHERE session_id = ${s.sessionId}`;
      expect(hint!.ttl).toBeGreaterThan(590);
      expect(hint!.ttl).toBeLessThanOrEqual(600);
      expect(hint!.enc).not.toContain(s.idToken);
      expect(clearedCookies(res)).toEqual(expect.arrayContaining([RT, AT]));
      expect(await h.events(s.userId, 'logout')).toHaveLength(1);
    });

    it('повтор после потерянного ответа (сессия погашена этим выходом) → тот же ok + endSessionUrl', async () => {
      const s = await sso();
      const first = await logout({ cookie: s.token, body: { sessionId: s.sessionId } });
      const again = await logout({ cookie: s.token, body: { sessionId: s.sessionId } });
      expect(again.statusCode).toBe(200);
      expect(again.json()).toEqual(first.json());
      expect(await hintCount(s.sessionId)).toBe(1);
      expect(await h.events(s.userId, 'logout')).toHaveLength(1);
    });

    it('нет cookie → 401; неизвестная cookie → 401', async () => {
      const none = await logout({ body: {} });
      expect(none.statusCode).toBe(401);
      expect(none.json().error).toBe('unauthorized');
      const unknown = await logout({ cookie: randomBytes(32).toString('base64url'), body: {} });
      expect(unknown.statusCode).toBe(401);
    });

    it('sessionId не совпал с сессией cookie (в браузере уже вошёл другой) → 409 session_changed, ничего не погашено', async () => {
      const a = await sso();
      const b = await sso();
      const res = await logout({ cookie: b.token, body: { sessionId: a.sessionId } });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: 'session_changed' });
      expect(res.headers['set-cookie']).toBeUndefined();
      expect(await h.sessionAlive(a.sessionId)).toBe(true);
      expect(await h.sessionAlive(b.sessionId)).toBe(true);
    });

    it('sid Bearer не совпал с сессией cookie → 409 session_changed', async () => {
      const a = await sso();
      const b = await sso();
      const bearerA = await signAccessToken({ sub: a.userId, role: 'manager', sid: a.sessionId, aal: 'aal1' });
      const res = await logout({ cookie: b.token, bearer: bearerA, body: {} });
      expect(res.statusCode).toBe(409);
      expect(await h.sessionAlive(b.sessionId)).toBe(true);
    });

    it('просроченный Bearer той же сессии выходу не мешает', async () => {
      const s = await sso();
      const res = await logout({ cookie: s.token, bearer: 'not.a.jwt', body: { sessionId: s.sessionId } });
      expect(res.statusCode).toBe(200);
      expect(await h.sessionAlive(s.sessionId)).toBe(false);
    });

    it('парольная сессия веба → ok без endSessionUrl', async () => {
      const u = await h.createUser();
      const issued = await createSessionAndRefresh(u.id, undefined, undefined);
      const res = await logout({ cookie: issued.token, body: { sessionId: issued.sessionId } });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true });
      expect(await h.sessionAlive(issued.sessionId)).toBe(false);
    });

    it('вкладка старой сборки (POST без тела, только cookie) → выход её сессии, не 500', async () => {
      const s = await sso();
      const res = await logout({ cookie: s.token });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true, endSessionUrl: '/api/auth/oidc/end-session' });
      expect(await h.sessionAlive(s.sessionId)).toBe(false);
    });

    it('«Выйти везде» гасит все SSO-сессии человека, а сессию планшета — нет', async () => {
      const s = await sso();
      const other = await h.ssoSession(s.userId, s.account);
      const tablet = await createSessionAndRefresh(s.userId, undefined, undefined);
      const res = await logout({ cookie: s.token, body: { sessionId: s.sessionId, everywhere: true } });
      expect(res.statusCode).toBe(200);
      expect(await h.sessionAlive(s.sessionId)).toBe(false);
      expect(await h.sessionAlive(other.sessionId)).toBe(false);
      expect(await h.oidcRow(other.sessionId)).toBeNull();
      expect(await h.sessionAlive(tablet.sessionId)).toBe(true);
    });

    it('CSRF: выход по cookie без Sec-Fetch-Site/Origin → 403 csrf_origin, сессия жива', async () => {
      const s = await sso();
      const res = await logout({ cookie: s.token, body: { sessionId: s.sessionId }, site: false });
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('csrf_origin');
      expect(await h.sessionAlive(s.sessionId)).toBe(true);
    });
  });

  describe('GET /api/auth/oidc/end-session', () => {
    const target = (res: Awaited<ReturnType<typeof endSession>>) => new URL(String(res.headers.location));

    it('сессия ещё жива → /login?sso_error=logout_incomplete, сессию не гасит, cookie не трогает', async () => {
      const s = await sso();
      const res = await endSession({ [RT]: s.token });
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe('/login?sso_error=logout_incomplete');
      expect(await h.sessionAlive(s.sessionId)).toBe(true);
      expect(res.headers['set-cookie']).toBeUndefined();
    });

    it('после выхода: подсказка id_token берётся по cookie ЭТОЙ сессии, одноразово', async () => {
      const a = await sso();
      const b = await sso();
      await logout({ cookie: a.token, body: { sessionId: a.sessionId } });
      await logout({ cookie: b.token, body: { sessionId: b.sessionId } });

      const res = await endSession({ [RT]: a.token });
      expect(res.statusCode).toBe(302);
      const url = target(res);
      expect(`${url.origin}${url.pathname}`).toBe(`${KC_ISSUER}/protocol/openid-connect/logout`);
      expect(url.searchParams.get('id_token_hint')).toBe(a.idToken);
      expect(url.searchParams.get('client_id')).toBe(KC_CLIENT_ID);
      expect(url.searchParams.get('post_logout_redirect_uri')).toBe(POST_LOGOUT_URI);
      expect(url.searchParams.get('state')).toBe('logged_out');
      expect(clearedCookies(res)).toEqual(expect.arrayContaining([RT, AT]));
      expect(await hintCount(a.sessionId)).toBe(0);
      expect(await hintCount(b.sessionId)).toBe(1);

      // Второй раз подсказки нет: su10 спросит подтверждение.
      const again = await endSession({ [RT]: a.token });
      expect(target(again).searchParams.get('id_token_hint')).toBeNull();
    });

    it('подсказка истекла (10 минут) → переход без id_token_hint', async () => {
      const s = await sso();
      await logout({ cookie: s.token, body: { sessionId: s.sessionId } });
      await h.sql`UPDATE oidc_logout_hints SET expires_at = clock_timestamp() - interval '1 second'
        WHERE session_id = ${s.sessionId}`;
      const res = await endSession({ [RT]: s.token });
      expect(res.statusCode).toBe(302);
      expect(target(res).searchParams.get('id_token_hint')).toBeNull();
      expect(target(res).searchParams.get('client_id')).toBe(KC_CLIENT_ID);
    });

    it('страница «Нет доступа»: подсказка — из одноразовой cookie отказа', async () => {
      // Отказ на продлении ставит cookie подсказки (см. sso-refresh: 403 sso_no_access).
      const s = await sso();
      await h.setOidc(s.sessionId, { checkedAgo: 200 });
      h.kc.refreshResponse = { roles: ['view'] };
      const denied = await h.refresh(s.token);
      expect(denied.statusCode).toBe(403);
      const idt = (denied.cookies as Array<{ name: string; value: string }>).find((c) => c.name === '__Host-mc_sso_idt')!;
      const res = await endSession({ '__Host-mc_sso_idt': idt.value });
      expect(target(res).searchParams.get('id_token_hint')).toBe(s.idToken);
      expect(clearedCookies(res)).toContain('__Host-mc_sso_idt');
    });

    it('без cookie вовсе → переход в su10 без подсказки (сессий matcheck не касается)', async () => {
      const res = await endSession();
      expect(res.statusCode).toBe(302);
      expect(target(res).searchParams.get('id_token_hint')).toBeNull();
    });

    describe('Keycloak недоступен в момент перехода: подсказка не теряется', () => {
      /** Сервис с «холодным» клиентом: discovery ещё не выполнен (у общего он уже ready). */
      let original: SsoService;
      let cold: SsoService;
      beforeEach(() => {
        original = h.app.sso;
        const c = createSsoService({
          db: h.db,
          log: { info() {}, warn() {}, error() {} },
          config: () => h.cfg(),
          fetchImpl: h.kc.fetch,
        });
        cold = { ...c, start() {} };
        (h.app as unknown as { sso: SsoService }).sso = cold;
      });
      afterEach(() => {
        (h.app as unknown as { sso: SsoService }).sso = original;
        cold.stop();
      });

      it('после выхода: discovery упал → logout_incomplete, запись oidc_logout_hints цела; Keycloak вернулся → su10 с id_token_hint', async () => {
        const s = await sso();
        expect((await logout({ cookie: s.token, body: { sessionId: s.sessionId } })).statusCode).toBe(200);
        h.kc.faults.discovery = 'network';
        const down = await endSession({ [RT]: s.token });
        expect(down.statusCode).toBe(302);
        expect(down.headers.location).toBe('/login?sso_error=logout_incomplete');
        expect(down.headers['set-cookie']).toBeUndefined();
        expect(await hintCount(s.sessionId)).toBe(1);

        h.kc.faults.discovery = 'ok';
        const up = await endSession({ [RT]: s.token });
        expect(`${target(up).origin}${target(up).pathname}`).toBe(`${KC_ISSUER}/protocol/openid-connect/logout`);
        expect(target(up).searchParams.get('id_token_hint')).toBe(s.idToken);
        expect(await hintCount(s.sessionId)).toBe(0);
      });

      it('страница «Нет доступа»: discovery упал → cookie отказа не гасится; повтор берёт подсказку из неё', async () => {
        const s = await sso();
        await h.setOidc(s.sessionId, { checkedAgo: 200 });
        h.kc.refreshResponse = { roles: ['view'] };
        // Отказ выдаёт общий (тёплый) сервис: подмена касается только end-session.
        (h.app as unknown as { sso: SsoService }).sso = original;
        const denied = await h.refresh(s.token);
        (h.app as unknown as { sso: SsoService }).sso = cold;
        expect(denied.statusCode).toBe(403);
        const idt = (denied.cookies as Array<{ name: string; value: string }>).find(
          (c) => c.name === '__Host-mc_sso_idt',
        )!;

        h.kc.faults.discovery = 'network';
        const down = await endSession({ '__Host-mc_sso_idt': idt.value });
        expect(down.headers.location).toBe('/login?sso_error=logout_incomplete');
        expect(clearedCookies(down)).not.toContain('__Host-mc_sso_idt');

        h.kc.faults.discovery = 'ok';
        const up = await endSession({ '__Host-mc_sso_idt': idt.value });
        expect(target(up).searchParams.get('id_token_hint')).toBe(s.idToken);
        expect(clearedCookies(up)).toContain('__Host-mc_sso_idt');
      });
    });
  });

  describe('планшет: выход прежний побайтно', () => {
    it('живой access-токен → 200 {"ok":true}, сессия погашена; заголовки Sec-Fetch-* не нужны', async () => {
      const u = await h.createUser({ role: 'inspector_kpp' });
      const issued = await createSessionAndRefresh(u.id, undefined, undefined);
      const access = await signAccessToken({ sub: u.id, role: 'inspector_kpp', sid: issued.sessionId, aal: 'aal1' });
      const res = await logout({ mobile: true, bearer: access, site: false });
      expect(res.statusCode).toBe(200);
      expect(res.payload).toBe('{"ok":true}');
      expect(await h.sessionAlive(issued.sessionId)).toBe(false);
      expect(await h.events(u.id, 'logout')).toHaveLength(1);
    });

    it('мёртвый токен → 401 {"error":"unauthorized"} — как до единого входа (глобальный гард)', async () => {
      const u = await h.createUser({ role: 'inspector_kpp' });
      const issued = await createSessionAndRefresh(u.id, undefined, undefined);
      const access = await signAccessToken({ sub: u.id, role: 'inspector_kpp', sid: issued.sessionId, aal: 'aal1' });
      await h.sql`UPDATE sessions SET invalidated_at = now() WHERE id = ${issued.sessionId}`;
      const res = await logout({ mobile: true, bearer: access, site: false });
      expect(res.statusCode).toBe(401);
      expect(res.payload).toBe('{"error":"unauthorized"}');
      const none = await logout({ mobile: true, site: false });
      expect(none.statusCode).toBe(401);
      expect(none.payload).toBe('{"error":"unauthorized"}');
    });
  });
});
