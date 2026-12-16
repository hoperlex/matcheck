/**
 * Заявки на перемещение в /sync планшета (этап 2a) на настоящем PostgreSQL:
 *   - первый проход: заявка видна обоим объектам (откуда и куда) с позициями, без
 *     истории; чужому объекту — нет;
 *   - дельта отправителю после приёмки на объекте получателя (другой объект!) —
 *     заявка приезжает уже «Принято»; быстрый холостой путь её не теряет;
 *   - дельта без изменений — пустой раздел.
 *
 * Запуск: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5444/<база>
 */
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { drizzle } from 'drizzle-orm/postgres-js';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../src/db/schema.js';
import type { Db } from '../../src/db/client.js';
import type { AuthUser } from '../../src/plugins/auth.js';
import type * as Events from '../../src/routes/events.js';

vi.mock('../../src/routes/events.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Events>()),
  publishEvent: vi.fn(),
}));

const { transferRoutes } = await import('../../src/routes/transfers.js');
const { syncRoutes } = await import('../../src/routes/sync.js');
const { hasDeltaChanges } = await import('../../src/domain/sync/delta-changes.js');

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;
const RUN = String(Date.now()).slice(-6);

type SyncTransfer = { id: string; state: string; items: { id: string; receivedQty: string | null }[]; events?: unknown };

