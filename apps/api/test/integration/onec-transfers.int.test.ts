/**
 * Перемещения для 1С на настоящем PostgreSQL: маршруты портала и планшета → очередь 1С →
 * тело → подтверждение (план temp/transfers-1c/plan-2026-12-28.md).
 *
 *   - полный путь: до «Принято» в очереди пусто на каждом шаге; на одном объекте — то же;
 *   - стороны: документы 1С в сумме равны изменению остатков в «Складах»;
 *   - количества: недостача, нули, дробное, ОС, мимо заявки, строка, разбитая на две;
 *   - дыры, найденные проверкой плана: поздняя приёмка без связи, «Материалы подрядчика»,
 *     пробные объекты, дата по Москве, исходные названия 1С после второй передачи, самому
 *     себе, без согласования и после отмены;
 *   - идемпотентность: повторы, гонки, обрывы, правка и отмена между чтением и подтверждением;
 *   - имитация 1С с обрывами и одновременными правками портала: в конце документы равны
 *     «Складам», второй документ на одно движение не создаётся;
 *   - перед загрузкой остатков из 1С: что она ещё не провела;
 *   - границы: права ключа, начальный номер, очередь приёмок.
 *
 * Запуск: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5444/<база>
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Transfer } from '@matcheck/contracts';
import { unsettledTransfers } from '../../src/domain/onec/transfers/queue.js';
import type * as Events from '../../src/routes/events.js';
import { sidesBench, type Line, type SidesBench } from '../helpers/transfer-sides.js';
import { Crash, onecBench, OnecClient, type OnecBench } from '../helpers/onec-transfer-client.js';

vi.mock('../../src/routes/events.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Events>()),
  publishEvent: vi.fn(),
}));

const URL = process.env.TEST_DATABASE_URL;
const suite = URL ? describe : describe.skip;
const DAY = 86_400_000;

suite('перемещения для 1С (реальный PostgreSQL)', { timeout: 240_000 }, () => {
  let b: SidesBench;
  let o: OnecBench;
  let n = 0;
  const name = (s: string) => b.P(`${s} ${++n}`);
  /** Позиции в остатках МОЛ 1 и КС: загрузка у держателя действует одна — заводим заранее. */
  const COUNT = 80;
  const molItem = (i: number) => b.P(`Кабель МОЛ ${i}`);
  const ksItem = (i: number) => b.P(`Кабель КС ${i}`);
  let nextMol = 0;
  let nextKs = 0;
  const fromMol = () => molItem(nextMol++);
  const fromKs = () => ksItem(nextKs++);

  beforeAll(async () => {
    b = await sidesBench(URL!);
    o = await onecBench(b);
    const list = Array.from({ length: COUNT }, (_, i) => i);
    await b.upload(b.mol(b.ids.mol1), [
      ...list.map((i) => ({ name: molItem(i), qty: '100', onecName: `${molItem(i)} (шт)` })),
      { name: b.P('Перфоратор'), qty: '1', kind: 'asset' as const, inv: `INV-${b.RUN}`, onecName: `${b.P('Перфоратор')} (INV-${b.RUN})` },
    ]);
    await b.upload(b.con(b.ids.ks), list.map((i) => ({ name: ksItem(i), qty: '100' })));
  });
  afterAll(async () => {
    await o?.close();
    await b?.close();
  });
  beforeEach(async () => {
    await o.reset();
  });

  const ok = (r: { statusCode: number; body: string }) => expect(r.statusCode, r.body).toBe(200);
  const manager = () => b.as(b.ids.mgrA);
  const admin = () => b.as(b.ids.admin, 'admin');
  const site = (id: string) => (id === b.ids.siteA ? `SA${b.RUN}` : `SB${b.RUN}`);
  /** Рейс А → Б, МОЛ 1 → МОЛ 2. */
  const trip = (items: Line[]) => ({
    from: b.side.mol(b.ids.mol1),
    to: b.side.mol(b.ids.mol2, b.ids.siteB),
    items,
  });
  /** На объекте А, МОЛ 1 → МОЛ 2. */
  const here = (items: Line[]) => ({ from: b.side.mol(b.ids.mol1), to: b.side.mol(b.ids.mol2), items });

  type OpLine = { nameRaw: string; qty: string | null; transferItemId?: string; unit?: string };
  const opItems = (lines: OpLine[]) =>
    lines.map((l, i) => ({
      id: randomUUID(),
      nameRaw: l.nameRaw,
      unit: l.unit ?? 'шт',
      lineNo: i + 1,
      ...(l.qty === null ? {} : { qtyActual: l.qty }),
      ...(l.transferItemId ? { transferItemId: l.transferItemId } : {}),
    }));
  const linesOf = (t: Transfer, qty?: (string | null)[]): OpLine[] =>
    t.items.map((i, k) => ({ nameRaw: i.nameRaw, transferItemId: i.id, qty: qty ? qty[k]! : i.qty }));
  /** Планшет отправителя: машина уехала. */
  const tabletShip = async (t: Transfer, qty?: string[], id = randomUUID()) => {
    const at = new Date().toISOString();
    b.asMobile(b.ids.kppA, b.ids.siteA);
    ok(
      await b.req('POST', '/api/v1/shipments', {
        id,
        statusCode: 'confirmed_mol',
        kind: 'transfer',
        siteId: b.ids.siteA,
        destSiteId: b.ids.siteB,
        vehiclePlate: 'В777ОР77',
        shippedAt: at,
        confirmedByMolAt: at,
        transferId: t.id,
        baseVersion: 0,
        items: opItems(linesOf(t, qty)),
      }),
    );
    return id;
  };
  /** Планшет получателя: принято; at — когда приняли по часам планшета. */
  const tabletReceive = async (t: Transfer, lines = linesOf(t), at = new Date(), id = randomUUID()) => {
    b.asMobile(b.ids.kppB, b.ids.siteB);
    const res = await b.req('POST', '/api/v1/deliveries', {
      id,
      statusCode: 'confirmed_mol',
      siteId: b.ids.siteB,
      vehiclePlate: 'В777ОР77',
      arrivedAt: at.toISOString(),
      confirmedByMolAt: at.toISOString(),
      transferId: t.id,
      baseVersion: 0,
      items: opItems(lines),
    });
    ok(res);
    return id;
  };
  /** Правка подтверждённой приёмки на портале. */
  const editReceipt = async (deliveryId: string, qty: string[]) => {
    const [d] = await b.sql`SELECT version, site_id FROM deliveries WHERE id = ${deliveryId}`;
    const lines = await b.sql`SELECT id, name_raw, unit FROM delivery_items WHERE delivery_id = ${deliveryId} ORDER BY line_no`;
    admin();
    return b.req('POST', '/api/v1/deliveries', {
      id: deliveryId,
      statusCode: 'confirmed_mol',
      siteId: d!.site_id,
      baseVersion: d!.version,
      items: lines.map((l, i) => ({ id: l.id, nameRaw: l.name_raw, unit: l.unit, qtyActual: qty[i]!, lineNo: i + 1 })),
    });
  };
  const mark = async (deliveryId: string, on = true) => {
    admin();
    ok(await b.req('POST', `/api/v1/deliveries/${deliveryId}/${on ? 'mark' : 'unmark'}-deletion`, {}));
  };
  const approved = async (body: Parameters<SidesBench['created']>[0]) => {
    const t = await b.created(body);
    ok(await b.approve(t.id));
    return t;
  };

  // ─────────────────────────── Полный путь ───────────────────────────

  describe('полный путь', () => {
    it('заявка → согласование → планшет отправителя → планшет получателя → 1С', async () => {
      const item = fromMol();
      const t = await b.created(trip([{ nameRaw: item, qty: '40' }]));
      expect(await o.queue()).toEqual([]);
      expect(await o.state(t.id)).toBe('not_received');
      ok(await b.approve(t.id));
      expect(await o.queue()).toEqual([]);
      const shipmentId = await tabletShip(t, ['40']);
      expect(await o.queue()).toEqual([]);

      // 1 этап у получателя: машина приехала, ещё не принято.
      const deliveryId = randomUUID();
      b.asMobile(b.ids.kppB, b.ids.siteB);
      const rows = opItems([{ nameRaw: item, qty: null, transferItemId: t.items[0]!.id }]);
      ok(
        await b.req('POST', '/api/v1/deliveries', {
          id: deliveryId,
          statusCode: 'filled',
          siteId: b.ids.siteB,
          transferId: t.id,
          items: rows.map((r) => ({ ...r, qtyPlanned: '40' })),
        }),
      );
      expect((await b.card(t.id)).state).toBe('arrived');
      expect(await o.queue()).toEqual([]);
      expect(await o.state(t.id)).toBe('not_received');
      expect(await o.row(t.id)).toBeNull();

      b.asMobile(b.ids.kppB, b.ids.siteB);
      ok(
        await b.req('POST', '/api/v1/deliveries', {
          id: deliveryId,
          statusCode: 'confirmed_mol',
          siteId: b.ids.siteB,
          baseVersion: 1,
          items: rows.map((r) => ({ ...r, qtyActual: '38' })),
        }),
      );
      const [q] = await o.queue();
      expect(q).toMatchObject({ id: t.id, displayId: t.displayId, reason: 'new', exportedHash: null, lastError: null });

      const got = await o.read(t.id);
      manager();
      const card = await b.card(t.id);
      const [sh] = await b.sql`SELECT display_id FROM shipments WHERE id = ${shipmentId}`;
      expect(got).toMatchObject({
        id: t.id,
        displayId: t.displayId,
        documentDate: b.day(0),
        sameSite: false,
        viaCentral: false,
        approved: true,
        discrepancy: true,
        vehiclePlate: 'В777ОР77',
        shipmentDisplayId: Number(sh!.display_id),
        deliveryDisplayId: card.delivery!.displayId,
        skippedLines: [],
        hashVersion: 1,
        export: { state: 'not_exported', exportedAt: null },
      });
      expect(got.shippedAt).not.toBeNull();
      expect(got.movements).toEqual([
        {
          key: `1:mol:${b.ids.mol1}`,
          from: {
            site: { code: site(b.ids.siteA), name: 'Стороны А', fotSiteId: null },
            holder: { kind: 'mol', id: b.ids.mol1, name: b.P('Ващук'), inn: null },
          },
          to: {
            site: { code: site(b.ids.siteB), name: 'Стороны Б', fotSiteId: null },
            holder: { kind: 'mol', id: b.ids.mol2, name: b.P('Кенгашев'), inn: null },
          },
          lines: [
            {
              id: t.items[0]!.id,
              lineNo: 1,
              itemKind: 'material',
              name: item,
              onecNames: [`${item} (шт)`],
              unit: 'шт',
              okei: '796',
              qty: '38',
              qtyRequested: '40',
              qtyShipped: '40',
              inventoryNumber: null,
              serialNumber: null,
              purpose: null,
            },
          ],
        },
      ]);

      expect(await o.ackVersion(got)).toBe('ok');
      expect(await o.queue()).toEqual([]);
      expect((await o.read(t.id)).export).toMatchObject({ state: 'exported', exportedHash: got.contentHash });
      // По номеру — то же самое.
      const byNumber = await o.get(`${o.BASE}/by-number/${t.displayId}`);
      expect(byNumber.json()).toMatchObject({ id: t.id, contentHash: got.contentHash });
      const byId = await o.get(`${o.BASE}/${t.id}`);
      expect(byId.json()).toMatchObject({ id: t.id, contentHash: got.contentHash });
    });

    it('на одном объекте: получатель подтвердил на портале — сразу в очереди', async () => {
      const item = fromMol();
      const t = await b.created(here([{ nameRaw: item, qty: '5' }]));
      expect(await o.queue()).toEqual([]);
      (await b.user('member', { molId: b.ids.mol2 }))();
      ok(
        await b.req('POST', `/api/v1/transfers/${t.id}/confirm`, {
          deliveryId: randomUUID(),
          version: t.version,
          items: [{ transferItemId: t.items[0]!.id, qty: '5' }],
        }),
      );
      expect(await o.reason(t.id)).toBe('new');
      const got = await o.load(t.id);
      expect(got).toMatchObject({ sameSite: true, approved: true, discrepancy: false });
      expect(got.movements).toHaveLength(1);
      expect(await o.queue()).toEqual([]);
    });

    it('приёмка дошла раньше отгрузки: данные отгрузки приходят в тело, но заново не рассылают', async () => {
      const item = fromMol();
      const t = await approved(trip([{ nameRaw: item, qty: '40' }]));
      await tabletReceive(t, linesOf(t, ['35']));
      const early = await o.load(t.id);
      expect(early.movements[0]!.lines[0]).toMatchObject({ qty: '35', qtyShipped: '35' });
      await tabletShip(t, ['40']);
      expect(await o.queue()).toEqual([]);
      const late = await o.read(t.id);
      expect(late.contentHash).toBe(early.contentHash);
      expect(late.movements[0]!.lines[0]).toMatchObject({ qty: '35', qtyShipped: '40' });
    });
  });

  // ─────────────────────────── Стороны ───────────────────────────

  it('стороны: документы 1С равны изменению остатков в «Складах» во всех сочетаниях', async () => {
    const { mol1, mol2, ks, fx, siteA, siteB } = b.ids;
    type End = 'mol' | 'contractor' | 'central';
    const cases: { from: End; holder?: 'mol' | 'contractor'; to: End; custody?: 'owner' | 'su10' }[] = [
      { from: 'mol', to: 'mol' },
      { from: 'mol', to: 'contractor' },
      { from: 'contractor', to: 'mol' },
      { from: 'contractor', to: 'contractor' },
      { from: 'central', holder: 'mol', to: 'mol' },
      { from: 'central', holder: 'mol', to: 'contractor' },
      { from: 'central', holder: 'contractor', to: 'mol' },
      { from: 'central', holder: 'contractor', to: 'contractor' },
      { from: 'mol', to: 'central' },
      { from: 'contractor', to: 'central', custody: 'su10' },
      { from: 'contractor', to: 'central', custody: 'owner' },
    ];
    const client = new OnecClient(o);
    const done: { t: Transfer; sender: string; recipient: string; to: string; item: string; label: string }[] = [];
    for (const to of [siteA, siteB]) {
      for (const c of cases) {
        const isMol = (c.holder ?? c.from) === 'mol';
        const item = isMol ? fromMol() : fromKs();
        const sender = isMol ? b.mol(mol1) : b.con(ks);
        const recipient = c.custody === 'owner' ? b.con(ks) : c.to === 'contractor' ? b.con(fx) : b.mol(mol2);
        const t = await b.pass({
          from: c.from === 'central' ? b.side.central() : isMol ? b.side.mol(mol1) : b.side.con(ks),
          to:
            c.to === 'central'
              ? b.side.central(to, c.custody === 'owner' ? undefined : mol2)
              : c.to === 'mol'
                ? b.side.mol(mol2, to)
                : b.side.con(fx, to),
          ...(c.custody ? { centralCustody: c.custody } : {}),
          items: [
            {
              nameRaw: item,
              qty: '4',
              ...(c.from === 'central'
                ? { holder: isMol ? { molId: mol1 } : { contractorId: ks }, fromStorage: false }
                : {}),
            },
          ],
        });
        done.push({ t, sender, recipient, to, item, label: `${c.from}/${c.holder ?? '-'} → ${c.to}/${c.custody ?? '-'} ${to === siteA ? 'на месте' : 'рейс'}` });
      }
    }
    await client.cycle(7);
    expect(await o.queue()).toEqual([]);
    for (const d of done) {
      const keepsHolder = d.sender === d.recipient && d.to === siteA;
      const docs = [...client.docs.values()].filter((x) => x.transferId === d.t.id);
      expect(docs, d.label).toHaveLength(keepsHolder ? 0 : 1);
      const stock = Number(await b.qty(d.sender, d.item));
      expect(100 + client.balance(d.sender, site(siteA), d.item), d.label).toBe(stock);
      if (keepsHolder) {
        // Сдал на хранение на том же объекте: держатель и объект прежние — 1С нечего проводить.
        expect(await o.state(d.t.id), d.label).toBe('nothing_to_post');
      } else {
        expect(stock, d.label).toBe(96);
        expect(client.balance(d.recipient, site(d.to), d.item), d.label).toBe(
          Number(await b.qty(d.recipient, d.item, d.to)),
        );
      }
    }
    const contractor = done.find((d) => d.recipient === b.con(fx))!;
    expect((await o.read(contractor.t.id)).movements[0]!.to.holder).toEqual({
      kind: 'contractor',
      id: fx,
      name: b.P('ООО ФОРТЭКС'),
      inn: `9${b.RUN}02`,
    });
  });

  it('через склад: пометка — одно движение; прежняя заявка с МОЛ склада — два, по порядку', async () => {
    const { ks, fx, mol2, siteA } = b.ids;
    const item = fromKs();
    const t = await b.pass({
      from: b.side.con(ks),
      to: b.side.con(fx),
      viaCentral: true,
      viaSiteId: siteA,
      items: [{ nameRaw: item, qty: '12' }],
    });
    const one = await o.load(t.id);
    expect(one).toMatchObject({ viaCentral: true });
    expect(one.movements.map((m) => m.key)).toEqual([`1:contractor:${ks}`]);
    await b.sql`UPDATE transfers SET via_mol_id = ${mol2}, central_custody = 'su10' WHERE id = ${t.id}`;
    expect(await o.reason(t.id)).toBe('changed');
    const two = await o.load(t.id);
    expect(two.movements.map((m) => [m.key, m.from.holder.id, m.to.holder.id])).toEqual([
      [`1:contractor:${ks}`, ks, mol2],
      [`2:mol:${mol2}`, mol2, fx],
    ]);
    expect(two.movements.map((m) => m.lines.map((l) => l.qty))).toEqual([['12'], ['12']]);
  });

  it('со склада выдали от двух держателей — два документа в одном перемещении', async () => {
    const { mol1, ks, mol2, siteB } = b.ids;
    const [a, c] = [fromMol(), fromKs()];
    const t = await b.pass({
      from: b.side.central(),
      to: b.side.mol(mol2, siteB),
      items: [
        { nameRaw: a, qty: '3', holder: { molId: mol1 }, fromStorage: false },
        { nameRaw: c, qty: '4', holder: { contractorId: ks }, fromStorage: false },
      ],
    });
    const client = new OnecClient(o);
    await client.cycle();
    expect([...client.docs.keys()].sort()).toEqual([`${t.id}/1:contractor:${ks}`, `${t.id}/1:mol:${mol1}`]);
    expect(client.balance(b.mol(mol2), site(siteB), a)).toBe(3);
    expect(client.balance(b.mol(mol2), site(siteB), c)).toBe(4);
  });

  // ─────────────────────────── Количества ───────────────────────────

  describe('количества', () => {
    it('недостача, ноль в одной строке, дробное, ОС, мимо заявки, строка из двух', async () => {
      const [short, zero, frac, split] = [fromMol(), fromMol(), fromMol(), fromMol()];
      const extra = name('Лишнее');
      const t = await approved(
        trip([
          { nameRaw: short, qty: '10' },
          { nameRaw: zero, qty: '5' },
          { nameRaw: frac, qty: '2.3456' },
          { nameRaw: split, qty: '20' },
          { nameRaw: b.P('Перфоратор'), qty: '1', itemKind: 'asset', inventoryNumber: `INV-${b.RUN}` },
        ]),
      );
      const id = (i: number) => t.items[i]!.id;
      await tabletReceive(t, [
        { nameRaw: short, qty: '9', transferItemId: id(0) },
        { nameRaw: zero, qty: '0', transferItemId: id(1) },
        { nameRaw: frac, qty: '2.3456', transferItemId: id(2) },
        { nameRaw: split, qty: '12.1', transferItemId: id(3) },
        { nameRaw: split, qty: '7.9', transferItemId: id(3) },
        { nameRaw: b.P('Перфоратор'), qty: '1', transferItemId: id(4) },
        { nameRaw: extra, qty: '2' },
      ]);
      const got = await o.read(t.id);
      expect(got.discrepancy).toBe(true);
      expect(got.movements).toHaveLength(1);
      expect(got.movements[0]!.lines.map((l) => [l.name, l.qty, l.qtyRequested, l.itemKind, l.inventoryNumber])).toEqual([
        [short, '9', '10', 'material', null],
        [frac, '2.3456', '2.3456', 'material', null],
        // К строке заявки портал привязывает одну строку приёмки, вторая — «лишняя».
        [split, '12.1', '20', 'material', null],
        [b.P('Перфоратор'), '1', '1', 'asset', `INV-${b.RUN}`],
      ]);
      expect(got.movements[0]!.lines[3]!.onecNames).toEqual([`${b.P('Перфоратор')} (INV-${b.RUN})`]);
      expect(got.skippedLines).toEqual([
        { name: split, unit: 'шт', qty: '7.9', reason: 'not_in_request' },
        { name: extra, unit: 'шт', qty: '2', reason: 'not_in_request' },
      ]);
      // Лишнее не проводят и «Склады».
      expect(await b.position(b.mol(b.ids.mol2), extra, b.ids.siteB)).toBeNull();
      const client = new OnecClient(o);
      await client.cycle();
      for (const item of [short, zero, frac, split]) {
        expect(100 + client.balance(b.mol(b.ids.mol1), site(b.ids.siteA), item)).toBe(
          Number(await b.qty(b.mol(b.ids.mol1), item)),
        );
      }
    });

    it('принят весь ноль — 1С нечего проводить; исправили на число — уходит', async () => {
      const item = fromMol();
      const t = await approved(trip([{ nameRaw: item, qty: '10' }]));
      const deliveryId = await tabletReceive(t, linesOf(t, ['0']));
      expect(await o.queue()).toEqual([]);
      expect(await o.state(t.id)).toBe('nothing_to_post');
      ok(await editReceipt(deliveryId, ['6']));
      expect(await o.reason(t.id)).toBe('new');
      expect((await o.read(t.id)).movements[0]!.lines[0]!.qty).toBe('6');
    });

    it('после передачи всё исправили на ноль — deleted, вернули — restored', async () => {
      const item = fromMol();
      const t = await approved(trip([{ nameRaw: item, qty: '10' }]));
      const deliveryId = await tabletReceive(t);
      await o.load(t.id);
      ok(await editReceipt(deliveryId, ['0']));
      expect(await o.reason(t.id)).toBe('deleted');
      expect(await o.ack({ id: t.id, deleted: true })).toBe('ok');
      expect(await o.queue()).toEqual([]);
      ok(await editReceipt(deliveryId, ['10']));
      expect(await o.reason(t.id)).toBe('restored');
    });

    it('строка без количества не проводится и названа в skippedLines', async () => {
      const [a, c] = [fromMol(), fromMol()];
      const t = await approved(trip([{ nameRaw: a, qty: '3' }, { nameRaw: c, qty: '4' }]));
      const deliveryId = await tabletReceive(t);
      await b.sql`UPDATE delivery_items SET qty_actual = NULL WHERE delivery_id = ${deliveryId} AND name_raw = ${c}`;
      const got = await o.read(t.id);
      expect(got.movements[0]!.lines.map((l) => l.name)).toEqual([a]);
      expect(got.skippedLines).toEqual([{ name: c, unit: 'шт', qty: null, reason: 'no_qty' }]);
    });
  });

  // ─────────────────────────── Найденные дыры ───────────────────────────

  describe('дыры, найденные проверкой плана', () => {
    it('принято без связи двое суток назад — в очереди, дата документа — тот день', async () => {
      const t = await approved(trip([{ nameRaw: fromMol(), qty: '1' }]));
      const newer = await approved(trip([{ nameRaw: fromMol(), qty: '1' }]));
      await tabletReceive(newer);
      await o.load(newer.id);
      await tabletReceive(t, linesOf(t), new Date(Date.now() - 2 * DAY));
      expect(await o.reason(t.id)).toBe('new');
      const moment = new Date(Date.now() - 2 * DAY).toLocaleDateString('en-CA', { timeZone: 'Europe/Moscow' });
      expect((await o.load(t.id)).documentDate).toBe(moment);
      expect(await o.queue()).toEqual([]);
    });

    it('принято в 01:30 по Москве 1-го числа — документ 1-го числа, а не вчера', async () => {
      const t = await approved(trip([{ nameRaw: fromMol(), qty: '1' }]));
      const deliveryId = await tabletReceive(t);
      await b.sql`UPDATE deliveries SET confirmed_by_mol_at = '2027-01-01T01:30:00+03:00' WHERE id = ${deliveryId}`;
      const got = await o.read(t.id);
      expect(got.receivedAt).toBe('2026-12-31T22:30:00.000000Z');
      expect(got.documentDate).toBe('2027-01-01');
    });

    it('«Материалы подрядчика» не уходят; смешанное — без них', async () => {
      const [mp, own] = [name('МП'), fromMol()];
      const only = await approved(trip([{ nameRaw: mp, qty: '3', purpose: 'contractor_materials' }]));
      await tabletReceive(only);
      expect(await o.queue()).toEqual([]);
      expect(await o.state(only.id)).toBe('nothing_to_post');

      const mixed = await approved(
        trip([{ nameRaw: name('МП'), qty: '3', purpose: 'contractor_materials' }, { nameRaw: own, qty: '4' }]),
      );
      await tabletReceive(mixed);
      const got = await o.read(mixed.id);
      expect(got.movements.flatMap((m) => m.lines.map((l) => l.name))).toEqual([own]);
      expect(got.skippedLines).toMatchObject([{ qty: '3', reason: 'contractor_materials' }]);
      // Правка исключённой строки 1С не касается.
      await o.load(mixed.id);
      await b.sql`UPDATE delivery_items SET qty_actual = 2 WHERE name_raw = ${mixed.items[0]!.nameRaw}`;
      expect(await o.queue()).toEqual([]);
    });

    it('пробный объект и номер меньше начального не выдаются, но по номеру читаются', async () => {
      const t = await b.pass(here([{ nameRaw: fromMol(), qty: '1' }]));
      o.settings.skip = ` ${site(b.ids.siteA).toUpperCase()} , test`;
      expect(await o.queue()).toEqual([]);
      const res = await o.get(`${o.BASE}/by-number/${t.displayId}`);
      expect(res.json()).toMatchObject({ id: t.id, movements: [{ lines: [{ qty: '1' }] }] });
      o.settings.skip = '';
      expect(await o.reason(t.id)).toBe('new');
      o.settings.from = String(t.displayId + 1);
      expect(await o.queue()).toEqual([]);
      o.settings.from = String(t.displayId);
      expect(await o.reason(t.id)).toBe('new');
      // Подтверждённое ведётся до конца, что бы ни стало с настройками.
      await o.load(t.id);
      o.settings.from = String(t.displayId + 100);
      o.settings.skip = site(b.ids.siteA);
      ok(await b.correct(t.id, ['0.5']));
      expect(await o.reason(t.id)).toBe('changed');
    });

    it('второе перемещение того же материала — уже от нового держателя — сохраняет название 1С', async () => {
      const { mol1, mol2, mol3, fx, siteB } = b.ids;
      const item = fromMol();
      await b.pass({ from: b.side.mol(mol1), to: b.side.mol(mol2, siteB), items: [{ nameRaw: item, qty: '10' }] });
      const next = await b.pass({
        from: b.side.mol(mol2, siteB),
        to: b.side.mol(mol3, siteB),
        items: [{ nameRaw: item.toUpperCase(), qty: '4' }],
      });
      expect((await o.read(next.id)).movements[0]!.lines[0]!.onecNames).toEqual([`${item} (шт)`]);
      const third = await b.pass({
        from: b.side.mol(mol3, siteB),
        to: b.side.con(fx, siteB),
        items: [{ nameRaw: name('Нет в 1С'), qty: '1' }],
      });
      expect((await o.read(third.id)).movements[0]!.lines[0]!.onecNames).toEqual([]);
    });

    it('позиция собрана из двух строк 1С: отдаются оба названия, сначала отправителя', async () => {
      const { mol3, ks } = b.ids;
      const item = name('Анкер');
      const old = await b.upload(b.con(ks), [{ name: item, qty: '1', onecName: `${item} чужое` }], { at: new Date(Date.now() - 6 * DAY) });
      const up = await b.upload(b.mol(mol3), [
        { name: item, qty: '7', onecName: `${item} (шт)` },
        { name: item, qty: '3', onecName: `${item} (шт) (см)` },
      ]);
      const cancelled = await b.upload(b.mol(mol3), [{ name: item, qty: '1', onecName: `${item} отменено` }]);
      await b.sql`UPDATE warehouse_uploads SET cancelled_at = now() WHERE id = ${cancelled}`;
      const t = await b.pass({ from: b.side.mol(mol3), to: b.side.mol(b.ids.mol2), items: [{ nameRaw: item, qty: '9' }] });
      expect((await o.read(t.id)).movements[0]!.lines[0]!.onecNames).toEqual([
        `${item} (шт)`,
        `${item} (шт) (см)`,
        `${item} чужое`,
      ]);
      for (const id of [old, up, cancelled]) await b.dropUpload(id);
    });

    it('самому себе на другой объект — уходит', async () => {
      const { mol1, siteB } = b.ids;
      const item = fromMol();
      (await b.user('member', { molId: mol1 }))();
      const { id, res } = await b.create({
        from: b.side.mol(mol1),
        to: b.side.mol(mol1, siteB),
        items: [{ nameRaw: item, qty: '6' }],
      });
      ok(res);
      const t = res.json() as unknown as Transfer;
      expect(t.state).toBe('approved');
      await tabletReceive(t);
      const got = await o.load(id);
      expect(got.movements[0]).toMatchObject({
        key: `1:mol:${mol1}`,
        from: { site: { code: site(b.ids.siteA) }, holder: { id: mol1 } },
        to: { site: { code: site(siteB) }, holder: { id: mol1 } },
      });
    });

    it('принято без согласования и после отмены — уходит с пометкой', async () => {
      const noApproval = await b.created(trip([{ nameRaw: fromMol(), qty: '2' }]));
      await tabletReceive(noApproval);
      expect(await o.load(noApproval.id)).toMatchObject({ approved: false });

      const cancelled = await approved(trip([{ nameRaw: fromMol(), qty: '2' }]));
      manager();
      ok(await b.req('POST', `/api/v1/transfers/${cancelled.id}/cancel`, { reason: 'передумали' }));
      await tabletReceive(cancelled);
      expect(await o.reason(cancelled.id)).toBe('new');
      expect(await o.load(cancelled.id)).toMatchObject({ approved: false });
      // Задним числом согласовать нельзя — пометка не меняется.
      expect((await b.approve(noApproval.id)).statusCode).toBe(409);
      expect(await o.queue()).toEqual([]);
    });

    it('повторное оформление не меняет ничего; «Сделать основной» — changed', async () => {
      const t = await approved(trip([{ nameRaw: fromMol(), qty: '10' }]));
      await tabletReceive(t, linesOf(t, ['10']));
      await o.load(t.id);
      const dup = await tabletReceive(t, linesOf(t, ['8']));
      expect(await o.queue()).toEqual([]);
      manager();
      ok(await b.req('POST', `/api/v1/transfers/${t.id}/make-primary`, { side: 'delivery', operationId: dup }));
      expect(await o.reason(t.id)).toBe('changed');
      expect((await o.load(t.id)).movements[0]!.lines[0]!.qty).toBe('8');
    });
  });

  // ─────────────────────────── Идемпотентность ───────────────────────────

  describe('идемпотентность и гонки', () => {
    const passed = async (qty = '10') => {
      const item = fromMol();
      const t = await b.pass(here([{ nameRaw: item, qty }]));
      return { t, item };
    };

    it('повтор очереди, чтения и подтверждения ничего не меняет', async () => {
      const { t } = await passed();
      const first = await o.queue();
      expect(await o.queue()).toEqual(first);
      const a = await o.read(t.id);
      const again = await o.read(t.id);
      expect(again).toEqual(a);
      // Обрыв до подтверждения: перемещение остаётся new с тем же отпечатком.
      expect(await o.queue()).toEqual(first);
      expect(await o.ackVersion(a)).toBe('ok');
      const row = await o.row(t.id);
      expect(row).toMatchObject({ content_hash: a.contentHash, served_hash: null, queue_reason: null, ack_count: 1 });
      expect(await o.ackVersion(a)).toBe('ok');
      expect(await o.row(t.id)).toEqual({ ...row, ack_count: 2 });
      expect(await o.queue()).toEqual([]);
    });

    it('повтор приёмки с планшета и «Подтвердить» второй раз — одно перемещение в очереди', async () => {
      const t = await approved(trip([{ nameRaw: fromMol(), qty: '3' }]));
      const id = randomUUID();
      const at = new Date();
      await tabletReceive(t, linesOf(t), at, id);
      const a = await o.load(t.id);
      await tabletReceive(t, linesOf(t), at, id);
      expect(await o.queue()).toEqual([]);
      expect((await o.read(t.id)).contentHash).toBe(a.contentHash);
    });

    it('два одновременных подтверждения и два одновременных прохода', async () => {
      const { t } = await passed();
      const a = await o.read(t.id);
      const acks = await Promise.all(Array.from({ length: 6 }, () => o.ackVersion(a)));
      expect(acks).toEqual(Array(6).fill('ok'));
      expect(await o.row(t.id)).toMatchObject({ content_hash: a.contentHash, ack_count: 6, queue_reason: null });
      ok(await b.correct(t.id, ['7']));
      const pages = await Promise.all(Array.from({ length: 5 }, () => o.queue()));
      for (const p of pages) expect(p.map((i) => [i.id, i.reason])).toEqual([[t.id, 'changed']]);
      expect(new Set(pages.map((p) => p[0]!.sortAt)).size).toBe(1);
    });

    it('исправили между чтением и подтверждением — вернётся как changed', async () => {
      const { t } = await passed();
      const a = await o.read(t.id);
      ok(await b.correct(t.id, ['7']));
      expect(await o.ackVersion(a)).toBe('ok');
      const [q] = await o.queue();
      expect(q).toMatchObject({ id: t.id, reason: 'changed', exportedHash: a.contentHash });
      const fresh = await o.read(t.id);
      expect(fresh.contentHash).toBe(q!.detectedHash);
      expect(fresh.export.state).toBe('changed');
      expect(fresh.movements[0]!.key).toBe(a.movements[0]!.key);
      expect(await o.ackVersion(fresh)).toBe('ok');
      expect(await o.queue()).toEqual([]);
      // Опоздавший повтор первого подтверждения: у 1С старая версия — вернётся changed.
      expect(await o.ackVersion(a)).toBe('ok');
      expect(await o.reason(t.id)).toBe('changed');
    });

    it('отменили до чтения — 1С ничего не получит; после чтения без подтверждения — deleted', async () => {
      const unread = await passed();
      expect(await o.reason(unread.t.id)).toBe('new');
      ok(await b.act(unread.t.id, 'revoke'));
      expect(await o.queue()).toEqual([]);
      expect(await o.row(unread.t.id)).toBeNull();

      const seen = await passed();
      await o.read(seen.t.id);
      manager();
      ok(await b.act(seen.t.id, 'revoke'));
      expect(await o.reason(seen.t.id)).toBe('deleted');
      expect(await o.state(seen.t.id)).toBe('deleted');
      // 1С ничего не загружала — просто подтверждает удаление.
      expect(await o.ack({ id: seen.t.id, deleted: true })).toBe('ok');
      expect(await o.queue()).toEqual([]);
      expect(await o.ack({ id: seen.t.id, deleted: true })).toBe('ok');
      expect(await o.queue()).toEqual([]);
    });

    it('подтверждение старой версии приходит после отмены — удаление не теряется', async () => {
      const { t } = await passed();
      const a = await o.read(t.id);
      ok(await b.act(t.id, 'revoke'));
      expect(await o.reason(t.id)).toBe('deleted');
      expect(await o.ackVersion(a)).toBe('ok');
      expect(await o.reason(t.id)).toBe('deleted');
      expect(await o.ack({ id: t.id, deleted: true })).toBe('ok');
      expect(await o.queue()).toEqual([]);
    });

    it('исправили и вернули: не читали — тишина; прочитали промежуточное — changed', async () => {
      const { t } = await passed();
      const a = await o.load(t.id);
      ok(await b.correct(t.id, ['7']));
      ok(await b.correct(t.id, ['10']));
      expect(await o.queue()).toEqual([]);

      ok(await b.correct(t.id, ['7']));
      expect(await o.reason(t.id)).toBe('changed');
      const mid = await o.read(t.id); // 1С могла записать 7 и не подтвердить
      expect(mid.contentHash).not.toBe(a.contentHash);
      ok(await b.correct(t.id, ['10']));
      expect(await o.reason(t.id)).toBe('changed');
      const back = await o.read(t.id);
      expect(back.contentHash).toBe(a.contentHash);
      expect(await o.ackVersion(back)).toBe('ok');
      expect(await o.queue()).toEqual([]);
      expect(await o.row(t.id)).toMatchObject({ content_hash: a.contentHash, served_hash: null, queue_reason: null });
    });

    it('очередь не спрашивали между чтением промежуточного и возвратом — всё равно changed', async () => {
      const { t } = await passed();
      await o.load(t.id);
      ok(await b.correct(t.id, ['7']));
      await o.read(t.id); // прочитали по номеру, без прохода очереди
      ok(await b.correct(t.id, ['10']));
      expect(await o.reason(t.id)).toBe('changed');
      expect((await o.load(t.id)).movements[0]!.lines[0]!.qty).toBe('10');
      expect(await o.queue()).toEqual([]);
    });

    it('опоздавшее подтверждение прежней версии не стирает отметку о прочитанной новой', async () => {
      const { t } = await passed();
      const a = await o.read(t.id);
      ok(await b.correct(t.id, ['7']));
      const mid = await o.read(t.id); // 1С могла записать и 7
      expect(await o.ackVersion(a)).toBe('ok');
      ok(await b.correct(t.id, ['10']));
      // Подтверждена как раз нынешняя версия, но последней 1С читала другую.
      expect(await o.row(t.id)).toMatchObject({ content_hash: a.contentHash, served_hash: mid.contentHash });
      expect(await o.reason(t.id)).toBe('changed');
      expect((await o.load(t.id)).contentHash).toBe(a.contentHash);
      expect(await o.queue()).toEqual([]);
    });

    it('удалили и вернули до подтверждения удаления — changed; после — restored', async () => {
      const t = await approved(trip([{ nameRaw: fromMol(), qty: '10' }]));
      const deliveryId = await tabletReceive(t);
      const a = await o.load(t.id);
      await mark(deliveryId);
      expect(await o.reason(t.id)).toBe('deleted');
      await mark(deliveryId, false);
      expect(await o.reason(t.id)).toBe('changed');
      expect((await o.load(t.id)).contentHash).toBe(a.contentHash);
      expect(await o.queue()).toEqual([]);

      await mark(deliveryId);
      expect(await o.reason(t.id)).toBe('deleted');
      expect(await o.ack({ id: t.id, deleted: true })).toBe('ok');
      expect(await o.queue()).toEqual([]);
      await mark(deliveryId, false);
      expect(await o.reason(t.id)).toBe('restored');
      expect((await o.load(t.id)).contentHash).toBe(a.contentHash);
      expect(await o.queue()).toEqual([]);
    });

    it('восстановленное прочитали, не подтвердили и снова удалили — deleted приходит ещё раз', async () => {
      const t = await approved(trip([{ nameRaw: fromMol(), qty: '10' }]));
      const deliveryId = await tabletReceive(t);
      await o.load(t.id);
      await mark(deliveryId);
      await o.queue();
      await o.ack({ id: t.id, deleted: true });
      await mark(deliveryId, false);
      expect(await o.reason(t.id)).toBe('restored');
      // Не прочитала — удалять нечего.
      await mark(deliveryId);
      expect(await o.queue()).toEqual([]);
      await mark(deliveryId, false);
      expect(await o.reason(t.id)).toBe('restored');
      await o.read(t.id);
      await mark(deliveryId);
      expect(await o.reason(t.id)).toBe('deleted');
      expect(await o.ack({ id: t.id, deleted: true })).toBe('ok');
      expect(await o.queue()).toEqual([]);
    });

    it('приёмку удалили окончательно и приняли заново другой — одно перемещение, новая версия', async () => {
      const t = await approved(trip([{ nameRaw: fromMol(), qty: '10' }]));
      const first = await tabletReceive(t);
      const a = await o.load(t.id);
      await mark(first);
      ok(await b.req('DELETE', `/api/v1/deliveries/${first}`));
      expect(await o.reason(t.id)).toBe('deleted');
      expect(await o.ack({ id: t.id, deleted: true })).toBe('ok');
      await tabletReceive(t, linesOf(t, ['9']));
      expect(await o.reason(t.id)).toBe('restored');
      const again = await o.load(t.id);
      expect(again.movements[0]!.key).toBe(a.movements[0]!.key);
      expect(again.movements[0]!.lines[0]!.qty).toBe('9');
      expect(await o.queue()).toEqual([]);
    });

    it('ошибка 1С не снимает с очереди и стирается успехом', async () => {
      const { t } = await passed();
      const a = await o.read(t.id);
      expect(await o.ack({ id: t.id, failed: { message: 'Не хватает остатка' } })).toBe('ok');
      expect(await o.queue()).toMatchObject([{ id: t.id, reason: 'new', lastError: 'Не хватает остатка' }]);
      expect((await o.read(t.id)).export).toMatchObject({ state: 'not_exported', lastError: 'Не хватает остатка' });
      expect(await o.ackVersion(a)).toBe('ok');
      expect(await o.row(t.id)).toMatchObject({ last_error: null });
      expect(await o.queue()).toEqual([]);
    });

    it('переименовали МОЛ, объект и материал в остатках — проведённое не рассылается', async () => {
      const { t } = await passed();
      const a = await o.load(t.id);
      const { mol1, siteA } = b.ids;
      await b.sql`UPDATE responsible_persons SET full_name = full_name || ' (новая)' WHERE id = ${mol1}`;
      await b.sql`UPDATE sites SET name = 'Другое название' WHERE id = ${siteA}`;
      expect(await o.queue()).toEqual([]);
      const now = await o.read(t.id);
      expect(now.contentHash).toBe(a.contentHash);
      expect(now.movements[0]!.from.holder.name).toContain('(новая)');
      await b.sql`UPDATE responsible_persons SET full_name = ${b.P('Ващук')} WHERE id = ${mol1}`;
      await b.sql`UPDATE sites SET name = 'Стороны А' WHERE id = ${siteA}`;
    });
  });

  // ─────────────────────────── Имитация 1С ───────────────────────────

  it('1С обрывается где угодно, портал в это время правит и отменяет: итог равен «Складам»', async () => {
    const { mol1, mol2, siteA } = b.ids;
    // Повторяемая случайность: упавший прогон воспроизводится по числу.
    const SEED = 20261228;
    let state = SEED;
    const random = () => {
      state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
      return state / 0x7fffffff;
    };
    const live: { t: Transfer; item: string; alive: boolean }[] = [];
    const change = async () => {
      const candidates = live.filter((x) => x.alive);
      const dice = random();
      if (candidates.length < 3 || dice < 0.35) {
        const item = fromMol();
        live.push({ t: await b.pass(here([{ nameRaw: item, qty: '10' }])), item, alive: true });
        return;
      }
      const x = candidates[Math.floor(random() * candidates.length)]!;
      manager();
      if (dice < 0.8) ok(await b.correct(x.t.id, [String(1 + Math.floor(random() * 10))]));
      else {
        ok(await b.act(x.t.id, 'revoke'));
        x.alive = false;
      }
    };
    let changing = true;
    let crashes = 0;
    const client = new OnecClient(
      o,
      () => {
        if (changing && random() < 0.25) {
          crashes += 1;
          throw new Crash();
        }
      },
      async () => {
        if (changing && random() < 0.5) await change();
      },
    );
    for (let i = 0; i < 5; i++) await change();
    for (let i = 0; i < 40; i++) {
      await change();
      await client.cycle(3).catch((e: unknown) => {
        if (!(e instanceof Crash)) throw e;
      });
      if (nextMol > COUNT - 8) break;
    }
    changing = false;
    for (let i = 0; i < 5 && (await client.cycle()) > 0; i++);
    expect(await o.queue()).toEqual([]);
    expect(crashes).toBeGreaterThan(5);
    expect(live.some((x) => !x.alive)).toBe(true);

    for (const x of live) {
      const docs = [...client.docs.keys()].filter((k) => k.startsWith(x.t.id));
      expect(docs, x.item).toEqual(x.alive ? [`${x.t.id}/1:mol:${mol1}`] : []);
      expect(100 + client.balance(b.mol(mol1), site(siteA), x.item), x.item).toBe(Number(await b.qty(b.mol(mol1), x.item)));
      expect(client.balance(b.mol(mol2), site(siteA), x.item), x.item).toBe(Number(await b.qty(b.mol(mol2), x.item)));
    }
  });

  // ─────────────────────────── Загрузка остатков ───────────────────────────

  it('перед загрузкой остатков: чего 1С ещё не провела в нынешнем виде', async () => {
    const scope = () => ({ fromNumber: Number(o.settings.from), skipSites: [] as string[] });
    const find = async (before = new Date(Date.now() + DAY)) =>
      (await unsettledTransfers(b.db, { scope: scope(), before })).map((u) => [u.displayId, u.reason]);
    const make = () => b.pass(here([{ nameRaw: fromMol(), qty: '10' }]));
    const [settled, waiting, fixed, gone, unreadGone, half] = [
      await make(), await make(), await make(), await make(), await make(), await make(),
    ];
    for (const t of [settled, fixed, gone, half]) await o.load(t.id);
    ok(await b.correct(fixed.id, ['7']));
    ok(await b.act(gone.id, 'revoke'));
    ok(await b.act(unreadGone.id, 'revoke'));
    // Прочитали исправленное, не подтвердили, исправление откатили.
    ok(await b.correct(half.id, ['7']));
    await o.read(half.id);
    ok(await b.correct(half.id, ['10']));

    // Очередь после правок не спрашивали: проверка не зависит от прохода.
    const expected = [
      [waiting.displayId, 'not_loaded'],
      [fixed.displayId, 'changed'],
      [gone.displayId, 'not_removed'],
      [half.displayId, 'changed'],
    ];
    expect(await find()).toEqual(expected);
    // Ничего не записала.
    expect(await o.row(waiting.id)).toBeNull();
    // Принятое после даты остатков загрузку не задерживает, отмена — задерживает.
    expect(await find(new Date(Date.now() - DAY))).toEqual([[gone.displayId, 'not_removed']]);

    const client = new OnecClient(o);
    await client.cycle();
    expect(await find()).toEqual([]);
  });

  // ─────────────────────────── Границы ───────────────────────────

  describe('границы канала', () => {
    it('права: без «Перемещений» — 403 на каждый запрос; только чтение не подтверждает', async () => {
      const t = await b.pass(here([{ nameRaw: fromMol(), qty: '1' }]));
      const old = await o.tokenWith(['onec.deliveries:read', 'onec.deliveries:ack']);
      for (const path of [`${o.BASE}/queue`, `${o.BASE}?ids=${t.id}`, `${o.BASE}/${t.id}`, `${o.BASE}/by-number/${t.displayId}`]) {
        const res = await o.get(path, old);
        expect(res.statusCode, path).toBe(403);
        expect(res.json()).toMatchObject({ error: 'insufficient_scope' });
      }
      expect((await o.ackRaw([{ id: t.id, deleted: true }], old)).statusCode).toBe(403);
      // Приёмки прежним ключом — как раньше.
      expect((await o.get('/api/v1/integration/1c/deliveries/queue', old)).statusCode).toBe(200);
      const readOnly = await o.tokenWith(['onec.transfers:read']);
      expect((await o.get(`${o.BASE}/queue`, readOnly)).statusCode).toBe(200);
      expect((await o.ackRaw([{ id: t.id, deleted: true }], readOnly)).statusCode).toBe(403);
      expect((await o.get('/api/v1/integration/1c/deliveries/queue', readOnly)).statusCode).toBe(403);
      expect(await o.row(t.id)).toBeNull();
    });

    it('начальный номер не задан или с опечаткой — 503, а не вся история; чтение работает', async () => {
      const t = await b.pass(here([{ nameRaw: fromMol(), qty: '1' }]));
      for (const bad of [undefined, '', '  ', '0', '-1', '8a', '8.5', '1e3']) {
        o.settings.from = bad;
        const res = await o.get(`${o.BASE}/queue`);
        expect(res.statusCode, String(bad)).toBe(503);
        expect(res.json()).toMatchObject({ error: 'not_configured' });
      }
      expect((await o.read(t.id)).id).toBe(t.id);
    });

    it('приёмки перемещений в очередь приёмок не попадают', async () => {
      const t = await b.pass(here([{ nameRaw: fromMol(), qty: '1' }]));
      const res = await o.get('/api/v1/integration/1c/deliveries/queue?limit=500');
      expect(res.statusCode, res.body).toBe(200);
      const ids = (res.json() as { items: { id: string }[] }).items.map((i) => i.id);
      expect(ids).not.toContain(t.delivery!.id);
    });

    it('страницы: курсор проходит всё без повторов и пропусков; чужой курсор — 400', async () => {
      const made: string[] = [];
      for (let i = 0; i < 5; i++) made.push((await b.pass(here([{ nameRaw: fromMol(), qty: '1' }]))).id);
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const p: Awaited<ReturnType<OnecBench['page']>> = await o.page(`?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        seen.push(...p.items.map((i) => i.id));
        cursor = p.nextCursor;
      } while (cursor);
      expect(seen).toEqual(made);
      const bad = await o.get(`${o.BASE}/queue?cursor=abc`);
      expect([bad.statusCode, bad.json().error]).toEqual([400, 'invalid_cursor']);
    });

    it('чего нет: состояние вместо пустого ответа; неверные запросы — 400', async () => {
      const waiting = await b.created(here([{ nameRaw: fromMol(), qty: '1' }]));
      const nobody = randomUUID();
      const got = await b.pass(here([{ nameRaw: fromMol(), qty: '1' }]));
      const r = await o.batch([nobody, got.id.toUpperCase(), waiting.id]);
      expect(r.items.map((i) => i.id)).toEqual([got.id]);
      expect(r.missing).toEqual([
        { id: nobody, state: 'not_found' },
        { id: waiting.id, state: 'not_received' },
      ]);
      const one = await o.get(`${o.BASE}/${waiting.id}`);
      expect([one.statusCode, one.json().error]).toEqual([404, 'not_received']);
      const absent = await o.get(`${o.BASE}/by-number/999999999`);
      expect([absent.statusCode, absent.json().error]).toEqual([404, 'not_found']);
      const many = Array.from({ length: 51 }, () => randomUUID()).join(',');
      for (const ids of ['x', many]) {
        const bad = await o.get(`${o.BASE}?ids=${ids}`);
        expect(bad.statusCode).toBe(400);
      }
      expect(await o.ack({ id: nobody, deleted: true })).toBe('unknown_transfer');
      expect(await o.ack({ id: got.id, contentHash: 'ABC', hashVersion: 1 })).toBe('invalid_hash');
      expect(await o.ack({ id: got.id, contentHash: 'a'.repeat(64), hashVersion: 2 })).toBe('unsupported_hash_version');
      expect(await o.reason(got.id)).toBe('new');
    });
  });
});
