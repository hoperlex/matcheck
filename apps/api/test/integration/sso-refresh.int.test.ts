/**
 * Продление SSO-сессии (POST /api/v1/auth/refresh): фаза А (перепроверка в
 * Keycloak под лизом) и фаза Б (политика под блокировкой ротации) — на
 * реальном PostgreSQL и фейке Keycloak.
 *
 * Время двигается не sleep, а прямыми UPDATE времён в БД (kc_checked_at,
 * revoked_at и т. п.): grace-окно (REFRESH_REUSE_GRACE_SECONDS=60), свежесть
 * проверки (OIDC_RECHECK_SEC=300) и офлайн-бюджет (OIDC_MAX_OFFLINE_SEC=3600)
 * считает сама БД по clock_timestamp().
 *
 * Запуск: TEST_DATABASE_URL=… npx vitest run test/integration/sso-refresh.int.test.ts
 */
import { randomUUID } from 'node:crypto';
import { vi, afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

vi.hoisted(() => {
  if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  process.env.COOKIE_SECURE = 'true';
  process.env.PUBLIC_BASE_URL = 'https://mat.su10.test';
  process.env.APP_FIELD_ENCRYPTION_KEYS = '{"v1":"bWF0Y2hlY2stc3NvLXRlc3Qta2V5LTAxMjM0NTY3ODk="}';
  process.env.REFRESH_REUSE_GRACE_SECONDS = '60';
  process.env.AUTH_BACKOFF_BASE_MS = '1';
});

import { sha256Hex } from '../../src/domain/auth/crypto.js';
import { revokeBySessionId, rotateRefreshToken } from '../../src/domain/auth/refresh.js';
import { adminUnlinkUser } from '../../src/domain/sso/identity.js';
import { resetSsoRuntimeForTests } from '../../src/domain/sso/oidc-session.js';
import { PORTAL_URL, type KcAccount } from '../helpers/fake-keycloak.js';
import { clearedCookies, cookieOf, createHarness, PASSWORD, ttlOf, type Harness } from '../helpers/sso-harness.js';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

const RT = '__Host-refresh';
const AT = '__Host-access';

suite('POST /auth/refresh для SSO-сессии (реальный PostgreSQL, фейк Keycloak)', () => {
  let h: Harness;
  let adminBearer: string;

  type S = { userId: string; account: KcAccount; sessionId: string; token: string; kcRefresh: string; idToken: string };
  const fresh = async (role: 'manager' | 'observer' | 'monitor' = 'manager'): Promise<S> => {
    const u = await h.createUser({ role });
    const account = h.account();
    const s = await h.ssoSession(u.id, account);
    return { userId: u.id, account, ...s };
  };
  const newTokenOf = (res: Awaited<ReturnType<Harness['refresh']>>) => cookieOf(res, RT)!.value;

  beforeAll(async () => {
    h = await createHarness('mixed');
    const admin = await h.createUser({ role: 'admin' });
    adminBearer = (await h.bearerFor(admin.id, 'admin')).token;
  });

  afterAll(async () => {
    await h?.close();
  });

  beforeEach(() => {
    h.setMode('mixed');
    h.kc.reset();
    resetSsoRuntimeForTests();
    h.logLines.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // ─── Срок access-токена ─────────────────────────────────────────────────

  describe('срок access-токена', () => {
    it('свежая сессия: 200, срок = остаток свежести (≤ 300 с), Keycloak не трогается', async () => {
      const s = await fresh();
      const res = await h.refresh(s.token);
      expect(res.statusCode).toBe(200);
      const body = res.json() as { accessToken: string; expiresIn: number };
      expect(body.expiresIn).toBeGreaterThanOrEqual(295);
      expect(body.expiresIn).toBeLessThanOrEqual(300);
      expect(ttlOf(body.accessToken)).toBe(body.expiresIn);
      expect(cookieOf(res, AT)?.maxAge).toBe(body.expiresIn);
      expect(h.kc.calls.refresh).toBe(0);
      expect(await h.tokenRevoked(s.token)).toBe(true);
    });

    it('остаток свежести 121 с — выдаётся без похода в Keycloak, срок не короче 120 с', async () => {
      const s = await fresh();
      await h.setOidc(s.sessionId, { checkedAgo: 179 });
      const res = await h.refresh(s.token);
      expect(res.statusCode).toBe(200);
      expect(res.json().expiresIn).toBeGreaterThanOrEqual(120);
      expect(res.json().expiresIn).toBeLessThanOrEqual(121);
      expect(h.kc.calls.refresh).toBe(0);
    });

    it('остаток свежести < 120 с — сначала перепроверка, затем полный срок; токена короче 120 с нет', async () => {
      const s = await fresh();
      await h.setOidc(s.sessionId, { checkedAgo: 185 });
      const res = await h.refresh(s.token);
      expect(res.statusCode).toBe(200);
      expect(res.json().expiresIn).toBeGreaterThanOrEqual(295);
      expect(h.kc.calls.refresh).toBe(1);
    });

    it('офлайн-бюджет < 120 с — 503 sso_unavailable, а не токен на 110 с', async () => {
      const s = await fresh();
      await h.setOidc(s.sessionId, { checkedAgo: 3490 });
      h.kc.faults.refresh_token = '5xx';
      const res = await h.refresh(s.token);
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ error: 'sso_unavailable' });
    });
  });

  // ─── Хук политики: одна политика для ротации и replay ───────────────────

  describe('политика применяется и к replay', () => {
    it('режим password + SSO-сессия: повтор старого токена в grace-окне → 401 sso_required, сессия погашена', async () => {
      const s = await fresh();
      const first = await h.refresh(s.token);
      expect(first.statusCode).toBe(200);
      // Контроль: в mixed тот же повтор — штатный replay с той же заменой.
      const replayOk = await h.refresh(s.token);
      expect(replayOk.statusCode).toBe(200);
      expect(newTokenOf(replayOk)).toBe(newTokenOf(first));

      h.setMode('password');
      const replay = await h.refresh(s.token);
      expect(replay.statusCode).toBe(401);
      expect(replay.json()).toEqual({ error: 'sso_required' });
      expect(replay.headers['set-cookie']).toBeUndefined();
      expect(await h.sessionAlive(s.sessionId)).toBe(false);
      expect(await h.oidcRow(s.sessionId)).toBeNull();
      const denied = await h.events(s.userId, 'sso_recheck_denied');
      expect(denied.map((e) => e.meta.reason)).toEqual(['sso_disabled']);
    });
  });

  // ─── Лиз перепроверки ───────────────────────────────────────────────────

  describe('лиз перепроверки', () => {
    it('лиз занят соседним запросом → 503 sso_recheck_pending, Retry-After: 1, без ротации и без Keycloak', async () => {
      const s = await fresh();
      await h.setOidc(s.sessionId, { checkedAgo: 200, leaseFor: 10 });
      const res = await h.refresh(s.token);
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ error: 'sso_recheck_pending' });
      expect(res.headers['retry-after']).toBe('1');
      expect(res.headers['set-cookie']).toBeUndefined();
      expect(await h.tokenRevoked(s.token)).toBe(false);
      expect(await h.tokenCount(s.sessionId)).toBe(1);
      expect(await h.sessionAlive(s.sessionId)).toBe(true);
      expect(h.kc.calls.refresh).toBe(0);
    });

    it('параллельные продления: в Keycloak — один refresh; второй ждёт (503) и затем получает ту же замену', async () => {
      const s = await fresh();
      await h.setOidc(s.sessionId, { checkedAgo: 200 });
      const held = h.kc.holdNextRefresh();
      const first = h.refresh(s.token);
      await held.reached;
      const second = await h.refresh(s.token);
      expect(second.statusCode).toBe(503);
      expect(second.json().error).toBe('sso_recheck_pending');
      held.release();
      const firstRes = await first;
      expect(firstRes.statusCode).toBe(200);
      // Веб повторяет через секунду — тем же токеном: это replay, а не кража.
      const retry = await h.refresh(s.token);
      expect(retry.statusCode).toBe(200);
      expect(newTokenOf(retry)).toBe(newTokenOf(firstRes));
      expect(h.kc.calls.refresh).toBe(1);
      expect(await h.events(s.userId, 'refresh_reuse_detected')).toHaveLength(0);
    });

    it('лиз перехвачен, пока шёл запрос в Keycloak: успех чужим лизом не пишется', async () => {
      const s = await fresh();
      await h.setOidc(s.sessionId, { checkedAgo: 200 });
      const before = (await h.oidcRow(s.sessionId))!;
      const held = h.kc.holdNextRefresh();
      const pending = h.refresh(s.token);
      await held.reached;
      const mine = (await h.oidcRow(s.sessionId))!.recheck_lease_token as string;
      expect(mine).toBeTruthy();
      const thief = randomUUID();
      await h.sql`UPDATE oidc_sessions SET recheck_lease_token = ${thief},
        recheck_lease_until = clock_timestamp() + interval '10 seconds' WHERE session_id = ${s.sessionId}`;
      held.release();
      const res = await pending;
      const after = (await h.oidcRow(s.sessionId))!;
      expect(after.kc_checked_at).toEqual(before.kc_checked_at);
      expect(after.refresh_token_enc).toBe(before.refresh_token_enc);
      expect(after.recheck_lease_token).toBe(thief);
      // Проверка не засчитана: свежести < 120 с, лиз чужой — временный отказ.
      expect(res.statusCode).toBe(503);
      expect(res.json().error).toBe('sso_recheck_pending');
      expect(await h.sessionAlive(s.sessionId)).toBe(true);
    });

    it('лиз перехвачен: и отказ Keycloak (invalid_grant) чужим лизом не гасит сессию', async () => {
      const s = await fresh();
      await h.setOidc(s.sessionId, { checkedAgo: 200 });
      h.kc.faults.refresh_token = 'invalid_grant';
      const held = h.kc.holdNextRefresh();
      const pending = h.refresh(s.token);
      await held.reached;
      await h.sql`UPDATE oidc_sessions SET recheck_lease_token = ${randomUUID()},
        recheck_lease_until = clock_timestamp() + interval '10 seconds' WHERE session_id = ${s.sessionId}`;
      held.release();
      const res = await pending;
      expect(res.statusCode).toBe(503);
      expect((await h.oidcRow(s.sessionId))!.kc_denied).toBeNull();
      expect(await h.sessionAlive(s.sessionId)).toBe(true);
    });
  });

  // ─── Keycloak недоступен ─────────────────────────────────────────────────

  describe('Keycloak недоступен', () => {
    it('срок = остаток офлайн-бюджета, затем 503 sso_unavailable без ротации; после восстановления — полный срок', async () => {
      const s = await fresh();
      await h.setOidc(s.sessionId, { checkedAgo: 3400 });
      h.kc.faults.refresh_token = '5xx';
      const r1 = await h.refresh(s.token);
      expect(r1.statusCode).toBe(200);
      expect(r1.json().expiresIn).toBeGreaterThanOrEqual(195);
      expect(r1.json().expiresIn).toBeLessThanOrEqual(200);
      const row = (await h.oidcRow(s.sessionId))!;
      expect(row.kc_outage_since).not.toBeNull();
      const t2 = newTokenOf(r1);

      // Прошло ещё 100 с: бюджета 100 с < 120 — временный отказ, токен цел.
      await h.setOidc(s.sessionId, { checkedAgo: 3500 });
      const callsBefore = h.kc.calls.refresh;
      const r2 = await h.refresh(t2);
      expect(r2.statusCode).toBe(503);
      expect(r2.json()).toEqual({ error: 'sso_unavailable' });
      expect(r2.headers['retry-after']).toBe('30');
      expect(await h.tokenRevoked(t2)).toBe(false);
      expect(await h.sessionAlive(s.sessionId)).toBe(true);
      // 30 с процесс помнит «недоступен» и Keycloak не молотит.
      expect(h.kc.calls.refresh).toBe(callsBefore);

      // Keycloak вернулся (память об отказе истекла).
      h.kc.faults.refresh_token = 'ok';
      resetSsoRuntimeForTests();
      const r3 = await h.refresh(t2);
      expect(r3.statusCode).toBe(200);
      expect(r3.json().expiresIn).toBeGreaterThanOrEqual(295);
      expect((await h.oidcRow(s.sessionId))!.kc_outage_since).toBeNull();
    });

    it('запрос «перепроверить» при недоступном Keycloak: бюджет — от последней УСПЕШНОЙ проверки, токен выдаётся', async () => {
      const s = await fresh();
      await h.setOidc(s.sessionId, { checkedAgo: 100, recheckRequestedAgo: 0 });
      const before = (await h.oidcRow(s.sessionId))!;
      h.kc.faults.refresh_token = 'timeout';
      const res = await h.refresh(s.token);
      expect(res.statusCode).toBe(200);
      expect(res.json().expiresIn).toBe(300);
      const after = (await h.oidcRow(s.sessionId))!;
      expect(after.kc_checked_at).toEqual(before.kc_checked_at);
      expect(after.recheck_requested_at).toEqual(before.recheck_requested_at);
      expect(after.kc_outage_since).not.toBeNull();
      expect(h.kc.calls.withoutSignal).toEqual([]);
    });

    it('invalid_client → /health sso: misconfigured, одна ошибка в журнале; токен из бюджета; после починки — ok', async () => {
      const s = await fresh();
      await h.setOidc(s.sessionId, { checkedAgo: 200 });
      h.kc.faults.refresh_token = 'invalid_client';
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
      const r1 = await h.refresh(s.token);
      expect(r1.statusCode).toBe(200);
      expect((await h.app.inject({ method: 'GET', url: '/health' })).json().sso).toBe('misconfigured');
      // Память «недоступен» истекла — снова invalid_client, но ошибка в журнале одна.
      vi.setSystemTime(Date.now() + 31_000);
      await h.setOidc(s.sessionId, { checkedAgo: 200 });
      const r2 = await h.refresh(newTokenOf(r1));
      expect(r2.statusCode).toBe(200);
      expect(h.kc.calls.refresh).toBe(2);
      const errors = h.logLines.filter((l) => l.includes('"level":50') && l.includes('invalid_client'));
      expect(errors).toHaveLength(1);
      vi.useRealTimers();

      h.kc.faults.refresh_token = 'ok';
      resetSsoRuntimeForTests();
      await h.setOidc(s.sessionId, { checkedAgo: 200 });
      const r3 = await h.refresh(newTokenOf(r2));
      expect(r3.statusCode).toBe(200);
      expect((await h.app.inject({ method: 'GET', url: '/health' })).json().sso).toBe('ok');
      // Секрет клиента и токены Keycloak в журнал не попали.
      const all = h.logLines.join('\n');
      expect(all).not.toContain(s.kcRefresh);
      expect(all).not.toContain('test-client-secret');
    });
  });

  // ─── Простой вкладки ─────────────────────────────────────────────────────

  describe('простой вкладки', () => {
    it('sso_idle: без поворота, без Keycloak и без очистки cookie; через 61 с тот же токен продлевается', async () => {
      const s = await fresh();
      await h.setOidc(s.sessionId, { checkedAgo: 200 });
      const activityBefore = (await h.oidcRow(s.sessionId))!.last_activity_at;
      const idle = await h.refresh(s.token, { idle: 1801 });
      expect(idle.statusCode).toBe(401);
      expect(idle.json()).toEqual({ error: 'sso_idle' });
      expect(idle.headers['set-cookie']).toBeUndefined();
      expect(await h.tokenRevoked(s.token)).toBe(false);
      expect(await h.tokenCount(s.sessionId)).toBe(1);
      expect(h.kc.calls.refresh).toBe(0);
      expect((await h.oidcRow(s.sessionId))!.last_activity_at).toEqual(activityBefore);

      // Прошла минута с лишним — больше grace-окна. Поворота не было, значит
      // предъявленный токен по-прежнему текущий, а не «украденный повтор».
      await h.shiftTime(s.sessionId, 61);
      const back = await h.refresh(s.token, { idle: 3 });
      expect(back.statusCode).toBe(200);
      expect(await h.sessionAlive(s.sessionId)).toBe(true);
      expect(await h.events(s.userId, 'refresh_reuse_detected')).toHaveLength(0);
      expect(h.kc.calls.refresh).toBe(1);
    });

    it('простой ровно на границе окна (1800 с) — ещё активен; нет заголовка — активен (вкладка до деплоя)', async () => {
      const s = await fresh();
      await h.setOidc(s.sessionId, { checkedAgo: 200 });
      const atEdge = await h.refresh(s.token, { idle: 1800 });
      expect(atEdge.statusCode).toBe(200);
      const t = await fresh();
      await h.setOidc(t.sessionId, { checkedAgo: 200 });
      const noHeader = await h.refresh(t.token);
      expect(noHeader.statusCode).toBe(200);
    });

    it('last_activity_at = max(прежнее, сейчас − простой): фоновое продление активность не продлевает', async () => {
      const s = await fresh();
      await h.setOidc(s.sessionId, { lastActivityAgo: 600 });
      const r = await h.refresh(s.token, { idle: 900 });
      expect(r.statusCode).toBe(200);
      const [row] = await h.sql<{ ago: number }[]>`
        SELECT EXTRACT(epoch FROM clock_timestamp() - last_activity_at)::float AS ago
        FROM oidc_sessions WHERE session_id = ${s.sessionId}`;
      expect(row!.ago).toBeGreaterThanOrEqual(599);
    });
  });

  // ─── replay при запросе «перепроверить» ─────────────────────────────────

  it('replay при запросе «перепроверить» сам проводит фазу А: ни 503 до конца окна, ни reuse_detected', async () => {
    const s = await fresh();
    const first = await h.refresh(s.token);
    expect(first.statusCode).toBe(200);
    // Ответ потерян; тем временем сверка группы попросила перепроверку.
    await h.setOidc(s.sessionId, { recheckRequestedAgo: 0 });
    const replay = await h.refresh(s.token);
    expect(replay.statusCode).toBe(200);
    expect(newTokenOf(replay)).toBe(newTokenOf(first));
    expect(h.kc.calls.refresh).toBe(1);
    const row = (await h.oidcRow(s.sessionId))!;
    expect(row.recheck_requested_at).not.toBeNull();
    expect(new Date(row.kc_checked_at).getTime()).toBeGreaterThan(new Date(row.recheck_requested_at!).getTime());
    expect(await h.events(s.userId, 'refresh_reuse_detected')).toHaveLength(0);
    expect(await h.events(s.userId, 'refresh_grace_replay')).toHaveLength(1);
  });

  // ─── Отозванный вне grace-окна: политика не откладывает гашение ─────────

  describe('родитель, отозванный за пределами grace-окна', () => {
    /** Ротация T0 → T1, затем отзыв T0 сдвигается за окно (60 с). */
    const rotatedAndAged = async () => {
      const s = await fresh();
      const r = await h.refresh(s.token);
      expect(r.statusCode).toBe(200);
      const t1 = newTokenOf(r);
      await h.sql`UPDATE refresh_tokens SET revoked_at = revoked_at - interval '61 seconds'
        WHERE token_hash = ${sha256Hex(s.token)}`;
      return { s, t1 };
    };

    it.each([
      ['запрошена перепроверка (recheck_requested_at)', { recheckRequestedAgo: 0 }],
      ['свежесть проверки < 120 с', { checkedAgo: 200 }],
    ])(
      'сессии пора перепроверяться (%s): кража → 401 invalid_refresh, refresh_reuse_detected, сессия погашена — не 503',
      async (_name, f) => {
        const { s, t1 } = await rotatedAndAged();
        await h.setOidc(s.sessionId, f);
        const calls = h.kc.calls.refresh;
        const res = await h.refresh(s.token);
        expect(res.statusCode).toBe(401);
        expect(res.json()).toEqual({ error: 'invalid_refresh' });
        expect(res.headers['set-cookie']).toBeUndefined();
        expect(await h.events(s.userId, 'refresh_reuse_detected')).toHaveLength(1);
        expect(await h.events(s.userId, 'sso_recheck_denied')).toHaveLength(0);
        expect(await h.sessionAlive(s.sessionId)).toBe(false);
        expect(await h.oidcRow(s.sessionId)).toBeNull();
        // Украденная цепочка мертва целиком, Keycloak ради неё не спрашивали.
        expect((await h.refresh(t1)).statusCode).toBe(401);
        expect(h.kc.calls.refresh).toBe(calls);
      },
    );

    it('и в режиме password отозванный вне окна SSO-токен — reuse_detected, а не sso_required', async () => {
      const { s } = await rotatedAndAged();
      h.setMode('password');
      const res = await h.refresh(s.token);
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: 'invalid_refresh' });
      expect(await h.events(s.userId, 'refresh_reuse_detected')).toHaveLength(1);
      expect(await h.sessionAlive(s.sessionId)).toBe(false);
    });

    it('контроль: родитель ВНУТРИ окна по-прежнему идёт через фазу А и политику', async () => {
      const s = await fresh();
      const r = await h.refresh(s.token);
      const t1 = newTokenOf(r);
      // Лиз занят соседом → политика отвечает 503, сессия цела.
      await h.setOidc(s.sessionId, { checkedAgo: 200, leaseFor: 10 });
      const busy = await h.refresh(s.token);
      expect(busy.statusCode).toBe(503);
      expect(busy.json().error).toBe('sso_recheck_pending');
      expect(await h.sessionAlive(s.sessionId)).toBe(true);
      // Лиз свободен → фаза А на replay сходила в Keycloak и выдала ту же замену.
      await h.setOidc(s.sessionId, { leaseFor: null });
      const replay = await h.refresh(s.token);
      expect(replay.statusCode).toBe(200);
      expect(newTokenOf(replay)).toBe(t1);
      expect(h.kc.calls.refresh).toBe(1);
      expect(await h.events(s.userId, 'refresh_reuse_detected')).toHaveLength(0);
    });
  });

  // ─── Ответы Keycloak ─────────────────────────────────────────────────────

  describe('ответы Keycloak на перепроверку', () => {
    it('успех: новые токены зашифрованы и записаны, kc_checked_at = сейчас; без refresh/id в ответе — прежние', async () => {
      const s = await fresh();
      await h.setOidc(s.sessionId, { checkedAgo: 200, outageAgo: 50 });
      const before = (await h.oidcRow(s.sessionId))!;
      const r1 = await h.refresh(s.token);
      expect(r1.statusCode).toBe(200);
      const mid = (await h.oidcRow(s.sessionId))!;
      expect(mid.refresh_token_enc).not.toBe(before.refresh_token_enc);
      expect(mid.id_token_enc).not.toBe(before.id_token_enc);
      expect(mid.kc_outage_since).toBeNull();
      expect(new Date(mid.kc_checked_at).getTime()).toBeGreaterThan(new Date(before.kc_checked_at).getTime());
      expect(mid.refresh_token_enc).not.toContain('kc-rt-');
      expect(mid.recheck_lease_token).toBeNull();

      h.kc.refreshResponse = { omitRefreshToken: true, omitIdToken: true };
      await h.setOidc(s.sessionId, { checkedAgo: 200 });
      const r2 = await h.refresh(newTokenOf(r1));
      expect(r2.statusCode).toBe(200);
      const after = (await h.oidcRow(s.sessionId))!;
      expect(after.refresh_token_enc).toBe(mid.refresh_token_enc);
      expect(after.id_token_enc).toBe(mid.id_token_enc);
    });

    it('invalid_grant → 401 sso_required, сессия и строка oidc_sessions погашены', async () => {
      const s = await fresh();
      await h.setOidc(s.sessionId, { checkedAgo: 200 });
      h.kc.revokeRefreshToken(s.kcRefresh);
      const res = await h.refresh(s.token);
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: 'sso_required' });
      expect(await h.sessionAlive(s.sessionId)).toBe(false);
      expect(await h.oidcRow(s.sessionId)).toBeNull();
      expect((await h.events(s.userId, 'sso_recheck_denied')).map((e) => e.meta.reason)).toEqual(['invalid_grant']);
    });

    it('нет роли access → 403 sso_no_access, сессия погашена, подсказка выхода — в одноразовой cookie', async () => {
      const s = await fresh();
      await h.setOidc(s.sessionId, { checkedAgo: 200 });
      h.kc.refreshResponse = { roles: ['view'] };
      const res = await h.refresh(s.token);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: 'sso_no_access' });
      expect(await h.sessionAlive(s.sessionId)).toBe(false);
      const idt = cookieOf(res, '__Host-mc_sso_idt');
      expect(idt?.value).toBeTruthy();
      expect(Buffer.from(idt!.value, 'base64url').toString('utf8')).not.toContain(s.idToken);
      // refresh-cookie не очищается: её перезапишет следующий вход.
      expect(clearedCookies(res)).not.toContain(RT);
    });

    it('чужой sub в ответе Keycloak → 401 sso_required', async () => {
      const s = await fresh();
      await h.setOidc(s.sessionId, { checkedAgo: 200 });
      h.kc.refreshResponse = { sub: randomUUID() };
      const res = await h.refresh(s.token);
      expect(res.statusCode).toBe(401);
      expect(res.json().error).toBe('sso_required');
      expect((await h.events(s.userId, 'sso_recheck_denied')).map((e) => e.meta.reason)).toEqual(['sub_mismatch']);
    });
  });

  // ─── Сроки и связь ───────────────────────────────────────────────────────

  describe('сроки SSO-сессии и связь', () => {
    it.each([
      ['старше 30 дней', { createdAgo: 31 * 86_400 }, 'session_max_age'],
      ['простой больше 48 ч', { lastActivityAgo: 49 * 3600 }, 'session_max_idle'],
    ])('%s → 401 sso_required', async (_name, f, reason) => {
      const s = await fresh();
      await h.setOidc(s.sessionId, f);
      const res = await h.refresh(s.token);
      expect(res.statusCode).toBe(401);
      expect(res.json().error).toBe('sso_required');
      expect((await h.events(s.userId, 'sso_recheck_denied')).map((e) => e.meta.reason)).toEqual([reason]);
    });

    it('пользователь выключен → 401 sso_required', async () => {
      const s = await fresh();
      await h.sql`UPDATE users SET is_active = false WHERE id = ${s.userId}`;
      const res = await h.refresh(s.token);
      expect(res.statusCode).toBe(401);
      expect(res.json().error).toBe('sso_required');
    });

    it('связь снята (или ведёт к другому пользователю) → 401 sso_required', async () => {
      const s = await fresh();
      await h.sql`DELETE FROM identity_links WHERE subject = ${s.account.sub}`;
      const res = await h.refresh(s.token);
      expect(res.statusCode).toBe(401);
      expect((await h.events(s.userId, 'sso_recheck_denied')).map((e) => e.meta.reason)).toEqual(['link_changed']);
    });
  });

  // ─── Триггер: строка oidc_sessions уходит на любом пути гашения ─────────

  describe('триггер удаляет oidc_sessions на всех путях гашения', () => {
    const gone = async (sessionId: string) => {
      expect(await h.sessionAlive(sessionId)).toBe(false);
      expect(await h.oidcRow(sessionId)).toBeNull();
    };

    it('logout веба', async () => {
      const s = await fresh();
      const res = await h.app.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        cookies: { [RT]: s.token },
        headers: { 'sec-fetch-site': 'same-origin' },
        payload: { sessionId: s.sessionId },
      });
      expect(res.statusCode).toBe(200);
      await gone(s.sessionId);
    });

    it('killSession (повтор старого токена после grace-окна)', async () => {
      const s = await fresh();
      await rotateRefreshToken(s.token, undefined, undefined);
      await h.sql`UPDATE refresh_tokens SET revoked_at = revoked_at - interval '10 minutes'
        WHERE token_hash = ${sha256Hex(s.token)}`;
      const res = await h.refresh(s.token);
      expect(res.statusCode).toBe(401);
      await gone(s.sessionId);
      expect(await h.events(s.userId, 'refresh_reuse_detected')).toHaveLength(1);
    });

    it('applyPasswordHash (админ задаёт пароль в mixed)', async () => {
      const s = await fresh();
      const res = await h.app.inject({
        method: 'POST',
        url: `/api/v1/admin/users/${s.userId}/password`,
        headers: { authorization: `Bearer ${adminBearer}` },
        payload: { newPassword: 'Another-Strong-Pass-77!' },
      });
      expect(res.statusCode).toBe(200);
      await gone(s.sessionId);
    });

    it('смена пароля из парольной сессии гасит SSO-сессию того же человека', async () => {
      const s = await fresh();
      const pw = await h.bearerFor(s.userId, 'manager');
      const res = await h.app.inject({
        method: 'POST',
        url: '/api/v1/auth/change-password',
        headers: { authorization: `Bearer ${pw.token}` },
        payload: { currentPassword: PASSWORD, newPassword: 'Brand-New-Tundra-Wolf-42!' },
      });
      expect(res.statusCode).toBe(200);
      await gone(s.sessionId);
      expect(await h.sessionAlive(pw.sessionId)).toBe(true);
    });

    it('PATCH роли администратором (manager → observer)', async () => {
      const s = await fresh();
      const res = await h.app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/users/${s.userId}`,
        headers: { authorization: `Bearer ${adminBearer}` },
        payload: { role: 'observer' },
      });
      expect(res.statusCode).toBe(200);
      await gone(s.sessionId);
    });

    it('revokeBySessionId (вход другого человека в этом браузере)', async () => {
      const s = await fresh();
      await revokeBySessionId(s.sessionId);
      await gone(s.sessionId);
    });

    it('«Отвязать» (revokeSsoSessionsOfUser)', async () => {
      const s = await fresh();
      const [admin] = await h.sql<{ id: string }[]>`SELECT id FROM users WHERE role = 'admin' LIMIT 1`;
      await adminUnlinkUser(h.db, s.userId, admin!.id);
      await gone(s.sessionId);
    });

    it('гашение политикой (mode password)', async () => {
      const s = await fresh();
      h.setMode('password');
      expect((await h.refresh(s.token)).statusCode).toBe(401);
      await gone(s.sessionId);
    });
  });

  // ─── Ответы без очистки cookie и CSRF ────────────────────────────────────

  it('запоздалый 401 refresh не очищает cookie: в Set-Cookie ничего нет', async () => {
    const s = await fresh();
    await revokeBySessionId(s.sessionId);
    const res = await h.refresh(s.token);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'invalid_refresh' });
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('CSRF-гард на refresh по cookie: без Sec-Fetch-Site/Origin и cross-site → 403, Origin портала → 200', async () => {
    const s = await fresh();
    const bare = await h.refresh(s.token, { noSite: true });
    expect(bare.statusCode).toBe(403);
    expect(bare.json().error).toBe('csrf_origin');
    const cross = await h.refresh(s.token, { noSite: true, headers: { 'sec-fetch-site': 'same-site' } });
    expect(cross.statusCode).toBe(403);
    expect(await h.tokenRevoked(s.token)).toBe(false);
    const viaOrigin = await h.refresh(s.token, { noSite: true, headers: { origin: PORTAL_URL } });
    expect(viaOrigin.statusCode).toBe(200);
  });

  it('метка старой сборки: веб без sso_v1 отмечает legacy_web_seen_at, с sso_v1 — нет', async () => {
    const s = await fresh();
    const r1 = await h.refresh(s.token);
    expect(r1.statusCode).toBe(200);
    const [a] = await h.sql`SELECT legacy_web_seen_at FROM sessions WHERE id = ${s.sessionId}`;
    expect(a!.legacy_web_seen_at).toBeNull();
    const r2 = await h.refresh(newTokenOf(r1), { headers: { 'x-matcheck-capabilities': '' } });
    expect(r2.statusCode).toBe(200);
    const [b] = await h.sql`SELECT legacy_web_seen_at FROM sessions WHERE id = ${s.sessionId}`;
    expect(b!.legacy_web_seen_at).not.toBeNull();
  });
});
