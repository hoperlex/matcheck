/**
 * Срочный рейс с планшета без заявки (этап 2a) на настоящем PostgreSQL:
 *   - отгрузка «перемещение» с «Куда» и обоими МОЛ → заявка с тем же id, без
 *     предварительного согласования, позиции = строки отгрузки; повтор мутации не
 *     дублирует ни заявку, ни события;
 *   - 2 этап меняет строки — позиции заявки следуют (количество, новая, удалённая);
 *   - после приёмки позиции фиксируются;
 *   - без МОЛ-отправителя или с чужим МОЛ — отгрузка сохраняется без заявки (200).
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
const { shipmentRoutes } = await import('../../src/routes/shipments.js');
const { deliveryRoutes } = await import('../../src/routes/deliveries.js');

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;
const RUN = String(Date.now()).slice(-6);

type Card = {
  state: string;
  flags: Record<string, boolean>;
  fromMol: { id: string } | null;
  toMol: { id: string } | null;
  shipment: { id: string; auto: boolean } | null;
  items: { id: string; nameRaw: string; qty: string; itemKind: string; inventoryNumber: string | null }[];
  events: { event: string; source: string }[];
};

suite('срочный рейс с планшета без заявки (реальный PostgreSQL)', { timeout: 120_000 }, () => {
  let app: FastifyInstance;
  let sql: ReturnType<typeof postgres>;
  const siteA = randomUUID();
  const siteB = randomUUID();
  const molA = randomUUID();
  const molB = randomUUID();
  const manager = randomUUID();
  const assetId = randomUUID();
  const kppA = randomUUID();
  const created: string[] = [];

  const user = (id: string, role: AuthUser['role'], siteId: string | null = null) =>
    ({ id, role, siteId, contractorCustomerId: null, siteIds: [] }) as unknown as AuthUser;
  let currentUser: AuthUser = user(kppA, 'inspector_kpp', siteA);
  let mobile = true;

  const req = (method: 'GET' | 'POST', url: string, payload?: object) =>
    app.inject({ method, url, ...(payload ? { payload } : {}), headers: mobile ? { 'x-client-type': 'mobile' } : {} });
  const card = async (id: string) => {
    currentUser = user(manager, 'manager');
    mobile = false;
    const res = await req('GET', `/api/v1/transfers/${id}`);
    currentUser = user(kppA, 'inspector_kpp', siteA);
    mobile = true;
    return res;
  };
  const shipment = (id: string, patch: Record<string, unknown> = {}) => ({
    id,
    statusCode: 'shipped',
    kind: 'transfer',
    siteId: siteA,
    destSiteId: siteB,
    receiverMolId: molB,
    senderMolId: molA,
    purpose: 'Перемещение на объект',
    vehiclePlate: 'А123ВС77',
    shippedAt: '2026-12-16T08:00:00.000Z',
    items: [
      { nameRaw: 'Опалубка', unit: 'шт', qtyActual: '40', lineNo: 1 },
      // ОС планшет берёт из справочника ОС (/sync assets) — с assetId.
      { nameRaw: 'Перфоратор', unit: 'шт', qtyActual: '1', lineNo: 2, itemKind: 'asset', assetId, inventoryNumber: `INV-O${RUN}` },
    ],
    ...patch,
  });
  const linesOf = (id: string) =>
    sql<{ id: string; name_raw: string; transfer_item_id: string | null }[]>`
      SELECT id, name_raw, transfer_item_id FROM shipment_items WHERE shipment_id = ${id} ORDER BY line_no`;
  const version = async (id: string) =>
    (await sql<{ version: number }[]>`SELECT version FROM shipments WHERE id = ${id}`)[0]!.version;

  beforeAll(async () => {
    sql = postgres(TEST_DATABASE_URL!, { max: 6 });
    const db = drizzle(sql, { schema, casing: 'snake_case' }) as unknown as Db;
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
    await app.register(shipmentRoutes);
    await app.register(deliveryRoutes);
    await app.ready();

    await sql`INSERT INTO sites (id, code, name) VALUES
      (${siteA}, ${`OA${RUN}`}, 'Отправитель (рейс)'), (${siteB}, ${`OB${RUN}`}, 'Получатель (рейс)')`;
    await sql`INSERT INTO responsible_persons (id, full_name, is_active) VALUES
      (${molA}, ${`МОЛ А ${RUN}`}, true), (${molB}, ${`МОЛ Б ${RUN}`}, true)`;
    await sql`INSERT INTO assets (id, name, code, unit) VALUES (${assetId}, 'Перфоратор', ${`INV-O${RUN}`}, 'шт')`;
    for (const [id, role, site] of [
      [manager, 'manager', null],
      [kppA, 'inspector_kpp', siteA],
    ] as const) {
      await sql`INSERT INTO users (id, email, password_hash, role, site_id, full_name)
        VALUES (${id}, ${`tro-${id}@test`}, 'x', ${role}, ${site}, 'Пользователь')`;
    }
  });

  afterAll(async () => {
    if (!sql) return;
    await app.close();
    await sql`DELETE FROM deliveries WHERE site_id IN (${siteA}, ${siteB})`;
    await sql`DELETE FROM shipments WHERE site_id IN (${siteA}, ${siteB})`;
    await sql`DELETE FROM transfer_events WHERE transfer_id = ANY(${created})`;
    await sql`DELETE FROM transfers WHERE id = ANY(${created})`;
    await sql`DELETE FROM assets WHERE code LIKE ${`INV-O${RUN}%`}`;
    await sql`DELETE FROM users WHERE id IN (${manager}, ${kppA})`;
    await sql`DELETE FROM responsible_persons WHERE id IN (${molA}, ${molB})`;
    await sql`DELETE FROM sites WHERE id IN (${siteA}, ${siteB})`;
    await sql.end();
  });

  it('заявка по отгрузке: тот же id, позиции = строки, повтор без дублей; позиции следуют до приёмки', async () => {
    const id = randomUUID();
    created.push(id);
    expect((await req('POST', '/api/v1/shipments', shipment(id))).statusCode).toBe(200);

    let c = (await card(id)).json() as Card;
    expect(c).toMatchObject({ state: 'shipped', fromMol: { id: molA }, toMol: { id: molB }, shipment: { id, auto: false } });
    expect(c.flags.withoutPriorApproval).toBe(true);
    expect(c.items.map((i) => [i.nameRaw, i.qty, i.itemKind, i.inventoryNumber])).toEqual([
      ['Опалубка', '40', 'material', null],
      ['Перфоратор', '1', 'asset', `INV-O${RUN}`],
    ]);
    expect((await linesOf(id)).every((l) => l.transfer_item_id)).toBe(true);
    expect(c.events.map((e) => `${e.event}:${e.source}`)).toEqual(['created:tablet', 'shipped:tablet']);

    // Повтор той же мутации (обрыв связи) — та же заявка, событий не прибавилось.
    expect(
      (await req('POST', '/api/v1/shipments', shipment(id, { baseVersion: await version(id) }))).statusCode,
    ).toBe(200);
    c = (await card(id)).json() as Card;
    expect(c.events).toHaveLength(2);
    expect((await sql`SELECT 1 FROM transfers WHERE id = ${id}`).length).toBe(1);

    // 2 этап: количество изменилось, строка добавлена, ОС убрана.
    const lines = await linesOf(id);
    expect(
      (
        await req(
          'POST',
          '/api/v1/shipments',
          shipment(id, {
            statusCode: 'confirmed_mol',
            baseVersion: await version(id),
            items: [
              { id: lines[0]!.id, nameRaw: 'Опалубка', unit: 'шт', qtyActual: '38', lineNo: 1 },
              { nameRaw: 'Труба', unit: 'шт', qtyActual: '12', lineNo: 2 },
            ],
          }),
        )
      ).statusCode,
    ).toBe(200);
    c = (await card(id)).json() as Card;
    expect(c.items.map((i) => [i.nameRaw, i.qty])).toEqual([
      ['Опалубка', '38'],
      ['Труба', '12'],
    ]);
    const firstItem = c.items[0]!.id;

    // Приёмка на портале — позиции фиксируются.
    currentUser = user(manager, 'manager');
    mobile = false;
    const recv = await req('POST', `/api/v1/transfers/${id}/receive`, {
      deliveryId: randomUUID(),
      items: c.items.map((i) => ({ transferItemId: i.id, qty: i.qty })),
    });
    expect(recv.statusCode).toBe(200);
    currentUser = user(kppA, 'inspector_kpp', siteA);
    mobile = true;
    const after = await linesOf(id);
    await req(
      'POST',
      '/api/v1/shipments',
      shipment(id, {
        statusCode: 'confirmed_mol',
        baseVersion: await version(id),
        items: [
          { id: after[0]!.id, nameRaw: 'Опалубка', unit: 'шт', qtyActual: '30', lineNo: 1 },
          { id: after[1]!.id, nameRaw: 'Труба', unit: 'шт', qtyActual: '12', lineNo: 2 },
        ],
      }),
    );
    c = (await card(id)).json() as Card;
    expect(c.state).toBe('received');
    expect(c.items.map((i) => [i.id, i.qty])).toEqual([
      [firstItem, '38'],
      [c.items[1]!.id, '12'],
    ]);
  });

  it('без МОЛ-отправителя или с неизвестным МОЛ — отгрузка без заявки, не отказ', async () => {
    for (const patch of [{ senderMolId: null }, { senderMolId: randomUUID() }, { destSiteId: siteA }]) {
      const id = randomUUID();
      const res = await req('POST', '/api/v1/shipments', shipment(id, patch));
      if ((patch as { destSiteId?: string }).destSiteId === siteA) {
        // «Куда» = свой объект — вид «перемещение» отклоняет сам CHECK вида; заявки нет.
        expect((await sql`SELECT 1 FROM transfers WHERE id = ${id}`).length).toBe(0);
        continue;
      }
      expect(res.statusCode).toBe(200);
      expect((await sql`SELECT 1 FROM transfers WHERE id = ${id}`).length).toBe(0);
      const [row] = await sql<{ transfer_id: string | null; kind: string }[]>`
        SELECT transfer_id, kind FROM shipments WHERE id = ${id}`;
      expect(row).toEqual({ transfer_id: null, kind: 'transfer' });
    }
  });
});
