/**
 * Сверка группы matcheck-access (domain/sso/access-sync.ts) и уборка SSO
 * (ssoHousekeeping) — на реальном PostgreSQL и фейке Admin API.
 *
 * Таблица «Сверка» шаблона (temp/sso-prompt-template.md, раздел 6) — по
 * строке на тест, с одним отступлением плана: связанным не из группы сессии
 * не гасятся, а помечаются «перепроверить» (гасит только ответ Keycloak без
 * роли — это проверяет сквозной сценарий 2).
 *
 * Запуск: TEST_DATABASE_URL=… npx vitest run test/integration/sso-access-sync.int.test.ts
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

import type { AccessSyncResult } from '@matcheck/contracts';
import { createAccessSyncRunner } from '../../src/domain/sso/access-sync.js';
import { createKcAdminClient, type KcAdminClient } from '../../src/domain/sso/kc-admin.js';
import { resolveLogin } from '../../src/domain/sso/identity.js';
import { resetSsoRuntimeForTests, ssoHousekeeping } from '../../src/domain/sso/oidc-session.js';
import { kcAdminSettings, KC_ISSUER, memberOf, oidcSettings, type KcAccount } from '../helpers/fake-keycloak.js';
import { configFor, createHarness, type Harness } from '../helpers/sso-harness.js';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

suite('сверка группы и уборка (реальный PostgreSQL, фейк Admin API)', () => {
  let h: Harness;
  let adminId: string;
  let adminBearer: string;
  /** Клиент Admin API на том же фейке — для отдельных раннеров (свой «последний итог»). */
  let kcAdmin: KcAdminClient;
  const freshRunner = () =>
    createAccessSyncRunner({
      db: h.db,
      config: () => h.cfg(),
      kcAdmin: () => kcAdmin,
      log: { info() {}, warn() {}, error() {} },
    });

  const run = async (): Promise<AccessSyncResult> => {
    const out = await h.service.sync.run();
    if (out.kind !== 'ok') throw new Error(`сверка не ok: ${JSON.stringify(out)}`);
    return out.result;
  };
  const requestOf = async (subject: string) => {
    const [row] = await h.sql`SELECT status, origin, email, full_name, first_seen_at, linked_user_id, decided_by
      FROM identity_requests WHERE issuer = ${KC_ISSUER} AND subject = ${subject}`;
    return row ?? null;
  };
  const linkOf = async (subject: string) => {
    const [row] = await h.sql`SELECT user_id, source FROM identity_links WHERE issuer = ${KC_ISSUER} AND subject = ${subject}`;
    return row ?? null;
  };
  const loginOf = (a: KcAccount) =>
    h.db.transaction((tx) =>
      resolveLogin(
        tx,
        { issuer: KC_ISSUER, subject: a.sub, email: a.email ?? null, emailVerified: a.emailVerified ?? false, fullName: null },
        h.cfg(),
      ),
    );
  const asAdmin = (method: 'GET' | 'POST', url: string) =>
    h.app.inject({ method, url, headers: { authorization: `Bearer ${adminBearer}` } });
  const gmail = () => h.account({ email: `p.${randomUUID().slice(0, 8)}@gmail.com`, emailVerified: true });

  beforeAll(async () => {
    h = await createHarness('mixed');
    const admin = await h.createUser({ role: 'admin' });
    adminId = admin.id;
    adminBearer = (await h.bearerFor(admin.id, 'admin')).token;
    kcAdmin = createKcAdminClient({
      settings: kcAdminSettings(),
      oidc: oidcSettings(),
      configuration: () => h.service.client()!.ensureReady(),
      fetchImpl: h.kc.fetch,
    });
  });

  afterAll(async () => {
    await h?.close();
  });

  beforeEach(async () => {
    h.setMode('mixed');
    h.kc.reset();
    resetSsoRuntimeForTests();
    // Чистый лист своего issuer (он только у тестов): числа сверки — точные.
    await h.sql`UPDATE sessions SET invalidated_at = clock_timestamp()
      WHERE invalidated_at IS NULL AND id IN (SELECT session_id FROM oidc_sessions WHERE issuer = ${KC_ISSUER})`;
    await h.sql`DELETE FROM identity_requests WHERE issuer = ${KC_ISSUER}`;
    await h.sql`DELETE FROM identity_links WHERE issuer = ${KC_ISSUER}`;
    await h.sql`DELETE FROM identity_autolink_blocks WHERE issuer = ${KC_ISSUER}`;
  });

  // Эндпоинт — первым: ручной вызов в течение 15 с после прошлой сверки отдаёт
  // её итог (cached) — так задумано для «занята». А «без KC_ADMIN_*» стенд
  // моделирует сменой конфигурации на ходу при уже созданном клиенте Admin API
  // (на бою настройки читаются один раз при старте): available() смотрит на
  // клиент, и троттлинг сработал бы раньше честного 409.
  describe('эндпоинт POST /api/v1/admin/identity-requests/sync', () => {
    it('не-админ → 403; админ по cookie → 403 bearer_required', async () => {
      const m = await h.createUser();
      const { token } = await h.bearerFor(m.id, 'manager');
      const asManager = await h.app.inject({
        method: 'POST',
        url: '/api/v1/admin/identity-requests/sync',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(asManager.statusCode).toBe(403);
      const viaCookie = await h.app.inject({
        method: 'POST',
        url: '/api/v1/admin/identity-requests/sync',
        cookies: { '__Host-access': adminBearer },
        headers: { 'sec-fetch-site': 'same-origin' },
      });
      expect(viaCookie.statusCode).toBe(403);
      expect(viaCookie.json().error).toBe('bearer_required');
      expect(h.kc.calls.groups).toBe(0);
    });

    it('без KC_ADMIN_* → 409 kc_sync_unavailable; в режиме password — тоже', async () => {
      h.setMode('mixed', { KC_ADMIN_CLIENT_ID: '', KC_ADMIN_CLIENT_SECRET: '', KC_ADMIN_API: '' });
      const res = await asAdmin('POST', '/api/v1/admin/identity-requests/sync');
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe('kc_sync_unavailable');
      h.setMode('password');
      expect((await asAdmin('POST', '/api/v1/admin/identity-requests/sync')).json().error).toBe('kc_sync_unavailable');
      expect(h.kc.calls.groups).toBe(0);
    });

    it('двойной вызов → один поход в Keycloak; повтор в течение 15 с — прошлый итог (cached)', async () => {
      // Свой раннер: у общего сервиса прошлые прогоны уже сдвинули «последний итог».
      const runner = freshRunner();
      h.kc.members = [memberOf(gmail())];
      const [a, b] = await Promise.all([runner.run({ manual: true }), runner.run({ manual: true })]);
      expect(a).toEqual(b);
      expect(h.kc.calls.groups).toBe(1);
      const c = await runner.run({ manual: true });
      expect(c).toMatchObject({ kind: 'ok', cached: true });
      expect(h.kc.calls.groups).toBe(1);
    });

    it('сверка уже идёт в другом процессе (advisory lock) → 409 kc_sync_busy', async () => {
      const conn = await h.sql.reserve();
      try {
        await conn`SELECT pg_advisory_lock(hashtext('matcheck:kc-access-sync'))`;
        const res = await asAdmin('POST', '/api/v1/admin/identity-requests/sync');
        expect(res.statusCode).toBe(409);
        expect(res.json().error).toBe('kc_sync_busy');
      } finally {
        await conn`SELECT pg_advisory_unlock(hashtext('matcheck:kc-access-sync'))`;
        conn.release();
      }
    });

    it('Admin API отказал → 503 kc_sync_failed с текстом без персональных данных', async () => {
      h.kc.members = [memberOf(gmail())];
      h.kc.faults.members = '403';
      const runner = freshRunner();
      const out = await runner.run({ manual: true });
      expect(out.kind).toBe('failed');
      expect((out as { message: string }).message).toContain('403');
      expect((out as { message: string }).message).not.toMatch(/@|https?:/);
    });

    it('список: счётчики, «связаны N из M» и состояние сверки', async () => {
      h.kc.members = [memberOf(gmail()), memberOf(gmail())];
      await run();
      const res = await asAdmin('GET', '/api/v1/admin/identity-requests');
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.counts.pending).toBe(2);
      expect(body.coverage).toEqual({ linked: expect.any(Number), total: expect.any(Number) });
      expect(body.sync).toMatchObject({ available: true, mode: 'mixed', lastError: null });
      expect(body.sync.lastResult).toMatchObject({ members: 2 });
    });
  });

  describe('троттлинг ручного вызова — только для доступной сверки', () => {
    it('прогон прошёл, затем режим password: вызов в пределах 15 с → 409 kc_sync_unavailable, а не прошлый итог', async () => {
      h.kc.members = [memberOf(gmail())];
      expect((await asAdmin('POST', '/api/v1/admin/identity-requests/sync')).statusCode).toBe(200);
      // Контроль: сверка доступна — повтор в течение 15 с отдаёт прошлый итог.
      const again = await asAdmin('POST', '/api/v1/admin/identity-requests/sync');
      expect(again.statusCode).toBe(200);
      expect(again.json().cached).toBe(true);
      h.setMode('password');
      const res = await asAdmin('POST', '/api/v1/admin/identity-requests/sync');
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe('kc_sync_unavailable');
    });

    it('клиент Admin API пропал (kcAdmin null) → unavailable, а не cached', async () => {
      let client: KcAdminClient | null = kcAdmin;
      const runner = createAccessSyncRunner({
        db: h.db,
        config: () => h.cfg(),
        kcAdmin: () => client,
        log: { info() {}, warn() {}, error() {} },
      });
      h.kc.members = [memberOf(gmail())];
      expect((await runner.run({ manual: true })).kind).toBe('ok');
      client = null;
      expect(await runner.run({ manual: true })).toEqual({ kind: 'unavailable' });
      expect(runner.state().available).toBe(false);
    });
  });

  describe('ПДн заявок не из группы (после полного чтения)', () => {
    const insertPending = async (
      a: KcAccount,
      o: { origin: 'login' | 'kc_sync'; createdDays: number; seenDays: number | null; status?: string },
    ) => {
      const seen = o.seenDays === null ? null : h.sql`now() - make_interval(days => ${o.seenDays})`;
      await h.sql`INSERT INTO identity_requests
          (issuer, subject, email, full_name, status, origin, created_at, first_seen_at, last_seen_at)
        VALUES (${KC_ISSUER}, ${a.sub}, ${a.email!}, 'Петрова Анна', ${o.status ?? 'pending'}, ${o.origin},
                now() - make_interval(days => ${o.createdDays}), ${seen}, ${seen})`;
    };

    it('pending от входа, не в группе, старше SSO_REQUEST_PII_DAYS → почта и ФИО обнулены, строка цела; в группе и моложе — не тронуты', async () => {
      expect(h.cfg().requestPiiDays).toBe(180);
      const oldGone = gmail();
      const oldInGroup = h.account({
        email: `in.${randomUUID().slice(0, 6)}@gmail.com`,
        emailVerified: true,
        firstName: 'Анна',
        lastName: 'Петрова',
      });
      const recentGone = gmail();
      const oldRejected = gmail();
      await insertPending(oldGone, { origin: 'login', createdDays: 400, seenDays: 200 });
      await insertPending(oldInGroup, { origin: 'login', createdDays: 400, seenDays: 200 });
      // Создана давно, но входила недавно — порог считается от last_seen_at.
      await insertPending(recentGone, { origin: 'login', createdDays: 400, seenDays: 10 });
      await insertPending(oldRejected, { origin: 'login', createdDays: 400, seenDays: 200, status: 'rejected' });

      h.kc.members = [memberOf(oldInGroup)];
      const r = await run();
      expect(r.guarded).toBe(false);

      expect(await requestOf(oldGone.sub)).toMatchObject({
        status: 'pending',
        origin: 'login',
        email: null,
        full_name: null,
      });
      expect((await requestOf(oldGone.sub))!.first_seen_at).not.toBeNull();
      expect(await requestOf(oldInGroup.sub)).toMatchObject({ email: oldInGroup.email, full_name: 'Петрова Анна' });
      expect(await requestOf(recentGone.sub)).toMatchObject({ email: recentGone.email, full_name: 'Петрова Анна' });
      // Отклонённые — забота уборки (housekeeping), сверка их не трогает.
      expect(await requestOf(oldRejected.sub)).toMatchObject({ status: 'rejected', email: oldRejected.email });
    });

    it('пустая выгрузка при непустых связях (guarded) и сбой чтения — ПДн не трогаются', async () => {
      const oldGone = gmail();
      await insertPending(oldGone, { origin: 'login', createdDays: 400, seenDays: 200 });
      const u = await h.createUser();
      await h.link(u.id, gmail().sub);

      h.kc.members = [memberOf({ ...gmail(), enabled: false })];
      expect((await run()).guarded).toBe(true);
      expect(await requestOf(oldGone.sub)).toMatchObject({ email: oldGone.email });

      h.kc.members = [memberOf(gmail())];
      h.kc.faults.members = '500';
      expect((await h.service.sync.run()).kind).toBe('failed');
      expect(await requestOf(oldGone.sub)).toMatchObject({ email: oldGone.email });
    });
  });

  describe('таблица «Сверка»', () => {
    it('новый участник группы → заявка kc_sync «ещё не входил» до первого входа', async () => {
      const a = gmail();
      h.kc.members = [memberOf({ ...a, firstName: 'Анна', lastName: 'Петрова' })];
      const r = await run();
      expect(r).toMatchObject({ members: 1, created: 1, linked: 0, updated: 0, withdrawn: 0, skipped: 0, guarded: false });
      expect(await requestOf(a.sub)).toMatchObject({
        status: 'pending',
        origin: 'kc_sync',
        email: a.email,
        full_name: 'Петрова Анна',
        first_seen_at: null,
      });
      const list = await asAdmin('GET', '/api/v1/admin/identity-requests?filter=pending');
      expect(list.statusCode).toBe(200);
      const item = (list.json().items as Array<{ subject: string; origin: string; firstSeenAt: string | null }>).find(
        (i) => i.subject === a.sub,
      );
      expect(item).toMatchObject({ origin: 'kc_sync', firstSeenAt: null });
    });

    it('совпала корпоративная подтверждённая почта → автопривязка, видна в «Привязаны автоматически»', async () => {
      const u = await h.createUser({ email: `s.${randomUUID().slice(0, 6)}@zakupka.pro` });
      const a = h.account({ email: u.email, emailVerified: true });
      h.kc.members = [memberOf(a)];
      expect(await run()).toMatchObject({ linked: 1, created: 0 });
      expect(await linkOf(a.sub)).toMatchObject({ user_id: u.id, source: 'email' });
      const auto = await asAdmin('GET', '/api/v1/admin/identity-requests?filter=auto');
      const item = (auto.json().items as Array<{ subject: string; autoLinked: boolean; linkedUser: { id: string } }>).find(
        (i) => i.subject === a.sub,
      );
      expect(item).toMatchObject({ autoLinked: true, linkedUser: { id: u.id } });
      expect(auto.json().counts.auto).toBe(1);
    });

    it('связь уже есть → без изменений', async () => {
      const u = await h.createUser();
      const a = gmail();
      await h.link(u.id, a.sub);
      h.kc.members = [memberOf(a)];
      expect(await run()).toMatchObject({ members: 1, created: 0, linked: 0, updated: 0 });
      expect(await requestOf(a.sub)).toBeNull();
    });

    it('pending обновлена: новая почта и ФИО из su10', async () => {
      const a = gmail();
      h.kc.members = [memberOf(a)];
      await run();
      const changed = { ...a, email: `new.${randomUUID().slice(0, 6)}@gmail.com`, firstName: 'Олег', lastName: 'Сидоров' };
      h.kc.members = [memberOf(changed)];
      expect(await run()).toMatchObject({ updated: 1, created: 0 });
      expect(await requestOf(a.sub)).toMatchObject({ email: changed.email, full_name: 'Сидоров Олег', status: 'pending' });
      // Повтор без изменений — не «обновлено».
      expect(await run()).toMatchObject({ updated: 0 });
    });

    it('rejected и linked не тронуты', async () => {
      const rej = gmail();
      const lnk = gmail();
      const u = await h.createUser();
      h.kc.members = [memberOf(rej), memberOf(lnk)];
      await run();
      await h.sql`UPDATE identity_requests SET status = 'rejected' WHERE subject = ${rej.sub}`;
      await h.link(u.id, lnk.sub);
      await h.sql`UPDATE identity_requests SET status = 'linked', linked_user_id = ${u.id} WHERE subject = ${lnk.sub}`;
      h.kc.members = [memberOf({ ...rej, email: 'changed1@gmail.com' }), memberOf({ ...lnk, email: 'changed2@gmail.com' })];
      expect(await run()).toMatchObject({ updated: 0, created: 0, linked: 0 });
      expect(await requestOf(rej.sub)).toMatchObject({ status: 'rejected', email: rej.email });
      expect(await requestOf(lnk.sub)).toMatchObject({ status: 'linked', email: lnk.email });
    });

    it('отключённая учётка (enabled=false) пропущена', async () => {
      const off = gmail();
      const on = gmail();
      h.kc.members = [memberOf({ ...off, enabled: false }), memberOf(on)];
      expect(await run()).toMatchObject({ members: 1, created: 1 });
      expect(await requestOf(off.sub)).toBeNull();
    });

    it('вышел из группы: заявка без входов удалена, с входом — осталась; заявка от входа — осталась', async () => {
      const quiet = gmail();
      const visited = gmail();
      const loginOnly = gmail();
      const stays = gmail();
      h.kc.members = [memberOf(quiet), memberOf(visited), memberOf(stays)];
      await run();
      expect((await loginOf(visited)).kind).toBe('request'); // вход проставил first_seen_at
      expect((await loginOf(loginOnly)).kind).toBe('request'); // заявка origin=login
      h.kc.members = [memberOf(stays)];
      const r = await run();
      expect(r.withdrawn).toBe(1);
      expect(await requestOf(quiet.sub)).toBeNull();
      expect(await requestOf(visited.sub)).toMatchObject({ status: 'pending', origin: 'kc_sync' });
      expect(await requestOf(loginOnly.sub)).toMatchObject({ status: 'pending', origin: 'login' });
      const [ev] = await h.sql`SELECT meta FROM auth_events WHERE event = 'sso_request_withdraw' ORDER BY id DESC LIMIT 1`;
      expect(ev!.meta).toEqual({ count: 1 });
    });

    it('связанный не из группы → его SSO-сессии «перепроверить», а не убиты; kc_checked_at не тронут', async () => {
      const u = await h.createUser();
      const out = gmail();
      const s = await h.ssoSession(u.id, out);
      const before = (await h.oidcRow(s.sessionId))!;
      h.kc.members = [memberOf(gmail())];
      expect((await run()).recheck).toBe(1);
      const after = (await h.oidcRow(s.sessionId))!;
      expect(after.recheck_requested_at).not.toBeNull();
      expect(after.kc_checked_at).toEqual(before.kc_checked_at);
      expect(await h.sessionAlive(s.sessionId)).toBe(true);
      expect(await linkOf(out.sub)).not.toBeNull();
      // Повторная сверка ту же пометку не ставит заново.
      expect((await run()).recheck).toBe(0);
    });

    it('больше 100 участников — все страницы', async () => {
      h.kc.members = Array.from({ length: 150 }, () => memberOf(gmail()));
      const r = await run();
      expect(r).toMatchObject({ members: 150, created: 150 });
      expect(h.kc.calls.members).toEqual([0, 100]);
    });

    it.each([
      ['группа не найдена', 'groups', 'missing'],
      ['403 на участниках', 'members', '403'],
      ['таймаут Admin API', 'members', 'timeout'],
    ] as const)('%s → ошибка, ни чистки, ни «перепроверить»', async (_n, key, fault) => {
      const quiet = gmail();
      const u = await h.createUser();
      const linked = gmail();
      h.kc.members = [memberOf(quiet), memberOf(linked)];
      await h.link(u.id, linked.sub);
      await run();
      const s = await h.ssoSession(u.id, linked, { link: false });
      h.kc.members = [];
      (h.kc.faults as Record<string, string>)[key] = fault;
      const out = await h.service.sync.run();
      expect(out.kind).toBe('failed');
      expect(await requestOf(quiet.sub)).not.toBeNull();
      expect((await h.oidcRow(s.sessionId))!.recheck_requested_at).toBeNull();
      expect(h.service.sync.state().lastError).toBeTruthy();
      expect(h.service.sync.state().lastError).not.toMatch(/@|https?:/);
    });

    it('пустая выгрузка (0 включённых) при непустых связях → guarded: ни чистки, ни «перепроверить»', async () => {
      const quiet = gmail();
      const u = await h.createUser();
      const linked = gmail();
      h.kc.members = [memberOf(quiet)];
      await run();
      const s = await h.ssoSession(u.id, linked);
      h.kc.members = [memberOf({ ...gmail(), enabled: false })];
      const r = await run();
      expect(r).toMatchObject({ members: 0, guarded: true, withdrawn: 0, recheck: 0 });
      expect(await requestOf(quiet.sub)).not.toBeNull();
      expect((await h.oidcRow(s.sessionId))!.recheck_requested_at).toBeNull();
    });

    it('пустая выгрузка без связей — чистка идёт (защищать нечего)', async () => {
      const quiet = gmail();
      h.kc.members = [memberOf(quiet)];
      await run();
      h.kc.members = [];
      const r = await run();
      expect(r).toMatchObject({ members: 0, guarded: false, withdrawn: 1 });
    });

    it('id не UUID → пропущен и посчитан в skipped', async () => {
      const ok = gmail();
      h.kc.members = [{ id: 'f:ldap:ivanov', username: 'ivanov', enabled: true }, memberOf(ok)];
      expect(await run()).toMatchObject({ members: 1, created: 1, skipped: 1 });
    });

    it('итог пишется в журнал событий только числами', async () => {
      const a = gmail();
      h.kc.members = [memberOf(a)];
      await run();
      const [ev] = await h.sql`SELECT meta FROM auth_events WHERE event = 'sso_sync' ORDER BY id DESC LIMIT 1`;
      expect(JSON.stringify(ev!.meta)).not.toContain('@');
      expect(ev!.meta).toMatchObject({ members: 1, created: 1 });
    });
  });

  describe('уборка (housekeeping) — без Admin API', () => {
    it('гасит SSO-сессии с простоем > 48 ч и старше 30 дней, чистит просроченные подсказки и ПДн отклонённых', async () => {
      const cfg = configFor('mixed', { KC_ADMIN_CLIENT_ID: '', KC_ADMIN_CLIENT_SECRET: '', KC_ADMIN_API: '' });
      expect(cfg.kcAdmin).toBeNull();
      // Любое обращение к Keycloak упало бы: уборке он не нужен.
      h.kc.faults.discovery = 'network';
      h.kc.faults.client_credentials = 'network';
      h.kc.faults.refresh_token = 'network';

      const u = await h.createUser();
      const idle = await h.ssoSession(u.id, gmail(), { link: false });
      const old = await h.ssoSession(u.id, gmail(), { link: false });
      const live = await h.ssoSession(u.id, gmail(), { link: false });
      await h.setOidc(idle.sessionId, { lastActivityAgo: 49 * 3600 });
      await h.setOidc(old.sessionId, { createdAgo: 31 * 86_400 });

      const gone = await h.ssoSession(u.id, gmail(), { link: false });
      await h.sql`UPDATE sessions SET invalidated_at = clock_timestamp() WHERE id = ${gone.sessionId}`;
      await h.sql`INSERT INTO oidc_logout_hints (session_id, id_token_enc, expires_at)
        VALUES (${gone.sessionId}, 'x', clock_timestamp() - interval '1 minute')`;
      const keepHint = await h.ssoSession(u.id, gmail(), { link: false });
      await h.sql`UPDATE sessions SET invalidated_at = clock_timestamp() WHERE id = ${keepHint.sessionId}`;
      await h.sql`INSERT INTO oidc_logout_hints (session_id, id_token_enc, expires_at)
        VALUES (${keepHint.sessionId}, 'x', clock_timestamp() + interval '5 minutes')`;

      const rejOld = gmail();
      const rejNew = gmail();
      const pendOld = gmail();
      for (const [a, status, ago] of [
        [rejOld, 'rejected', 181],
        [rejNew, 'rejected', 10],
        [pendOld, 'pending', 400],
      ] as const) {
        await h.sql`INSERT INTO identity_requests (issuer, subject, email, full_name, status, origin, created_at, decided_at)
          VALUES (${KC_ISSUER}, ${a.sub}, ${a.email!}, 'ФИО', ${status}, 'login',
                  now() - make_interval(days => ${ago}), now() - make_interval(days => ${ago}))`;
      }
      await h.sql`INSERT INTO identity_autolink_blocks (issuer, subject, reason, decided_by)
        VALUES (${KC_ISSUER}, ${rejOld.sub}, 'reject', ${adminId})`;

      const r = await ssoHousekeeping(h.db, cfg);
      expect(r).toEqual({ sessions: 2, pii: 1 });
      expect(await h.sessionAlive(idle.sessionId)).toBe(false);
      expect(await h.oidcRow(idle.sessionId)).toBeNull();
      expect(await h.sessionAlive(old.sessionId)).toBe(false);
      expect(await h.sessionAlive(live.sessionId)).toBe(true);
      const hints = await h.sql`SELECT session_id FROM oidc_logout_hints WHERE session_id IN (${gone.sessionId}, ${keepHint.sessionId})`;
      expect(hints.map((x) => x.session_id)).toEqual([keepHint.sessionId]);
      expect(await requestOf(rejOld.sub)).toMatchObject({ status: 'rejected', email: null, full_name: null });
      expect(await requestOf(rejNew.sub)).toMatchObject({ email: rejNew.email });
      // Ожидающие не трогаются (комментарий в ssoHousekeeping: сверка вернула бы почту).
      expect(await requestOf(pendOld.sub)).toMatchObject({ status: 'pending', email: pendOld.email });
      // Решение «не привязывать» уборкой не задето.
      const [blk] = await h.sql`SELECT reason FROM identity_autolink_blocks WHERE subject = ${rejOld.sub}`;
      expect(blk).toEqual({ reason: 'reject' });
      expect(h.kc.calls.discovery + h.kc.calls.clientCredentials + h.kc.calls.refresh + h.kc.calls.groups).toBe(0);
    });
  });

});
