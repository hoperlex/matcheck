/**
 * Перемещение на путях сохранения операций (этап 1b-II, domain/transfers/upsert.ts)
 * на настоящем PostgreSQL. Тела — как у планшета 1.0.42 (без transferId, вид
 * «подрядчику», без плана, item_kind по умолчанию) и новой сборки (с transferId):
 *   - привязанная отгрузка: поздний 2 этап со старой версией — не 409; вид, «Куда»,
 *     связь строк, ОС и план — от заявки и из БД; событие отгрузки;
 *   - приёмка планшета по заявке, когда приняли на портале, — повторное
 *     оформление, а не 409 и не вторая основная;
 *   - принцип 8: 1 этап с планшета → подтверждение на портале → 2 этап со старой
 *     версией: подтверждение портала остаётся, количества планшета — событием
 *     сверки, повтор — без нового события;
 *   - приёмка планшета по своей заявке: автоотгрузка, правка принятого — строки
 *     автоотгрузки следуют, событие изменения одно, повтор без событий;
 *   - планшеты 1.0.43 без сети: приёмка доходит раньше отгрузки — автоотгрузку заменяет
 *     настоящая, повтор каждого запроса ничего не добавляет;
 *   - заявка чужого объекта — операция сохраняется без связи;
 *   - не перемещение со старой версией — по-прежнему 409.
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
const { deliveryRoutes } = await import('../../src/routes/deliveries.js');
const { shipmentRoutes } = await import('../../src/routes/shipments.js');

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;
const RUN = String(Date.now()).slice(-6);

type Card = {
  state: string;
  flags: Record<string, boolean>;
  shipment: { id: string; auto: boolean } | null;
  delivery: { id: string; statusCode: string } | null;
  items: { id: string; shippedQty: string | null; receivedQty: string | null }[];
  events: { event: string; source: string; details: Record<string, unknown> }[];
};

suite('перемещение на путях сохранения операций (реальный PostgreSQL)', { timeout: 120_000 }, () => {
  let app: FastifyInstance;
  let sql: ReturnType<typeof postgres>;

  const siteA = randomUUID();
  const siteB = randomUUID();
  const siteC = randomUUID();
  const molA = randomUUID();
  const molB = randomUUID();
  const managerA = randomUUID();
  const managerB = randomUUID();
  const kppA = randomUUID();
  const kppB = randomUUID();
  const transferIds: string[] = [];

  const user = (id: string, role: AuthUser['role'], siteId: string | null = null) =>
    ({ id, role, siteId, contractorCustomerId: null, siteIds: [] }) as unknown as AuthUser;
  let currentUser: AuthUser = user(managerA, 'manager');
  let mobile = false;

  const req = (method: 'GET' | 'POST', url: string, payload?: object) =>
    app.inject({
      method,
      url,
      ...(payload ? { payload } : {}),
      headers: mobile ? { 'x-client-type': 'mobile' } : {},
    });
  const card = async (id: string) => {
    mobile = false;
    currentUser = user(managerA, 'manager');
    return (await req('GET', `/api/v1/transfers/${id}`)).json() as Card;
  };
  const asTablet = (id: string, site: string) => {
    currentUser = user(id, 'inspector_kpp', site);
    mobile = true;
  };
  const asPortal = (id: string) => {
    currentUser = user(id, 'manager');
    mobile = false;
  };
  let inv = 0;
  const newTransfer = async (approve = true) => {
    const id = randomUUID();
    transferIds.push(id);
    asPortal(managerA);
    const res = await req('POST', '/api/v1/transfers', {
      id,
      fromSiteId: siteA,
      toSiteId: siteB,
      fromMolId: molA,
      toMolId: molB,
      items: [
        { nameRaw: 'Опалубка', unit: 'шт', qty: '40' },
        { nameRaw: 'Перфоратор', unit: 'шт', qty: '1', itemKind: 'asset', inventoryNumber: `INV-U${RUN}-${++inv}` },
      ],
    });
    expect(res.statusCode).toBe(200);
    if (approve) {
      asPortal(managerB);
      await req('POST', `/api/v1/transfers/${id}/approve`, {});
    }
    return { id, items: (res.json() as Card).items };
  };
  const statusId = async (entity: 'delivery' | 'shipment', code: string) =>
    (
      await sql<{ id: string }[]>`
        SELECT id FROM statuses WHERE entity_type = ${entity} AND code = ${code} LIMIT 1`
    )[0]!.id;
  const itemsOf = async (table: 'delivery_items' | 'shipment_items', col: string, id: string) =>
    sql<
      {
        id: string;
        transfer_item_id: string | null;
        item_kind: string;
        asset_id: string | null;
        qty_planned: string | null;
        qty_actual: string | null;
        name_raw: string;
      }[]
    >`SELECT id, transfer_item_id, item_kind, asset_id, qty_planned, qty_actual, name_raw
      FROM ${sql(table)} WHERE ${sql(col)} = ${id} ORDER BY line_no`;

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
    await app.register(deliveryRoutes);
    await app.register(shipmentRoutes);
    await app.ready();

    await sql`INSERT INTO sites (id, code, name) VALUES
      (${siteA}, ${`UA${RUN}`}, 'Отправитель (upsert)'), (${siteB}, ${`UB${RUN}`}, 'Получатель (upsert)'),
      (${siteC}, ${`UC${RUN}`}, 'Третий (upsert)')`;
    await sql`INSERT INTO responsible_persons (id, full_name, is_active) VALUES
      (${molA}, ${`МОЛ А ${RUN}`}, true), (${molB}, ${`МОЛ Б ${RUN}`}, true)`;
    for (const [id, role, site] of [
      [managerA, 'manager', null],
      [managerB, 'manager', null],
      [kppA, 'inspector_kpp', siteA],
      [kppB, 'inspector_kpp', siteB],
    ] as const) {
      await sql`INSERT INTO users (id, email, password_hash, role, site_id, full_name)
        VALUES (${id}, ${`tru-${id}@test`}, 'x', ${role}, ${site}, 'Пользователь')`;
    }
  });

  afterAll(async () => {
    if (!sql) return;
    await app.close();
    await sql`DELETE FROM deliveries WHERE site_id IN (${siteA}, ${siteB}, ${siteC})`;
    await sql`DELETE FROM shipments WHERE site_id IN (${siteA}, ${siteB}, ${siteC})`;
    await sql`DELETE FROM transfer_events WHERE transfer_id = ANY(${transferIds})`;
    await sql`DELETE FROM transfers WHERE id = ANY(${transferIds})`;
    await sql`DELETE FROM assets WHERE code LIKE ${`INV-U${RUN}-%`}`;
    await sql`DELETE FROM users WHERE id IN (${managerA}, ${managerB}, ${kppA}, ${kppB})`;
    await sql`DELETE FROM responsible_persons WHERE id IN (${molA}, ${molB})`;
    await sql`DELETE FROM sites WHERE id IN (${siteA}, ${siteB}, ${siteC})`;
    await sql.end();
  });

  it('привязанная отгрузка: поздний 2 этап старого планшета не разрывает связь', async () => {
    const { id } = await newTransfer();
    const legacy = randomUUID();
    await sql`INSERT INTO shipments (id, site_id, status_id, kind, purpose, shipped_at, inspector_id, version)
      VALUES (${legacy}, ${siteA}, ${await statusId('shipment', 'shipped')}, 'contractor',
              'Перемещение на объект', now(), ${kppA}, 1)`;
    asPortal(managerA);
    expect(
      (await req('POST', `/api/v1/transfers/${id}/link`, { side: 'shipment', operationId: legacy }))
        .statusCode,
    ).toBe(200);
    const linkedLines = await itemsOf('shipment_items', 'shipment_id', legacy);
    expect(linkedLines.map((l) => l.transfer_item_id).every(Boolean)).toBe(true);

    // Планшет 1.0.42: вид «подрядчику», без «Куда», без плана, item_kind по умолчанию,
    // старая версия (привязка подняла её до 2).
    asTablet(kppA, siteA);
    const res = await req('POST', '/api/v1/shipments', {
      id: legacy,
      statusCode: 'confirmed_mol',
      kind: 'contractor',
      siteId: siteA,
      purpose: 'Перемещение на объект',
      items: linkedLines.map((l, idx) => ({
        id: l.id,
        nameRaw: l.name_raw,
        qtyActual: idx === 0 ? '38' : '1',
        unit: 'шт',
        lineNo: idx + 1,
      })),
      baseVersion: 1,
    });
    expect(res.statusCode).toBe(200);
    const [sh] = await sql<{ kind: string; dest: string; transfer_id: string; code: string }[]>`
      SELECT s.kind, s.dest_site_id AS dest, s.transfer_id, st.code
      FROM shipments s JOIN statuses st ON st.id = s.status_id WHERE s.id = ${legacy}`;
    expect(sh).toEqual({ kind: 'transfer', dest: siteB, transfer_id: id, code: 'confirmed_mol' });
    const lines = await itemsOf('shipment_items', 'shipment_id', legacy);
    expect(lines.map((l) => [l.transfer_item_id !== null, l.item_kind, l.asset_id !== null])).toEqual([
      [true, 'material', false],
      [true, 'asset', true],
    ]);
    expect(lines.map((l) => [Number(l.qty_planned), Number(l.qty_actual)])).toEqual([
      [40, 38],
      [1, 1],
    ]);
    const c = await card(id);
    expect(c.state).toBe('shipped');
    expect(c.items.map((i) => i.shippedQty)).toEqual(['38', '1']);
    expect(c.events.filter((e) => e.event === 'shipped')).toHaveLength(1);
  });

  it('приёмка планшета, когда уже приняли на портале, — повторное оформление', async () => {
    const { id, items } = await newTransfer();
    asPortal(managerB);
    await req('POST', `/api/v1/transfers/${id}/receive`, {
      deliveryId: randomUUID(),
      items: items.map((i) => ({ transferItemId: i.id, qty: i.id === items[0]!.id ? '40' : '1' })),
    });
    const tabletDelivery = randomUUID();
    asTablet(kppB, siteB);
    const res = await req('POST', '/api/v1/deliveries', {
      id: tabletDelivery,
      statusCode: 'confirmed_mol',
      siteId: siteB,
      recipientMolId: molB,
      transferId: id,
      items: [
        { nameRaw: 'Опалубка', qtyActual: '39', unit: 'шт', lineNo: 1, transferItemId: items[0]!.id },
        { nameRaw: 'Перфоратор', qtyActual: '1', unit: 'шт', lineNo: 2, transferItemId: items[1]!.id },
      ],
    });
    expect(res.statusCode).toBe(200);
    const [d] = await sql<{ transfer_id: string; dup: boolean; pending: Date | null }[]>`
      SELECT transfer_id, transfer_duplicate AS dup, pending_deletion_at AS pending
      FROM deliveries WHERE id = ${tabletDelivery}`;
    expect(d).toEqual({ transfer_id: id, dup: true, pending: null });
    const c = await card(id);
    expect(c.state).toBe('received');
    expect(c.flags.hasDuplicate).toBe(true);
    expect(c.items.map((i) => i.receivedQty)).toEqual(['40', '1']);
    expect(c.events.filter((e) => e.event === 'duplicate')).toHaveLength(1);
  });

  it('принцип 8: 2 этап со старой версией после подтверждения на портале — сверка, не 409', async () => {
    const { id, items } = await newTransfer();
    const deliveryId = randomUUID();
    asTablet(kppB, siteB);
    const stage1 = await req('POST', '/api/v1/deliveries', {
      id: deliveryId,
      statusCode: 'filled',
      siteId: siteB,
      recipientMolId: molB,
      transferId: id,
      vehiclePlate: 'А123ВС77',
      items: items.map((i, idx) => ({
        nameRaw: idx === 0 ? 'Опалубка' : 'Перфоратор',
        qtyPlanned: idx === 0 ? '40' : '1',
        unit: 'шт',
        lineNo: idx + 1,
        transferItemId: i.id,
      })),
    });
    expect(stage1.statusCode).toBe(200);
    expect((await card(id)).state).toBe('arrived');

    asPortal(managerB);
    const portal = await req('POST', `/api/v1/transfers/${id}/receive`, {
      deliveryId: randomUUID(),
      items: items.map((i, idx) => ({ transferItemId: i.id, qty: idx === 0 ? '40' : '1' })),
    });
    expect((portal.json() as Card).delivery).toMatchObject({ id: deliveryId, statusCode: 'confirmed_mol' });

    const lines = await itemsOf('delivery_items', 'delivery_id', deliveryId);
    const stage2 = {
      id: deliveryId,
      statusCode: 'confirmed_mol',
      siteId: siteB,
      recipientMolId: molB,
      items: lines.map((l, idx) => ({
        id: l.id,
        nameRaw: l.name_raw,
        qtyActual: idx === 0 ? '36' : '1',
        unit: 'шт',
        lineNo: idx + 1,
      })),
      baseVersion: 1,
    };
    // Те же количества, что подтвердил портал, — сверять нечего, события нет.
    asTablet(kppB, siteB);
    const same = await req('POST', '/api/v1/deliveries', {
      ...stage2,
      items: stage2.items.map((it, idx) => ({ ...it, qtyActual: idx === 0 ? '40' : '1' })),
    });
    expect(same.statusCode).toBe(200);
    expect((await card(id)).events.filter((e) => e.details.reconciliation === true)).toHaveLength(0);

    asTablet(kppB, siteB);
    const late = await req('POST', '/api/v1/deliveries', stage2);
    expect(late.statusCode).toBe(200);
    const after = await itemsOf('delivery_items', 'delivery_id', deliveryId);
    expect(after.map((l) => Number(l.qty_actual))).toEqual([40, 1]);
    const c = await card(id);
    const recon = c.events.filter((e) => e.details.reconciliation === true);
    expect(recon).toHaveLength(1);
    expect(recon[0]!.source).toBe('tablet');
    expect(recon[0]!.details.lines).toEqual([
      { transferItemId: items[0]!.id, qty: '36' },
      { transferItemId: items[1]!.id, qty: '1' },
    ]);
    asTablet(kppB, siteB);
    expect((await req('POST', '/api/v1/deliveries', stage2)).statusCode).toBe(200);
    expect((await card(id)).events.filter((e) => e.details.reconciliation === true)).toHaveLength(1);
  });

  it('приёмка по своей заявке: автоотгрузка следует за правкой принятого', async () => {
    const { id, items } = await newTransfer();
    const deliveryId = randomUUID();
    const body = (qty: string) => ({
      id: deliveryId,
      statusCode: 'confirmed_mol',
      siteId: siteB,
      recipientMolId: molB,
      transferId: id,
      items: items.map((i, idx) => ({
        nameRaw: idx === 0 ? 'Опалубка' : 'Перфоратор',
        qtyActual: idx === 0 ? qty : '1',
        unit: 'шт',
        lineNo: idx + 1,
        transferItemId: i.id,
      })),
    });
    asTablet(kppB, siteB);
    expect((await req('POST', '/api/v1/deliveries', body('40'))).statusCode).toBe(200);
    let c = await card(id);
    expect(c.state).toBe('received');
    expect(c.flags.autoShipment).toBe(true);
    expect(c.items.map((i) => i.shippedQty)).toEqual(['40', '1']);

    const lines = await itemsOf('delivery_items', 'delivery_id', deliveryId);
    const edit = {
      ...body('35'),
      transferId: undefined,
      items: lines.map((l, idx) => ({
        id: l.id,
        nameRaw: l.name_raw,
        qtyActual: idx === 0 ? '35' : '1',
        unit: 'шт',
        lineNo: idx + 1,
      })),
      baseVersion: 1,
    };
    asTablet(kppB, siteB);
    expect((await req('POST', '/api/v1/deliveries', edit)).statusCode).toBe(200);
    c = await card(id);
    expect(c.items.map((i) => [i.receivedQty, i.shippedQty])).toEqual([
      ['35', '35'],
      ['1', '1'],
    ]);
    const updates = c.events.filter((e) => e.event === 'receipt_updated');
    expect(updates).toHaveLength(1);
    const [{ version }] = await sql<{ version: number }[]>`SELECT version FROM deliveries WHERE id = ${deliveryId}`;
    asTablet(kppB, siteB);
    const again = await req('POST', '/api/v1/deliveries', { ...edit, baseVersion: version });
    expect(again.statusCode).toBe(200);
    expect((await card(id)).events.filter((e) => e.event === 'receipt_updated')).toHaveLength(1);
  });

  it('без сети у обоих: приёмка раньше отгрузки — автоотгрузку заменяет настоящая, повторы ничего не добавляют', async () => {
    const { id, items } = await newTransfer();
    const [l1, l2] = [items[0]!.id, items[1]!.id];
    // Оба этапа прошли без сети: в очереди планшета остаётся одно тело — 2 этап. Для
    // сервера это создание сразу подтверждённой операции (baseVersion 0).
    const at = new Date().toISOString();
    const body = (opId: string, siteId: string, qty: string) => ({
      id: opId,
      statusCode: 'confirmed_mol',
      siteId,
      vehiclePlate: 'В777ОР77',
      confirmedByMolAt: at,
      transferId: id,
      baseVersion: 0,
      items: [
        { id: randomUUID(), nameRaw: 'Опалубка', qtyActual: qty, unit: 'шт', lineNo: 1, transferItemId: l1 },
        { id: randomUUID(), nameRaw: 'Перфоратор', qtyActual: '1', unit: 'шт', lineNo: 2, transferItemId: l2 },
      ],
    });
    const receipt = { ...body(randomUUID(), siteB, '35'), arrivedAt: at };
    const shipment = { ...body(randomUUID(), siteA, '40'), kind: 'transfer', destSiteId: siteB, shippedAt: at };
    const receive = async () => {
      asTablet(kppB, siteB);
      const res = await req('POST', '/api/v1/deliveries', receipt);
      expect(res.statusCode, res.body).toBe(200);
    };
    const ship = async () => {
      asTablet(kppA, siteA);
      const res = await req('POST', '/api/v1/shipments', shipment);
      expect(res.statusCode, res.body).toBe(200);
      return res.json() as { transfer: { duplicate: boolean; auto: boolean } };
    };
    const operations = async () => {
      const rows = await sql<{ id: string; side: string; marked: boolean; duplicate: boolean; lines: number }[]>`
        SELECT s.id, 'shipment' AS side, s.pending_deletion_at IS NOT NULL AS marked, s.transfer_duplicate AS duplicate,
               (SELECT count(*)::int FROM shipment_items i WHERE i.shipment_id = s.id) AS lines
          FROM shipments s WHERE s.transfer_id = ${id}
        UNION ALL
        SELECT d.id, 'delivery', d.pending_deletion_at IS NOT NULL, d.transfer_duplicate,
               (SELECT count(*)::int FROM delivery_items i WHERE i.delivery_id = d.id)
          FROM deliveries d WHERE d.transfer_id = ${id}
        ORDER BY 2, 3`;
      return rows.map((r) => ({ ...r }));
    };

    await receive();
    const early = await card(id);
    expect(early.state).toBe('received');
    expect(early.shipment).toMatchObject({ auto: true });
    const autoId = early.shipment!.id;
    await receive(); // ответ до планшета не дошёл — то же тело ещё раз
    expect((await card(id)).events).toHaveLength(early.events.length);

    expect((await ship()).transfer).toMatchObject({ duplicate: false, auto: false });
    const done = await card(id);
    expect(done.state).toBe('received');
    expect(done.shipment).toMatchObject({ id: shipment.id, auto: false });
    expect(done.items.map((i) => [i.shippedQty, i.receivedQty])).toEqual([
      ['40', '35'],
      ['1', '1'],
    ]);
    const expected = [
      { id: receipt.id, side: 'delivery', marked: false, duplicate: false, lines: 2 },
      { id: shipment.id, side: 'shipment', marked: false, duplicate: false, lines: 2 },
      { id: autoId, side: 'shipment', marked: true, duplicate: false, lines: 2 },
    ];
    expect(await operations()).toEqual(expected);

    // Повторы обеих сторон уже после замены: ни записей, ни новой автоотгрузки, ни событий.
    await ship();
    await receive();
    expect(await operations()).toEqual(expected);
    const last = await card(id);
    expect(last.events).toHaveLength(done.events.length);
    expect(last.items).toEqual(done.items);

    // Получатель исправил принятое: вторая отгрузка не появляется, а отгруженное, которое
    // записал отправитель, за принятым больше не следует.
    const [d] = await sql<{ version: number }[]>`SELECT version FROM deliveries WHERE id = ${receipt.id}`;
    asTablet(kppB, siteB);
    const fixed = await req('POST', '/api/v1/deliveries', {
      ...receipt,
      baseVersion: d!.version,
      items: receipt.items.map((i, n) => (n === 0 ? { ...i, qtyActual: '34' } : i)),
    });
    expect(fixed.statusCode, fixed.body).toBe(200);
    expect(await operations()).toEqual(expected);
    expect((await card(id)).items.map((i) => [i.shippedQty, i.receivedQty])).toEqual([
      ['40', '34'],
      ['1', '1'],
    ]);
  });

  it('заявка чужого объекта — операция сохраняется без связи; не перемещение — по-прежнему 409', async () => {
    const { id } = await newTransfer();
    const foreign = randomUUID();
    currentUser = user(kppA, 'inspector_kpp', siteA);
    mobile = true;
    const res = await req('POST', '/api/v1/deliveries', {
      id: foreign,
      statusCode: 'filled',
      siteId: siteA,
      transferId: id,
      items: [{ nameRaw: 'Опалубка', qtyPlanned: '1', unit: 'шт', lineNo: 1 }],
    });
    expect(res.statusCode).toBe(200);
    const [d] = await sql<{ transfer_id: string | null }[]>`SELECT transfer_id FROM deliveries WHERE id = ${foreign}`;
    expect(d!.transfer_id).toBeNull();

    const stale = await req('POST', '/api/v1/deliveries', {
      id: foreign,
      statusCode: 'filled',
      siteId: siteA,
      items: [{ nameRaw: 'Опалубка', qtyPlanned: '2', unit: 'шт', lineNo: 1 }],
      baseVersion: 99,
    });
    expect(stale.statusCode).toBe(409);
  });
});
