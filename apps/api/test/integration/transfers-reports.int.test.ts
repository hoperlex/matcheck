/**
 * Перемещения в отчётах, 1С и диспетчере (этап 1b-I) на настоящем PostgreSQL:
 *   - журнал движений: «Перемещение · отгрузка/поступление» с номером заявки и
 *     второй стороной; прибытие (1 этап) приходом не считается; повторное
 *     оформление не попадает; старые «Перемещение на объект» — transfer_out с
 *     пометкой; фильтр по списку типов;
 *   - остатки: приход перемещения один раз (по приёмке), расход — по факту;
 *   - очередь 1С не берёт приёмку по заявке, обычную — берёт; диспетчер видит в ней
 *     перемещение.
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
const { reportRoutes } = await import('../../src/routes/reports.js');
const { listQueue } = await import('../../src/domain/onec/queue.js');
const { loadDispatcherHeaders } = await import('../../src/domain/dispatcher/stages.js');

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;
const RUN = String(Date.now()).slice(-6);

type Row = {
  type: string;
  transfer?: 'in' | 'out' | null;
  siteId: string;
  materialName: string;
  qty: string | null;
  plannedQty?: string | null;
  transferDisplayId?: number | null;
  counterSiteCode?: string | null;
  counterMolName?: string | null;
  legacyTransfer?: boolean;
  deliveryId: string | null;
};

suite('перемещения в отчётах, 1С и диспетчере (реальный PostgreSQL)', { timeout: 120_000 }, () => {
  let app: FastifyInstance;
  let sql: ReturnType<typeof postgres>;
  let db: Db;

  const siteA = randomUUID();
  const siteB = randomUUID();
  const molA = randomUUID();
  const molB = randomUUID();
  const managerA = randomUUID();
  const managerB = randomUUID();
  const transferIds: string[] = [];
  const codeA = `RA${RUN}`;
  const codeB = `RB${RUN}`;
  const opalubka = `Опалубка-${RUN}`;
  const truba = `Труба-${RUN}`;

  const user = (id: string) =>
    ({ id, role: 'manager', siteId: null, contractorCustomerId: null, siteIds: [] }) as unknown as AuthUser;
  let currentUser: AuthUser = user(managerA);
  const req = (method: 'GET' | 'POST', url: string, payload?: object) =>
    app.inject({ method, url, ...(payload ? { payload } : {}) });

  /** Заявка от A к B (опалубка 40, труба 12), согласованная. */
  const transfer = async () => {
    const id = randomUUID();
    transferIds.push(id);
    currentUser = user(managerA);
    const res = await req('POST', '/api/v1/transfers', {
      id,
      fromSiteId: siteA,
      toSiteId: siteB,
      fromMolId: molA,
      toMolId: molB,
      items: [
        { nameRaw: opalubka, unit: 'шт', qty: '40' },
        { nameRaw: truba, unit: 'шт', qty: '12' },
      ],
    });
    expect(res.statusCode).toBe(200);
    currentUser = user(managerB);
    await req('POST', `/api/v1/transfers/${id}/approve`, {});
    const card = res.json() as { displayId: number; items: { id: string }[] };
    return { id, displayId: card.displayId, items: card.items };
  };
  const lines = (items: { id: string }[], qty: string[]) =>
    items.map((i, idx) => ({ transferItemId: i.id, qty: qty[idx] }));
  const movements = async (type?: string, transfer?: string) => {
    const qs = new URLSearchParams({ siteId: `${siteA},${siteB}`, q: RUN, limit: '200' });
    if (type) qs.set('type', type);
    if (transfer) qs.set('transfer', transfer);
    const res = await req('GET', `/api/v1/reports/movements?${qs}`);
    expect(res.statusCode).toBe(200);
    return res.json().items as Row[];
  };
  const statusId = async (entity: 'delivery' | 'shipment', code: string) =>
    (
      await sql<{ id: string }[]>`
        SELECT id FROM statuses WHERE entity_type = ${entity} AND code = ${code} LIMIT 1`
    )[0]!.id;

  let receiptId = '';
  let displayId = 0;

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
    await app.register(reportRoutes);
    await app.ready();

    await sql`INSERT INTO sites (id, code, name) VALUES
      (${siteA}, ${codeA}, 'Отправитель (отчёты)'), (${siteB}, ${codeB}, 'Получатель (отчёты)')`;
    await sql`INSERT INTO responsible_persons (id, full_name, is_active) VALUES
      (${molA}, ${`МОЛ А ${RUN}`}, true), (${molB}, ${`МОЛ Б ${RUN}`}, true)`;
    for (const id of [managerA, managerB]) {
      await sql`INSERT INTO users (id, email, password_hash, role, full_name)
        VALUES (${id}, ${`trr-${id}@test`}, 'x', 'manager', 'Менеджер')`;
    }

    // Перемещение 1: отгрузили 40/12, приняли 40/10.
    const t1 = await transfer();
    displayId = t1.displayId;
    currentUser = user(managerA);
    await req('POST', `/api/v1/transfers/${t1.id}/ship`, {
      shipmentId: randomUUID(),
      items: lines(t1.items, ['40', '12']),
    });
    receiptId = randomUUID();
    currentUser = user(managerB);
    const rec = await req('POST', `/api/v1/transfers/${t1.id}/receive`, {
      deliveryId: receiptId,
      items: lines(t1.items, ['40', '10']),
    });
    expect(rec.statusCode).toBe(200);

    // Повторное оформление той же заявки (как с планшета) — в учёт не идёт.
    const dup = randomUUID();
    await sql`INSERT INTO deliveries (id, site_id, status_id, arrived_at, transfer_id, transfer_duplicate, version)
      VALUES (${dup}, ${siteB}, ${await statusId('delivery', 'confirmed_mol')}, now(), ${t1.id}, true, 1)`;
    await sql`INSERT INTO delivery_items (delivery_id, name_raw, qty_actual, unit, line_no)
      VALUES (${dup}, ${opalubka}, '5', 'шт', 1)`;

    // Перемещение 2: только прибытие — процесс, не приход.
    const t2 = await transfer();
    await req('POST', `/api/v1/transfers/${t2.id}/arrive`, { deliveryId: randomUUID() });

    // Старая отгрузка «Перемещение на объект» без заявки.
    const legacy = randomUUID();
    await sql`INSERT INTO shipments (id, site_id, status_id, kind, purpose, shipped_at, version)
      VALUES (${legacy}, ${siteA}, ${await statusId('shipment', 'confirmed_mol')}, 'contractor',
              'Перемещение на объект', now(), 1)`;
    await sql`INSERT INTO shipment_items (shipment_id, name_raw, qty_actual, unit, line_no)
      VALUES (${legacy}, ${`Лом-${RUN}`}, '3', 'шт', 1)`;
  });

  afterAll(async () => {
    if (!sql) return;
    await app.close();
    await sql`DELETE FROM deliveries WHERE site_id IN (${siteA}, ${siteB})`;
    await sql`DELETE FROM shipments WHERE site_id IN (${siteA}, ${siteB})`;
    await sql`DELETE FROM transfer_events WHERE transfer_id = ANY(${transferIds})`;
    await sql`DELETE FROM transfers WHERE id = ANY(${transferIds})`;
    await sql`DELETE FROM users WHERE id IN (${managerA}, ${managerB})`;
    await sql`DELETE FROM responsible_persons WHERE id IN (${molA}, ${molB})`;
    await sql`DELETE FROM sites WHERE id IN (${siteA}, ${siteB})`;
    await sql.end();
  });

  it('журнал движений: признак перемещения, вторая сторона, процесс и повторы не приход', async () => {
    const rows = await movements();
    // Сторона строки — прежние значения (старая сборка веба знает только их),
    // перемещение — отдельным полем.
    expect(rows.every((r) => r.type === 'intake' || r.type === 'shipment')).toBe(true);
    const pick = (transfer: 'in' | 'out', name: string) =>
      rows.filter((r) => r.transfer === transfer && r.materialName === name);

    const outOp = pick('out', opalubka);
    expect(outOp).toHaveLength(1);
    expect(outOp[0]).toMatchObject({
      type: 'shipment',
      siteId: siteA,
      qty: '40.0000',
      transferDisplayId: displayId,
      counterSiteCode: codeB,
      counterMolName: `МОЛ Б ${RUN}`,
      legacyTransfer: false,
    });
    // Приход — один раз: подтверждённая приёмка, повтор (5) и прибытие (план) не в счёт.
    const inOp = pick('in', opalubka);
    expect(inOp).toHaveLength(1);
    expect(inOp[0]).toMatchObject({
      type: 'intake',
      siteId: siteB,
      qty: '40.0000',
      deliveryId: receiptId,
      counterSiteCode: codeA,
      counterMolName: `МОЛ А ${RUN}`,
    });
    expect(pick('in', truba)[0]!.qty).toBe('10.0000');
    expect(rows.filter((r) => r.type === 'intake' && !r.transfer)).toHaveLength(0);

    const legacy = rows.filter((r) => r.materialName === `Лом-${RUN}`);
    expect(legacy).toEqual([
      expect.objectContaining({
        type: 'shipment',
        transfer: 'out',
        legacyTransfer: true,
        counterSiteCode: null,
      }),
    ]);

    // Фильтр «Отгрузка» — как раньше: перемещения своей стороны в нём.
    expect((await movements('shipment')).some((r) => r.materialName === `Лом-${RUN}`)).toBe(true);
    const intakeOnly = await movements('intake');
    expect(intakeOnly.every((r) => r.type === 'intake')).toBe(true);
    expect(intakeOnly.some((r) => r.transfer === 'in')).toBe(true);
    // Отдельный фильтр перемещений.
    expect((await movements(undefined, 'only')).every((r) => r.transfer)).toBe(true);
    expect(await movements(undefined, 'exclude')).toHaveLength(0);
    const bad = await req('GET', '/api/v1/reports/movements?type=transfer_in');
    expect(bad.statusCode).toBe(400);

    // Фильтр «Тип» нового веба: любое сочетание четырёх видов строк.
    const byKinds = async (kinds: string) => {
      const qs = new URLSearchParams({ siteId: `${siteA},${siteB}`, q: RUN, limit: '200', kinds });
      const res = await req('GET', `/api/v1/reports/movements?${qs}`);
      expect(res.statusCode).toBe(200);
      return res.json().items as Row[];
    };
    const inOnly = await byKinds('intake_transfer');
    expect(inOnly.length).toBeGreaterThan(0);
    expect(inOnly.every((r) => r.type === 'intake' && r.transfer === 'in')).toBe(true);
    const outOnly = await byKinds('shipment_transfer');
    expect(outOnly.every((r) => r.type === 'shipment' && r.transfer === 'out')).toBe(true);
    expect(outOnly.some((r) => r.legacyTransfer)).toBe(true);
    expect(await byKinds('intake,shipment')).toHaveLength(0);
    expect(await byKinds('intake_transfer,shipment_transfer')).toHaveLength(rows.length);
    // kinds главнее прежних параметров.
    const mixed = await req(
      'GET',
      `/api/v1/reports/movements?${new URLSearchParams({ siteId: `${siteA},${siteB}`, q: RUN, kinds: 'shipment_transfer', type: 'intake' })}`,
    );
    expect((mixed.json().items as Row[]).every((r) => r.transfer === 'out')).toBe(true);
    expect((await req('GET', '/api/v1/reports/movements?kinds=intake,bogus')).statusCode).toBe(400);
  });

  it('остатки: приход перемещения один раз, расход по факту', async () => {
    const res = await req('GET', `/api/v1/reports/stock?siteId=${siteA},${siteB}&q=${RUN}`);
    expect(res.statusCode).toBe(200);
    const items = res.json().items as {
      siteId: string;
      materialName: string;
      qtyIn: string;
      qtyOut: string;
    }[];
    const at = (site: string, name: string) =>
      items.find((i) => i.siteId === site && i.materialName === name);
    expect(Number(at(siteB, opalubka)!.qtyIn)).toBe(40);
    expect(Number(at(siteB, truba)!.qtyIn)).toBe(10);
    expect(Number(at(siteA, opalubka)!.qtyOut)).toBe(40);
    expect(Number(at(siteA, truba)!.qtyOut)).toBe(12);
  });

  it('очередь 1С не берёт приёмку по заявке; диспетчер видит перемещение', async () => {
    const plain = randomUUID();
    await sql`INSERT INTO deliveries (id, site_id, status_id, arrived_at, confirmed_by_mol_at, version)
      VALUES (${plain}, ${siteB}, ${await statusId('delivery', 'confirmed_mol')}, now(), now(), 1)`;
    const since = new Date(Date.now() - 5 * 60_000).toISOString();
    const page = await listQueue(db, { since, limit: 500 });
    const ids = page.items.map((i) => i.id);
    expect(ids).toContain(plain);
    expect(ids).not.toContain(receiptId);

    const headers = await loadDispatcherHeaders(db, [receiptId, plain]);
    expect(headers.get(receiptId)?.transfer).toBe(true);
    expect(headers.get(plain)?.transfer).toBe(false);
  });
});
