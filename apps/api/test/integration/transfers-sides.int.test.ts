/**
 * Перемещения v2: стороны, хранение, «через Центральный склад» и остаток (0177) на
 * настоящем PostgreSQL (план temp/transfers-v2, «Правила учёта»):
 *   - матрица сторон на одном и на разных объектах: у отправителя −, у получателя +, сумма
 *     по объекту не меняется;
 *   - хранение подрядчика: сдал, забрал, выдали с хранения другому; при нулевом остатке;
 *     загрузка остатков ограничивает хранение;
 *   - «через склад» — пометка: одно движение у любых сторон, на месте и рейсом, повтор каждой
 *     команды ничего не добавляет; прежняя заявка с МОЛ склада — два движения;
 *   - один итоговый получатель, одинаковый держатель, обязательные поля;
 *   - остаток: сумма строк одной позиции, известная с нулём, ручная строка, признак, ОС;
 *     частичное подтверждение, больше заявленного, параллельные заявки;
 *   - тип материала едет по цепочке передач.
 *
 * Запуск: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5444/<база>
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as Events from '../../src/routes/events.js';
import { randomUUID } from 'node:crypto';
import type { Transfer } from '@matcheck/contracts';
import { sidesBench, type Line, type SidesBench } from '../helpers/transfer-sides.js';

vi.mock('../../src/routes/events.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Events>()),
  publishEvent: vi.fn(),
}));

const URL = process.env.TEST_DATABASE_URL;
const suite = URL ? describe : describe.skip;

suite('перемещение: стороны, хранение, остаток (реальный PostgreSQL)', { timeout: 180_000 }, () => {
  let b: SidesBench;
  let n = 0;
  /** Своё название на каждый тест: остатки тестов не пересекаются. */
  const name = (s: string) => b.P(`${s} ${++n}`);

  beforeAll(async () => {
    b = await sidesBench(URL!);
  });
  afterAll(async () => {
    await b?.close();
  });

  const fail = async (
    body: Record<string, unknown> & { items: Line[] },
    status: number,
    error: string,
  ) => {
    b.as(b.ids.mgrA);
    const { res } = await b.create(body);
    expect({ status: res.statusCode, error: res.json().error }, res.body).toEqual({ status, error });
    return res.json() as unknown as { message: string; details?: Record<string, unknown> };
  };

  it('матрица сторон на одном объекте и между объектами', async () => {
    const { mol1, mol2, ks, fx, siteA, siteB } = b.ids;
    type End = 'mol' | 'contractor' | 'central';
    const cases: { from: End; to: End; custody?: 'owner' | 'su10'; holder?: 'mol' | 'contractor' }[] = [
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
    ];
    // Материалы всех вариантов — двумя загрузками: новая заменяла бы прежнюю.
    const plan = [siteA, siteB].flatMap((to) => cases.map((c) => ({ ...c, toSite: to, item: name('Матрица') })));
    const fromMol = (c: (typeof plan)[number]) => (c.holder ?? c.from) === 'mol';
    await b.upload(b.mol(mol1), plan.filter(fromMol).map((c) => ({ name: c.item, qty: '10' })));
    await b.upload(b.con(ks), plan.filter((c) => !fromMol(c)).map((c) => ({ name: c.item, qty: '10' })));

    for (const c of plan) {
      const label = `${c.from}${c.holder ? `/${c.holder}` : ''} → ${c.to} ${c.toSite === siteA ? 'на месте' : 'другой объект'}`;
      const sender = fromMol(c) ? b.mol(mol1) : b.con(ks);
      const recipient = c.to === 'contractor' ? b.con(fx) : b.mol(mol2);
      const t = await b.pass({
        from: c.from === 'central' ? b.side.central() : c.from === 'mol' ? b.side.mol(mol1) : b.side.con(ks),
        to:
          c.to === 'central'
            ? b.side.central(c.toSite, mol2)
            : c.to === 'mol'
              ? b.side.mol(mol2, c.toSite)
              : b.side.con(fx, c.toSite),
        ...(c.custody ? { centralCustody: c.custody } : {}),
        items: [
          {
            nameRaw: c.item,
            qty: '4',
            ...(c.from === 'central'
              ? { holder: c.holder === 'mol' ? { molId: mol1 } : { contractorId: ks }, fromStorage: false }
              : {}),
          },
        ],
      });
      expect(t.state, label).toBe('received');
      expect(t.sameSite, label).toBe(c.toSite === siteA);
      expect(await b.qty(sender, c.item), label).toBe('6');
      expect(await b.qty(recipient, c.item, c.toSite), label).toBe('4');
      expect(t.movements.map((m) => m.kind), label).toEqual(['move']);
      // Получатель внутренней приёмки — тот же держатель.
      const [d] = await b.sql`SELECT recipient_mol_id, contractor_id FROM deliveries WHERE transfer_id = ${t.id}`;
      expect({ ...d }, label).toEqual(
        c.to === 'contractor'
          ? { recipient_mol_id: null, contractor_id: b.ids.opFx }
          : { recipient_mol_id: mol2, contractor_id: null },
      );
    }
  });

  it('хранение: сдал 12, забрал 7 — на хранении 5; больше 5 с хранения не выдать', async () => {
    const { ks, fx } = b.ids;
    const item = name('Кожух');
    await b.upload(b.con(ks), [{ name: item, qty: '12' }]);
    const store = await b.pass({
      from: b.side.con(ks),
      to: b.side.central(),
      centralCustody: 'owner',
      items: [{ nameRaw: item, qty: '12' }],
    });
    expect(store.movements).toMatchObject([
      { kind: 'storage', from: { storage: false }, to: { storage: true } },
    ]);
    expect(store.to.mol).toBeNull();
    let p = await b.position(b.con(ks), item);
    expect(p).toMatchObject({ qty: '12', free: { qty: '0', available: '0' }, stored: { qty: '12', available: '12' } });

    const back = (qty: string) => ({
      from: b.side.central(),
      to: b.side.con(ks),
      items: [{ nameRaw: item, qty, holder: { contractorId: ks }, fromStorage: true }],
    });
    await b.pass(back('7'));
    p = await b.position(b.con(ks), item);
    expect(p).toMatchObject({ qty: '12', free: { qty: '7' }, stored: { qty: '5', available: '5' } });

    const no = await fail(back('6'), 409, 'not_enough_stock');
    expect(no.message).toContain('на хранении доступно 5, указано 6');
    // Напрямую у подрядчика — только свободное.
    await fail(
      { from: b.side.con(ks), to: b.side.con(fx), items: [{ nameRaw: item, qty: '8' }] },
      409,
      'not_enough_stock',
    );

    // С хранения выдали 4 ФОРТЭКС: у КС 8, на хранении 1.
    await b.pass({
      from: b.side.central(),
      to: b.side.con(fx),
      items: [{ nameRaw: item, qty: '4', holder: { contractorId: ks }, fromStorage: true }],
    });
    expect(await b.position(b.con(ks), item)).toMatchObject({ qty: '8', free: { qty: '7' }, stored: { qty: '1' } });
    expect(await b.qty(b.con(fx), item)).toBe('4');

    // Загрузка остатков ограничивает хранение: загрузили меньше, чем лежало, — всё на хранении.
    const cap = await b.upload(b.con(ks), [{ name: item, qty: '0.5' }], { at: new Date() });
    expect(await b.position(b.con(ks), item)).toMatchObject({ qty: '0.5', free: { qty: '0' }, stored: { qty: '0.5' } });
    await b.dropUpload(cap);
  });

  it('несколько загрузок: каждая ограничивает хранение на свой момент, дальше — движения', async () => {
    const { ks, fx } = b.ids;
    const [item, other] = [name('Загрузки'), name('Другое')];
    const base = await b.upload(b.con(ks), [{ name: item, qty: '12' }]);
    const store = (qty: string) =>
      b.pass({ from: b.side.con(ks), to: b.side.central(), centralCustody: 'owner', items: [{ nameRaw: item, qty }] });
    const state = async () => {
      const p = await b.position(b.con(ks), item);
      return [p?.qty ?? '0', p?.stored?.qty ?? '0'];
    };
    const load = (rows: { name: string; qty: string }[]) => b.upload(b.con(ks), rows, { at: new Date() });
    await store('12');
    expect(await state()).toEqual(['12', '12']);
    const u1 = await load([{ name: item, qty: '8' }]);
    expect(await state()).toEqual(['8', '8']);
    // Загрузили больше: хранение не выросло, остальное — свободно.
    const u2 = await load([{ name: item, qty: '20' }]);
    expect(await state()).toEqual(['20', '8']);
    await store('3');
    expect(await state()).toEqual(['20', '11']);
    await b.pass({
      from: b.side.central(),
      to: b.side.con(fx),
      items: [{ nameRaw: item, qty: '4', holder: { contractorId: ks }, fromStorage: true }],
    });
    expect(await state()).toEqual(['16', '7']);
    // В новой загрузке позиции нет — нет и хранения; отменили её — вернулось как было.
    const u3 = await load([{ name: other, qty: '1' }]);
    expect(await b.stored(b.con(ks), item)).toBe('0');
    await b.dropUpload(u3);
    expect(await state()).toEqual(['16', '7']);
    // Без загрузки на 8 действует только 12: 12 + 3 − 4.
    await b.dropUpload(u1);
    expect(await state()).toEqual(['16', '11']);
    await b.dropUpload(u2);
    await b.dropUpload(base);
  });

  it('сдача на хранение при нулевом остатке: свободно −12, выдать с хранения можно ровно 12', async () => {
    const { ks, fx } = b.ids;
    const item = name('Без прихода');
    await b.pass({
      from: b.side.con(ks),
      to: b.side.central(),
      centralCustody: 'owner',
      items: [{ nameRaw: item, qty: '12' }],
    });
    expect(await b.position(b.con(ks), item)).toMatchObject({ qty: '0', free: { qty: '-12' }, stored: { qty: '12' } });
    const out = (qty: string) => ({
      from: b.side.central(),
      to: b.side.con(fx),
      items: [{ nameRaw: item, qty, holder: { contractorId: ks }, fromStorage: true }],
    });
    await fail(out('13'), 409, 'not_enough_stock');
    await b.pass(out('12'));
    expect(await b.qty(b.con(ks), item)).toBe('-12');
    expect(await b.stored(b.con(ks), item)).toBe('0');
    expect(await b.qty(b.con(fx), item)).toBe('12');
  });

  it('«через склад» — пометка: одно движение, МОЛ склада и хранение не нужны и не пишутся', async () => {
    const { ks, fx, mol1, mol2, mol3, siteA, siteB } = b.ids;
    const pairs = [
      { from: b.side.mol(mol1), sender: b.mol(mol1), to: (s: string) => b.side.mol(mol2, s), recipient: b.mol(mol2) },
      { from: b.side.con(ks), sender: b.con(ks), to: (s: string) => b.side.mol(mol2, s), recipient: b.mol(mol2) },
      { from: b.side.con(ks), sender: b.con(ks), to: (s: string) => b.side.con(fx, s), recipient: b.con(fx) },
    ];
    const plan = pairs.flatMap((p) =>
      [
        { toSite: siteA, viaSite: siteA },
        { toSite: siteB, viaSite: siteA },
        { toSite: siteB, viaSite: siteB },
      ].map((w) => ({ ...p, ...w, item: name('Пометка') })),
    );
    for (const sender of [b.mol(mol1), b.con(ks)]) {
      await b.upload(sender, plan.filter((c) => c.sender === sender).map((c) => ({ name: c.item, qty: '12' })));
    }
    for (const c of plan) {
      const body = {
        from: c.from,
        to: c.to(c.toSite),
        viaCentral: true,
        viaSiteId: c.viaSite,
        // Вкладка прежней сборки присылает МОЛ склада и хранение — на учёт они не влияют.
        viaMolId: mol3,
        centralCustody: 'su10',
        items: [{ nameRaw: c.item, qty: '5' }],
      };
      const label = `${c.sender.split(':')[0]} → ${c.recipient.split(':')[0]}, ${c.toSite === siteA ? 'на месте' : 'рейс'}`;
      const seen = await b.preview(body);
      expect(seen.body.changes.map((x) => x.holder?.id), label).toEqual([c.sender, c.recipient].map((h) => h.split(':')[1]));
      const id = randomUUID();
      b.as(b.ids.mgrA);
      const first = await b.create(body, id);
      expect(first.res.statusCode, first.res.body).toBe(200);
      const t = first.res.json() as unknown as Transfer;
      expect(t, label).toMatchObject({ viaCentral: true, viaMol: null, centralCustody: null });
      expect(t.viaSite?.id).toBe(c.viaSite);
      // Повтор создания — та же заявка, а не вторая и не отказ.
      const again = await b.create(body, id);
      expect(again.res.statusCode, again.res.body).toBe(200);
      expect((again.res.json() as unknown as Transfer).displayId).toBe(t.displayId);
      // Согласование — без МОЛ склада; присланный прежней вкладкой не записывается.
      const ok = await b.approve(t.id, { viaMolId: mol3 });
      expect(ok.statusCode, ok.body).toBe(200);
      expect(await b.qty(c.sender, c.item), label).toBe('12');
      const done = await b.receive(t.id);
      expect(done.statusCode, done.body).toBe(200);
      const card = await b.card(t.id);
      expect(card.movements.map((m) => [m.seq, m.from.holder?.id, m.to.holder?.id]), label).toEqual([
        [1, c.sender.split(':')[1], c.recipient.split(':')[1]],
      ]);
      expect(card).toMatchObject({ viaCentral: true, viaMol: null, centralCustody: null });
      expect([await b.qty(c.sender, c.item), await b.qty(c.recipient, c.item, c.toSite)], label).toEqual(['7', '5']);
      for (const site of [siteA, siteB]) expect(await b.position(b.mol(mol3), c.item, site), label).toBeNull();
      // Повтор согласования и приёмки ничего не добавляет.
      await b.approve(t.id);
      await b.receive(t.id);
      expect([await b.qty(c.sender, c.item), await b.qty(c.recipient, c.item, c.toSite)], label).toEqual(['7', '5']);
    }
    await fail(
      { from: b.side.con(ks), to: b.side.con(fx, siteB), viaCentral: true, viaSiteId: null, items: [{ nameRaw: name('Нет склада'), qty: '1' }] },
      400,
      'via_site_required',
    );
    await fail(
      { from: b.side.mol(mol1), to: b.side.mol(mol1), viaCentral: true, viaSiteId: siteA, items: [{ nameRaw: name('Сам себе'), qty: '1' }] },
      400,
      'same_holder',
    );
  });

  it('заявка, где МОЛ склада уже записан (до 24.12.2026), — по-прежнему два движения', async () => {
    const { ks, fx, mol2, siteA } = b.ids;
    const item = name('Прежняя через склад');
    await b.upload(b.con(ks), [{ name: item, qty: '12' }]);
    const t = await b.pass({
      from: b.side.con(ks),
      to: b.side.con(fx),
      viaCentral: true,
      viaSiteId: siteA,
      items: [{ nameRaw: item, qty: '12' }],
    });
    await b.sql`UPDATE transfers SET via_mol_id = ${mol2}, central_custody = 'su10' WHERE id = ${t.id}`;
    const card = await b.card(t.id);
    expect(card.movements.map((m) => [m.seq, m.from.holder?.id, m.to.holder?.id])).toEqual([
      [1, ks, mol2],
      [2, mol2, fx],
    ]);
    expect([await b.qty(b.con(ks), item), await b.qty(b.mol(mol2), item), await b.qty(b.con(fx), item)]).toEqual(['0', '0', '12']);
  });

  it('обязательные поля и запреты сторон', async () => {
    const { ks, fx, mol1, mol2, siteA, siteB } = b.ids;
    const one = (x: Partial<Line> = {}) => [{ nameRaw: name('Правила'), qty: '1', ...x }];
    await fail({ from: b.side.con(ks), to: b.side.central(), items: one() }, 400, 'central_custody_required');
    await fail({ from: b.side.mol(mol1), to: b.side.mol(mol1), items: one() }, 400, 'same_holder');
    await fail({ from: b.side.central(), to: b.side.central(), items: one({ holder: { molId: mol1 } }) }, 400, 'same_holder');
    await fail({ from: b.side.central(), to: b.side.con(fx), items: one() }, 400, 'holder_required');
    await fail(
      { from: b.side.central(), to: b.side.con(fx), items: one({ holder: { contractorId: ks } }) },
      400,
      'storage_part_required',
    );
    await fail(
      { from: b.side.central(), to: b.side.con(fx), items: one({ holder: { contractorId: b.ids.third }, fromStorage: false }) },
      400,
      'holder_not_on_site',
    );
    await fail(
      { from: b.side.con(ks), to: b.side.central(), viaCentral: true, viaSiteId: siteA, centralCustody: 'su10', items: one() },
      400,
      'via_central_with_central',
    );
    // Между объектами МОЛ склада — сразу: рейс могут принять до согласования.
    await fail(
      { from: b.side.con(ks), to: b.side.central(siteB), centralCustody: 'su10', items: one() },
      400,
      'warehouse_mol_required',
    );
    // На одном объекте его может указать согласующий — но без него согласовать нельзя.
    const t = await b.created({ from: b.side.con(ks), to: b.side.central(), centralCustody: 'su10', items: one() });
    const no = await b.approve(t.id);
    expect([no.statusCode, no.json().error]).toEqual([400, 'warehouse_mol_required']);
    const ok = await b.approve(t.id, { toMolId: mol2 });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ to: { mol: { id: mol2 } } });
  });

  it('один итоговый получатель: МОЛ и «остаётся за подрядчиком» вместе на склад нельзя', async () => {
    const { ks, fx, mol1, mol2, siteB } = b.ids;
    const [x, y] = [name('Смесь'), name('Смесь')];
    await b.upload(b.mol(mol1), [{ name: x, qty: '5' }]);
    const items = [
      { nameRaw: x, qty: '1', holder: { molId: mol1 } },
      { nameRaw: y, qty: '1', holder: { contractorId: ks }, fromStorage: false },
    ];
    const no = await fail(
      { from: b.side.central(), to: b.side.central(siteB, mol2), centralCustody: 'owner', items },
      400,
      'mixed_recipients',
    );
    expect(no.message).toMatch(/строки: [12]$/);
    // Разные отправители к одному получателю — можно.
    const t = await b.pass({ from: b.side.central(), to: b.side.con(fx), items });
    expect(t.items.map((i) => i.holder?.id)).toEqual([mol1, ks]);
    expect(await b.qty(b.mol(mol1), x)).toBe('4');
    expect(await b.qty(b.con(fx), y)).toBe('1');
  });

  it('остаток: две строки одной позиции, известная с нулём, частичное и лишнее подтверждение', async () => {
    const { ks, fx } = b.ids;
    const item = name('Сумма');
    await b.upload(b.con(ks), [{ name: item, qty: '12' }]);
    const body = (...qty: string[]) => ({
      from: b.side.con(ks),
      to: b.side.con(fx),
      items: qty.map((q) => ({ nameRaw: item, qty: q })),
    });
    const no = await fail(body('8', '8'), 409, 'not_enough_stock');
    expect((no.details as { lines: { lineNo: number }[] }).lines.map((l) => l.lineNo)).toEqual([1, 2]);
    expect(no.message).toContain('доступно 12, указано 16');

    const t = await b.created(body('12'));
    // Занято этой заявкой — вторая не проходит; правке своей заявки свой резерв не мешает.
    await fail(body('1'), 409, 'not_enough_stock');
    expect((await b.approve(t.id)).statusCode).toBe(200);
    const over = await b.receive(t.id, ['13']);
    expect([over.statusCode, over.json().error]).toEqual([400, 'over_requested']);
    const done = await b.receive(t.id, ['9']);
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json()).toMatchObject({ flags: { discrepancy: true }, items: [{ shippedQty: '9', receivedQty: '9' }] });
    expect(await b.position(b.con(ks), item)).toMatchObject({ qty: '3', available: '3', shortages: [] });

    await b.pass(body('3'));
    // Известна, но пусто — «доступно 0», а не «приход не заведён».
    const zero = await fail(body('1'), 409, 'not_enough_stock');
    expect(zero.message).toContain('доступно 0');
  });

  it('ручная строка: один кандидат привязывается, несколько — выбирает человек, нет — разрешена', async () => {
    const { ks, fx } = b.ids;
    const [one, two, none] = [name('Один признак'), name('Два признака'), name('Нет в остатках')];
    await b.upload(b.con(ks), [
      { name: one, qty: '5', purpose: 'tolling_act' },
      { name: two, qty: '5', purpose: 'tolling_act' },
      { name: two, qty: '7', purpose: 'realization' },
    ]);
    const body = (nameRaw: string, qty: string, extra: Partial<Line> = {}) => ({
      from: b.side.con(ks),
      to: b.side.con(fx),
      items: [{ nameRaw, qty, ...extra }],
    });
    b.as(b.ids.mgrA);
    const p = await b.preview(body(one, '6'));
    expect(p.body.lines[0]).toMatchObject({ status: 'not_enough', available: '5', purpose: 'tolling_act' });
    const t = await b.created(body(one, '5'));
    expect(t.items[0]).toMatchObject({ purpose: 'tolling_act' });
    // Указан признак — он обязан совпасть: «давальческое» к «реализации» не привязывается.
    const other = await b.created(body(one, '6', { purpose: 'realization' }));
    expect(other.items[0]).toMatchObject({ purpose: 'realization', sourceKey: null });

    const many = await fail(body(two, '1'), 400, 'ambiguous_position');
    const lines = (many.details as { lines: { candidates: { purpose: string }[] }[] }).lines;
    expect(lines[0]!.candidates.map((c) => c.purpose).sort()).toEqual(['realization', 'tolling_act']);
    await b.created(body(two, '6', { purpose: 'realization' }));

    // Позиции нет — передать можно; у отправителя честный минус, сумма по объекту та же.
    await b.pass(body(none, '3'));
    expect([await b.qty(b.con(ks), none), await b.qty(b.con(fx), none)]).toEqual(['-3', '3']);
  });

  it('ОС — только по инвентарному номеру', async () => {
    const { mol1, fx } = b.ids;
    const item = name('Перфоратор');
    const [i1, i2] = [`OS1-${b.RUN}`, `OS2-${b.RUN}`];
    await b.upload(b.mol(mol1), [
      { name: item, qty: '1', kind: 'asset', inv: i1, account: '01.04' },
      { name: item, qty: '1', kind: 'asset', inv: i2, account: '01.04' },
    ]);
    const body = (inventoryNumber?: string) => ({
      from: b.side.mol(mol1),
      to: b.side.con(fx),
      items: [{ nameRaw: item, qty: '1', itemKind: 'asset' as const, ...(inventoryNumber ? { inventoryNumber } : {}) }],
    });
    await fail(body(), 400, 'ambiguous_position');
    const t = await b.pass(body(i1));
    expect(t.items[0]).toMatchObject({ inventoryNumber: i1, types: ['construction_equipment'] });
    const again = await fail(body(i1), 409, 'not_enough_stock');
    expect(again.message).toContain('доступно 0');
  });

  it('две заявки на одну позицию одновременно — проходит одна', async () => {
    const { ks, fx, mol1 } = b.ids;
    const item = name('Гонка');
    await b.upload(b.con(ks), [{ name: item, qty: '12' }]);
    b.as(b.ids.mgrA);
    const body = (to: object) => ({ from: b.side.con(ks), to, items: [{ nameRaw: item, qty: '10' }] });
    const both = await Promise.all([b.create(body(b.side.con(fx))), b.create(body(b.side.mol(mol1)))]);
    expect(both.map((r) => r.res.statusCode).sort()).toEqual([200, 409]);
  });

  it('повтор каждой команды — тот же ответ без вторых записей; старая версия — 409', async () => {
    const { ks, fx, mgrA, mgrB } = b.ids;
    const item = name('Повтор');
    await b.upload(b.con(ks), [{ name: item, qty: '12' }]);
    const body = { from: b.side.con(ks), to: b.side.con(fx), items: [{ nameRaw: item, qty: '5' }] };
    const t = await b.created(body);
    expect((await b.create(body, t.id)).res.statusCode).toBe(200);
    const changed = await b.create({ ...body, items: [{ nameRaw: item, qty: '6' }] }, t.id);
    expect([changed.res.statusCode, changed.res.json().error]).toEqual([409, 'transfer_id_conflict']);

    b.as(mgrB);
    const early = await b.receive(t.id);
    expect([early.statusCode, early.json().error]).toEqual([409, 'not_approved']);
    const post = (path: string, payload: object) => b.req('POST', `/api/v1/transfers/${t.id}/${path}`, payload);
    expect((await post('approve', {})).json().error).toBe('version_conflict');
    expect((await post('approve', { version: 99 })).json().error).toBe('version_conflict');
    expect((await post('approve', { version: 1 })).statusCode).toBe(200);
    expect((await post('approve', { version: 1 })).statusCode).toBe(200);

    const c = await b.card(t.id);
    const fact = {
      deliveryId: crypto.randomUUID(),
      items: c.items.map((i) => ({ transferItemId: i.id, qty: i.qty })),
    };
    expect((await post('receive', { ...fact, version: 1 })).json().error).toBe('version_conflict');
    expect((await post('receive', { ...fact, version: c.version })).statusCode).toBe(200);
    // Повтор узнаётся раньше версии.
    expect((await post('receive', { ...fact, version: 1 })).statusCode).toBe(200);
    b.as(mgrA);
    const end = await b.card(t.id);
    expect(end.events.map((e) => e.event)).toEqual(['created', 'approved', 'received', 'shipped']);
    const [{ n: count }] = (await b.sql`SELECT count(*)::int AS n FROM deliveries WHERE transfer_id = ${t.id}`) as never as [{ n: number }];
    expect(count).toBe(1);
  });

  it('внутренняя отгрузка перехода на одном объекте не видна в списке и в истории склада', async () => {
    const { ks, fx, siteB } = b.ids;
    const item = name('Внутренняя');
    const kinds = async (t: { id: string }) => {
      const res = await b.req('GET', `/api/v1/warehouses/holders/${encodeURIComponent(b.con(ks))}/history?limit=200`);
      const list = (res.json() as unknown as { items: { kind: string; transferId: string | null }[] }).items;
      return list.filter((e) => e.transferId === t.id).map((e) => e.kind).sort();
    };
    const last = async (id: string) => {
      const res = await b.req('GET', '/api/v1/transfers?bucket=closed&limit=100');
      return (res.json() as unknown as { items: { id: string; lastEvent: { event: string } }[] }).items.find((i) => i.id === id)!
        .lastEvent.event;
    };
    const same = await b.pass({ from: b.side.con(ks), to: b.side.con(fx), items: [{ nameRaw: item, qty: '1' }] });
    expect(await last(same.id)).toBe('received');
    expect(await kinds(same)).toEqual(['transfer_out']);
    // Между объектами отгрузка — настоящее событие и остаётся в истории.
    const trip = await b.pass({ from: b.side.con(ks), to: b.side.con(fx, siteB), items: [{ nameRaw: item, qty: '1' }] });
    expect(await kinds(trip)).toEqual(['shipped', 'transfer_out']);
  });

  it('объекты созданной заявки не меняются', async () => {
    const { ks, fx, siteB } = b.ids;
    const item = name('Объекты');
    const t = await b.created({ from: b.side.con(ks), to: b.side.con(fx), items: [{ nameRaw: item, qty: '1' }] });
    const res = await b.req('PATCH', `/api/v1/transfers/${t.id}`, {
      baseVersion: t.version,
      from: b.side.con(ks),
      to: b.side.con(fx, siteB),
      items: [{ nameRaw: item, unit: 'шт', qty: '1' }],
    });
    expect([res.statusCode, res.json().error]).toEqual([409, 'sites_locked']);
  });

  it('тип материала доходит по цепочке двух передач без загрузок у получателей', async () => {
    const { mol2, ks, fx } = b.ids;
    const item = name('Сверло');
    await b.upload(b.mol(mol2), [{ name: item, qty: '10', account: '10.09' }]);
    await b.pass({ from: b.side.mol(mol2), to: b.side.con(ks), items: [{ nameRaw: item, qty: '6' }] });
    await b.pass({ from: b.side.con(ks), to: b.side.con(fx), items: [{ nameRaw: item, qty: '2' }] });
    expect((await b.position(b.con(fx), item))?.types).toEqual(['low_value']);
    // Новая загрузка держателя задаёт типы заново.
    const fresh = await b.upload(b.con(fx), [{ name: item, qty: '2' }], { at: new Date() });
    expect((await b.position(b.con(fx), item))?.types).toEqual([]);
    await b.dropUpload(fresh);
  });
});
