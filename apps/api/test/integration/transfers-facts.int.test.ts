/**
 * Факты перемещения с портала (этап 1a-II, domain/transfers/facts.ts) на настоящем
 * PostgreSQL:
 *   - «Отметить отгрузку»: отгрузка-перемещение со ссылками на строки заявки,
 *     «без предварительного согласования», повтор — без второй отгрузки и события,
 *     вторая отгрузка — 409; инспектор чужого объекта — 403;
 *   - справочник ОС: запись заводится один раз и общая для обеих сторон;
 *   - «Отметить прибытие» → «Подтвердить приёмку» работают с одной приёмкой;
 *     расхождение к заявке; повтор с тем же количеством — без события, другое
 *     количество — 409; несверенные строки — 400;
 *   - приёмка без отгрузки — автоотгрузка в той же транзакции; отправитель её
 *     уточняет, повтор уточнения — без события;
 *   - привязка оформленных на планшете операций: кандидаты, план из заявки для
 *     пустой отгрузки, сопоставление строк приёмки, автоотгрузка по привязанной
 *     подтверждённой приёмке, замена автоотгрузки фактической отгрузкой,
 *     повторная проверка под блокировкой.
 *
 * Запуск: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5444/<база>
 */
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { drizzle } from 'drizzle-orm/postgres-js';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../src/db/schema.js';
import type { Db } from '../../src/db/client.js';
import type { AuthUser } from '../../src/plugins/auth.js';
import type * as Events from '../../src/routes/events.js';

const events = vi.hoisted(() => ({
  published: [] as { type: string; entityId?: string; siteId?: string }[],
}));

vi.mock('../../src/routes/events.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Events>()),
  publishEvent: vi.fn((_app: unknown, event: { type: string; entityId?: string; siteId?: string }) => {
    events.published.push(event);
  }),
}));

const { transferRoutes } = await import('../../src/routes/transfers.js');

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;
const RUN = String(Date.now()).slice(-6);

type Card = {
  id: string;
  state: string;
  flags: Record<string, boolean>;
  shipment: { id: string; auto: boolean } | null;
  delivery: { id: string; statusCode: string } | null;
  items: {
    id: string;
    nameRaw: string;
    itemKind: string;
    qty: string;
    shippedQty: string | null;
    receivedQty: string | null;
  }[];
  events: { event: string; source: string; details: Record<string, unknown> }[];
};

