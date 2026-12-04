/**
 * Связь учёток su10 с пользователями matcheck: автопривязка, решения
 * администратора, удаление и гонки (domain/sso/identity.ts) — на реальном
 * PostgreSQL.
 *
 * Зачем интеграционные: инвариант «заявка linked ⇔ связь есть» держат замок
 * субъекта (pg_advisory_xact_lock), блокировки строк, ON CONFLICT и CHECK в
 * схеме. На моках это была бы выдумка.
 *
 * ГОНКИ. Порядок задаётся детерминированно: тест держит блокировку строки,
 * на которой первая операция встаёт посреди своей транзакции, запускает вторую
 * и ждёт, пока она тоже встанет (pg_stat_activity), затем отпускает. Каждая
 * гонка прогоняется в ОБОИХ порядках, и каждый порядок называет свой исход.
 * Проверено мутацией (замок/блокировка строки убраны) — см. комментарии у гонок.
 *
 * Запуск: TEST_DATABASE_URL=… npx vitest run test/integration/sso-identity.int.test.ts
 * (тестовая БД с миграцией 0162).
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

import {
  adminCreateUser,
  adminLink,
  adminReject,
  adminReopen,
  adminUnlinkUser,
  applyMember,
  resolveLogin,
  type IdentityError,
  type LoginResolution,
  type SsoIdentity,
} from '../../src/domain/sso/identity.js';
import { createSsoSession } from '../../src/domain/sso/oidc-session.js';
import { KC_ISSUER, memberOf, type KcAccount } from '../helpers/fake-keycloak.js';
import { createHarness, waitUntil, type Harness } from '../helpers/sso-harness.js';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

suite('единый вход: связи, заявки, гонки (реальный PostgreSQL)', () => {
  let h: Harness;
  let adminId: string;
  let adminBearer: string;

  const identityOf = (a: KcAccount): SsoIdentity => ({
    issuer: KC_ISSUER,
    subject: a.sub,
    email: a.email ?? null,
    emailVerified: a.emailVerified ?? false,
    fullName: [a.lastName, a.firstName].filter(Boolean).join(' ') || null,
  });

  /** Вход как в callback: решение и (для пользователя) сессия — в одной транзакции. */
  const login = (a: KcAccount): Promise<LoginResolution & { sessionId?: string }> =>
    h.db.transaction(async (tx) => {
      const r = await resolveLogin(tx, identityOf(a), h.cfg());
      if (r.kind !== 'user') return r;
      const issued = await createSsoSession(tx, {
        userId: r.userId,
        issuer: KC_ISSUER,
        subject: a.sub,
        kcSid: null,
        refreshToken: 'kc-rt',
        idToken: 'kc-idt',
      });
      return { ...r, sessionId: issued.sessionId };
    });

  const syncMember = (a: KcAccount) =>
    h.db.transaction((tx) => applyMember(tx, identityOf(a), h.cfg()));

  const linkOf = async (subject: string) => {
    const [row] = await h.sql<{ user_id: string; source: string; linked_by: string }[]>`
      SELECT user_id, source, linked_by FROM identity_links WHERE issuer = ${KC_ISSUER} AND subject = ${subject}`;
    return row ?? null;
  };
  const linkOfUser = async (userId: string) => {
    const [row] = await h.sql<{ subject: string }[]>`
      SELECT subject FROM identity_links WHERE issuer = ${KC_ISSUER} AND user_id = ${userId}`;
    return row ?? null;
  };
  const requestOf = async (subject: string) => {
    const [row] = await h.sql<
      {
        id: string;
        status: string;
        origin: string;
        linked_user_id: string | null;
        decided_by: string | null;
        email: string | null;
        first_seen_at: Date | null;
      }[]
    >`SELECT id, status, origin, linked_user_id, decided_by, email, first_seen_at
      FROM identity_requests WHERE issuer = ${KC_ISSUER} AND subject = ${subject}`;
    return row ?? null;
  };
  const blockOf = async (subject: string) => {
    const [row] = await h.sql<{ reason: string }[]>`
      SELECT reason FROM identity_autolink_blocks WHERE issuer = ${KC_ISSUER} AND subject = ${subject}`;
    return row ?? null;
  };
  const newRequest = async (a: KcAccount, origin: 'login' | 'kc_sync' = 'kc_sync') => {
    const [row] = await h.sql<{ id: string }[]>`
      INSERT INTO identity_requests (issuer, subject, email, full_name, status, origin)
      VALUES (${KC_ISSUER}, ${a.sub}, ${a.email ?? null}, 'Петрова Анна', 'pending', ${origin})
      RETURNING id`;
    return row!.id;
  };
  const eventsBySubjectUser = async (event: string, userId: string) =>
    (await h.events(userId, event)).length;

  const asAdmin = (method: 'POST' | 'DELETE' | 'GET', url: string, payload?: unknown) =>
    h.app.inject({ method, url, payload: payload as never, headers: { authorization: `Bearer ${adminBearer}` } });

  beforeAll(async () => {
    h = await createHarness('mixed');
    const admin = await h.createUser({ role: 'admin', email: `admin-${randomUUID().slice(0, 8)}@example.com` });
    adminId = admin.id;
    adminBearer = (await h.bearerFor(adminId, 'admin')).token;
  });

  afterAll(async () => {
    await h?.close();
  });

  beforeEach(() => {
    h.setMode('mixed');
  });

  // ─── Автопривязка: каждое условие отдельно ──────────────────────────────

  describe('автопривязка по почте', () => {
    it('все условия выполнены → связь email, заявка linked auto:email, событие sso_link', async () => {
      const u = await h.createUser({ email: `a.ivanova.${randomUUID().slice(0, 6)}@su10.ru` });
      const a = h.account({ email: u.email, emailVerified: true });
      const r = await login(a);
      expect(r).toMatchObject({ kind: 'user', userId: u.id, linkedVia: 'email' });
      expect(await linkOf(a.sub)).toMatchObject({ user_id: u.id, source: 'email', linked_by: 'auto:email' });
      expect(await requestOf(a.sub)).toMatchObject({
        status: 'linked',
        linked_user_id: u.id,
        decided_by: 'auto:email',
        origin: 'login',
      });
      expect(await eventsBySubjectUser('sso_link', u.id)).toBe(1);
    });

    const expectRequestNotLink = async (a: KcAccount, userId: string) => {
      const r = await login(a);
      expect(r).toMatchObject({ kind: 'request' });
      expect(await linkOf(a.sub)).toBeNull();
      expect(await linkOfUser(userId)).toBeNull();
      expect(await requestOf(a.sub)).toMatchObject({ status: 'pending', origin: 'login' });
    };

    it('домен не из SSO_AUTOLINK_DOMAINS (gmail.com) → заявка', async () => {
      const u = await h.createUser({ email: `o.sidorov.${randomUUID().slice(0, 6)}@gmail.com` });
      await expectRequestNotLink(h.account({ email: u.email, emailVerified: true }), u.id);
    });

    it('email_verified=false → заявка (совпадение почты не доказывает, что это тот же человек)', async () => {
      const u = await h.createUser({ email: `p.${randomUUID().slice(0, 6)}@su10.ru` });
      await expectRequestNotLink(h.account({ email: u.email, emailVerified: false }), u.id);
    });

    it('роль admin → заявка', async () => {
      const u = await h.createUser({ email: `adm.${randomUUID().slice(0, 6)}@su10.ru`, role: 'admin' });
      await expectRequestNotLink(h.account({ email: u.email, emailVerified: true }), u.id);
    });

    it('роль планшета (AUTH_PASSWORD_ROLES) → заявка: общие адреса КПП', async () => {
      const u = await h.createUser({ email: `kpp.${randomUUID().slice(0, 6)}@su10.ru`, role: 'inspector_kpp' });
      await expectRequestNotLink(h.account({ email: u.email, emailVerified: true }), u.id);
    });

    it('решение «не привязывать автоматически» (identity_autolink_blocks) → заявка', async () => {
      const u = await h.createUser({ email: `blk.${randomUUID().slice(0, 6)}@su10.ru` });
      const a = h.account({ email: u.email, emailVerified: true });
      await h.sql`INSERT INTO identity_autolink_blocks (issuer, subject, reason, decided_by)
        VALUES (${KC_ISSUER}, ${a.sub}, 'unlink', ${adminId})`;
      await expectRequestNotLink(a, u.id);
    });

    it('пользователь выключен → заявка, а не привязка к неактивному', async () => {
      const u = await h.createUser({ email: `off.${randomUUID().slice(0, 6)}@su10.ru`, active: false });
      await expectRequestNotLink(h.account({ email: u.email, emailVerified: true }), u.id);
    });

    it('у пользователя уже связь с другим sub → sso_link_conflict и заявка', async () => {
      const u = await h.createUser({ email: `dup.${randomUUID().slice(0, 6)}@su10.ru` });
      const first = h.account();
      await h.link(u.id, first.sub);
      const second = h.account({ email: u.email, emailVerified: true });
      const r = await login(second);
      expect(r).toMatchObject({ kind: 'request' });
      expect((await linkOf(first.sub))?.user_id).toBe(u.id);
      expect(await linkOf(second.sub)).toBeNull();
      expect(await eventsBySubjectUser('sso_link_conflict', u.id)).toBe(1);
    });

    it('отклонённая заявка → «Нет доступа», автопривязки нет даже при совпавшей почте', async () => {
      const u = await h.createUser({ email: `rej.${randomUUID().slice(0, 6)}@su10.ru` });
      const a = h.account({ email: `other.${randomUUID().slice(0, 6)}@gmail.com` });
      await login(a);
      await adminReject(h.db, (await requestOf(a.sub))!.id, adminId);
      // Почту в su10 поменяли на корпоративную, совпадающую с пользователем.
      const r = await login({ ...a, email: u.email, emailVerified: true });
      expect(r).toEqual({ kind: 'rejected' });
      expect(await linkOf(a.sub)).toBeNull();
      expect(await blockOf(a.sub)).toEqual({ reason: 'reject' });
    });

    it('сверка группы тоже автопривязывает — по emailVerified из Admin API', async () => {
      const u = await h.createUser({ email: `sync.${randomUUID().slice(0, 6)}@mstroy.pro` });
      const a = h.account({ email: u.email, emailVerified: true });
      expect(await syncMember(a)).toBe('linked');
      expect(await requestOf(a.sub)).toMatchObject({ status: 'linked', origin: 'kc_sync', first_seen_at: null });
      const b = h.account({ email: `nv.${randomUUID().slice(0, 6)}@mstroy.pro`, emailVerified: false });
      await h.createUser({ email: b.email! });
      expect(await syncMember(b)).toBe('created');
      expect(await linkOf(b.sub)).toBeNull();
    });
  });

  // ─── Решения администратора ─────────────────────────────────────────────

  describe('решения администратора', () => {
    it('«Привязать» к пользователю с другой почтой: users.id, роль, почта и объекты не меняются', async () => {
      const s1 = await h.createSite();
      const s2 = await h.createSite();
      const v = await h.createUser({ email: `apetrova.${randomUUID().slice(0, 6)}@mstroy.pro`, role: 'observer' });
      await h.sql`INSERT INTO user_sites (user_id, site_id) VALUES (${v.id}, ${s1}), (${v.id}, ${s2})`;
      const [before] = await h.sql`SELECT id, email, role, site_id, password_hash, is_active FROM users WHERE id = ${v.id}`;
      const a = h.account({ email: `a.petrova.${randomUUID().slice(0, 6)}@su10.ru`, emailVerified: true });
      const requestId = await newRequest(a);

      const res = await asAdmin('POST', `/api/v1/admin/identity-requests/${requestId}/link`, { userId: v.id });
      expect(res.statusCode).toBe(200);
      expect(res.json().request).toMatchObject({ status: 'linked', linkedUser: { id: v.id, role: 'observer' } });

      const [after] = await h.sql`SELECT id, email, role, site_id, password_hash, is_active FROM users WHERE id = ${v.id}`;
      expect(after).toEqual(before);
      const sites = await h.sql`SELECT site_id FROM user_sites WHERE user_id = ${v.id} ORDER BY site_id`;
      expect(sites.map((r) => r.site_id)).toEqual([s1, s2].sort());
      expect(await linkOf(a.sub)).toMatchObject({ user_id: v.id, source: 'admin', linked_by: adminId });

      // Вход идёт в того же пользователя matcheck — с его ролью.
      expect(await login(a)).toMatchObject({ kind: 'user', userId: v.id, role: 'observer', linkedVia: 'existing' });
    });

    it('смена почты в su10 после привязки не меняет владельца и не переписывает почту matcheck', async () => {
      const v = await h.createUser({ email: `owner.${randomUUID().slice(0, 6)}@su10.ru` });
      const a = h.account({ email: v.email, emailVerified: true });
      expect(await login(a)).toMatchObject({ kind: 'user', userId: v.id });
      // В su10 почту поменяли — и она совпала с ДРУГИМ пользователем matcheck.
      const w = await h.createUser({ email: `newmail.${randomUUID().slice(0, 6)}@su10.ru` });
      const r = await login({ ...a, email: w.email, emailVerified: true });
      expect(r).toMatchObject({ kind: 'user', userId: v.id, linkedVia: 'existing' });
      expect(await linkOfUser(w.id)).toBeNull();
      const [row] = await h.sql<{ email: string }[]>`SELECT email FROM users WHERE id = ${v.id}`;
      expect(row!.email).toBe(v.email);
    });

    it('«Привязать» пользователя, уже связанного с другой учёткой → 409 user_already_linked, заявка ждёт', async () => {
      const v = await h.createUser();
      await h.link(v.id, h.account().sub);
      const a = h.account();
      const requestId = await newRequest(a);
      const res = await asAdmin('POST', `/api/v1/admin/identity-requests/${requestId}/link`, { userId: v.id });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe('user_already_linked');
      expect(await requestOf(a.sub)).toMatchObject({ status: 'pending', linked_user_id: null });
    });

    it('«Создать»: почта занята → 409 email_taken с existingUserId; иначе новый пользователь со связью request', async () => {
      const taken = await h.createUser({ email: `taken.${randomUUID().slice(0, 6)}@su10.ru` });
      const a = h.account({ email: taken.email });
      const requestId = await newRequest(a);
      const dup = await asAdmin('POST', `/api/v1/admin/identity-requests/${requestId}/create-user`, { role: 'manager' });
      expect(dup.statusCode).toBe(409);
      expect(dup.json()).toMatchObject({ error: 'email_taken', details: { existingUserId: taken.id } });
      expect(await requestOf(a.sub)).toMatchObject({ status: 'pending' });

      const b = h.account({ email: `fresh.${randomUUID().slice(0, 6)}@su10.ru` });
      const rid = await newRequest(b);
      const ok = await asAdmin('POST', `/api/v1/admin/identity-requests/${rid}/create-user`, { role: 'monitor' });
      expect(ok.statusCode).toBe(200);
      const created = ok.json().request.linkedUser as { id: string; role: string; email: string };
      expect(created).toMatchObject({ role: 'monitor', email: b.email });
      expect(await linkOf(b.sub)).toMatchObject({ user_id: created.id, source: 'request' });
      // Пароль созданного никто не знает: вход по паролю с «пустым» не проходит.
      const [u] = await h.sql<{ password_hash: string }[]>`SELECT password_hash FROM users WHERE id = ${created.id}`;
      expect(u!.password_hash).toMatch(/^\$2/);
      await h.sql`UPDATE identity_requests SET status = 'pending', linked_user_id = NULL WHERE id = ${rid}`;
      await h.sql`DELETE FROM users WHERE id = ${created.id}`;
    });

    it('«Отклонить» → блокировка reject; «Открыть заново» → pending, блокировка остаётся', async () => {
      const a = h.account();
      const requestId = await newRequest(a);
      expect((await asAdmin('POST', `/api/v1/admin/identity-requests/${requestId}/reject`)).statusCode).toBe(200);
      expect(await blockOf(a.sub)).toEqual({ reason: 'reject' });
      const again = await asAdmin('POST', `/api/v1/admin/identity-requests/${requestId}/reject`);
      expect(again.statusCode).toBe(409);
      expect(again.json().error).toBe('request_not_pending');
      expect((await asAdmin('POST', `/api/v1/admin/identity-requests/${requestId}/reopen`)).statusCode).toBe(200);
      expect(await requestOf(a.sub)).toMatchObject({ status: 'pending' });
      expect(await blockOf(a.sub)).toEqual({ reason: 'reject' });
    });

    it('мутации заявок — только по Bearer: тот же админ по access-cookie получает 403 bearer_required', async () => {
      const a = h.account();
      const requestId = await newRequest(a);
      const res = await h.app.inject({
        method: 'POST',
        url: `/api/v1/admin/identity-requests/${requestId}/reject`,
        cookies: { '__Host-access': adminBearer },
        headers: { 'sec-fetch-site': 'same-origin' },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('bearer_required');
      expect(await requestOf(a.sub)).toMatchObject({ status: 'pending' });
    });

    it('не-админ → 403', async () => {
      const m = await h.createUser();
      const { token } = await h.bearerFor(m.id, 'manager');
      const res = await h.app.inject({
        method: 'GET',
        url: '/api/v1/admin/identity-requests',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(403);
    });
  });

  // ─── «Отвязать» ──────────────────────────────────────────────────────────

  describe('«Отвязать»', () => {
    it('держится после чистки очереди заявок и повторной выдачи доступа в su10', async () => {
      const u = await h.createUser({ email: `unl.${randomUUID().slice(0, 6)}@su10.ru` });
      const a = h.account({ email: u.email, emailVerified: true, firstName: 'Анна', lastName: 'Петрова' });
      const keeper = h.account({ email: `keeper.${randomUUID().slice(0, 6)}@gmail.com` });
      // Доступ выдан → сверка привязала автоматически.
      h.kc.members = [memberOf(a), memberOf(keeper)];
      const first = await h.service.sync.run();
      expect(first.kind).toBe('ok');
      expect((await linkOf(a.sub))?.user_id).toBe(u.id);
      expect(await requestOf(a.sub)).toMatchObject({ status: 'linked', origin: 'kc_sync', first_seen_at: null });
      const s = await h.ssoSession(u.id, a, { link: false });

      // «Отвязать» через маршрут.
      const res = await asAdmin('DELETE', `/api/v1/admin/users/${u.id}/identity`);
      expect(res.statusCode).toBe(200);
      expect(await linkOf(a.sub)).toBeNull();
      expect(await blockOf(a.sub)).toEqual({ reason: 'unlink' });
      expect(await requestOf(a.sub)).toMatchObject({ status: 'pending', linked_user_id: null });
      expect(await h.sessionAlive(s.sessionId!)).toBe(false);
      expect(await h.oidcRow(s.sessionId!)).toBeNull();

      // Доступ отозвали; через портал человек не входил → чистка удаляет заявку…
      h.kc.members = [memberOf(keeper)];
      const cleaned = await h.service.sync.run();
      expect(cleaned.kind === 'ok' && cleaned.result.withdrawn).toBeGreaterThanOrEqual(1);
      expect(await requestOf(a.sub)).toBeNull();
      // …но решение «не привязывать» живёт отдельно и чисткой не задето.
      expect(await blockOf(a.sub)).toEqual({ reason: 'unlink' });

      // Доступ выдали снова: ни сверка, ни вход автопривязку не возвращают.
      h.kc.members = [memberOf(a), memberOf(keeper)];
      const again = await h.service.sync.run();
      expect(again.kind === 'ok' && again.result.linked).toBe(0);
      expect(await login(a)).toMatchObject({ kind: 'request' });
      expect(await linkOf(a.sub)).toBeNull();
      expect(await requestOf(a.sub)).toMatchObject({ status: 'pending' });
    });

    it('у пользователя без связи → 404 not_linked; парольные сессии «Отвязать» не трогает', async () => {
      const u = await h.createUser();
      const res = await asAdmin('DELETE', `/api/v1/admin/users/${u.id}/identity`);
      expect(res.statusCode).toBe(404);
      expect(res.json().error).toBe('not_linked');

      const v = await h.createUser({ role: 'inspector_kpp' });
      const tablet = await h.bearerFor(v.id, 'inspector_kpp');
      const a = h.account();
      const sso = await h.ssoSession(v.id, a);
      await adminUnlinkUser(h.db, v.id, adminId);
      expect(await h.sessionAlive(sso.sessionId)).toBe(false);
      expect(await h.sessionAlive(tablet.sessionId)).toBe(true);
    });
  });

  // ─── Удаление пользователя ───────────────────────────────────────────────

  describe('удаление пользователя со связью', () => {
    it('через маршрут: заявка → pending, связь ушла каскадом', async () => {
      const u = await h.createUser({ email: `del.${randomUUID().slice(0, 6)}@su10.ru` });
      const a = h.account({ email: u.email, emailVerified: true });
      expect((await login(a)).kind).toBe('user');
      expect((await requestOf(a.sub))?.status).toBe('linked');

      const res = await asAdmin('DELETE', `/api/v1/admin/users/${u.id}`);
      expect(res.statusCode).toBe(200);
      expect(await requestOf(a.sub)).toMatchObject({ status: 'pending', linked_user_id: null, decided_by: null });
      expect(await linkOf(a.sub)).toBeNull();
    });

    it('прямой DELETE без сброса заявки падает на CHECK identity_requests_linked_has_user', async () => {
      const u = await h.createUser({ email: `raw.${randomUUID().slice(0, 6)}@su10.ru` });
      const a = h.account({ email: u.email, emailVerified: true });
      expect((await login(a)).kind).toBe('user');
      const err = await h.sql`DELETE FROM users WHERE id = ${u.id}`.then(
        () => null,
        (e: { code?: string; constraint_name?: string }) => e,
      );
      expect(err).toMatchObject({ code: '23514', constraint_name: 'identity_requests_linked_has_user' });
      expect((await linkOf(a.sub))?.user_id).toBe(u.id);
      expect((await requestOf(a.sub))?.status).toBe('linked');
    });
  });

  // ─── Гонки ───────────────────────────────────────────────────────────────

  describe('гонки: оба порядка, у каждого свой исход', () => {
    type Settled<T> = { done: boolean; p: Promise<{ ok: true; v: T } | { ok: false; e: unknown }> };
    const settle = <T>(p: Promise<T>): Settled<T> => {
      const s: Settled<T> = {
        done: false,
        p: p.then(
          (v) => ({ ok: true as const, v }),
          (e: unknown) => ({ ok: false as const, e }),
        ),
      };
      void s.p.finally(() => {
        s.done = true;
      });
      return s;
    };
    /** Кто сейчас ждёт блокировку, которую держит pid (pg_blocking_pids — без чужих наборов). */
    const blockedBy = async (pid: number) =>
      (
        await h.sql<{ pid: number }[]>`
          SELECT pid FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`
      ).map((r) => r.pid);
    /** Держать блокировку строки в своей транзакции; вернуть pid и «отпустить». */
    const hold = async (lock: (c: Harness['sql']) => Promise<unknown>) => {
      const conn = await h.sql.reserve();
      await conn`BEGIN`;
      const [me] = await conn<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await lock(conn as unknown as Harness['sql']);
      return {
        pid: me!.pid,
        release: async () => {
          await conn`COMMIT`;
          conn.release();
        },
      };
    };
    /**
     * first встаёт на удерживаемой блокировке посреди своей транзакции (уже
     * держа замок субъекта); second запускается и ждёт first (или, без замка,
     * проходит сам либо встаёт на другой строке) — затем блокировка отпускается.
     */
    async function race<A, B>(
      gate: () => Promise<{ pid: number; release: () => Promise<void> }>,
      first: () => Promise<A>,
      second: () => Promise<B>,
    ) {
      const g = await gate();
      const a = settle(first());
      let firstPid = -1;
      const stuck = await waitUntil(async () => {
        const [pid] = await blockedBy(g.pid);
        if (pid !== undefined) firstPid = pid;
        return pid !== undefined || a.done;
      });
      expect(stuck).toBe(true);
      expect(a.done).toBe(false);
      const b = settle(second());
      await waitUntil(
        async () => b.done || (await blockedBy(firstPid)).length > 0 || (await blockedBy(g.pid)).length > 1,
        1500,
      );
      await g.release();
      return { first: await a.p, second: await b.p };
    }

    const fixture = async () => {
      const u = await h.createUser({ email: `race.${randomUUID().slice(0, 6)}@su10.ru` });
      const v = await h.createUser({ email: `race-v.${randomUUID().slice(0, 6)}@mstroy.pro` });
      const a = h.account({ email: u.email, emailVerified: true });
      const requestId = await newRequest(a);
      return { u, v, a, requestId };
    };
    const lockUser = (id: string) => () => hold((c) => c`SELECT 1 FROM users WHERE id = ${id} FOR UPDATE`);
    const lockRequestRow = (id: string) => () =>
      hold((c) => c`SELECT 1 FROM identity_requests WHERE id = ${id} FOR UPDATE`);

    // Без замка субъекта порядок «вход первым» дал бы: «Привязать» коммитит
    // связь к V, а вход, уже решивший автопривязать к U, получает конфликт и
    // показывает человеку «Заявка отправлена» (kind=request). Проверено мутацией.
    it('вход-автопривязка ↔ «Привязать»: вход первым — связь к U, «Привязать» 409 request_not_pending', async () => {
      const { u, v, a, requestId } = await fixture();
      const r = await race(lockUser(u.id), () => login(a), () => adminLink(h.db, requestId, v.id, adminId));
      expect(r.first).toMatchObject({ ok: true, v: { kind: 'user', userId: u.id, linkedVia: 'email' } });
      expect(r.second.ok).toBe(false);
      expect((r.second as { e: IdentityError }).e).toMatchObject({ code: 'request_not_pending', status: 409 });
      expect(await linkOf(a.sub)).toMatchObject({ user_id: u.id, source: 'email' });
      expect(await linkOfUser(v.id)).toBeNull();
      expect(await requestOf(a.sub)).toMatchObject({ status: 'linked', linked_user_id: u.id, decided_by: 'auto:email' });
    });

    it('вход-автопривязка ↔ «Привязать»: «Привязать» первым — связь к V, вход идёт в V по существующей связи', async () => {
      const { u, v, a, requestId } = await fixture();
      const r = await race(lockUser(v.id), () => adminLink(h.db, requestId, v.id, adminId), () => login(a));
      expect(r.first.ok).toBe(true);
      expect(r.second).toMatchObject({ ok: true, v: { kind: 'user', userId: v.id, linkedVia: 'existing' } });
      expect(await linkOf(a.sub)).toMatchObject({ user_id: v.id, source: 'admin' });
      expect(await linkOfUser(u.id)).toBeNull();
      expect(await requestOf(a.sub)).toMatchObject({ status: 'linked', linked_user_id: v.id, decided_by: adminId });
    });

    // Здесь страхуют и замок субъекта, и FOR SHARE на строке связи во входе.
    // Порядок «Отвязать» первым без ОБОИХ падает (проверено мутацией): вход
    // читает связь до удаления и создаёт сессию после того, как «Отвязать» уже
    // погасил сессии, — живая сессия отвязанного человека. Порядок «callback
    // первым» дополнительно держит блокировка строки связи (UPDATE
    // last_login_at во входе): DELETE «Отвязать» ждёт фиксации входа.
    it('«Отвязать» ↔ callback: callback первым — сессия создана и тут же погашена «Отвязать»', async () => {
      const u = await h.createUser({ email: `unr.${randomUUID().slice(0, 6)}@su10.ru` });
      const a = h.account({ email: u.email, emailVerified: true });
      await h.link(u.id, a.sub);
      const r = await race(lockUser(u.id), () => login(a), () => adminUnlinkUser(h.db, u.id, adminId));
      expect(r.first).toMatchObject({ ok: true, v: { kind: 'user', userId: u.id } });
      expect(r.second).toMatchObject({ ok: true, v: { revoked: 1 } });
      const sessionId = (r.first as { v: { sessionId: string } }).v.sessionId;
      expect(await h.sessionAlive(sessionId)).toBe(false);
      expect(await h.oidcRow(sessionId)).toBeNull();
      expect(await linkOf(a.sub)).toBeNull();
    });

    it('«Отвязать» ↔ callback: «Отвязать» первым — вход получает заявку, сессии нет', async () => {
      const u = await h.createUser({ email: `unr2.${randomUUID().slice(0, 6)}@su10.ru` });
      const a = h.account({ email: u.email, emailVerified: true });
      await h.link(u.id, a.sub);
      const requestId = await newRequest(a);
      await h.sql`UPDATE identity_requests SET status = 'linked', linked_user_id = ${u.id} WHERE id = ${requestId}`;
      const r = await race(lockRequestRow(requestId), () => adminUnlinkUser(h.db, u.id, adminId), () => login(a));
      expect(r.first).toMatchObject({ ok: true, v: { revoked: 0 } });
      expect(r.second).toMatchObject({ ok: true, v: { kind: 'request' } });
      const [n] = await h.sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM sessions WHERE user_id = ${u.id} AND invalidated_at IS NULL`;
      expect(n!.n).toBe(0);
      expect(await linkOf(a.sub)).toBeNull();
      expect(await blockOf(a.sub)).toEqual({ reason: 'unlink' });
    });

    // Без замка субъекта: сверка первой → вход не видит незакоммиченную связь,
    // сам пытается привязать, проигрывает ON CONFLICT и показывает «Заявка
    // отправлена» связанному человеку; вход первым → сверка пишет ложный
    // sso_link_conflict. Проверено мутацией.
    it('вход ↔ сверка: вход первым — привязка через вход, сверка ничего не делает, конфликтов нет', async () => {
      const { u, a, requestId } = await fixture();
      const r = await race(lockRequestRow(requestId), () => login(a), () => syncMember(a));
      expect(r.first).toMatchObject({ ok: true, v: { kind: 'user', userId: u.id, linkedVia: 'email' } });
      expect(r.second).toEqual({ ok: true, v: 'none' });
      expect(await linkOf(a.sub)).toMatchObject({ user_id: u.id, source: 'email' });
      expect(await eventsBySubjectUser('sso_link', u.id)).toBe(1);
      expect(await eventsBySubjectUser('sso_link_conflict', u.id)).toBe(0);
      expect(await requestOf(a.sub)).toMatchObject({ status: 'linked', linked_user_id: u.id });
    });

    it('вход ↔ сверка: сверка первой — привязка сверкой, вход идёт в того же пользователя', async () => {
      const { u, a, requestId } = await fixture();
      const r = await race(lockRequestRow(requestId), () => syncMember(a), () => login(a));
      expect(r.first).toEqual({ ok: true, v: 'linked' });
      expect(r.second).toMatchObject({ ok: true, v: { kind: 'user', userId: u.id, linkedVia: 'existing' } });
      expect(await eventsBySubjectUser('sso_link', u.id)).toBe(1);
      expect(await eventsBySubjectUser('sso_link_conflict', u.id)).toBe(0);
      expect(await requestOf(a.sub)).toMatchObject({ status: 'linked', linked_user_id: u.id });
      expect((await requestOf(a.sub))?.first_seen_at).not.toBeNull();
    });

    // Страхуют замок субъекта и FOR UPDATE строки заявки (lockRequest): без
    // обоих второй получил бы user_already_linked вместо request_not_pending.
    it('двойное «Привязать»: к V1 первым — связь к V1, второе 409 request_not_pending', async () => {
      const v1 = await h.createUser();
      const v2 = await h.createUser();
      const a = h.account();
      const requestId = await newRequest(a);
      const r = await race(
        lockUser(v1.id),
        () => adminLink(h.db, requestId, v1.id, adminId),
        () => adminLink(h.db, requestId, v2.id, adminId),
      );
      expect(r.first.ok).toBe(true);
      expect((r.second as { e: IdentityError }).e).toMatchObject({ code: 'request_not_pending', status: 409 });
      expect((await linkOf(a.sub))?.user_id).toBe(v1.id);
      expect(await linkOfUser(v2.id)).toBeNull();
      expect(await requestOf(a.sub)).toMatchObject({ status: 'linked', linked_user_id: v1.id });
    });

    it('двойное «Привязать»: к V2 первым — связь к V2, второе 409 request_not_pending', async () => {
      const v1 = await h.createUser();
      const v2 = await h.createUser();
      const a = h.account();
      const requestId = await newRequest(a);
      const r = await race(
        lockUser(v2.id),
        () => adminLink(h.db, requestId, v2.id, adminId),
        () => adminLink(h.db, requestId, v1.id, adminId),
      );
      expect(r.first.ok).toBe(true);
      expect((r.second as { e: IdentityError }).e).toMatchObject({ code: 'request_not_pending', status: 409 });
      expect((await linkOf(a.sub))?.user_id).toBe(v2.id);
      expect(await linkOfUser(v1.id)).toBeNull();
    });

    it('двойное нажатие «Привязать» одного и того же — одна связь, второе 409', async () => {
      const v = await h.createUser();
      const a = h.account();
      const requestId = await newRequest(a);
      const results = await Promise.allSettled([
        adminLink(h.db, requestId, v.id, adminId),
        adminLink(h.db, requestId, v.id, adminId),
      ]);
      expect(results.map((x) => x.status).sort()).toEqual(['fulfilled', 'rejected']);
      const rejected = results.find((x) => x.status === 'rejected') as PromiseRejectedResult;
      expect(rejected.reason).toMatchObject({ code: 'request_not_pending' });
      expect((await linkOf(a.sub))?.user_id).toBe(v.id);
    });
  });

  it('reopen не-отклонённой → 409', async () => {
    const a = h.account();
    const requestId = await newRequest(a);
    await expect(adminReopen(h.db, requestId, adminId)).rejects.toMatchObject({ code: 'request_not_rejected' });
  });

  it('adminCreateUser без почты в заявке и в теле → 400 email_required', async () => {
    const a = h.account({ email: null });
    const requestId = await newRequest(a);
    await expect(adminCreateUser(h.db, requestId, { role: 'manager' }, adminId)).rejects.toMatchObject({
      code: 'email_required',
      status: 400,
    });
  });
});