suite('перемещение в /sync планшета (реальный PostgreSQL)', { timeout: 120_000 }, () => {
  let app: FastifyInstance;
  let sql: ReturnType<typeof postgres>;
  let db: Db;
  const siteA = randomUUID();
  const siteB = randomUUID();
  const siteC = randomUUID();
  const molA = randomUUID();
  const molB = randomUUID();
  const managerA = randomUUID();
  const managerB = randomUUID();
  const kppA = randomUUID();
  const kppB = randomUUID();
  const kppC = randomUUID();
  const transferIds: string[] = [];

  const user = (id: string, role: AuthUser['role'], siteId: string | null = null) =>
    ({ id, role, siteId, contractorCustomerId: null, siteIds: [], sessionId: randomUUID() }) as unknown as AuthUser;
  let currentUser: AuthUser = user(managerA, 'manager');

  const syncAs = async (id: string, site: string, since?: Date) => {
    currentUser = user(id, 'inspector_kpp', site);
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/sync${since ? `?since=${encodeURIComponent(since.toISOString())}` : ''}`,
      headers: { 'x-client-type': 'mobile' },
    });
    expect(res.statusCode).toBe(200);
    return (res.json() as { transfers?: SyncTransfer[] }).transfers ?? [];
  };

  beforeAll(async () => {
    sql = postgres(TEST_DATABASE_URL!, { max: 6 });
    db = drizzle(sql, { schema, casing: 'snake_case' }) as unknown as Db;
    app = Fastify({ logger: false });
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.decorate('db', db as never);
    app.decorate('authenticate', async (r: { user?: AuthUser }) => {
      r.user = currentUser;
    });
    app.decorate(
      'authorize',
      (...roles: AuthUser['role'][]) =>
        async (
          r: { user?: AuthUser },
          reply: { code: (c: number) => { send: (b: unknown) => void } },
        ) => {
          if (!r.user || !roles.includes(r.user.role)) reply.code(403).send({ error: 'forbidden' });
        },
    );
    await app.register(transferRoutes);
    await app.register(syncRoutes);
    await app.ready();

    await sql`INSERT INTO sites (id, code, name) VALUES
      (${siteA}, ${`YA${RUN}`}, 'Отправитель (sync)'), (${siteB}, ${`YB${RUN}`}, 'Получатель (sync)'),
      (${siteC}, ${`YC${RUN}`}, 'Чужой (sync)')`;
    await sql`INSERT INTO responsible_persons (id, full_name, is_active) VALUES
      (${molA}, ${`МОЛ А ${RUN}`}, true), (${molB}, ${`МОЛ Б ${RUN}`}, true)`;
    for (const [id, role, site] of [
      [managerA, 'manager', null],
      [managerB, 'manager', null],
      [kppA, 'inspector_kpp', siteA],
      [kppB, 'inspector_kpp', siteB],
      [kppC, 'inspector_kpp', siteC],
    ] as const) {
      await sql`INSERT INTO users (id, email, password_hash, role, site_id, full_name)
        VALUES (${id}, ${`trs-${id}@test`}, 'x', ${role}, ${site}, 'Пользователь')`;
    }
  });

  afterAll(async () => {
    if (!sql) return;
    await app.close();
    await sql`DELETE FROM deliveries WHERE site_id IN (${siteA}, ${siteB}, ${siteC})`;
    await sql`DELETE FROM shipments WHERE site_id IN (${siteA}, ${siteB}, ${siteC})`;
    await sql`DELETE FROM transfer_events WHERE transfer_id = ANY(${transferIds})`;
    await sql`DELETE FROM transfers WHERE id = ANY(${transferIds})`;
    await sql`DELETE FROM users WHERE id IN (${managerA}, ${managerB}, ${kppA}, ${kppB}, ${kppC})`;
    await sql`DELETE FROM responsible_persons WHERE id IN (${molA}, ${molB})`;
    await sql`DELETE FROM sites WHERE id IN (${siteA}, ${siteB}, ${siteC})`;
    await sql.end();
  });

  it('первый проход обоим объектам; дельта отправителю после приёмки у получателя', async () => {
    const id = randomUUID();
    transferIds.push(id);
    currentUser = user(managerA, 'manager');
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/transfers',
      payload: {
        id,
        fromSiteId: siteA,
        toSiteId: siteB,
        fromMolId: molA,
        toMolId: molB,
        items: [
          { nameRaw: 'Опалубка', unit: 'шт', qty: '40' },
          { nameRaw: 'Труба', unit: 'шт', qty: '12' },
        ],
      },
    });
    expect(created.statusCode).toBe(200);
    const items = (created.json() as SyncTransfer).items;
    currentUser = user(managerB, 'manager');
    await app.inject({ method: 'POST', url: `/api/v1/transfers/${id}/approve`, payload: {} });

    const forB = (await syncAs(kppB, siteB)).find((t) => t.id === id);
    expect(forB).toMatchObject({ state: 'approved' });
    expect(forB!.items).toHaveLength(2);
    expect(forB!.events).toBeUndefined();
    expect((await syncAs(kppA, siteA)).some((t) => t.id === id)).toBe(true);
    expect((await syncAs(kppC, siteC)).some((t) => t.id === id)).toBe(false);

    const before = new Date(Date.now() - 1000);
    currentUser = user(managerB, 'manager');
    const received = await app.inject({
      method: 'POST',
      url: `/api/v1/transfers/${id}/receive`,
      payload: {
        deliveryId: randomUUID(),
        items: [
          { transferItemId: items[0]!.id, qty: '40' },
          { transferItemId: items[1]!.id, qty: '10' },
        ],
      },
    });
    expect(received.statusCode).toBe(200);

    // Отправитель: приёмка на чужом объекте, но заявка его — дельта не теряется.
    expect(await hasDeltaChanges(db, { since: before, siteId: siteA })).toBe(true);
    const forA = (await syncAs(kppA, siteA, before)).find((t) => t.id === id);
    expect(forA).toMatchObject({ state: 'received' });
    expect(forA!.items.map((i) => i.receivedQty)).toEqual(['40', '10']);

    // Ветки дельты по отдельности: событие истории без правки заявки (так пишутся
    // вложения) и правка приёмки без события (количество на 1 этапе).
    await sql`UPDATE transfers SET updated_at = now() - interval '1 day' WHERE id = ${id}`;
    await sql`UPDATE deliveries SET updated_at = now() - interval '1 day' WHERE transfer_id = ${id}`;
    await sql`UPDATE shipments SET updated_at = now() - interval '1 day' WHERE transfer_id = ${id}`;
    await sql`UPDATE transfer_events SET recorded_at = recorded_at - interval '1 day' WHERE transfer_id = ${id}`;
    const mark = new Date(Date.now() - 1000);
    expect((await syncAs(kppA, siteA, mark)).some((t) => t.id === id)).toBe(false);
    await sql`INSERT INTO transfer_events (transfer_id, event_key, event, source, details)
              VALUES (${id}, ${`test:${RUN}`}, 'attachment_added', 'portal', '{}'::jsonb)`;
    expect((await syncAs(kppA, siteA, mark)).some((t) => t.id === id)).toBe(true);
    expect(await hasDeltaChanges(db, { since: mark, siteId: siteA })).toBe(true);
    const mark2 = new Date(Date.now() + 1000);
    await new Promise((r) => setTimeout(r, 1200));
    await sql`UPDATE deliveries SET updated_at = now() WHERE transfer_id = ${id}`;
    expect((await syncAs(kppA, siteA, mark2)).some((t) => t.id === id)).toBe(true);
    expect(await hasDeltaChanges(db, { since: mark2, siteId: siteA })).toBe(true);

    // Без изменений после границы — пусто.
    const later = new Date(Date.now() + 60 * 60 * 1000);
    expect(await syncAs(kppA, siteA, later)).toEqual([]);
    expect(await hasDeltaChanges(db, { since: later, siteId: siteC })).toBe(false);

    // Быстрый путь по отдельности (граница в будущем — «новее» только своё, как в
    // sync-fast-empty): событие истории и правка приёмки другого объекта.
    expect(await hasDeltaChanges(db, { since: later, siteId: siteA })).toBe(false);
    const after = new Date(later.getTime() + 60 * 1000).toISOString();
    await sql`INSERT INTO transfer_events (transfer_id, event_key, event, source, details, recorded_at)
              VALUES (${id}, ${`future:${RUN}`}, 'attachment_added', 'portal', '{}'::jsonb, ${after})`;
    expect(await hasDeltaChanges(db, { since: later, siteId: siteA })).toBe(true);
    expect(await hasDeltaChanges(db, { since: later, siteId: siteC })).toBe(false);
    await sql`DELETE FROM transfer_events WHERE event_key = ${`future:${RUN}`}`;
    await sql`UPDATE deliveries SET updated_at = ${after} WHERE transfer_id = ${id}`;
    expect(await hasDeltaChanges(db, { since: later, siteId: siteA })).toBe(true);
  });
});