suite('факты перемещения с портала (реальный PostgreSQL)', { timeout: 120_000 }, () => {
  let app: FastifyInstance;
  let sql: ReturnType<typeof postgres>;

  const siteA = randomUUID();
  const siteB = randomUUID();
  const molA = randomUUID();
  const molB = randomUUID();
  const managerA = randomUUID();
  const managerB = randomUUID();
  const inspectorA = randomUUID();
  const inspectorB = randomUUID();
  const transferIds: string[] = [];

  const user = (id: string, role: AuthUser['role'], siteId: string | null = null) =>
    ({ id, role, siteId, contractorCustomerId: null, siteIds: [] }) as unknown as AuthUser;
  let currentUser: AuthUser = user(managerA, 'manager');

  const req = (method: 'GET' | 'POST', url: string, payload?: object) =>
    app.inject({ method, url, ...(payload ? { payload } : {}) });
  const names = (c: Card) => c.events.map((e) => e.event);

  let invSeq = 0;
  /** Заявка: опалубка 40, труба 12, электроинструмент (ОС). approve — согласовать. */
  const newTransfer = async (approve: boolean) => {
    const id = randomUUID();
    transferIds.push(id);
    currentUser = user(managerA, 'manager');
    const res = await req('POST', '/api/v1/transfers', {
      id,
      fromSiteId: siteA,
      toSiteId: siteB,
      fromMolId: molA,
      toMolId: molB,
      items: [
        { nameRaw: 'Опалубка', unit: 'шт', qty: '40' },
        { nameRaw: 'Труба', unit: 'шт', qty: '12' },
        {
          nameRaw: 'Электроинструмент',
          unit: 'шт',
          qty: '1',
          itemKind: 'asset',
          inventoryNumber: `INV-F${RUN}-${++invSeq}`,
        },
      ],
    });
    expect(res.statusCode).toBe(200);
    if (approve) {
      currentUser = user(managerB, 'manager');
      expect((await req('POST', `/api/v1/transfers/${id}/approve`, {})).statusCode).toBe(200);
    }
    currentUser = user(managerA, 'manager');
    return (res.json() as Card).items;
  };
  const lines = (items: Card['items'], qty: (string | null)[]) =>
    items.map((i, idx) => ({ transferItemId: i.id, qty: qty[idx] ?? null }));
  const statusId = async (entity: 'delivery' | 'shipment', code: string) =>
    (
      await sql<{ id: string }[]>`
        SELECT id FROM statuses WHERE entity_type = ${entity} AND code = ${code} LIMIT 1`
    )[0]!.id;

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
    await app.ready();

    await sql`INSERT INTO sites (id, code, name) VALUES
      (${siteA}, ${`FA${RUN}`}, 'Отправитель (тест)'), (${siteB}, ${`FB${RUN}`}, 'Получатель (тест)')`;
    await sql`INSERT INTO responsible_persons (id, full_name, is_active) VALUES
      (${molA}, ${`МОЛ А ${RUN}`}, true), (${molB}, ${`МОЛ Б ${RUN}`}, true)`;
    for (const [id, role, site] of [
      [managerA, 'manager', null],
      [managerB, 'manager', null],
      [inspectorA, 'inspector_kpp', siteA],
      [inspectorB, 'inspector_kpp', siteB],
    ] as const) {
      await sql`INSERT INTO users (id, email, password_hash, role, site_id, full_name)
        VALUES (${id}, ${`trf-${id}@test`}, 'x', ${role}, ${site}, ${`Пользователь ${role}`})`;
    }
  });

  beforeEach(() => {
    events.published.length = 0;
  });

  afterAll(async () => {
    if (!sql) return;
    await app.close();
    await sql`DELETE FROM deliveries WHERE site_id IN (${siteA}, ${siteB})`;
    await sql`DELETE FROM shipments WHERE site_id IN (${siteA}, ${siteB})`;
    await sql`DELETE FROM transfer_events WHERE transfer_id = ANY(${transferIds})`;
    await sql`DELETE FROM transfers WHERE id = ANY(${transferIds})`;
    await sql`DELETE FROM assets WHERE code LIKE ${`INV-F${RUN}-%`}`;
    await sql`DELETE FROM users WHERE id IN (${managerA}, ${managerB}, ${inspectorA}, ${inspectorB})`;
    await sql`DELETE FROM responsible_persons WHERE id IN (${molA}, ${molB})`;
    await sql`DELETE FROM sites WHERE id IN (${siteA}, ${siteB})`;
    await sql.end();
  });

  it('отгрузка: связь со строками заявки, ОС в справочнике, повтор и вторая отгрузка', async () => {
    const items = await newTransfer(false);
    const id = transferIds.at(-1)!;
    const shipmentId = randomUUID();

    currentUser = user(inspectorB, 'inspector_kpp', siteB);
    const foreign = await req('POST', `/api/v1/transfers/${id}/ship`, {
      shipmentId,
      items: lines(items, ['40']),
    });
    expect(foreign.statusCode).toBe(403);
    expect(foreign.json().error).toBe('foreign_site');

    currentUser = user(inspectorA, 'inspector_kpp', siteA);
    events.published.length = 0;
    const res = await req('POST', `/api/v1/transfers/${id}/ship`, {
      shipmentId,
      vehiclePlate: 'А123ВС77',
      items: lines(items, ['40', '12', '1']),
    });
    expect(res.statusCode).toBe(200);
    const c = res.json() as Card;
    expect(c.state).toBe('shipped');
    expect(c.flags.withoutPriorApproval).toBe(true);
    expect(c.shipment).toMatchObject({ id: shipmentId, auto: false });
    expect(c.items.map((i) => i.shippedQty)).toEqual(['40', '12', '1']);
    const [sh] = await sql<{ kind: string; dest: string; mol: string; purpose: string; status: string }[]>`
      SELECT s.kind, s.dest_site_id AS dest, s.receiver_mol_id AS mol, s.purpose, st.code AS status
      FROM shipments s JOIN statuses st ON st.id = s.status_id WHERE s.id = ${shipmentId}`;
    expect(sh).toEqual({
      kind: 'transfer',
      dest: siteB,
      mol: molB,
      purpose: 'Перемещение на объект',
      status: 'confirmed_mol',
    });
    const assetLine = await sql<{ asset_id: string | null; item_kind: string }[]>`
      SELECT asset_id, item_kind FROM shipment_items WHERE shipment_id = ${shipmentId} AND item_kind = 'asset'`;
    expect(assetLine[0]!.asset_id).not.toBeNull();
    expect(events.published.map((e) => e.type).sort()).toEqual([
      'shipment_updated',
      'transfer_updated',
      'transfer_updated',
    ]);

    events.published.length = 0;
    const again = await req('POST', `/api/v1/transfers/${id}/ship`, {
      shipmentId,
      vehiclePlate: 'А123ВС77',
      items: lines(items, ['40', '12', '1']),
    });
    expect(names(again.json() as Card)).toEqual(['created', 'shipped']);
    expect(events.published).toHaveLength(0);

    const second = await req('POST', `/api/v1/transfers/${id}/ship`, {
      shipmentId: randomUUID(),
      items: [],
    });
    expect(second.statusCode).toBe(409);
    expect(second.json().error).toBe('already_shipped');

    // Прибытие и приёмка — одна приёмка; ОС — та же запись справочника.
    currentUser = user(inspectorB, 'inspector_kpp', siteB);
    const deliveryId = randomUUID();
    const arrived = await req('POST', `/api/v1/transfers/${id}/arrive`, {
      deliveryId,
      vehiclePlate: 'А123ВС77',
    });
    expect((arrived.json() as Card).state).toBe('arrived');
    const planned = await sql<{ qty_planned: string; qty_actual: string | null }[]>`
      SELECT qty_planned, qty_actual FROM delivery_items WHERE delivery_id = ${deliveryId} ORDER BY line_no`;
    expect(planned.map((p) => [Number(p.qty_planned), p.qty_actual])).toEqual([
      [40, null],
      [12, null],
      [1, null],
    ]);
    expect(
      (await req('POST', `/api/v1/transfers/${id}/arrive`, { deliveryId: randomUUID() })).json().error,
    ).toBe('already_arrived');

    const unchecked = await req('POST', `/api/v1/transfers/${id}/receive`, {
      deliveryId: randomUUID(),
      items: lines(items, ['40', '10']),
    });
    expect(unchecked.json().error).toBe('unchecked_lines');
    const badAsset = await req('POST', `/api/v1/transfers/${id}/receive`, {
      deliveryId: randomUUID(),
      items: lines(items, ['40', '10', '2']),
    });
    expect(badAsset.json().error).toBe('asset_qty');

    const received = await req('POST', `/api/v1/transfers/${id}/receive`, {
      deliveryId: randomUUID(),
      items: lines(items, ['40', '10', '1']),
    });
    const r = received.json() as Card;
    expect(r.state).toBe('received');
    expect(r.delivery).toMatchObject({ id: deliveryId, statusCode: 'confirmed_mol' });
    expect(r.items.map((i) => i.receivedQty)).toEqual(['40', '10', '1']);
    expect(r.flags.discrepancy).toBe(true);
    expect(r.flags.autoShipment).toBe(false);
    const assets = await sql<{ n: string }[]>`
      SELECT count(DISTINCT asset_id)::text AS n FROM (
        SELECT asset_id FROM shipment_items WHERE shipment_id = ${shipmentId} AND item_kind = 'asset'
        UNION ALL
        SELECT asset_id FROM delivery_items WHERE delivery_id = ${deliveryId} AND item_kind = 'asset') x`;
    expect(assets[0]!.n).toBe('1');

    const same = await req('POST', `/api/v1/transfers/${id}/receive`, {
      deliveryId,
      items: lines(items, ['40', '10', '1']),
    });
    expect(names(same.json() as Card)).toEqual(['created', 'shipped', 'arrived', 'received']);
    const other = await req('POST', `/api/v1/transfers/${id}/receive`, {
      deliveryId,
      items: lines(items, ['40', '12', '1']),
    });
    expect(other.json().error).toBe('already_received');
  });

  it('приёмка без отгрузки: автоотгрузка в той же транзакции; отправитель её уточняет', async () => {
    const items = await newTransfer(true);
    const id = transferIds.at(-1)!;
    currentUser = user(managerB, 'manager');
    const res = await req('POST', `/api/v1/transfers/${id}/receive`, {
      deliveryId: randomUUID(),
      items: lines(items, ['40', '10', '1']),
    });
    const c = res.json() as Card;
    expect(c.state).toBe('received');
    expect(c.flags.autoShipment).toBe(true);
    expect(c.flags.withoutPriorApproval).toBe(false);
    expect(c.items.map((i) => i.shippedQty)).toEqual(['40', '10', '1']);
    expect(c.events.map((e) => `${e.event}:${e.source}`)).toEqual([
      'created:portal',
      'approved:portal',
      'received:portal',
      'shipped:system',
    ]);
    const autoId = c.shipment!.id;

    currentUser = user(managerA, 'manager');
    const refine = {
      shipmentId: randomUUID(),
      vehiclePlate: 'В777ОР77',
      items: lines(items, ['40', '12', '1']),
    };
    const refined = (await req('POST', `/api/v1/transfers/${id}/ship`, refine)).json() as Card;
    expect(refined.shipment).toMatchObject({ id: autoId, auto: false });
    expect(refined.flags.autoShipment).toBe(false);
    expect(refined.items.map((i) => i.shippedQty)).toEqual(['40', '12', '1']);
    expect(refined.events.at(-1)).toMatchObject({
      event: 'shipment_updated',
      details: { refinedAuto: true },
    });
    const retry = (await req('POST', `/api/v1/transfers/${id}/ship`, refine)).json() as Card;
    expect(retry.events).toHaveLength(refined.events.length);
  });

  it('привязка оформленных на планшете операций', async () => {
    await newTransfer(true);
    const id = transferIds.at(-1)!;
    const legacyShipment = randomUUID();
    await sql`INSERT INTO shipments (id, site_id, status_id, kind, purpose, vehicle_plate, shipped_at, version)
      VALUES (${legacyShipment}, ${siteA}, ${await statusId('shipment', 'confirmed_mol')}, 'contractor',
              'Перемещение на объект', 'А123ВС77', now(), 1)`;
    const legacyDelivery = randomUUID();
    await sql`INSERT INTO deliveries (id, site_id, status_id, arrived_at, vehicle_plate, version)
      VALUES (${legacyDelivery}, ${siteB}, ${await statusId('delivery', 'confirmed_mol')}, now(), 'А123ВС77', 1)`;
    await sql`INSERT INTO delivery_items (delivery_id, name_raw, qty_actual, unit, line_no) VALUES
      (${legacyDelivery}, ' опалубка ', '40', 'шт', 1),
      (${legacyDelivery}, 'Труба', '10', 'шт', 2),
      (${legacyDelivery}, 'Гвозди', '5', 'кг', 3)`;
    const blocked = randomUUID();
    await sql`INSERT INTO deliveries (id, site_id, status_id, arrived_at, version, pending_deletion_at,
              pending_deletion_by_user_id)
      VALUES (${blocked}, ${siteB}, ${await statusId('delivery', 'confirmed_mol')}, now(), 1, now(), ${managerA})`;

    const cands = await req('GET', `/api/v1/transfers/${id}/link-candidates?side=delivery`);
    const candIds = cands.json().items.map((i: { id: string }) => i.id);
    expect(candIds).toContain(legacyDelivery);
    expect(candIds).not.toContain(blocked);

    // Подтверждённая приёмка без отгрузки → автоотгрузка по её факту.
    const linkedD = await req('POST', `/api/v1/transfers/${id}/link`, {
      side: 'delivery',
      operationId: legacyDelivery,
    });
    const d = linkedD.json() as Card;
    expect(d.state).toBe('received');
    expect(d.items.map((i) => i.receivedQty)).toEqual(['40', '10', null]);
    expect(d.flags.autoShipment).toBe(true);
    expect(d.flags.discrepancy).toBe(true);
    expect(d.events.find((e) => e.event === 'linked')?.details).toMatchObject({
      matchedLines: 2,
      unmatchedLines: 1,
    });
    const [rec] = await sql<{ mol: string | null }[]>`
      SELECT recipient_mol_id AS mol FROM deliveries WHERE id = ${legacyDelivery}`;
    expect(rec!.mol).toBe(molB);

    // Кандидат-отгрузка совпадает по госномеру с привязанной приёмкой.
    const sc = await req('GET', `/api/v1/transfers/${id}/link-candidates?side=shipment`);
    const cand = sc.json().items.find((i: { id: string }) => i.id === legacyShipment);
    expect(cand.sameVehicle).toBe(true);

    // Фактическая отгрузка планшета заменяет автоотгрузку; пустые строки — планом.
    const autoId = d.shipment!.id;
    const linkedS = await req('POST', `/api/v1/transfers/${id}/link`, {
      side: 'shipment',
      operationId: legacyShipment,
    });
    const s = linkedS.json() as Card;
    expect(s.shipment).toMatchObject({ id: legacyShipment, auto: false });
    expect(s.state).toBe('received');
    expect(s.items.map((i) => i.shippedQty)).toEqual([null, null, null]);
    const [auto] = await sql<{ pending: Date | null; reason: string | null }[]>`
      SELECT pending_deletion_at AS pending, pending_deletion_reason AS reason FROM shipments WHERE id = ${autoId}`;
    expect(auto!.pending).not.toBeNull();
    expect(auto!.reason).toContain('Заменена фактической отгрузкой');
    const [legacy] = await sql<{ kind: string; dest: string; transfer_id: string; n: string }[]>`
      SELECT kind, dest_site_id AS dest, transfer_id,
             (SELECT count(*)::text FROM shipment_items WHERE shipment_id = ${legacyShipment}
                AND qty_planned IS NOT NULL AND qty_actual IS NULL) AS n
      FROM shipments WHERE id = ${legacyShipment}`;
    expect(legacy).toEqual({ kind: 'transfer', dest: siteB, transfer_id: id, n: '3' });

    // Повтор привязки — без события; привязанная уже не кандидат.
    const again = await req('POST', `/api/v1/transfers/${id}/link`, {
      side: 'shipment',
      operationId: legacyShipment,
    });
    expect((again.json() as Card).events).toHaveLength(s.events.length);
    const after = await req('GET', `/api/v1/transfers/${id}/link-candidates?side=shipment`);
    expect(after.json().items.map((i: { id: string }) => i.id)).not.toContain(legacyShipment);

    // Привязанная начатая приёмка со строкой не из заявки: подтверждение не
    // досоздаёт строки заявки рядом с ней (двойной счёт) — 409, ничего не меняется.
    const items3 = await newTransfer(true);
    const id3 = transferIds.at(-1)!;
    const started = randomUUID();
    await sql`INSERT INTO deliveries (id, site_id, status_id, arrived_at, version)
      VALUES (${started}, ${siteB}, ${await statusId('delivery', 'filled')}, now(), 1)`;
    await sql`INSERT INTO delivery_items (delivery_id, name_raw, qty_planned, unit, line_no) VALUES
      (${started}, 'Опалубка', '40', 'шт', 1), (${started}, 'Опалубка щитовая', '12', 'шт', 2)`;
    const linked3 = await req('POST', `/api/v1/transfers/${id3}/link`, {
      side: 'delivery',
      operationId: started,
    });
    expect((linked3.json() as Card).state).toBe('arrived');
    const confirm3 = await req('POST', `/api/v1/transfers/${id3}/receive`, {
      deliveryId: randomUUID(),
      items: lines(items3, ['40', '12', '1']),
    });
    expect(confirm3.statusCode).toBe(409);
    expect(confirm3.json().error).toBe('unmatched_lines');
    const [still] = await sql<{ code: string; n: string }[]>`
      SELECT st.code, (SELECT count(*)::text FROM delivery_items WHERE delivery_id = ${started}) AS n
      FROM deliveries d JOIN statuses st ON st.id = d.status_id WHERE d.id = ${started}`;
    expect(still).toEqual({ code: 'filled', n: '2' });

    // Помеченную на удаление привязать нельзя (повторная проверка под блокировкой).
    await newTransfer(true);
    const id2 = transferIds.at(-1)!;
    const refused = await req('POST', `/api/v1/transfers/${id2}/link`, {
      side: 'delivery',
      operationId: blocked,
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toBe('not_linkable');
  });
});
