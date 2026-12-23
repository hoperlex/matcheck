/**
 * Склады (этап Э1, план temp/warehouse/plan-2026-12-17.md) на настоящем PostgreSQL:
 *   - начало учёта: до него ни записей, ни остатков;
 *   - загрузка держателю заменяет его целиком, приёмки до неё перекрыты, после — плюсуются;
 *     две загрузки на одну дату — действует последняя; отменённая не учитывается;
 *   - «Разные получатели»: получатель и признак строки — по её документу, независимо;
 *   - подрядчик по ИНН: однозначный — держатель справочника; неоднозначный и без
 *     справочника — операционный, с пометкой;
 *   - перемещение: в пути у отправителя до подтверждения приёмки, затем −/+ принятым
 *     количеством, недовоз остаётся у отправителя; срез на прошлую дату — как было;
 *     строка со склада (sourceKey) убывает ровно у той позиции; ручная — минусом;
 *     несопоставленная строка приёмки не переносится; «В заявках» — только на сегодня;
 *   - период: на начало, обороты, поправка загрузкой;
 *   - путь материала по цепочке держателей;
 *   - журнал движений: МОЛ строки и фильтр по МОЛ;
 *   - «Учётка» в списке держателей (Э5c): кому открыты «Мои материалы» держателя.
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
import type { WarehousePosition } from '@matcheck/contracts';

vi.mock('../../src/routes/events.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Events>()),
  publishEvent: vi.fn(),
}));

const { transferRoutes } = await import('../../src/routes/transfers.js');
const { reportRoutes } = await import('../../src/routes/reports.js');
const { warehouseRoutes, WAREHOUSE_START_KEY } = await import('../../src/routes/warehouses.js');
const { loadPositions } = await import('../../src/domain/warehouse/ledger.js');
const { mskDayEnd, mskDayStart } = await import('../../src/domain/warehouse/key.js');

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;
const RUN = String(Date.now()).slice(-6);

suite('склады: книга движений (реальный PostgreSQL)', { timeout: 180_000 }, () => {
  let app: FastifyInstance;
  let sql: ReturnType<typeof postgres>;
  let db: Db;

  const siteA = randomUUID();
  const siteB = randomUUID();
  const molA = randomUUID();
  const molB = randomUUID();
  const molC = randomUUID();
  const ccX = randomUUID();
  const ccD1 = randomUUID();
  const ccD2 = randomUUID();
  const opX = randomUUID();
  const opD = randomUUID();
  const opN = randomUUID();
  const admin = randomUUID();
  const managerA = randomUUID();
  const managerB = randomUUID();
  /** Учётки теста «Учётка» — удаляются до записей МОЛ (FK RESTRICT). */
  const accountIds: string[] = [];
  const deliveryIds: string[] = [];
  const docIds: string[] = [];
  const transferIds: string[] = [];
  const uploadIds: string[] = [];
  const typeMols: string[] = [];
  const innX = `77${RUN}0001`;
  const innD = `77${RUN}0002`;
  const innN = `77${RUN}0003`;
  const P = (s: string) => `${s} ${RUN}`;
  const PROFILE = P('Профиль Т-образный 70/40/1,6 АЛ');

  const user = (id: string, role: AuthUser['role'] = 'manager') =>
    ({ id, role, siteId: null, contractorCustomerId: null, siteIds: [] }) as unknown as AuthUser;
  let currentUser: AuthUser = user(managerA);
  const req = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) =>
    app.inject({ method, url, ...(payload ? { payload } : {}) });
  const get = async <T = Record<string, unknown>>(url: string): Promise<T> => {
    const res = await req('GET', url);
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as T;
  };
  type PositionsBody = { started: boolean; items: WarehousePosition[]; sites: { code: string; positions: number }[]; unmatched: { displayId: number; lines: number }[] };
  const holderPositions = (holder: string, qs: string) =>
    get<PositionsBody & { anchor: { asOfDate: string } | null }>(
      `/api/v1/warehouses/holders/${holder}?${qs}&siteId=${siteA},${siteB}`,
    );
  const pos = (body: PositionsBody, name: string, purpose: string | null = null) =>
    body.items.find((i) => i.name === name && i.purpose === purpose);

  const statusId = async (entity: 'delivery' | 'shipment', code: string) =>
    (
      await sql<{ id: string }[]>`
        SELECT id FROM statuses WHERE entity_type = ${entity} AND code = ${code} LIMIT 1`
    )[0]!.id;

  /** Обычная приёмка с одной или несколькими строками. */
  const delivery = async (o: {
    site: string;
    at: string;
    mol?: string;
    contractor?: string;
    purpose?: string;
    perDocument?: boolean;
    lines: { name: string; unit: string; qty: string; doc?: string }[];
  }) => {
    const id = randomUUID();
    deliveryIds.push(id);
    await sql`INSERT INTO deliveries (id, site_id, status_id, arrived_at, recipient_mol_id, contractor_id,
                purpose, recipients_per_document, version)
      VALUES (${id}, ${o.site}, ${await statusId('delivery', 'confirmed_mol')}, ${o.at},
              ${o.mol ?? null}, ${o.contractor ?? null}, ${o.purpose ?? null}, ${o.perDocument ?? false}, 1)`;
    let n = 0;
    for (const l of o.lines) {
      n += 1;
      await sql`INSERT INTO delivery_items (delivery_id, name_raw, qty_actual, unit, line_no, source_document_id)
        VALUES (${id}, ${l.name}, ${l.qty}, ${l.unit}, ${n}, ${l.doc ?? null})`;
    }
    return id;
  };
  const doc = async () => {
    const id = randomUUID();
    docIds.push(id);
    await sql`INSERT INTO source_documents (id, kind, direction, status, origin, site_id, doc_number)
      VALUES (${id}, 'upd', 'inbound', 'parsed', 'manual_pdf', ${siteA}, ${`W-${RUN}-${docIds.length}`})`;
    return id;
  };
  const upload = async (o: {
    mol?: string;
    contractor?: string;
    asOf: string;
    createdAt?: string;
    rows: { site: string; name: string; unit: string; qty: string; purpose?: string; kind?: 'material' | 'asset'; inv?: string; account?: string }[];
  }) => {
    const id = randomUUID();
    uploadIds.push(id);
    await sql`INSERT INTO warehouse_uploads (id, mol_id, contractor_customer_id, as_of, rows_count, uploaded_by_user_id, created_at, request_hash)
      VALUES (${id}, ${o.mol ?? null}, ${o.contractor ?? null}, ${mskDayStart(o.asOf).toISOString()}, ${o.rows.length},
              ${admin}, ${o.createdAt ?? new Date().toISOString()}, ${id})`;
    let n = 0;
    for (const r of o.rows) {
      n += 1;
      await sql`INSERT INTO warehouse_upload_items (upload_id, row_no, site_id, name_raw, unit, qty, purpose,
                  item_kind, inventory_number, account_code)
        VALUES (${id}, ${n}, ${r.site}, ${r.name}, ${r.unit}, ${r.qty}, ${r.purpose ?? null},
                ${r.kind ?? 'material'}, ${r.inv ?? null}, ${r.account ?? null})`;
    }
    return id;
  };

  let t1 = { id: '', displayId: 0, items: [] as { id: string; nameRaw: string }[] };
  let t3DisplayId = 0;

  beforeAll(async () => {
    sql = postgres(TEST_DATABASE_URL!, { max: 6, prepare: false });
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
    await app.register(warehouseRoutes);
    await app.ready();

    await sql`DELETE FROM settings WHERE key = ${WAREHOUSE_START_KEY}`;
    await sql`INSERT INTO sites (id, code, name) VALUES
      (${siteA}, ${`WA${RUN}`}, 'Склад А'), (${siteB}, ${`WB${RUN}`}, 'Склад Б')`;
    await sql`INSERT INTO responsible_persons (id, full_name, is_active) VALUES
      (${molA}, ${P('МОЛ А')}, true), (${molB}, ${P('МОЛ Б')}, true), (${molC}, ${P('МОЛ В')}, true)`;
    await sql`INSERT INTO customer_counterparties (id, inn, name) VALUES
      (${ccX}, ${innX}, ${P('ООО Подрядчик')}), (${ccD1}, ${innD}, ${P('Дубль 1')}), (${ccD2}, ${innD}, ${P('Дубль 2')})`;
    await sql`INSERT INTO counterparties (id, inn, name) VALUES
      (${opX}, ${innX}, ${P('Подрядчик опер.')}), (${opD}, ${innD}, ${P('Дубль опер.')}),
      (${opN}, ${innN}, ${P('Без справочника')})`;
    for (const [id, role] of [
      [admin, 'admin'],
      [managerA, 'manager'],
      [managerB, 'manager'],
    ] as const) {
      await sql`INSERT INTO users (id, email, password_hash, role, full_name)
        VALUES (${id}, ${`wh-${id}@test`}, 'x', ${role}, 'Пользователь')`;
    }
  });

  afterAll(async () => {
    if (!sql) return;
    await app.close();
    await sql`DELETE FROM settings WHERE key = ${WAREHOUSE_START_KEY}`;
    await sql`DELETE FROM warehouse_uploads WHERE id = ANY(${uploadIds})`;
    await sql`DELETE FROM deliveries WHERE site_id IN (${siteA}, ${siteB})`;
    await sql`DELETE FROM shipments WHERE site_id IN (${siteA}, ${siteB})`;
    await sql`DELETE FROM source_documents WHERE id = ANY(${docIds})`;
    await sql`DELETE FROM transfer_events WHERE transfer_id = ANY(${transferIds})`;
    await sql`DELETE FROM transfers WHERE id = ANY(${transferIds})`;
    await sql`DELETE FROM users WHERE id = ANY(${accountIds})`;
    await sql`DELETE FROM users WHERE id IN (${admin}, ${managerA}, ${managerB})`;
    await sql`DELETE FROM responsible_persons WHERE id IN (${molA}, ${molB}, ${molC}) OR id = ANY(${typeMols})`;
    await sql`DELETE FROM counterparties WHERE id IN (${opX}, ${opD}, ${opN})`;
    await sql`DELETE FROM customer_counterparties WHERE id IN (${ccX}, ${ccD1}, ${ccD2})`;
    await sql`DELETE FROM sites WHERE id IN (${siteA}, ${siteB})`;
    await sql.end();
  });

  it('до начала учёта — ничего; начало задаёт только admin', async () => {
    const before = await holderPositions(`mol:${molA}`, 'date=2026-01-20');
    expect(before.started).toBe(false);
    expect(before.items).toEqual([]);

    currentUser = user(managerA);
    const denied = await req('PUT', '/api/v1/warehouses/settings', { startDate: '2026-01-01' });
    expect(denied.statusCode).toBe(403);
    currentUser = user(admin, 'admin');
    const ok = await req('PUT', '/api/v1/warehouses/settings', { startDate: '2026-01-01' });
    expect(ok.statusCode).toBe(200);
    currentUser = user(managerA);
    expect(await get('/api/v1/warehouses/settings')).toEqual({ startDate: '2026-01-01' });
  });

  it('загрузка, приёмки до и после неё, «Разные получатели», подрядчики по ИНН', async () => {
    // До начала учёта — не учитывается.
    await delivery({ site: siteA, at: '2025-12-20T10:00:00+03:00', mol: molA, lines: [{ name: PROFILE, unit: 'пог. м', qty: '999' }] });
    // До загрузки — перекрыта ею.
    await delivery({ site: siteA, at: '2026-01-05T10:00:00+03:00', mol: molA, lines: [{ name: P('Уплотнитель'), unit: 'м', qty: '100' }] });
    // Загрузка на 10.01 и её отменённая копия.
    await upload({
      mol: molA,
      asOf: '2026-01-10',
      rows: [
        // Единица как в приёмках — не из справочника.
        { site: siteA, name: PROFILE, unit: 'пог. м', qty: '396' },
        { site: siteA, name: P('Держатель кассет'), unit: 'шт', qty: '558' },
      ],
    });
    const cancelled = await upload({
      mol: molA,
      asOf: '2026-01-11',
      rows: [{ site: siteA, name: PROFILE, unit: 'пог. м', qty: '1' }],
    });
    await sql`UPDATE warehouse_uploads SET cancelled_at = now(), cancelled_by_user_id = ${admin} WHERE id = ${cancelled}`;
    // После загрузки — плюсуется (регистр, двойной пробел в имени и точка в единице не
    // делают другую позицию).
    await delivery({ site: siteA, at: '2026-01-12T10:00:00+03:00', mol: molA, lines: [{ name: P('ДЕРЖАТЕЛЬ  КАССЕТ'), unit: 'Шт.', qty: '200' }] });
    // «Разные получатели»: документ 1 — свой МОЛ Б и свой признак; документ 2 — общий
    // получатель (МОЛ А); документ 3 — свой получатель-подрядчик, признак общий.
    const d1 = await doc();
    const d2 = await doc();
    const d3 = await doc();
    const per = await delivery({
      site: siteA,
      at: '2026-01-12T12:00:00+03:00',
      mol: molA,
      purpose: 'own_forces',
      perDocument: true,
      lines: [
        { name: P('Кабель'), unit: 'м', qty: '50', doc: d1 },
        { name: P('Саморез'), unit: 'шт', qty: '10', doc: d2 },
        { name: P('Арматура'), unit: 'т', qty: '2', doc: d3 },
      ],
    });
    await sql`INSERT INTO delivery_sources (delivery_id, source_document_id, own_recipient, recipient_mol_id, own_purpose, purpose)
      VALUES (${per}, ${d1}, true, ${molB}, true, 'tolling_act'), (${per}, ${d2}, false, null, false, null)`;
    await sql`INSERT INTO delivery_sources (delivery_id, source_document_id, own_recipient, contractor_id)
      VALUES (${per}, ${d3}, true, ${opX})`;
    // Подрядчики: однозначный ИНН, дубль ИНН в справочнике, нет в справочнике.
    await delivery({ site: siteB, at: '2026-01-13T10:00:00+03:00', contractor: opX, purpose: 'realization', lines: [{ name: P('Арматура'), unit: 'т', qty: '5' }] });
    // Та же арматура на том же объекте, что и по документу 3, но с другим признаком.
    await delivery({ site: siteA, at: '2026-01-13T10:30:00+03:00', contractor: opX, purpose: 'tolling_act', lines: [{ name: P('Арматура'), unit: 'т', qty: '3' }] });
    await delivery({ site: siteB, at: '2026-01-13T11:00:00+03:00', contractor: opD, lines: [{ name: P('Бетон'), unit: 'м³', qty: '7' }] });
    await delivery({ site: siteB, at: '2026-01-13T12:00:00+03:00', contractor: opN, lines: [{ name: P('Щебень'), unit: 'т', qty: '9' }] });

    const a = await holderPositions(`mol:${molA}`, 'date=2026-01-14');
    expect(a.started).toBe(true);
    expect(a.anchor?.asOfDate).toBe('2026-01-10');
    expect(pos(a, PROFILE)?.qty).toBe('396');
    expect(pos(a, P('ДЕРЖАТЕЛЬ  КАССЕТ'))?.qty).toBe('758');
    expect(pos(a, P('Уплотнитель'))).toBeUndefined();
    // Признак документа 2 — общий (own_forces), получатель — общий.
    expect(pos(a, P('Саморез'), 'own_forces')?.qty).toBe('10');
    expect(pos(a, P('Кабель'), 'tolling_act')).toBeUndefined();
    expect(a.sites).toEqual([expect.objectContaining({ code: `WA${RUN}`, positions: 3 })]);

    const b = await holderPositions(`mol:${molB}`, 'date=2026-01-14');
    expect(pos(b, P('Кабель'), 'tolling_act')?.qty).toBe('50');

    const x = await holderPositions(`contractor:${ccX}`, 'date=2026-01-14');
    // Одна и та же арматура с разными признаками — разные позиции.
    expect(pos(x, P('Арматура'), 'own_forces')?.qty).toBe('2');
    expect(pos(x, P('Арматура'), 'realization')?.qty).toBe('5');
    expect(pos(x, P('Арматура'), 'tolling_act')?.qty).toBe('3');
    expect(x.items.filter((i) => i.site.id === siteA && i.name === P('Арматура'))).toHaveLength(2);

    const contractors = await get<{ items: { holder: string; flag: string | null; positions: number }[] }>(
      `/api/v1/warehouses?kind=contractor&date=2026-01-14&siteId=${siteA},${siteB}&q=${encodeURIComponent(RUN)}`,
    );
    const byHolder = new Map(contractors.items.map((i) => [i.holder, i]));
    expect(byHolder.get(`contractor:${ccX}`)?.flag).toBeNull();
    expect(byHolder.get(`contractor_op:${opD}`)?.flag).toBe('ambiguous_inn');
    expect(byHolder.get(`contractor_op:${opN}`)?.flag).toBe('not_in_directory');
  });

  it('перемещение: в пути, приёмка с недовозом, срез на прошлую дату, ручная строка', async () => {
    const a = await holderPositions(`mol:${molA}`, 'date=2026-01-14');
    const profile = pos(a, PROFILE)!;
    const id = randomUUID();
    transferIds.push(id);
    currentUser = user(managerA);
    const created = await req('POST', '/api/v1/transfers', {
      id,
      fromSiteId: siteA,
      toSiteId: siteB,
      fromMolId: molA,
      toMolId: molB,
      items: [
        // Со склада: единица источника (не из справочника), ключ позиции.
        { nameRaw: profile.name, unit: profile.unit, qty: '120', sourceKey: profile.key },
        // Вручную: такой позиции у отправителя нет.
        { nameRaw: P('Труба 20'), unit: 'шт', qty: '5' },
      ],
    });
    expect(created.statusCode, created.body).toBe(200);
    const card = created.json() as { displayId: number; items: { id: string; nameRaw: string; sourceKey: string | null }[] };
    expect(card.items[0]!.sourceKey).toBe(profile.key);
    t1 = { id, displayId: card.displayId, items: card.items };
    currentUser = user(managerB);
    expect((await req('POST', `/api/v1/transfers/${id}/approve`, {})).statusCode).toBe(200);
    currentUser = user(managerA);
    const ship = await req('POST', `/api/v1/transfers/${id}/ship`, {
      shipmentId: randomUUID(),
      shippedAt: '2026-01-15T07:20:00.000Z',
      items: t1.items.map((i, idx) => ({ transferItemId: i.id, qty: idx === 0 ? '120' : '5' })),
    });
    expect(ship.statusCode, ship.body).toBe(200);

    const onShipDay = await holderPositions(`mol:${molA}`, 'date=2026-01-15');
    const p15 = pos(onShipDay, PROFILE)!;
    expect(p15.qty).toBe('396');
    expect(p15.inTransit).toEqual([
      expect.objectContaining({ displayId: t1.displayId, qty: '120', arrived: false, counterSite: expect.objectContaining({ code: `WB${RUN}` }) }),
    ]);

    currentUser = user(managerB);
    const rec = await req('POST', `/api/v1/transfers/${id}/receive`, {
      deliveryId: randomUUID(),
      items: t1.items.map((i, idx) => ({ transferItemId: i.id, qty: idx === 0 ? '100' : '5' })),
    });
    expect(rec.statusCode, rec.body).toBe(200);
    await sql`UPDATE deliveries SET confirmed_by_mol_at = '2026-01-16T12:47:00Z', arrived_at = '2026-01-16T12:40:00Z'
      WHERE transfer_id = ${id}`;

    const after = await holderPositions(`mol:${molA}`, 'date=2026-01-16');
    const p16 = pos(after, PROFILE)!;
    expect(p16.qty).toBe('296');
    expect(p16.inTransit).toEqual([]);
    expect(p16.shortages).toEqual([{ transferId: id, displayId: t1.displayId, qty: '20' }]);
    expect(pos(after, P('Труба 20'))?.qty).toBe('-5');

    const recv = await holderPositions(`mol:${molB}`, 'date=2026-01-16');
    expect(pos(recv, profile.name)).toMatchObject({ qty: '100', unit: 'пог. м', site: { code: `WB${RUN}` } });
    expect(pos(recv, P('Труба 20'))?.qty).toBe('5');

    // Срез на 15.01 после приёмки 16.01 — как было в тот день.
    const back = await holderPositions(`mol:${molA}`, 'date=2026-01-15');
    expect(pos(back, PROFILE)).toMatchObject({ qty: '396', inTransit: [expect.objectContaining({ qty: '120' })] });
    // «В заявках» на прошлую дату не показываются.
    expect(pos(back, PROFILE)?.reserved).toBeNull();
  });

  it('«В заявках» и «Доступно» — только на сегодня; несопоставленные строки не переносятся', async () => {
    const today = await holderPositions(`mol:${molA}`, 'includeZero=false');
    const holder = pos(today, P('ДЕРЖАТЕЛЬ  КАССЕТ'))!;
    const id = randomUUID();
    transferIds.push(id);
    currentUser = user(managerA);
    const r = await req('POST', '/api/v1/transfers', {
      id,
      fromSiteId: siteA,
      toSiteId: siteB,
      fromMolId: molA,
      toMolId: molC,
      items: [{ nameRaw: holder.name, unit: 'шт', qty: '50', sourceKey: holder.key }],
    });
    expect(r.statusCode, r.body).toBe(200);
    const now = await holderPositions(`mol:${molA}`, 'includeZero=false');
    expect(pos(now, P('ДЕРЖАТЕЛЬ  КАССЕТ'))).toMatchObject({ qty: '758', reserved: '50', available: '708' });

    // Заявка 3: строка приёмки отвязана от заявки — ни одна сторона её не учитывает.
    const t3 = randomUUID();
    transferIds.push(t3);
    const c3 = await req('POST', '/api/v1/transfers', {
      id: t3,
      fromSiteId: siteA,
      toSiteId: siteB,
      fromMolId: molA,
      toMolId: molB,
      items: [{ nameRaw: P('Лист'), unit: 'шт', qty: '3' }],
    });
    expect(c3.statusCode, c3.body).toBe(200);
    const card3 = c3.json() as { displayId: number; items: { id: string }[] };
    t3DisplayId = card3.displayId;
    currentUser = user(managerB);
    await req('POST', `/api/v1/transfers/${t3}/approve`, {});
    const rec3 = await req('POST', `/api/v1/transfers/${t3}/receive`, {
      deliveryId: randomUUID(),
      items: [{ transferItemId: card3.items[0]!.id, qty: '3' }],
    });
    expect(rec3.statusCode, rec3.body).toBe(200);
    await sql`UPDATE delivery_items SET transfer_item_id = NULL
      WHERE delivery_id IN (SELECT id FROM deliveries WHERE transfer_id = ${t3})`;
    const a = await holderPositions(`mol:${molA}`, 'includeZero=false');
    const b = await holderPositions(`mol:${molB}`, 'includeZero=false');
    expect(pos(a, P('Лист'))).toBeUndefined();
    expect(pos(b, P('Лист'))).toBeUndefined();
    expect(b.unmatched).toEqual([expect.objectContaining({ displayId: t3DisplayId, lines: 1 })]);
  });

  it('период: на начало, обороты и поправка загрузкой', async () => {
    const m = await holderPositions(`mol:${molA}`, 'from=2026-01-01&to=2026-01-31');
    // Профиль: загрузка 396 (поправка), передано 100, на конец 296.
    expect(pos(m, PROFILE)).toMatchObject({ opening: '0', received: '0', transferOut: '100', qty: '296', correction: '396' });
    // Уплотнитель: принят 05.01, перекрыт загрузкой 10.01 — поправка −100.
    expect(pos(m, P('Уплотнитель'))).toMatchObject({ opening: '0', received: '100', qty: '0', correction: '-100' });
    const after = await holderPositions(`mol:${molA}`, 'from=2026-01-14&to=2026-01-31');
    expect(pos(after, PROFILE)).toMatchObject({ opening: '396', transferOut: '100', qty: '296', correction: '0' });

    const bad = await req('GET', `/api/v1/warehouses/holders/mol:${molA}?from=2026-02-01&to=2026-01-01`);
    expect(bad.statusCode).toBe(400);
  });

  it('две загрузки на одну дату — действует последняя; повторная заменяет держателя целиком', async () => {
    await upload({ mol: molC, asOf: '2026-02-01', createdAt: '2026-02-01T08:00:00Z', rows: [{ site: siteA, name: P('Лом'), unit: 'шт', qty: '4' }] });
    await upload({ mol: molC, asOf: '2026-02-01', createdAt: '2026-02-01T09:00:00Z', rows: [{ site: siteB, name: P('Лом'), unit: 'шт', qty: '6' }] });
    const c = await holderPositions(`mol:${molC}`, 'date=2026-02-02');
    expect(c.items.filter((i) => i.name === P('Лом')).map((i) => [i.site.code, i.qty])).toEqual([[`WB${RUN}`, '6']]);
    // Пустая загрузка — явный ноль.
    await upload({ mol: molC, asOf: '2026-02-03', rows: [] });
    const z = await holderPositions(`mol:${molC}`, 'date=2026-02-04');
    expect(z.items).toEqual([]);
  });

  it('путь материала: загрузка → в пути → принято у получателя', async () => {
    const a = await holderPositions(`mol:${molA}`, 'date=2026-01-16');
    const key = pos(a, PROFILE)!.key;
    const trail = await get<{
      now: { holder: { holder: string }; qty: string }[];
      entries: { kind: string; holder: { holder: string }; qty: string; balanceAfter: string | null }[];
    }>(`/api/v1/warehouses/trail?holder=mol:${molA}&key=${encodeURIComponent(key)}`);
    expect(trail.entries.map((e) => [e.kind, e.holder.holder, e.qty, e.balanceAfter])).toEqual([
      ['upload', `mol:${molA}`, '396', '396'],
      ['shipped', `mol:${molA}`, '120', null],
      ['transfer_out', `mol:${molA}`, '-100', '296'],
      ['transfer_in', `mol:${molB}`, '100', '100'],
    ]);
    expect(trail.now.map((n) => [n.holder.holder, n.qty]).sort()).toEqual(
      [
        [`mol:${molA}`, '296'],
        [`mol:${molB}`, '100'],
      ].sort(),
    );
  });

  it('список держателей: перемещение в пути с маршрутом, второй стороной и позициями; последняя операция', async () => {
    type Transit = {
      displayId: number;
      fromSite: { code: string };
      toSite: { code: string };
      counterHolder: { holder: string } | null;
      shippedAt: string | null;
      arrived: boolean;
      positions: number;
    };
    type HolderRow = { holder: string; inTransitOut: Transit[]; inTransitIn: Transit[]; lastMovementKind: string | null };
    const list = async (date: string) =>
      (
        await get<{ items: HolderRow[] }>(
          `/api/v1/warehouses?kind=mol&date=${date}&siteId=${siteA},${siteB}&q=${encodeURIComponent(RUN)}`,
        )
      ).items;
    // 15.01: отгружено 120 профиля и 5 труб, приёмки ещё нет.
    const day15 = await list('2026-01-15');
    const a15 = day15.find((r) => r.holder === `mol:${molA}`)!;
    const b15 = day15.find((r) => r.holder === `mol:${molB}`)!;
    const expected = {
      displayId: t1.displayId,
      fromSite: expect.objectContaining({ code: `WA${RUN}` }),
      toSite: expect.objectContaining({ code: `WB${RUN}` }),
      shippedAt: '2026-01-15T07:20:00.000Z',
      arrived: false,
      positions: 2,
    };
    expect(a15.inTransitOut).toEqual([
      expect.objectContaining({ ...expected, counterHolder: expect.objectContaining({ holder: `mol:${molB}` }) }),
    ]);
    expect(b15.inTransitIn).toEqual([
      expect.objectContaining({ ...expected, counterHolder: expect.objectContaining({ holder: `mol:${molA}` }) }),
    ]);
    expect(a15.lastMovementKind).toBe('receipt');
    // 16.01: принято — в пути пусто, последняя операция отправителя — «передано».
    const day16 = await list('2026-01-16');
    const a16 = day16.find((r) => r.holder === `mol:${molA}`)!;
    expect(a16.inTransitOut).toEqual([]);
    expect(a16.lastMovementKind).toBe('transfer_out');
    expect(day16.find((r) => r.holder === `mol:${molB}`)!.lastMovementKind).toBe('transfer_in');
  });

  it('«Учётка»: МОЛ — Пользователь или Менеджер с привязкой, подрядчик — только Пользователи; строки те же', async () => {
    type Accounts = { active: number; inactive: number; role: string | null };
    type Row = { holder: string; positions: number; accounts: Accounts };
    const list = async (kind: 'mol' | 'contractor', date: string) =>
      get<{ items: Row[]; total: number }>(
        `/api/v1/warehouses?kind=${kind}&date=${date}&includeEmpty=true&siteId=${siteA},${siteB}&q=${encodeURIComponent(RUN)}`,
      );
    const strip = (b: { items: Row[]; total: number }) => ({
      total: b.total,
      items: b.items.map(({ accounts: _a, ...rest }) => rest),
    });
    const account = async (o: { role: string; active: boolean; mol?: string; contractor?: string }) => {
      const id = randomUUID();
      accountIds.push(id);
      await sql`INSERT INTO users (id, email, password_hash, role, full_name, is_active,
                  responsible_person_id, contractor_customer_id)
        VALUES (${id}, ${`wh-acc-${id}@test`}, 'x', ${o.role}, 'Учётка', ${o.active},
                ${o.mol ?? null}, ${o.contractor ?? null})`;
      return id;
    };
    const molBefore = await list('mol', '2026-02-02');
    const conBefore = await list('contractor', '2026-01-14');
    const none = { active: 0, inactive: 0, role: null };
    expect(molBefore.items.map((r) => r.accounts)).toEqual(molBefore.items.map(() => none));
    expect(conBefore.items.map((r) => r.accounts)).toEqual(conBefore.items.map(() => none));

    await account({ role: 'member', active: true, mol: molA });
    await account({ role: 'manager', active: true, mol: molB });
    // Привязка у администратора «Моих материалов» не открывает — не учётка держателя.
    await account({ role: 'admin', active: true, mol: molC });
    await account({ role: 'member', active: true, contractor: ccX });
    await account({ role: 'member', active: false, contractor: ccX });
    // Учётка кабинета подрядчика «Моих материалов» не видит.
    await account({ role: 'contractor', active: true, contractor: ccX });

    const mol = await list('mol', '2026-02-02');
    const byMol = new Map(mol.items.map((r) => [r.holder, r.accounts]));
    expect(byMol.get(`mol:${molA}`)).toEqual({ active: 1, inactive: 0, role: 'member' });
    expect(byMol.get(`mol:${molB}`)).toEqual({ active: 1, inactive: 0, role: 'manager' });
    expect(byMol.get(`mol:${molC}`)).toEqual(none);
    const con = await list('contractor', '2026-01-14');
    const byCon = new Map(con.items.map((r) => [r.holder, r.accounts]));
    expect(byCon.get(`contractor:${ccX}`)).toEqual({ active: 1, inactive: 1, role: 'member' });
    expect(byCon.get(`contractor_op:${opN}`)).toEqual(none);
    expect(byCon.get(`contractor_op:${opD}`)).toEqual(none);
    // Учётки строк не размножают и не меняют.
    expect(strip(mol)).toEqual(strip(molBefore));
    expect(strip(con)).toEqual(strip(conBefore));

    // Две активные — число без роли.
    await account({ role: 'member', active: true, contractor: ccX });
    const con2 = await list('contractor', '2026-01-14');
    expect(con2.items.find((r) => r.holder === `contractor:${ccX}`)!.accounts).toEqual({
      active: 2,
      inactive: 1,
      role: null,
    });
    expect(strip(con2)).toEqual(strip(conBefore));
  });

  it('наблюдатель: только записи его объектов', async () => {
    const [st] = await sql<{ value: string }[]>`SELECT value #>> '{}' AS value FROM settings WHERE key = ${WAREHOUSE_START_KEY}`;
    const onlyB = await loadPositions(db, {
      start: mskDayStart(st!.value),
      end: mskDayEnd('2026-01-16'),
      siteIds: [siteB],
      current: false,
      limit: 500,
      offset: 0,
    });
    const holders = new Set(onlyB.items.map((i) => i.holder.holder));
    expect(holders.has(`mol:${molA}`)).toBe(false);
    expect(holders.has(`mol:${molB}`)).toBe(true);
    expect(onlyB.items.every((i) => i.site.id === siteB)).toBe(true);
  });

  it('«Тип»: по счёту действующей загрузки, фильтр и счётчики; «ОС» — по виду; счёта в ответе нет', async () => {
    const mol = randomUUID();
    typeMols.push(mol);
    await sql`INSERT INTO responsible_persons (id, full_name, is_active) VALUES (${mol}, ${P('МОЛ Типов')}, true)`;
    // Прежняя загрузка: у провода был другой счёт — в новой он не участвует.
    await upload({
      mol,
      asOf: '2026-02-01',
      rows: [{ site: siteA, name: P('Провод'), unit: 'м', qty: '5', account: '10.06' }],
    });
    await upload({
      mol,
      asOf: '2026-02-05',
      rows: [
        { site: siteA, name: P('Провод'), unit: 'м', qty: '100', account: '10.08' },
        // Одна позиция на двух счетах: типов два, количество общее.
        { site: siteA, name: P('Стул'), unit: 'шт', qty: '4', account: '10.09' },
        { site: siteA, name: P('Стул'), unit: 'шт', qty: '5', account: '10.06' },
        { site: siteA, name: P('Ноутбук'), unit: 'шт', qty: '1', kind: 'asset', inv: `N${RUN}`, account: '01.08' },
        { site: siteA, name: P('ОС без счёта'), unit: 'шт', qty: '1', kind: 'asset', inv: `X${RUN}` },
        { site: siteA, name: P('Счёт вне таблицы'), unit: 'шт', qty: '2', account: '10.77' },
        { site: siteB, name: P('Каска'), unit: 'шт', qty: '3', account: '10.10.3' },
      ],
    });
    // Приёмка: та же позиция складывается с остатком и берёт его тип; новая — без типа.
    await delivery({
      site: siteA,
      at: '2026-02-06T09:00:00+03:00',
      mol,
      lines: [
        { name: P('Провод'), unit: 'м', qty: '10' },
        { name: P('Песок'), unit: 'т', qty: '1' },
      ],
    });
    type Body = PositionsBody & { total: number; typeCounts: { type: string; positions: number }[] };
    const load = (qs = '') =>
      get<Body>(`/api/v1/warehouses/holders/mol:${mol}?date=2026-02-10&siteId=${siteA},${siteB}${qs}`);
    const names = (b: Body) => b.items.map((i) => i.name.replace(` ${RUN}`, '')).sort();

    const all = await load();
    const types = Object.fromEntries(all.items.map((i) => [i.name.replace(` ${RUN}`, ''), i.types]));
    expect(types).toEqual({
      Провод: ['construction_materials'],
      Стул: ['office_materials', 'low_value'],
      Ноутбук: ['office_equipment'],
      'ОС без счёта': [],
      'Счёт вне таблицы': [],
      Каска: ['workwear'],
      Песок: [],
    });
    expect(pos(all, P('Провод'))?.qty).toBe('110');
    expect(pos(all, P('Стул'))?.qty).toBe('9');
    const counts = {
      asset: 2,
      material: 5,
      construction_equipment: 0,
      office_equipment: 1,
      construction_materials: 1,
      office_materials: 1,
      low_value: 1,
      workwear: 1,
      none: 3,
    };
    expect(Object.fromEntries(all.typeCounts.map((c) => [c.type, c.positions]))).toEqual(counts);
    // Счёт наружу не отдаётся.
    expect(JSON.stringify(all)).not.toMatch(/account|10\.08|01\.08/i);

    // «ОС» — по виду, вместе с ОС без типа, и ровно тот же список, что прежний «только ОС».
    const os = await load('&type=asset');
    expect(names(os)).toEqual(['Ноутбук', 'ОС без счёта']);
    expect((await load('&assetsOnly=true')).items).toEqual(os.items);
    expect(names(await load('&type=material'))).toEqual(['Каска', 'Песок', 'Провод', 'Стул', 'Счёт вне таблицы']);
    expect(names(await load('&type=none'))).toEqual(['ОС без счёта', 'Песок', 'Счёт вне таблицы']);
    expect(names(await load('&type=low_value'))).toEqual(['Стул']);
    expect(names(await load('&type=office_materials'))).toEqual(['Стул']);

    // Счётчики не зависят от выбранного типа, но учитывают поиск и объект.
    const filtered = await load('&type=construction_equipment');
    expect(filtered.total).toBe(0);
    expect(Object.fromEntries(filtered.typeCounts.map((c) => [c.type, c.positions]))).toEqual(counts);
    const search = await get<Body>(
      `/api/v1/warehouses/items?date=2026-02-10&siteId=${siteB}&q=${encodeURIComponent(P('Каска'))}`,
    );
    expect(search.items.map((i) => i.types)).toEqual([['workwear']]);
    expect(search.typeCounts.filter((c) => c.positions).map((c) => c.type)).toEqual(['material', 'workwear']);

    // Период: тип — от загрузки, действующей на его конец; до неё действовал другой счёт.
    const before = await get<Body>(
      `/api/v1/warehouses/holders/mol:${mol}?from=2026-02-01&to=2026-02-03&siteId=${siteA}`,
    );
    expect(before.items.map((i) => i.types)).toEqual([['office_materials']]);
    const bad = await req('GET', `/api/v1/warehouses/holders/mol:${mol}?type=10.08`);
    expect(bad.statusCode).toBe(400);
  });

  it('журнал движений: МОЛ строки по документу и фильтр по МОЛ; число строк без фильтра то же', async () => {
    type Row = { rowKey: string; materialName: string; molName?: string | null; transfer?: string | null };
    const base = `/api/v1/reports/movements?siteId=${siteA},${siteB}&q=${encodeURIComponent(RUN)}&limit=500`;
    const all = await get<{ items: Row[]; total: number }>(base);
    expect(all.items.length).toBe(all.total);
    const mol = (name: string) => all.items.find((r) => r.materialName === name)?.molName;
    expect(mol(P('Кабель'))).toBe(P('МОЛ Б'));
    expect(mol(P('Саморез'))).toBe(P('МОЛ А'));
    expect(mol(P('Арматура'))).toBeNull();
    const transferRow = all.items.find((r) => r.transfer === 'in' && r.materialName === PROFILE);
    expect(transferRow?.molName).toBe(`${P('МОЛ А')} → ${P('МОЛ Б')}`);

    const onlyB = await get<{ items: Row[]; total: number }>(`${base}&molId=${molB}`);
    const names = new Set(onlyB.items.map((r) => r.materialName));
    expect(names.has(P('Кабель'))).toBe(true);
    expect(names.has(P('Саморез'))).toBe(false);
    expect(names.has(PROFILE)).toBe(true); // перемещение А → Б
    expect(onlyB.total).toBeLessThan(all.total);
  });
});
