/**
 * Удаление и восстановление операций по заявке и «Сделать основной» (этап 1b-III,
 * domain/transfers/cascade.ts) на настоящем PostgreSQL:
 *   - пометка приёмки уводит её автоотгрузку, снятие — возвращает; окончательное
 *     удаление удаляет обе (entity_deletions), заявка возвращается к «согласовано»;
 *   - фактическая отгрузка пометкой приёмки не затрагивается (заявка «В пути»);
 *   - восстановленная приёмка, когда место основной занято, — повторное
 *     оформление, без 409 и без нарушения UNIQUE;
 *   - «Сделать основной»: признаки меняются местами, автоотгрузка переходит к
 *     новой основной со строками по её принятому; повтор — без изменений;
 *   - восстановленная фактическая отгрузка вытесняет автоотгрузку;
 *   - массовые пометка и удаление — тот же каскад;
 *   - заявка блокируется первой: пометка ждёт чужую транзакцию над заявкой.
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
  duplicates: { side: string; id: string; qty: Record<string, string | null> }[];
  items: { id: string; shippedQty: string | null; receivedQty: string | null }[];
  events: { event: string; source: string; details: Record<string, unknown> }[];
};

suite('перемещение: удаление, восстановление, «Сделать основной» (реальный PostgreSQL)', { timeout: 120_000 }, () => {
  let app: FastifyInstance;
  let sql: ReturnType<typeof postgres>;

  const siteA = randomUUID();
  const siteB = randomUUID();
  const molA = randomUUID();
  const molB = randomUUID();
  const managerA = randomUUID();
  const managerB = randomUUID();
  const admin = randomUUID();
  const kppA = randomUUID();
  const kppB = randomUUID();
  const transferIds: string[] = [];

  const user = (id: string, role: AuthUser['role'], siteId: string | null = null) =>
    ({ id, role, siteId, contractorCustomerId: null, siteIds: [] }) as unknown as AuthUser;
  let currentUser: AuthUser = user(managerA, 'manager');
  let mobile = false;

  const req = (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) =>
    app.inject({
      method,
      url,
      ...(payload ? { payload } : {}),
      headers: mobile ? { 'x-client-type': 'mobile' } : {},
    });
  const as = (id: string, role: AuthUser['role'], site: string | null = null) => {
    currentUser = user(id, role, site);
    mobile = role === 'inspector_kpp';
  };
  const card = async (id: string) => {
    as(managerA, 'manager');
    return (await req('GET', `/api/v1/transfers/${id}`)).json() as Card;
  };
  let inv = 0;
  const newTransfer = async () => {
    const id = randomUUID();
    transferIds.push(id);
    as(managerA, 'manager');
    const res = await req('POST', '/api/v1/transfers', {
      id,
      fromSiteId: siteA,
      toSiteId: siteB,
      fromMolId: molA,
      toMolId: molB,
      items: [
        { nameRaw: 'Опалубка', unit: 'шт', qty: '40' },
        { nameRaw: 'Перфоратор', unit: 'шт', qty: '1', itemKind: 'asset', inventoryNumber: `INV-C${RUN}-${++inv}` },
      ],
    });
    expect(res.statusCode).toBe(200);
    as(managerB, 'manager');
    expect((await req('POST', `/api/v1/transfers/${id}/approve`, {})).statusCode).toBe(200);
    return { id, items: (res.json() as Card).items };
  };
  const receive = async (id: string, items: { id: string }[], qty: string) => {
    const deliveryId = randomUUID();
    as(managerB, 'manager');
    const res = await req('POST', `/api/v1/transfers/${id}/receive`, {
      deliveryId,
      items: items.map((i, idx) => ({ transferItemId: i.id, qty: idx === 0 ? qty : '1' })),
    });
    expect(res.statusCode).toBe(200);
    return deliveryId;
  };
  const shipmentRow = async (id: string) =>
    (
      await sql<{ pending: Date | null; duplicate: boolean; auto_from: string | null }[]>`
        SELECT pending_deletion_at AS pending, transfer_duplicate AS duplicate,
               auto_from_delivery_id AS auto_from
        FROM shipments WHERE id = ${id}`
    )[0];
  const deliveryRow = async (id: string) =>
    (
      await sql<{ pending: Date | null; duplicate: boolean }[]>`
        SELECT pending_deletion_at AS pending, transfer_duplicate AS duplicate
        FROM deliveries WHERE id = ${id}`
    )[0];
  const reverted = (c: Card) =>
    c.events
      .filter((e) => e.event === 'reverted')
      .map((e) => `${String(e.details.side)}:${String(e.details.action)}${e.details.auto ? ':auto' : ''}`);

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
      (${siteA}, ${`CA${RUN}`}, 'Отправитель (каскад)'), (${siteB}, ${`CB${RUN}`}, 'Получатель (каскад)')`;
    await sql`INSERT INTO responsible_persons (id, full_name, is_active) VALUES
      (${molA}, ${`МОЛ А ${RUN}`}, true), (${molB}, ${`МОЛ Б ${RUN}`}, true)`;
    for (const [id, role, site] of [
      [managerA, 'manager', null],
      [managerB, 'manager', null],
      [admin, 'admin', null],
      [kppA, 'inspector_kpp', siteA],
      [kppB, 'inspector_kpp', siteB],
    ] as const) {
      await sql`INSERT INTO users (id, email, password_hash, role, site_id, full_name)
        VALUES (${id}, ${`trc-${id}@test`}, 'x', ${role}, ${site}, 'Пользователь')`;
    }
  });

  afterAll(async () => {
    if (!sql) return;
    await app.close();
    await sql`DELETE FROM deliveries WHERE site_id IN (${siteA}, ${siteB})`;
    await sql`DELETE FROM shipments WHERE site_id IN (${siteA}, ${siteB})`;
    await sql`DELETE FROM entity_deletions WHERE site_id IN (${siteA}, ${siteB})`;
    await sql`DELETE FROM transfer_events WHERE transfer_id = ANY(${transferIds})`;
    await sql`DELETE FROM transfers WHERE id = ANY(${transferIds})`;
    await sql`DELETE FROM assets WHERE code LIKE ${`INV-C${RUN}-%`}`;
    await sql`DELETE FROM users WHERE id IN (${managerA}, ${managerB}, ${admin}, ${kppA}, ${kppB})`;
    await sql`DELETE FROM responsible_persons WHERE id IN (${molA}, ${molB})`;
    await sql`DELETE FROM sites WHERE id IN (${siteA}, ${siteB})`;
    await sql.end();
  });

  it('пометка приёмки уводит автоотгрузку, снятие возвращает, удаление удаляет обе', async () => {
    const { id, items } = await newTransfer();
    const deliveryId = await receive(id, items, '38');
    let c = await card(id);
    expect(c.state).toBe('received');
    const autoId = c.shipment!.id;
    expect(c.shipment!.auto).toBe(true);

    as(managerB, 'manager');
    expect((await req('POST', `/api/v1/deliveries/${deliveryId}/mark-deletion`, {})).statusCode).toBe(200);
    expect((await shipmentRow(autoId))!.pending).not.toBeNull();
    c = await card(id);
    expect(c.state).toBe('approved');
    expect(c.shipment).toBeNull();
    expect(reverted(c)).toEqual(['delivery:marked', 'shipment:marked:auto']);

    // Снять пометку может автор пометки или админ; автоотгрузка возвращается.
    as(managerB, 'manager');
    expect((await req('POST', `/api/v1/deliveries/${deliveryId}/unmark-deletion`, {})).statusCode).toBe(200);
    expect((await shipmentRow(autoId))!.pending).toBeNull();
    c = await card(id);
    expect(c.state).toBe('received');
    expect(c.shipment).toMatchObject({ id: autoId, auto: true });
    expect(c.items.map((i) => i.shippedQty)).toEqual(['38', '1']);
    expect(reverted(c)).toEqual([
      'delivery:marked',
      'shipment:marked:auto',
      'delivery:unmarked',
      'shipment:unmarked:auto',
    ]);

    as(managerB, 'manager');
    expect((await req('POST', `/api/v1/deliveries/${deliveryId}/mark-deletion`, {})).statusCode).toBe(200);
    as(admin, 'admin');
    expect((await req('DELETE', `/api/v1/deliveries/${deliveryId}`)).statusCode).toBe(200);
    expect(await shipmentRow(autoId)).toBeUndefined();
    expect(await deliveryRow(deliveryId)).toBeUndefined();
    const gone = await sql<{ entity_type: string }[]>`
      SELECT entity_type FROM entity_deletions WHERE entity_id IN (${deliveryId}, ${autoId})
      ORDER BY entity_type`;
    expect(gone.map((g) => g.entity_type)).toEqual(['delivery', 'shipment']);
    c = await card(id);
    expect(c.state).toBe('approved');
    expect(reverted(c).slice(-4)).toEqual([
      'delivery:marked',
      'shipment:marked:auto',
      'delivery:deleted',
      'shipment:deleted:auto',
    ]);
  });

  it('фактическая отгрузка пометкой приёмки не затрагивается — заявка «В пути»', async () => {
    const { id, items } = await newTransfer();
    as(managerA, 'manager');
    const shipmentId = randomUUID();
    expect(
      (
        await req('POST', `/api/v1/transfers/${id}/ship`, {
          shipmentId,
          items: items.map((i) => ({ transferItemId: i.id, qty: i.id === items[0]!.id ? '40' : '1' })),
        })
      ).statusCode,
    ).toBe(200);
    const deliveryId = await receive(id, items, '40');
    as(managerB, 'manager');
    expect((await req('POST', `/api/v1/deliveries/${deliveryId}/mark-deletion`, {})).statusCode).toBe(200);
    expect((await shipmentRow(shipmentId))!.pending).toBeNull();
    const c = await card(id);
    expect(c.state).toBe('shipped');
    expect(c.shipment).toMatchObject({ id: shipmentId, auto: false });
  });

  it('восстановленная приёмка при занятом месте — повтор; «Сделать основной» меняет их местами', async () => {
    const { id, items } = await newTransfer();
    const first = await receive(id, items, '38');
    const autoFirst = (await card(id)).shipment!.id;
    as(managerB, 'manager');
    expect((await req('POST', `/api/v1/deliveries/${first}/mark-deletion`, {})).statusCode).toBe(200);
    const second = await receive(id, items, '40');
    const autoSecond = (await card(id)).shipment!.id;
    expect(autoSecond).not.toBe(autoFirst);

    // Место основной занято второй приёмкой: первая восстанавливается повтором.
    as(managerB, 'manager');
    expect((await req('POST', `/api/v1/deliveries/${first}/unmark-deletion`, {})).statusCode).toBe(200);
    expect(await deliveryRow(first)).toMatchObject({ pending: null, duplicate: true });
    expect((await shipmentRow(autoFirst))!.pending).not.toBeNull();
    let c = await card(id);
    expect(c.delivery!.id).toBe(second);
    expect(c.flags.hasDuplicate).toBe(true);
    expect(c.duplicates.map((d) => [d.side, d.id, d.qty[items[0]!.id]])).toEqual([['delivery', first, '38']]);
    // В ответе приёмки — заявка и признак повтора (тег «Перемещение П-N · повтор»).
    const dto = (await req('GET', `/api/v1/deliveries/${first}`)).json() as {
      transfer: { id: string; duplicate: boolean } | null;
    };
    expect(dto.transfer).toMatchObject({ id, duplicate: true });
    const autoDto = (await req('GET', `/api/v1/shipments/${autoSecond}`)).json() as {
      transfer: { auto: boolean; duplicate: boolean } | null;
    };
    expect(autoDto.transfer).toMatchObject({ auto: true, duplicate: false });

    // «Сделать основной»: первая — основная, вторая — повтор; автоотгрузка переходит
    // к первой и следует её принятому (38).
    as(managerB, 'manager');
    const made = await req('POST', `/api/v1/transfers/${id}/make-primary`, {
      side: 'delivery',
      operationId: first,
    });
    expect(made.statusCode).toBe(200);
    expect(await deliveryRow(first)).toMatchObject({ duplicate: false });
    expect(await deliveryRow(second)).toMatchObject({ duplicate: true });
    expect(await shipmentRow(autoSecond)).toMatchObject({ pending: null, auto_from: first });
    c = made.json() as Card;
    expect(c.delivery!.id).toBe(first);
    expect(c.shipment!.id).toBe(autoSecond);
    expect(c.items.map((i) => [i.shippedQty, i.receivedQty])).toEqual([
      ['38', '38'],
      ['1', '1'],
    ]);
    expect(c.events.filter((e) => e.event === 'primary_changed')).toHaveLength(1);

    // Повтор — без изменений и без второго события.
    const again = await req('POST', `/api/v1/transfers/${id}/make-primary`, {
      side: 'delivery',
      operationId: first,
    });
    expect(again.statusCode).toBe(200);
    expect((again.json() as Card).events.filter((e) => e.event === 'primary_changed')).toHaveLength(1);

    // Чужая операция — 404, помеченная — 409.
    expect(
      (
        await req('POST', `/api/v1/transfers/${id}/make-primary`, {
          side: 'delivery',
          operationId: randomUUID(),
        })
      ).statusCode,
    ).toBe(404);
    expect((await req('POST', `/api/v1/deliveries/${second}/mark-deletion`, {})).statusCode).toBe(200);
    expect(
      (
        await req('POST', `/api/v1/transfers/${id}/make-primary`, {
          side: 'delivery',
          operationId: second,
        })
      ).statusCode,
    ).toBe(409);
  });

  it('восстановленная фактическая отгрузка вытесняет автоотгрузку', async () => {
    const { id, items } = await newTransfer();
    await receive(id, items, '40');
    const auto = (await card(id)).shipment!.id;
    // Фактическая отгрузка с планшета заменяет автоотгрузку.
    const real = randomUUID();
    as(kppA, 'inspector_kpp', siteA);
    expect(
      (
        await req('POST', '/api/v1/shipments', {
          id: real,
          statusCode: 'confirmed_mol',
          kind: 'contractor',
          siteId: siteA,
          purpose: 'Перемещение на объект',
          transferId: id,
          items: [
            { nameRaw: 'Опалубка', qtyActual: '40', unit: 'шт', lineNo: 1, transferItemId: items[0]!.id },
            { nameRaw: 'Перфоратор', qtyActual: '1', unit: 'шт', lineNo: 2, transferItemId: items[1]!.id },
          ],
        })
      ).statusCode,
    ).toBe(200);
    expect((await shipmentRow(auto))!.pending).not.toBeNull();

    // Фактическую пометили — автоотгрузку восстановили (основной нет — она основная).
    as(managerA, 'manager');
    expect((await req('POST', `/api/v1/shipments/${real}/mark-deletion`, {})).statusCode).toBe(200);
    as(admin, 'admin');
    expect((await req('POST', `/api/v1/shipments/${auto}/unmark-deletion`, {})).statusCode).toBe(200);
    expect(await shipmentRow(auto)).toMatchObject({ pending: null, duplicate: false });
    // Восстановленная фактическая снова вытесняет автоотгрузку — без 409.
    expect((await req('POST', `/api/v1/shipments/${real}/unmark-deletion`, {})).statusCode).toBe(200);
    expect(await shipmentRow(real)).toMatchObject({ pending: null, duplicate: false });
    expect((await shipmentRow(auto))!.pending).not.toBeNull();
    const c = await card(id);
    expect(c.shipment).toMatchObject({ id: real, auto: false });
    expect(c.state).toBe('received');
  });

  it('массовые пометка и окончательное удаление — тот же каскад', async () => {
    const { id, items } = await newTransfer();
    const deliveryId = await receive(id, items, '40');
    const auto = (await card(id)).shipment!.id;
    as(managerB, 'manager');
    const marked = await req('POST', '/api/v1/deliveries/bulk-mark-deletion', { ids: [deliveryId] });
    expect(marked.json()).toMatchObject({ deleted: [deliveryId], skipped: [] });
    expect((await shipmentRow(auto))!.pending).not.toBeNull();
    as(admin, 'admin');
    const hard = await req('POST', '/api/v1/deliveries/bulk-hard-delete', { ids: [deliveryId] });
    expect(hard.json()).toMatchObject({ deleted: [deliveryId], skipped: [] });
    expect(await shipmentRow(auto)).toBeUndefined();
    expect((await card(id)).state).toBe('approved');
  });

  it('заявка блокируется первой: пометка ждёт чужую транзакцию над заявкой', async () => {
    const { id, items } = await newTransfer();
    const deliveryId = await receive(id, items, '40');
    const other = postgres(TEST_DATABASE_URL!, { max: 1 });
    try {
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      let locked!: () => void;
      const lockedNow = new Promise<void>((r) => (locked = r));
      const tx = other.begin(async (t) => {
        await t`SELECT id FROM transfers WHERE id = ${id} FOR UPDATE`;
        locked();
        await held;
      });
      await lockedNow;
      as(managerB, 'manager');
      let done = false;
      const marking = req('POST', `/api/v1/deliveries/${deliveryId}/mark-deletion`, {}).then((r) => {
        done = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 400));
      expect(done).toBe(false);
      expect((await deliveryRow(deliveryId))!.pending).toBeNull();
      // Порядок «заявка → операция»: пока пометка ждёт заявку, строку приёмки она ещё
      // не держит (обратный порядок грозил бы взаимной блокировкой с upsert).
      const probe = postgres(TEST_DATABASE_URL!, { max: 1 });
      try {
        await probe.begin(async (t) => {
          await t`SELECT id FROM deliveries WHERE id = ${deliveryId} FOR UPDATE NOWAIT`;
        });
      } finally {
        await probe.end();
      }
      release();
      await tx;
      expect((await marking).statusCode).toBe(200);
      expect((await deliveryRow(deliveryId))!.pending).not.toBeNull();
    } finally {
      await other.end();
    }
  });
});
