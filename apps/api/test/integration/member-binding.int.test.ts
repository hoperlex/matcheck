/**
 * Роль «Пользователь» (member, склады Э4): привязка учётки к МОЛ или подрядчику — на живой БД.
 *
 * Что проверяется:
 *   • правила привязки (без привязки не включить, обе сразу нельзя, занятая запись МОЛ — 409);
 *   • идемпотентность: повтор того же запроса даёт тот же результат, не плодит строк и не
 *     гасит сессии повторно;
 *   • гонка двух учёток за одну запись МОЛ — ровно одна выигрывает;
 *   • смена роли member и смена его привязки гасят сессии;
 *   • запись МОЛ и подрядчик с привязанной учёткой не удаляются (одиночно — 409, массово —
 *     has_references), повтор удаления даёт тот же ответ;
 *   • правила одобрения su10 (normalizeRoleBindings) совпадают с правкой.
 *
 * Запуск: см. заголовок test/integration/auth-login.int.test.ts.
 * Без TEST_DATABASE_URL набор пропускается.
 */
import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { userAdminRoutes } from '../../src/routes/admin/users.js';
import { responsiblePersonRoutes } from '../../src/routes/responsiblePersons.js';
import { customerCounterpartyRoutes } from '../../src/routes/customer-counterparties.js';
import { IdentityError, normalizeRoleBindings } from '../../src/domain/sso/identity.js';
import type { AuthUser } from '../../src/plugins/auth.js';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

