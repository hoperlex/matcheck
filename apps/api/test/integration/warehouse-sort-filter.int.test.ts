/**
 * Склады: сортировка и фильтры в столбцах, счётчики списка (план
 * temp/warehouses-ux/plan-2026-12-23.md) на настоящем PostgreSQL:
 *   - каждый столбец в обе стороны, пустые внизу; страницы подряд — без повторов и
 *     пропусков; у одного держателя объект всегда первый;
 *   - без новых параметров порядок прежний: код объекта, наименование;
 *   - фильтры по одному и вместе; единица с запятой — параметром-повтором;
 *   - число строк по объектам равно total, в том числе за последней страницей;
 *   - услуги доставки ни за кем не числятся и в истории не видны;
 *   - наблюдатель: счётчики только по его объектам.
 *
 * Запуск: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5444/<база>
 */
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { drizzle } from 'drizzle-orm/postgres-js';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DELIVERY_PURPOSE_LABELS,
  MATERIAL_TYPE_LABELS,
  type WarehouseEntry,
  type WarehouseHistoryResponse,
  type WarehousePosition,
  type WarehousePositionsResponse,
} from '@matcheck/contracts';
import * as schema from '../../src/db/schema.js';
import type { AuthUser } from '../../src/plugins/auth.js';
import type * as Events from '../../src/routes/events.js';

vi.mock('../../src/routes/events.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Events>()),
  publishEvent: vi.fn(),
}));

const { transferRoutes } = await import('../../src/routes/transfers.js');
const { warehouseRoutes, WAREHOUSE_START_KEY } = await import('../../src/routes/warehouses.js');
const { mskDayStart, mskToday } = await import('../../src/domain/warehouse/key.js');

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;
const RUN = String(Date.now()).slice(-6);

type Upload = [site: string, name: string, unit: string, qty: string, account?: string, purpose?: string, inv?: string];

