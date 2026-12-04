/**
 * Сквозные сценарии 2 и 3 плана единого входа — API-часть (веб-часть: смена
 * аккаунта во вкладке и базы IndexedDB — в тестах apps/web).
 *
 * Всё через боевые маршруты: вход — полным потоком /api/auth/oidc/login →
 * su10 (фейк) → /api/auth/oidc/callback; сверка — сервисом с фейком Admin API.
 * Браузер моделируется явно: какая cookie у него на руках в каждый момент.
 *
 * Запуск: TEST_DATABASE_URL=… npx vitest run test/integration/sso-scenarios.int.test.ts
 */
import { randomUUID } from 'node:crypto';
import { vi, afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

vi.hoisted(() => {
  if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  process.env.COOKIE_SECURE = 'true';
  process.env.PUBLIC_BASE_URL = 'https://mat.su10.test';
  process.env.APP_FIELD_ENCRYPTION_KEYS = '{"v1":"bWF0Y2hlY2stc3NvLXRlc3Qta2V5LTAxMjM0NTY3ODk="}';
  process.env.REFRESH_REUSE_GRACE_SECONDS = '60';
  process.env.AUTH_BACKOFF_BASE_MS = '1';
});

import { resetSsoRuntimeForTests } from '../../src/domain/sso/oidc-session.js';
import { memberOf, type KcAccount } from '../helpers/fake-keycloak.js';
import { clearedCookies, cookieOf, createHarness, sidOf, type Harness } from '../helpers/sso-harness.js';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

const RT = '__Host-refresh';
const AT = '__Host-access';

suite('сквозные сценарии единого входа (API)', () => {
  let h: Harness;

  /** Офисный пользователь, вошедший через su10: его cookie и id сессии. */
  const signedIn = async (jar: Record<string, string> = {}) => {
    const u = await h.createUser({ email: `e2e.${randomUUID().slice(0, 8)}@su10.ru` });
    const account: KcAccount = h.account({ email: u.email, emailVerified: true });
    const { callback } = await h.oidcLogin(account, { jar });
    expect(callback!.headers.location).toBe('/');
    const refresh = cookieOf(callback!, RT)!.value;
    const access = cookieOf(callback!, AT)!.value;
    return { userId: u.id, account, refresh, access, sessionId: sidOf(access) };
  };

  const sessionsAlive = async (userId: string) => {
    const [r] = await h.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM sessions WHERE user_id = ${userId} AND invalidated_at IS NULL`;
    return r!.n;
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

  describe('сценарий 2: потерянный ответ refresh во время перепроверки группы', () => {
    /** Шаги, общие для обоих исходов: вход, refresh (ответ потерян), сверка без человека. */
    const lostRefreshThenSync = async () => {
      const a = await signedIn();
      const lost = await h.refresh(a.refresh);
      expect(lost.statusCode).toBe(200);
      const t1 = cookieOf(lost, RT)!.value;
      // Сверка группы не нашла человека → «перепроверить» (не убийство).
      h.kc.members = [memberOf(h.account())];
      const sync = await h.service.sync.run();
      expect(sync.kind === 'ok' && sync.result.recheck).toBeGreaterThanOrEqual(1);
      expect(await h.sessionAlive(a.sessionId)).toBe(true);
      expect((await h.oidcRow(a.sessionId))!.recheck_requested_at).not.toBeNull();
      return { a, t1 };
    };

    it('роль в su10 есть: повтор старого токена сам проводит перепроверку и получает ту же замену — без 503 и без reuse', async () => {
      const { a, t1 } = await lostRefreshThenSync();
      // Браузер не получил ответ и повторяет СТАРЫЙ токен в grace-окне.
      const replay = await h.refresh(a.refresh, { idle: 2 });
      expect(replay.statusCode).toBe(200);
      expect(cookieOf(replay, RT)!.value).toBe(t1);
      expect(h.kc.calls.refresh).toBe(1);
      expect(await h.events(a.userId, 'refresh_reuse_detected')).toHaveLength(0);
      // Дальше всё штатно: замена продлевается обычным путём.
      const next = await h.refresh(t1, { idle: 2 });
      expect(next.statusCode).toBe(200);
      expect(await h.sessionAlive(a.sessionId)).toBe(true);
    });

    it('роли в su10 нет: тот же повтор → 403 sso_no_access, сессия погашена, подсказка выхода выдана', async () => {
      const { a, t1 } = await lostRefreshThenSync();
      h.kc.refreshResponse = { roles: [] };
      const replay = await h.refresh(a.refresh, { idle: 2 });
      expect(replay.statusCode).toBe(403);
      expect(replay.json()).toEqual({ error: 'sso_no_access' });
      expect(cookieOf(replay, '__Host-mc_sso_idt')?.value).toBeTruthy();
      expect(await h.sessionAlive(a.sessionId)).toBe(false);
      expect(await h.oidcRow(a.sessionId)).toBeNull();
      // Замена тоже мертва: доступ закрыт целиком, а не до следующего refresh.
      expect((await h.refresh(t1)).statusCode).toBe(401);
      expect(await h.events(a.userId, 'refresh_reuse_detected')).toHaveLength(0);
    });
  });

  describe('сценарий 3: потерянный ответ logout, во второй вкладке входит другой человек', () => {
    it('повтор выхода → 409 session_changed, сессия и cookie B целы; запоздалый 401 от A cookie не трогает', async () => {
      // Вкладка 1: вошёл A. Браузер держит cookie A.
      const a = await signedIn();
      let browserCookie = a.refresh;

      // A нажал «Выйти»: сервер погасил A, но ответ (с очисткой cookie) потерян.
      const lostLogout = await h.app.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        cookies: { [RT]: browserCookie },
        headers: { 'sec-fetch-site': 'same-origin' },
        payload: { sessionId: a.sessionId },
      });
      expect(lostLogout.statusCode).toBe(200);
      expect(await h.sessionAlive(a.sessionId)).toBe(false);

      // До ответа на выход вкладка 1 успела отправить refresh со старой cookie A.
      const lateRefresh = h.refresh(a.refresh);

      // Вкладка 2: входит B. Браузер ещё шлёт cookie A — новый вход её заменяет.
      const b = await signedIn({ [RT]: browserCookie });
      browserCookie = b.refresh;
      expect(b.userId).not.toBe(a.userId);

      // Повтор выхода из вкладки 1: тело — sessionId A, cookie уже B, Bearer нет.
      const retry = await h.app.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        cookies: { [RT]: browserCookie },
        headers: { 'sec-fetch-site': 'same-origin' },
        payload: { sessionId: a.sessionId },
      });
      expect(retry.statusCode).toBe(409);
      expect(retry.json()).toEqual({ error: 'session_changed' });
      expect(retry.headers['set-cookie']).toBeUndefined();
      expect(await h.sessionAlive(b.sessionId)).toBe(true);

      // С Bearer A — тот же отказ.
      const withBearer = await h.app.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        cookies: { [RT]: browserCookie },
        headers: { 'sec-fetch-site': 'same-origin', authorization: `Bearer ${a.access}` },
        payload: { sessionId: a.sessionId },
      });
      expect(withBearer.statusCode).toBe(409);
      expect(await h.sessionAlive(b.sessionId)).toBe(true);

      // Запоздалый 401 на refresh A: в ответе нет очистки cookie — cookie B живёт.
      const late = await lateRefresh;
      expect(late.statusCode).toBe(401);
      expect(late.headers['set-cookie']).toBeUndefined();
      expect(clearedCookies(late)).toEqual([]);

      // Вкладка 1 переключается на B: продление по cookie браузера — это B.
      const asB = await h.refresh(browserCookie);
      expect(asB.statusCode).toBe(200);
      const accessB = asB.json().accessToken as string;
      const sub = JSON.parse(Buffer.from(accessB.split('.')[1]!, 'base64url').toString('utf8')).sub;
      expect(sub).toBe(b.userId);
      expect(await sessionsAlive(b.userId)).toBe(1);
      expect(await sessionsAlive(a.userId)).toBe(0);

      // Выход из su10 после выхода A — подсказка A, не B (повтор подтверждает именно выход A).
      const endA = await h.app.inject({ method: 'GET', url: '/api/auth/oidc/end-session', cookies: { [RT]: a.refresh } });
      expect(endA.statusCode).toBe(302);
      expect(new URL(String(endA.headers.location)).searchParams.get('id_token_hint')).toBeTruthy();
      // А по cookie B (живая сессия) выхода из su10 нет.
      const endB = await h.app.inject({ method: 'GET', url: '/api/auth/oidc/end-session', cookies: { [RT]: browserCookie } });
      expect(endB.headers.location).toBe('/login?sso_error=logout_incomplete');
      expect(await h.sessionAlive(b.sessionId)).toBe(true);
    });
  });
});