suite('«Пользователь»: привязка к МОЛ или подрядчику (реальный PostgreSQL)', () => {
  let sql: ReturnType<typeof postgres>;
  let app: FastifyInstance;

  const adminId = randomUUID();
  const userA = randomUUID();
  const userB = randomUUID();
  const molA = randomUUID();
  const molB = randomUUID();
  const molInactive = randomUUID();
  const contractor = randomUUID();
  const tag = randomUUID().slice(0, 8);

  const admin: AuthUser = {
    id: adminId,
    role: 'admin',
    siteId: null,
    contractorCustomerId: null,
    sessionId: 'sess-admin',
  };

  const patch = (id: string, payload: Record<string, unknown>) =>
    app.inject({ method: 'PATCH', url: `/api/v1/admin/users/${id}`, payload });

  const liveSessions = async (id: string): Promise<number> => {
    const rows = await sql<{ n: string }[]>`
      SELECT count(*)::text AS n FROM sessions WHERE user_id = ${id} AND invalidated_at IS NULL`;
    return Number(rows[0]?.n ?? '0');
  };

  const userRow = async (id: string) =>
    (
      await sql<
        {
          role: string;
          is_active: boolean;
          responsible_person_id: string | null;
          contractor_customer_id: string | null;
        }[]
      >`SELECT role, is_active, responsible_person_id, contractor_customer_id
          FROM users WHERE id = ${id}`
    )[0]!;

  const freshSession = async (id: string) => {
    await sql`DELETE FROM sessions WHERE user_id = ${id}`;
    await sql`UPDATE users SET sessions_invalidated_at = NULL WHERE id = ${id}`;
    await sql`INSERT INTO sessions (id, user_id) VALUES (${randomUUID()}, ${id})`;
  };

  beforeAll(async () => {
    sql = postgres(TEST_DATABASE_URL!, { max: 6 });

    app = Fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.decorate('db', drizzle(sql) as never);
    app.decorate('redis', { publish: async () => 0 } as never);
    app.decorate('authenticate', (async (req: { user?: AuthUser }) => {
      req.user = admin;
    }) as never);
    app.decorate(
      'authorize',
      ((...roles: AuthUser['role'][]) =>
        async (
          req: { user?: AuthUser },
          reply: { code: (c: number) => { send: (b: unknown) => void } },
        ) => {
          if (!req.user || !roles.includes(req.user.role)) {
            reply.code(403).send({ error: 'forbidden' });
          }
        }) as never,
    );
    app.decorate('logUnauthorized', (async () => undefined) as never);
    await app.register(userAdminRoutes);
    await app.register(responsiblePersonRoutes);
    await app.register(customerCounterpartyRoutes);
    await app.ready();

    await sql`INSERT INTO responsible_persons (id, full_name, is_active) VALUES
      (${molA}, ${`МОЛ А ${tag}`}, true),
      (${molB}, ${`МОЛ Б ${tag}`}, true),
      (${molInactive}, ${`МОЛ уволен ${tag}`}, false)`;
    await sql`INSERT INTO customer_counterparties (id, inn, name)
      VALUES (${contractor}, '', ${`Подрядчик ${tag}`})`;
    await sql`INSERT INTO users (id, email, password_hash, role, is_active) VALUES
      (${userA}, ${`member-a-${tag}@example.com`}, 'x', 'member', false),
      (${userB}, ${`member-b-${tag}@example.com`}, 'x', 'member', false)`;
  });

  beforeEach(async () => {
    await sql`UPDATE users SET role = 'member', is_active = false, responsible_person_id = NULL,
                     contractor_customer_id = NULL, sessions_invalidated_at = NULL
               WHERE id IN (${userA}, ${userB})`;
    await freshSession(userA);
    await freshSession(userB);
  });

  afterAll(async () => {
    await sql`DELETE FROM sessions WHERE user_id IN (${userA}, ${userB})`;
    await sql`DELETE FROM users WHERE id IN (${userA}, ${userB})`;
    await sql`DELETE FROM responsible_persons WHERE id IN (${molA}, ${molB}, ${molInactive})`;
    await sql`DELETE FROM customer_counterparties WHERE id = ${contractor}`;
    await app?.close();
    await sql?.end({ timeout: 5 });
  });

  it('включить Пользователя без привязки нельзя — 400, учётка не меняется', async () => {
    const res = await patch(userA, { isActive: true });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('binding_required');
    expect((await userRow(userA)).is_active).toBe(false);
  });

  it('обе привязки сразу — 400', async () => {
    const res = await patch(userA, {
      isActive: true,
      responsiblePersonId: molA,
      contractorCustomerId: contractor,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('binding_conflict');
  });

  it('привязка к МОЛ сохраняется; повтор того же запроса — тот же ответ, сессии не трогает второй раз', async () => {
    const first = await patch(userA, { isActive: true, responsiblePersonId: molA });
    expect(first.statusCode).toBe(200);
    expect(first.json().responsiblePersonId).toBe(molA);
    // Первая привязка — смена держателя: сессии погашены.
    expect(await liveSessions(userA)).toBe(0);

    await freshSession(userA);
    const again = await patch(userA, { isActive: true, responsiblePersonId: molA });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(first.json());
    // Повтор ничего не меняет — живая сессия осталась.
    expect(await liveSessions(userA)).toBe(1);
    const rows = await sql`SELECT id FROM users WHERE responsible_person_id = ${molA}`;
    expect(rows).toHaveLength(1);
  });

  it('занятая запись МОЛ — 409 с именем учётки; данные второй учётки не меняются', async () => {
    expect((await patch(userA, { isActive: true, responsiblePersonId: molA })).statusCode).toBe(200);
    const res = await patch(userB, { isActive: true, responsiblePersonId: molA });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('mol_taken');
    expect(res.json().details.userId).toBe(userA);
    expect(await userRow(userB)).toMatchObject({ is_active: false, responsible_person_id: null });
  });

  it('гонка двух учёток за одну запись МОЛ — выигрывает ровно одна', async () => {
    const [r1, r2] = await Promise.all([
      patch(userA, { isActive: true, responsiblePersonId: molB }),
      patch(userB, { isActive: true, responsiblePersonId: molB }),
    ]);
    expect([r1.statusCode, r2.statusCode].sort()).toEqual([200, 409]);
    const rows = await sql`SELECT id FROM users WHERE responsible_person_id = ${molB}`;
    expect(rows).toHaveLength(1);
  });

  it('неактивную запись МОЛ поставить нельзя, а уже стоящую — сохранить можно', async () => {
    const res = await patch(userA, { isActive: true, responsiblePersonId: molInactive });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('mol_not_available');

    await sql`UPDATE users SET responsible_person_id = ${molInactive}, is_active = true
               WHERE id = ${userA}`;
    const keep = await patch(userA, { fullName: 'Иванов И. И.' });
    expect(keep.statusCode).toBe(200);
    expect(keep.json().responsiblePersonId).toBe(molInactive);
  });

  it('к подрядчику можно привязать несколько Пользователей', async () => {
    expect(
      (await patch(userA, { isActive: true, contractorCustomerId: contractor })).statusCode,
    ).toBe(200);
    expect(
      (await patch(userB, { isActive: true, contractorCustomerId: contractor })).statusCode,
    ).toBe(200);
    expect((await userRow(userB)).contractor_customer_id).toBe(contractor);
  });

  it('смена привязки гасит сессии; уход из роли member — тоже, и привязка к подрядчику снимается', async () => {
    await patch(userA, { isActive: true, responsiblePersonId: molA });
    await freshSession(userA);
    const moved = await patch(userA, { responsiblePersonId: null, contractorCustomerId: contractor });
    expect(moved.statusCode).toBe(200);
    expect(await liveSessions(userA)).toBe(0);

    await freshSession(userA);
    const toManager = await patch(userA, { role: 'manager' });
    expect(toManager.statusCode).toBe(200);
    expect(toManager.json().contractorCustomerId).toBeNull();
    expect(await liveSessions(userA)).toBe(0);
  });

  it('менеджеру можно поставить запись МОЛ; inspector_kpp — привязка снимается', async () => {
    const res = await patch(userA, { role: 'manager', isActive: true, responsiblePersonId: molA });
    expect(res.statusCode).toBe(200);
    expect(res.json().responsiblePersonId).toBe(molA);
    const insp = await patch(userA, { role: 'inspector_kpp' });
    expect(insp.statusCode).toBe(200);
    expect(insp.json().responsiblePersonId).toBeNull();
  });

  it('запись МОЛ с привязанной учёткой не удаляется: 409 и повтор — тот же 409', async () => {
    await patch(userA, { isActive: true, responsiblePersonId: molA });
    for (let i = 0; i < 2; i++) {
      const res = await app.inject({ method: 'DELETE', url: `/api/v1/responsible-persons/${molA}` });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe('mol_bound');
    }
    const bulk = await app.inject({
      method: 'POST',
      url: '/api/v1/responsible-persons/bulk-delete',
      payload: { ids: [molA] },
    });
    expect(bulk.statusCode).toBe(200);
    expect(bulk.json()).toEqual({ deleted: [], skipped: [{ id: molA, reason: 'has_references' }] });
    const still = await sql`SELECT id FROM responsible_persons WHERE id = ${molA}`;
    expect(still).toHaveLength(1);
  });

  it('подрядчик с привязанным Пользователем не удаляется', async () => {
    await patch(userA, { isActive: true, contractorCustomerId: contractor });
    const res = await app.inject({
      method: 'DELETE',
      url: `/api/v1/customer-counterparties/${contractor}`,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('contractor_bound');
    const bulk = await app.inject({
      method: 'POST',
      url: '/api/v1/customer-counterparties/bulk-delete',
      payload: { ids: [contractor] },
    });
    expect(bulk.json()).toEqual({
      deleted: [],
      skipped: [{ id: contractor, reason: 'has_references' }],
    });
  });

  it('БД сама не даёт активного Пользователя без привязки и двух привязок сразу', async () => {
    await expect(
      sql`UPDATE users SET is_active = true WHERE id = ${userA}`,
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      sql`UPDATE users SET responsible_person_id = ${molA}, contractor_customer_id = ${contractor}
           WHERE id = ${userA}`,
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('одобрение su10 (normalizeRoleBindings): те же правила, что у правки', async () => {
    const db = drizzle(sql);
    await expect(normalizeRoleBindings(db as never, 'member', {})).rejects.toBeInstanceOf(
      IdentityError,
    );
    await patch(userA, { isActive: true, responsiblePersonId: molA });
    await expect(
      normalizeRoleBindings(db as never, 'member', { responsiblePersonId: molA }),
    ).rejects.toMatchObject({ code: 'mol_taken', status: 409 });
    const ok = await normalizeRoleBindings(db as never, 'member', {
      contractorCustomerId: contractor,
      siteId: randomUUID(),
    });
    expect(ok).toMatchObject({
      siteId: null,
      contractorCustomerId: contractor,
      responsiblePersonId: null,
    });
  });
});