suite('склады: сортировка, фильтры и счётчики (реальный PostgreSQL)', { timeout: 180_000 }, () => {
  let app: FastifyInstance;
  let sql: ReturnType<typeof postgres>;

  const [siteA, siteB, siteC] = [randomUUID(), randomUUID(), randomUUID()];
  const [molA, molB] = [randomUUID(), randomUUID()];
  const [con, op, manager, approver] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const SITES = [siteA, siteB, siteC].join(',');
  const P = (s: string) => `${s} ${RUN}`;
  const day = (o: number) =>
    new Date(mskDayStart(mskToday()).getTime() + o * 864e5 + 12 * 36e5).toLocaleDateString('en-CA', {
      timeZone: 'Europe/Moscow',
    });

  const viewer = (id: string, role: string, siteIds: string[] = []) =>
    ({ id, role, siteId: null, contractorCustomerId: null, siteIds }) as unknown as AuthUser;
  let currentUser = viewer(manager, 'manager');
  const as = async <T>(u: AuthUser, fn: () => Promise<T>): Promise<T> => {
    const prev = currentUser;
    currentUser = u;
    try {
      return await fn();
    } finally {
      currentUser = prev;
    }
  };
  const req = (method: 'GET' | 'POST', url: string, payload?: object) =>
    app.inject({ method, url, ...(payload ? { payload } : {}) });
  const get = async <T>(url: string): Promise<T> => {
    const res = await req('GET', url);
    expect(res.statusCode, `${url} ${res.body}`).toBe(200);
    return res.json() as T;
  };
  const items = (qs = '') =>
    get<WarehousePositionsResponse>(`/api/v1/warehouses/items?siteId=${SITES}${qs ? `&${qs}` : ''}`);
  const holderItems = (holder: string, qs = '') =>
    get<WarehousePositionsResponse>(`/api/v1/warehouses/holders/${holder}?${qs}`);
  const id = (p: WarehousePosition) => `${p.holder.holder}|${p.site.id}|${p.key}`;
  const short = (p: { name: string }) => p.name.replace(` ${RUN}`, '');

  /** Все строки постранично — по 7. */
  const pages = async (load: (qs: string) => Promise<WarehousePositionsResponse>, qs: string) => {
    const out: WarehousePosition[] = [];
    for (let offset = 0; ; offset += 7) {
      const b = await load(`${qs}&limit=7&offset=${offset}`);
      out.push(...b.items);
      if (b.items.length < 7) return out;
    }
  };

  const status = async (code: string) =>
    (await sql<{ id: string }[]>`SELECT id FROM statuses WHERE entity_type = 'delivery' AND code = ${code} LIMIT 1`)[0]!.id;
  const upload = async (holder: { mol?: string; con?: string }, rows: Upload[]) => {
    const u = randomUUID();
    await sql`INSERT INTO warehouse_uploads (id, mol_id, contractor_customer_id, as_of, rows_count, uploaded_by_user_id, request_hash)
      VALUES (${u}, ${holder.mol ?? null}, ${holder.con ?? null}, ${mskDayStart(day(-8)).toISOString()}, ${rows.length}, ${manager}, ${u})`;
    for (const [i, [site, name, unit, qty, account, purpose, inv]] of rows.entries()) {
      await sql`INSERT INTO warehouse_upload_items (upload_id, row_no, site_id, name_raw, unit, qty, purpose, item_kind, inventory_number, account_code)
        VALUES (${u}, ${i + 1}, ${site}, ${P(name)}, ${unit}, ${qty}, ${purpose ?? null}, ${inv ? 'asset' : 'material'}, ${inv ?? null}, ${account ?? null})`;
    }
  };
  const receipt = async (site: string, o: number, to: { mol?: string; con?: string }, lines: [string, string, string][]) => {
    const d = randomUUID();
    await sql`INSERT INTO deliveries (id, site_id, status_id, arrived_at, recipient_mol_id, contractor_id, version)
      VALUES (${d}, ${site}, ${await status('confirmed_mol')}, ${`${day(o)}T09:00:00+03:00`}, ${to.mol ?? null}, ${to.con ?? null}, 1)`;
    for (const [i, [name, unit, qty]] of lines.entries()) {
      await sql`INSERT INTO delivery_items (delivery_id, name_raw, qty_actual, unit, line_no) VALUES (${d}, ${P(name)}, ${qty}, ${unit}, ${i + 1})`;
    }
  };
  const transfer = async (rows: [string, string, string][], finish: boolean) => {
    const t = randomUUID();
    const stock = await as(viewer(manager, 'manager'), () => holderItems(`mol:${molA}`, `siteId=${siteA}&limit=500`));
    const res = await req('POST', '/api/v1/transfers', {
      id: t,
      fromSiteId: siteA,
      toSiteId: siteB,
      fromMolId: molA,
      toMolId: molB,
      items: rows.map(([name, unit, qty]) => {
        const key = stock.items.find((p) => p.name === P(name))?.key;
        return { nameRaw: P(name), unit, qty, ...(key ? { sourceKey: key } : {}) };
      }),
    });
    expect(res.statusCode, res.body).toBe(200);
    if (!finish) return;
    const card = res.json() as { items: { id: string }[] };
    await as(viewer(approver, 'manager'), async () => {
      expect((await req('POST', `/api/v1/transfers/${t}/approve`, {})).statusCode).toBe(200);
      const rec = await req('POST', `/api/v1/transfers/${t}/receive`, {
        deliveryId: randomUUID(),
        items: card.items.map((i, n) => ({ transferItemId: i.id, qty: rows[n]![2] })),
      });
      expect(rec.statusCode, rec.body).toBe(200);
    });
  };

  beforeAll(async () => {
    sql = postgres(TEST_DATABASE_URL!, { max: 6, prepare: false });
    app = Fastify({ logger: false });
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.decorate('db', drizzle(sql, { schema, casing: 'snake_case' }) as never);
    app.decorate('authenticate', async (r: { user?: AuthUser }) => {
      r.user = currentUser;
    });
    app.decorate('authorize', () => async () => {});
    await app.register(transferRoutes);
    await app.register(warehouseRoutes);
    await app.ready();

    await sql`DELETE FROM settings WHERE key = ${WAREHOUSE_START_KEY}`;
    await sql`INSERT INTO settings (key, value) VALUES (${WAREHOUSE_START_KEY}, to_jsonb(${day(-10)}::text))`;
    await sql`INSERT INTO sites (id, code, name) VALUES
      (${siteA}, ${`A${RUN}`}, 'Объект А'), (${siteB}, ${`B${RUN}`}, 'Объект Б'), (${siteC}, ${`C${RUN}`}, 'Объект В')`;
    await sql`INSERT INTO responsible_persons (id, full_name, is_active) VALUES (${molA}, ${P('Яковлев')}, true), (${molB}, ${P('Абрамов')}, true)`;
    await sql`INSERT INTO customer_counterparties (id, inn, name) VALUES (${con}, ${`77${RUN}0009`}, ${P('Монтаж')})`;
    await sql`INSERT INTO counterparties (id, inn, name) VALUES (${op}, ${`77${RUN}0009`}, ${P('Монтаж опер.')})`;
    for (const u of [manager, approver]) {
      await sql`INSERT INTO users (id, email, password_hash, role, full_name) VALUES (${u}, ${`sf-${u}@test`}, 'x', 'manager', 'Менеджер')`;
    }

    // Названия в списке перемешаны, у многих одинаковые количество, единица и тип: на
    // равных значениях страницы и расходятся, если порядок неполный.
    const accounts = ['10.08', '10.09', '10.06', '10.10.3', undefined];
    const units = ['шт', 'м²', 'упак, 10 шт', 'шт', 'м'];
    const bulk = (n: number, sites: string[]): Upload[] =>
      Array.from({ length: n }, (_, i) => {
        const k = (i * 7) % n;
        return [sites[k % sites.length]!, `Позиция ${String(k).padStart(2, '0')}`, units[k % 5]!, String(10 * (1 + (k % 3))), accounts[k % 5], k % 4 === 0 ? 'realization' : k % 4 === 1 ? 'own_forces' : undefined];
      });
    await upload({ mol: molA }, [
      ...bulk(30, [siteA, siteB]),
      [siteA, 'Дрель', 'шт', '2', '01.03', undefined, `INV-${RUN}`],
      [siteA, 'Кабель', 'м', '300', '10.08'],
    ]);
    await upload({ mol: molB }, bulk(12, [siteB, siteC]));
    await receipt(siteA, -5, { mol: molA }, [['Кабель', 'м', '40'], ['Доставка', 'шт', '1'], ['Керамзит с доставкой', 'м3', '45']]);
    await receipt(siteC, -4, { con: op }, [['Профиль', 'шт', '7'], ['Транспортные услуги', 'шт', '1']]);
    // Приёмка только с услугой: держателя в списке из-за неё быть не должно.
    await receipt(siteC, -3, { con: op }, [['Услуги по доставке', 'шт', '1']]);
    // Принято со склада и вручную (у отправителя такой позиции нет — уходит в минус).
    await transfer([['Кабель', 'м', '100'], ['Труба ручная', 'шт', '5']], true);
    await transfer([['Кабель', 'м', '60'], ['Дрель', 'шт', '2']], false);
  });

  afterAll(async () => {
    if (!sql) return;
    await app.close();
    const mols = [molA, molB];
    await sql`DELETE FROM settings WHERE key = ${WAREHOUSE_START_KEY}`;
    await sql`DELETE FROM warehouse_uploads WHERE mol_id = ANY(${mols})`;
    await sql`DELETE FROM deliveries WHERE site_id IN (${siteA}, ${siteB}, ${siteC})`;
    await sql`DELETE FROM shipments WHERE site_id IN (${siteA}, ${siteB}, ${siteC})`;
    await sql`DELETE FROM transfer_events WHERE transfer_id IN (SELECT id FROM transfers WHERE from_mol_id = ANY(${mols}))`;
    await sql`DELETE FROM transfers WHERE from_mol_id = ANY(${mols})`;
    await sql`DELETE FROM users WHERE id IN (${manager}, ${approver})`;
    await sql`DELETE FROM responsible_persons WHERE id = ANY(${mols})`;
    await sql`DELETE FROM counterparties WHERE id = ${op}`;
    await sql`DELETE FROM customer_counterparties WHERE id = ${con}`;
    await sql`DELETE FROM sites WHERE id IN (${siteA}, ${siteB}, ${siteC})`;
    await sql.end();
  });

  const typeLabel = (p: WarehousePosition) => (p.types[0] ? MATERIAL_TYPE_LABELS[p.types[0]] : null);
  const nonZero = (v: string | null) => (Number(v) ? Number(v) : null);
  const VALUES: Record<string, (p: WarehousePosition) => string | number | null> = {
    name: (p) => p.name.toLowerCase(),
    type: typeLabel,
    unit: (p) => p.unit.toLowerCase(),
    purpose: (p) => (p.purpose ? DELIVERY_PURPOSE_LABELS[p.purpose] : null),
    holder: (p) => p.holder.name.toLowerCase(),
    site: (p) => p.site.code,
    qty: (p) => Number(p.qty),
    reserved: (p) => nonZero(p.reserved),
    available: (p) => Number(p.free.available),
    opening: (p) => Number(p.opening),
    received: (p) => Number(p.received),
    transferIn: (p) => Number(p.transferIn),
    transferOut: (p) => Number(p.transferOut),
    correction: (p) => nonZero(p.correction),
  };
  const cmp = (a: string | number, b: string | number) =>
    typeof a === 'number' ? a - (b as number) : a.localeCompare(b as string, 'ru');
  const expectSorted = (list: (string | number | null)[], order: string) => {
    const filled = list.filter((v) => v !== null);
    // Пустые — внизу в обе стороны.
    expect(list.slice(filled.length).every((v) => v === null)).toBe(true);
    for (let i = 1; i < filled.length; i += 1) {
      const d = cmp(filled[i - 1]!, filled[i]!);
      expect(order === 'asc' ? d <= 0 : d >= 0, `${filled[i - 1]} → ${filled[i]}`).toBe(true);
    }
  };

  const CURRENT = ['name', 'type', 'unit', 'purpose', 'holder', 'site', 'qty', 'reserved', 'available'];
  const PERIOD = ['name', 'opening', 'received', 'transferIn', 'transferOut', 'correction', 'qty'];
  const cases = [
    ...CURRENT.flatMap((s) => [[s, 'asc', ''] as const, [s, 'desc', ''] as const]),
    ...PERIOD.flatMap((s) => [[s, 'asc', 'P'] as const, [s, 'desc', 'P'] as const]),
  ];

  it.each(cases)('«Все позиции»: %s %s %s — по порядку, страницы без повторов и пропусков', async (sort, order, mode) => {
    const range = mode ? `from=${day(-6)}&to=${day(0)}` : '';
    const all = await items(`${range}&limit=500`);
    expect(all.items.length).toBeGreaterThan(40);
    const got = await pages(items, `${range}&sort=${sort}&order=${order}`);
    expect(got.map(id).sort()).toEqual(all.items.map(id).sort());
    expect(new Set(got.map(id)).size).toBe(got.length);
    expectSorted(got.map(VALUES[sort]!), order);
  });

  it.each([['qty', 'desc'], ['type', 'asc'], ['name', 'desc']] as const)(
    'один держатель: объекты по коду, внутри объекта — %s %s',
    async (sort, order) => {
      const got = await pages((qs) => holderItems(`mol:${molA}`, qs), `sort=${sort}&order=${order}`);
      const codes = got.map((p) => p.site.code);
      expect(codes).toEqual([...codes].sort());
      for (const code of new Set(codes)) {
        expectSorted(got.filter((p) => p.site.code === code).map(VALUES[sort]!), order);
      }
    },
  );

  it('без сортировки — прежний порядок: код объекта, наименование', async () => {
    const got = (await items('limit=500')).items;
    const keys = got.map((p) => `${p.site.code}|${p.name.toLowerCase()}`);
    expect(keys).toEqual([...keys].sort((a, b) => a.localeCompare(b, 'ru')));
    expect((await req('GET', '/api/v1/warehouses/items?sort=price')).statusCode).toBe(400);
  });

  it('число строк по объектам равно total; за последней страницей позиции не пропадают', async () => {
    for (const qs of ['', 'type=construction_materials', 'only=available', `q=${encodeURIComponent('Позиция 0')}`, 'unit=м']) {
      const b = await items(`${qs}&limit=500`);
      expect(b.total, qs).toBe(b.items.length);
      expect(b.total, qs).toBeGreaterThan(0);
      const bySite = new Map<string, number>();
      for (const p of b.items) bySite.set(p.site.id, (bySite.get(p.site.id) ?? 0) + 1);
      expect(new Map(b.siteTotals.map((s) => [s.siteId, s.positions]))).toEqual(bySite);
    }
    const far = await items('limit=7&offset=700');
    expect(far.items).toEqual([]);
    expect(far.total).toBe((await items('limit=1')).total);
  });

  it('единица: одна, две, с запятой; счётчики единиц — без своего фильтра, но с остальными', async () => {
    const all = await items('limit=500');
    const count = (list: WarehousePosition[]) =>
      Object.fromEntries([...new Set(list.map((p) => p.unit))].map((u) => [u, list.filter((p) => p.unit === u).length]));
    const counts = (b: WarehousePositionsResponse) => Object.fromEntries(b.unitCounts.map((u) => [u.unit, u.positions]));
    expect(counts(all)).toEqual(count(all.items));

    const comma = encodeURIComponent('упак, 10 шт');
    const one = await items(`unit=${comma}&limit=500`);
    expect(new Set(one.items.map((p) => p.unit))).toEqual(new Set(['упак, 10 шт']));
    expect(counts(one)).toEqual(counts(all));
    const two = await items(`unit=${comma}&unit=${encodeURIComponent('м²')}&limit=500`);
    expect(two.total).toBe(counts(all)['упак, 10 шт']! + counts(all)['м²']!);

    const typed = await items(`type=low_value&unit=${encodeURIComponent('м²')}&limit=500`);
    expect(counts(typed)).toEqual(count(all.items.filter((p) => p.types.includes('low_value'))));
    const inUnit = all.items.filter((p) => p.unit === 'м²');
    expect(typed.typeCounts.find((t) => t.type === 'low_value')?.positions).toBe(
      inUnit.filter((p) => p.types.includes('low_value')).length,
    );
  });

  it('условия по количеству: знак — «или», остальные — «и»', async () => {
    const all = (await items('limit=500')).items;
    const same = async (qs: string, keep: (p: WarehousePosition) => boolean) => {
      const got = (await items(`${qs}&limit=500`)).items;
      expect(got.map(id), qs).toEqual(all.filter(keep).map(id));
      return got.length;
    };
    expect(await same('only=negative', (p) => Number(p.qty) < 0)).toBe(1);
    await same('only=positive', (p) => Number(p.qty) > 0);
    await same('only=positive,negative', (p) => Number(p.qty) !== 0);
    expect(await same('only=reserved', (p) => Number(p.reserved) > 0)).toBe(2);
    await same('only=available', (p) => Number(p.free.available) > 0);
    // Дрель — вся в заявке: доступного нет.
    expect(await same('only=reserved,available', (p) => Number(p.reserved) > 0 && Number(p.free.available) > 0)).toBe(1);

    const range = `from=${day(-6)}&to=${day(0)}`;
    const period = (await items(`${range}&limit=500`)).items;
    for (const [only, field] of [['received', 'received'], ['transferIn', 'transferIn'], ['transferOut', 'transferOut']] as const) {
      const got = (await items(`${range}&only=${only}&limit=500`)).items;
      expect(got.length, only).toBeGreaterThan(0);
      expect(got.map(id), only).toEqual(period.filter((p) => Number(p[field])).map(id));
    }
    const fixed = (await items(`from=${day(-9)}&to=${day(0)}&only=correction&limit=500`)).items;
    expect(fixed.length).toBeGreaterThan(30);
    expect(fixed.every((p) => Number(p.correction))).toBe(true);
    // На прошлую дату заявок не видно — условие не действует.
    const past = `date=${day(-1)}`;
    expect((await items(`${past}&only=reserved`)).total).toBe((await items(past)).total);
    expect((await req('GET', '/api/v1/warehouses/items?only=lots')).statusCode).toBe(400);
  });

  it('за кем числится: один и два держателя, вместе с остальными фильтрами', async () => {
    const all = (await items('limit=500')).items;
    const one = await items(`holder=mol:${molB}&limit=500`);
    expect(one.items.map(id)).toEqual(all.filter((p) => p.holder.id === molB).map(id));
    expect(one.total).toBe(one.items.length);
    const two = await items(`holder=mol:${molB.toUpperCase()},contractor:${con}&limit=500`);
    expect(new Set(two.items.map((p) => p.holder.id))).toEqual(new Set([molB, con]));
    const mix = await items(
      `holder=mol:${molA}&unit=${encodeURIComponent('шт')}&type=low_value&only=positive&purpose=own_forces&q=${encodeURIComponent('позиция')}&sort=qty&order=desc&limit=500`,
    );
    expect(mix.items.map(id).sort()).toEqual(
      all
        .filter((p) => p.holder.id === molA && p.unit === 'шт' && p.types.includes('low_value') && Number(p.qty) > 0 && p.purpose === 'own_forces' && p.name.startsWith('Позиция'))
        .map(id)
        .sort(),
    );
    expect((await req('GET', '/api/v1/warehouses/items?holder=mol:1')).statusCode).toBe(400);
  });

  it('услуги доставки ни за кем не числятся, материал «с доставкой» остаётся', async () => {
    const names = (await items('limit=500')).items.map(short);
    expect(names).toContain('Керамзит с доставкой');
    expect(names.filter((n) => /услуг|^доставка/i.test(n))).toEqual([]);
    const contractor = await holderItems(`contractor:${con}`);
    expect(contractor.items.map(short)).toEqual(['Профиль']);
    expect(contractor.sites.map((s) => s.positions)).toEqual([1]);
    const history = await get<WarehouseHistoryResponse>(`/api/v1/warehouses/holders/contractor:${con}/history`);
    expect(history.items.map(short)).toEqual(['Профиль']);
    const period = await holderItems(`contractor:${con}`, `from=${day(-6)}&to=${day(0)}`);
    expect(period.items.map(short)).toEqual(['Профиль']);
    // В самой приёмке строка на месте.
    const [n] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM delivery_items di JOIN deliveries d ON d.id = di.delivery_id
      WHERE d.site_id = ${siteC} AND di.name_raw ILIKE ${'%услуги%'}`;
    expect(n!.n).toBe(2);
  });

  it('история: каждый столбец в обе стороны, операции, страницы без повторов', async () => {
    const load = (qs: string) => get<WarehouseHistoryResponse>(`/api/v1/warehouses/holders/mol:${molA}/history?${qs}`);
    const all = await load('limit=500');
    expect(all.total).toBe(all.items.length);
    expect(all.total).toBeGreaterThan(30);
    const at = all.items.map((e) => e.at);
    expect(at).toEqual([...at].sort().reverse());
    const eid = (e: WarehouseEntry) => [e.at, e.kind, e.site.id, e.key, e.qty, e.transferId, e.deliveryId].join('|');
    const kinds = ['upload', 'receipt', 'transfer_in', 'transfer_out', 'storage', 'shipped'];
    const value: Record<string, (e: WarehouseEntry) => string | number> = {
      at: (e) => new Date(e.at).getTime(),
      site: (e) => e.site.code,
      name: (e) => e.name.toLowerCase(),
      kind: (e) => kinds.indexOf(e.kind),
      qty: (e) => Number(e.qty),
    };
    for (const sort of Object.keys(value)) {
      for (const order of ['asc', 'desc']) {
        const got: WarehouseEntry[] = [];
        for (let offset = 0; offset < all.total; offset += 9) got.push(...(await load(`sort=${sort}&order=${order}&limit=9&offset=${offset}`)).items);
        expect(got.map(eid).sort(), sort).toEqual(all.items.map(eid).sort());
        expectSorted(got.map(value[sort]!), order);
      }
    }
    const moves = await load('kind=receipt,transfer_out&limit=500');
    expect(moves.items.map(eid)).toEqual(all.items.filter((e) => ['receipt', 'transfer_out'].includes(e.kind)).map(eid));
    expect(moves.total).toBe(4);
    expect((await req('GET', `/api/v1/warehouses/holders/mol:${molA}/history?kind=sold`)).statusCode).toBe(400);
  });

  it('наблюдатель: список и счётчики — только его объекты', async () => {
    const all = (await items('limit=500')).items;
    await as(viewer(randomUUID(), 'observer', [siteC]), async () => {
      const b = await items('sort=qty&order=desc&limit=500');
      expect(b.items.map(id).sort()).toEqual(all.filter((p) => p.site.id === siteC).map(id).sort());
      expect(b.siteTotals.map((s) => s.siteId)).toEqual([siteC]);
      expect(b.unitCounts.reduce((s, u) => s + u.positions, 0)).toBe(b.total);
      const foreign = await items(`siteId=${siteA}&limit=500`).catch(() => null);
      expect(foreign?.items ?? []).not.toContainEqual(expect.objectContaining({ site: expect.objectContaining({ id: siteA }) }));
    });
  });
});
