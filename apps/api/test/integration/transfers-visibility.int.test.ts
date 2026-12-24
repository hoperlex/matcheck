/**
 * Перемещения v2: кто и где видит переход на одном объекте и чужие строки, фильтры списка,
 * «Склады → Объекты», заявки «Пользователя» и окно выката (план temp/transfers-v2, правила
 * 8–10) на настоящем PostgreSQL:
 *   - внутренней приёмки и отгрузки нет в «Операциях», счётчиках, отчётах, Excel и /sync;
 *     карточка по прямой ссылке открывается, «Склады» её учитывают;
 *   - «Пользователь»: отправитель — только он, не «со склада»; подрядчик без остатков
 *     начинает заявку; держателю строки видна только его строка;
 *   - фильтры «кто + материал + тип» — по одной строке;
 *   - заявка старого вида (без сторон) читается, согласуется и проводится.
 *
 * Запуск: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5444/<база>
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Transfer, WarehouseSiteResponse, WarehouseSitesResponse } from '@matcheck/contracts';
import { hasDeltaChanges } from '../../src/domain/sync/delta-changes.js';
import type * as Events from '../../src/routes/events.js';
import type { AuthUser } from '../../src/plugins/auth.js';
import { sidesBench, type SidesBench } from '../helpers/transfer-sides.js';

vi.mock('../../src/routes/events.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Events>()),
  publishEvent: vi.fn(),
}));

const URL = process.env.TEST_DATABASE_URL;
const suite = URL ? describe : describe.skip;

suite('перемещение: видимость, фильтры, объекты, окно выката (реальный PostgreSQL)', { timeout: 180_000 }, () => {
  let b: SidesBench;
  let n = 0;
  const name = (s: string) => b.P(`${s} ${++n}`);

  beforeAll(async () => {
    b = await sidesBench(URL!);
  });
  afterAll(async () => {
    await b?.close();
  });

  const manager = () => b.as(b.ids.mgrA);
  const get = async <T>(path: string) => {
    const res = await b.req('GET', path);
    expect(res.statusCode, `${path}: ${res.body.slice(0, 300)}`).toBe(200);
    return res.json() as unknown as T;
  };
  const listIds = async (qs: string) => {
    const r = await get<{ items: { id: string }[]; total: number }>(`/api/v1/transfers?bucket=all&${qs}`);
    expect(r.total).toBe(r.items.length);
    return r.items.map((t) => t.id);
  };

  it('переход на одном объекте — не приезд машины: вне «Операций», отчётов и /sync, но в «Складах»', async () => {
    const { ks, fx, siteA, siteB, kppA, kppB, admin } = b.ids;
    const [here, far] = [name('Здесь'), name('Туда')];
    const numbers = async () => {
      b.as(admin, 'admin');
      const day = b.day(0);
      return {
        deliveries: (await get<{ total: number }>(`/api/v1/deliveries?siteId=${siteA},${siteB}`)).total,
        shipments: (await get<{ total: number }>(`/api/v1/shipments?siteId=${siteA}`)).total,
        counters: await get(`/api/v1/reports/operations-counters`),
        summary: (await get<{ kpi: unknown }>(`/api/v1/reports/stats-summary?siteIds=${siteA},${siteB}&from=${day}&to=${day}`)).kpi,
        inspectors: await get(`/api/v1/reports/inspector-stats?siteId=${siteA},${siteB}`),
      };
    };
    const body = (item: string, to: string) => ({
      from: b.side.con(ks),
      to: b.side.con(fx, to),
      items: [{ nameRaw: item, qty: '3' }],
    });
    const before = await numbers();
    const t = await b.pass(body(here, siteA));
    expect(await numbers()).toEqual(before);
    // Тот же путь между объектами — виден: проверка не пустая.
    const trip = await b.pass(body(far, siteB));
    const after = await numbers();
    expect([after.deliveries - before.deliveries, after.shipments - before.shipments]).toEqual([1, 1]);

    for (const report of ['movements', 'intake', 'shipment', 'stock']) {
      const text = JSON.stringify(await get(`/api/v1/reports/${report}?siteId=${siteA},${siteB}&q=${b.RUN}`));
      expect(text.includes(here), report).toBe(false);
    }
    expect(JSON.stringify(await get(`/api/v1/reports/movements?siteId=${siteA},${siteB}&q=${b.RUN}`))).toContain(far);

    const did = t.delivery!.id;
    const sid = t.shipment!.id;
    expect(await get(`/api/v1/deliveries/${did}`)).toMatchObject({ id: did });
    expect(await get(`/api/v1/shipments/${sid}`)).toMatchObject({ id: sid });
    expect(await b.qty(b.con(fx), here)).toBe('3');

    type Sync = { deliveries: { id: string }[]; shipments: { id: string }[]; transfers: { id: string }[] };
    const sync = async (id: string, site: string, since?: string) => {
      b.asMobile(id, site);
      return get<Sync>(`/api/v1/sync${since ? `?since=${encodeURIComponent(since)}` : ''}`);
    };
    const a = await sync(kppA, siteA);
    expect(a.transfers.map((x) => x.id)).toContain(trip.id);
    expect(a.transfers.map((x) => x.id)).not.toContain(t.id);
    expect(a.deliveries.map((x) => x.id)).not.toContain(did);
    expect(a.shipments.map((x) => x.id)).not.toContain(sid);
    expect(a.shipments.map((x) => x.id)).toContain(trip.shipment!.id);
    expect((await sync(kppB, siteB)).deliveries.map((x) => x.id)).toContain(trip.delivery!.id);

    // Дельта: изменился только переход на одном объекте — планшет ничего не получает.
    const later = new Date(Date.now() + 3_600_000);
    const beyond = new Date(later.getTime() + 60_000).toISOString();
    await b.sql`UPDATE transfers SET updated_at = ${beyond} WHERE id = ${t.id}`;
    await b.sql`UPDATE deliveries SET updated_at = ${beyond} WHERE id = ${did}`;
    await b.sql`UPDATE shipments SET updated_at = ${beyond} WHERE id = ${sid}`;
    const delta = await sync(kppA, siteA, later.toISOString());
    expect([delta.transfers, delta.deliveries, delta.shipments]).toEqual([[], [], []]);
    await b.sql`UPDATE transfers SET updated_at = ${beyond} WHERE id = ${trip.id}`;
    expect(await hasDeltaChanges(b.db, { since: later, siteId: siteA })).toBe(true);
    expect((await sync(kppA, siteA, later.toISOString())).transfers.map((x) => x.id)).toEqual([trip.id]);

    // Сверка планшета внутренних записей не предлагает.
    b.asMobile(kppA, siteA);
    const rec = await b.req('POST', '/api/v1/sync/reconcile', { deliveries: [], shipments: [], sourceDocuments: [] });
    expect(rec.statusCode, rec.body).toBe(200);
    expect(rec.body).not.toContain(did);
    expect(rec.body).not.toContain(sid);
    expect(rec.body).toContain(trip.shipment!.id);
  });

  it('фильтры: кто, склад, «через склад», материал и тип — по одной строке', async () => {
    const { ks, fx, mol1, mol2, siteA, siteB } = b.ids;
    const [cable, drill, casing] = [name('Кабель'), name('Дрель'), name('Гильза')];
    await b.upload(b.mol(mol1), [
      { name: cable, qty: '9', account: '10.01' },
      { name: drill, qty: '1', kind: 'asset', inv: `F-${b.RUN}`, account: '01.04' },
    ]);
    const mixed = await b.created({
      from: b.side.central(),
      to: b.side.con(fx),
      items: [
        { nameRaw: cable, qty: '1', holder: { molId: mol1 } },
        { nameRaw: drill, qty: '1', itemKind: 'asset', inventoryNumber: `F-${b.RUN}`, holder: { molId: mol1 } },
      ],
    });
    const via = await b.created({
      from: b.side.con(ks),
      to: b.side.con(fx, siteB),
      viaCentral: true,
      viaSiteId: siteA,
      viaMolId: mol2,
      centralCustody: 'su10',
      items: [{ nameRaw: casing, qty: '1' }],
    });
    manager();
    const q = (s: string) => encodeURIComponent(s);
    // Держатель строки склада, хотя отправитель — «Центральный склад».
    expect(await listIds(`holder=mol:${mol1}&item=${q(cable)}`)).toEqual([mixed.id]);
    expect(await listIds(`holder=contractor:${fx}&item=${b.RUN}`)).toEqual(expect.arrayContaining([mixed.id, via.id]));
    // «Через склад» — пометка: присланный МОЛ склада участником не становится.
    expect(await listIds(`holder=mol:${mol2}&item=${q(casing)}`)).toEqual([]);
    expect(await listIds(`viaCentral=true&siteId=${siteA}`)).toEqual([via.id]);
    expect(await listIds(`central=true&siteId=${siteA}&item=${q(cable)}`)).toEqual([mixed.id]);
    // Материал и тип — у одной и той же строки: кабель — материал, ОС — дрель.
    expect(await listIds(`item=${q(cable)}&type=construction_materials`)).toEqual([mixed.id]);
    expect(await listIds(`item=${q(drill)}&type=asset`)).toEqual([mixed.id]);
    expect(await listIds(`item=${q(cable)}&type=asset`)).toEqual([]);
    expect(await listIds(`item=${q(casing)}&type=none`)).toEqual([via.id]);
  });

  it('держателю отдельной строки видна только его строка: карточка, поиск, фильтр, вложения', async () => {
    const { ks, fx, mol1 } = b.ids;
    const [mine, foreign] = [name('Моя строка'), name('Чужая строка')];
    await b.upload(b.mol(mol1), [{ name: mine, qty: '5' }]);
    const t = await b.pass({
      from: b.side.central(),
      to: b.side.con(fx),
      items: [
        { nameRaw: mine, qty: '1', holder: { molId: mol1 } },
        { nameRaw: foreign, qty: '1', holder: { contractorId: ks }, fromStorage: false },
      ],
    });
    const [me, recipient] = [await b.user('member', { molId: mol1 }), await b.user('member', { contractorId: fx })];
    me();
    const card = await b.card(t.id);
    expect(card.items.map((i) => i.nameRaw)).toEqual([mine]);
    expect(card.movements.map((m) => m.from.holder?.id)).toEqual([mol1]);
    expect(JSON.stringify(card)).not.toContain(foreign);
    const q = (s: string) => encodeURIComponent(s);
    expect(await listIds(`item=${q(mine)}`)).toEqual([t.id]);
    expect(await listIds(`item=${q(foreign)}`)).toEqual([]);
    expect(await listIds(`q=${q(foreign)}`)).toEqual([]);
    const list = await get<{ items: { id: string }[] }>('/api/v1/transfers?bucket=all');
    expect(JSON.stringify(list.items.find((x) => x.id === t.id))).not.toContain(foreign);
    expect((await b.req('GET', `/api/v1/transfers/${t.id}/attachments/${randomUUID()}/file`)).statusCode).toBe(404);
    // Сторона заявки видит её целиком; посторонний — 404.
    recipient();
    expect((await b.card(t.id)).items).toHaveLength(2);
    (await b.user('member', { molId: b.ids.mol3 }))();
    expect((await b.req('GET', `/api/v1/transfers/${t.id}`)).statusCode).toBe(404);
  });

  it('«Пользователь»: отправитель — только он; подрядчик без остатка начинает заявку', async () => {
    const { ks, fx, third, mol1, mol2, siteA, siteB } = b.ids;
    const asKs = await b.user('member', { contractorId: ks });
    const line = () => [{ nameRaw: name('Своё'), qty: '1' }];
    const create = async (body: object, items: object[] = line()) => {
      const { res } = await b.create({ ...body, items } as never);
      return [res.statusCode, res.json().error, res] as const;
    };
    asKs();
    const opts = await get<{ fromSites: { id: string }[]; contractors: { id: string }[] }>(
      '/api/v1/warehouses/me/transfer-options',
    );
    expect(opts.fromSites.map((s) => s.id).sort()).toEqual([siteA, siteB].sort());
    expect(opts.contractors.map((c) => c.id)).toContain(fx);

    const ok = await create({ from: b.side.con(ks), to: b.side.con(fx) });
    expect(ok[0], ok[2].body).toBe(200);
    expect((ok[2].json() as unknown as Transfer).allowedActions).toMatchObject({ approve: false, correct: false });
    expect((await create({ from: b.side.con(ks), to: b.side.mol(mol2) }))[0]).toBe(200);
    expect((await create({ from: b.side.con(ks), to: b.side.central(), centralCustody: 'owner' }))[0]).toBe(200);
    expect((await create({ from: b.side.con(fx), to: b.side.con(ks) })).slice(0, 2)).toEqual([403, 'foreign_holder']);
    expect(
      (await create({ from: b.side.central(), to: b.side.con(fx) }, [{ ...line()[0]!, holder: { contractorId: ks }, fromStorage: false }])).slice(0, 2),
    ).toEqual([403, 'foreign_holder']);
    expect((await create({ from: b.side.con(ks), to: b.side.con(third) })).slice(0, 2)).toEqual([400, 'recipient_not_on_site']);

    // Предпросмотр: свой остаток виден, чужой — только изменение.
    const seen = await b.preview({ from: b.side.con(ks), to: b.side.con(fx), items: line() });
    expect(seen.res.statusCode, seen.res.body).toBe(200);
    expect(seen.body.changes.map((c) => [c.holder!.id, c.qty.before, c.qty.delta])).toEqual([
      [ks, '0', '-1'],
      [fx, null, '1'],
    ]);
    const foreign = await b.preview({ from: b.side.con(fx), to: b.side.con(ks), items: line() });
    expect(foreign.res.statusCode).toBe(403);

    // МОЛ без остатка на объекте заявку сам не заведёт.
    await b.upload(b.mol(mol1), [{ name: name('Остаток'), qty: '1' }]);
    (await b.user('member', { molId: mol1 }))();
    expect((await create({ from: b.side.mol(mol1, siteB), to: b.side.con(fx, siteB) })).slice(0, 2)).toEqual([
      400,
      'from_site_not_available',
    ]);
    (await b.user('member', { contractorId: ks }))();
    expect((await b.req('GET', '/api/v1/warehouses/sites')).statusCode).toBe(403);
  });

  it('«Склады → Объекты»: Центральный склад = материалы МОЛ + подрядчиков; наблюдатель — только свои', async () => {
    const { ks, fx, mol1, mol2, siteA, siteB } = b.ids;
    const [x, y, os] = [name('Склад МОЛ'), name('Склад КС'), name('Склад ОС')];
    await b.upload(b.mol(mol1), [
      { name: x, qty: '5' },
      { name: os, qty: '1', kind: 'asset', inv: `W-${b.RUN}` },
    ]);
    await b.upload(b.con(ks), [{ name: y, qty: '12' }]);
    await b.pass({
      from: b.side.con(ks),
      to: b.side.central(),
      centralCustody: 'owner',
      items: [{ nameRaw: y, qty: '5' }],
    });
    manager();
    const rows = await get<WarehouseSitesResponse>(`/api/v1/warehouses/sites?q=SA${b.RUN}`);
    expect(rows.items.map((s) => s.id)).toEqual([siteA]);
    const row = rows.items[0]!;
    const card = await get<WarehouseSiteResponse>(`/api/v1/warehouses/sites/${siteA}`);
    const own = card.contractors.find((c) => c.id === ks)!;
    expect(own).toMatchObject({ siteKind: 'realization' });
    expect(own.stored).toBeGreaterThanOrEqual(1);
    expect(card.contractors.map((c) => c.id)).toEqual(expect.arrayContaining([ks, fx]));
    const total = (list: { positions: number }[]) => list.reduce((s, h) => s + h.positions, 0);
    expect(row.mols.positions).toBe(total(card.mols));
    expect(row.contractors.positions).toBe(total(card.contractors));
    expect(row.total.positions).toBe(row.mols.positions + row.contractors.positions);
    expect(row.total.assets).toBeGreaterThanOrEqual(1);
    // Позиции склада объекта — те же, что в списке «Все позиции» этого объекта.
    const items = await get<{ total: number }>(`/api/v1/warehouses/items?siteId=${siteA}&limit=1`);
    expect(items.total).toBe(row.total.positions);
    expect(card.otherMols.map((m) => m.id)).not.toContain(mol1);
    expect([...card.otherMols, ...card.mols].map((m) => m.id)).toContain(mol2);

    b.as(b.ids.admin, 'observer', { siteIds: [siteB] } as Partial<AuthUser>);
    expect((await get<WarehouseSitesResponse>('/api/v1/warehouses/sites')).items.map((s) => s.id)).toEqual([siteB]);
    expect((await b.req('GET', `/api/v1/warehouses/sites/${siteA}`)).statusCode).toBe(404);
  });

  it('окно выката: заявка старого вида (без сторон) читается, правится, согласуется и проводится', async () => {
    const { mol1, mol2, ks, siteA, siteB } = b.ids;
    const [m, c] = [name('Старая МОЛ'), name('Старая подрядчика')];
    await b.upload(b.mol(mol1), [{ name: m, qty: '9' }]);
    // Так создаёт прежний веб и прежний API: ownerKind / fromMolId / contractorCustomerId.
    const legacy = async (item: string, contractor: boolean) => {
      manager();
      const id = randomUUID();
      const { res } = await b.create(
        {
          ownerKind: contractor ? 'contractor' : 'mol',
          fromSiteId: siteA,
          toSiteId: siteB,
          ...(contractor ? { contractorCustomerId: ks } : { fromMolId: mol1, toMolId: mol2 }),
          items: [{ nameRaw: item, qty: '4' }],
        },
        id,
      );
      expect(res.statusCode, res.body).toBe(200);
      // Прежний API видов сторон не пишет.
      await b.sql`UPDATE transfers SET from_kind = NULL, to_kind = NULL, from_contractor_id = NULL, to_contractor_id = NULL WHERE id = ${id}`;
      return id;
    };
    for (const [item, contractor, from, to] of [
      [m, false, b.mol(mol1), b.mol(mol2)],
      [c, true, b.con(ks), b.con(ks)],
    ] as const) {
      const id = await legacy(item, contractor);
      const card = await b.card(id);
      expect(card.from).toMatchObject({ kind: contractor ? 'contractor' : 'mol' });
      expect(card.sameSite).toBe(false);
      expect(await listIds(`holder=${from}&item=${encodeURIComponent(item)}`)).toEqual([id]);
      expect((await b.approve(id)).statusCode).toBe(200);
      const done = await b.receive(id);
      expect(done.statusCode, done.body).toBe(200);
      expect(await b.qty(to, item, siteB)).toBe('4');
      expect(await b.qty(from, item)).toBe(contractor ? '-4' : '5');
    }
  });
});
