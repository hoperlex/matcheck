/**
 * Перемещения v2: исправление и отмена подтверждённой передачи, зависимые движения и
 * запрет КПП-пути на одном объекте (план temp/transfers-v2, правила 5, 7 и 12) на
 * настоящем PostgreSQL:
 *   - «Исправить количество» и «Отменить передачу»: остаток, автоотгрузка, резерв, события,
 *     повтор, версия, права; снять пометку с операций отменённой передачи нельзя;
 *   - принятое уже передано дальше — 409 со списком номеров на каждом входе портала (правка
 *     приёмки, пометка, снятие, «Сделать основной»); с планшета — сохраняется, у
 *     перемещения предупреждение;
 *   - на одном объекте ship / arrive / link / приёмка и отгрузка / пометка — 409;
 *   - получатель приёмки с планшета — из заявки;
 *   - «Что изменится» обещает ровно то, что проводит подтверждение.
 *
 * Запуск: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5444/<база>
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Transfer } from '@matcheck/contracts';
import type * as Events from '../../src/routes/events.js';
import { sidesBench, type SidesBench } from '../helpers/transfer-sides.js';

vi.mock('../../src/routes/events.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Events>()),
  publishEvent: vi.fn(),
}));

const URL = process.env.TEST_DATABASE_URL;
const suite = URL ? describe : describe.skip;

suite('перемещение: исправление, отмена, зависимые движения (реальный PostgreSQL)', { timeout: 180_000 }, () => {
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
  const status = (r: { statusCode: number; json: () => Record<string, unknown> }) => [r.statusCode, r.json().error];
  const kinds = (t: Transfer) => t.events.map((e) => e.event);

  /** КС сдал на хранение qty. */
  const store = (item: string, qty = '12') =>
    b.pass({
      from: b.side.con(b.ids.ks),
      to: b.side.central(),
      centralCustody: 'owner',
      items: [{ nameRaw: item, qty }],
    });
  const takeBack = (item: string, qty: string) =>
    b.pass({
      from: b.side.central(),
      to: b.side.con(b.ids.ks),
      items: [{ nameRaw: item, qty, holder: { contractorId: b.ids.ks }, fromStorage: true }],
    });

  /** Рейс КС (А) → ФОРТЭКС (Б), принят на qty; дальше ФОРТЭКС отдал next на объекте Б. */
  const chain = async (item: string, next: string) => {
    const { ks, fx, mol2, siteB } = b.ids;
    const first = await b.pass({
      from: b.side.con(ks),
      to: b.side.con(fx, siteB),
      items: [{ nameRaw: item, qty: '12' }],
    });
    const second = await b.pass({
      from: b.side.con(fx, siteB),
      to: b.side.mol(mol2, siteB),
      items: [{ nameRaw: item, qty: next }],
    });
    return { first, second, deliveryId: first.delivery!.id };
  };
  /** Тело правки приёмки, как шлют портал и планшет. */
  const receiptBody = async (deliveryId: string, qty: string, extra: object = {}) => {
    const [d] = (await b.sql`SELECT version, site_id FROM deliveries WHERE id = ${deliveryId}`) as never as [
      { version: number; site_id: string },
    ];
    const lines = (await b.sql`SELECT id, name_raw, unit FROM delivery_items WHERE delivery_id = ${deliveryId} ORDER BY line_no`) as never as {
      id: string;
      name_raw: string;
      unit: string;
    }[];
    return {
      id: deliveryId,
      statusCode: 'confirmed_mol',
      siteId: d.site_id,
      items: lines.map((l, i) => ({ id: l.id, nameRaw: l.name_raw, unit: l.unit, qtyActual: qty, lineNo: i + 1 })),
      baseVersion: d.version,
      ...extra,
    };
  };

  it('сдали 12, вернули 7: сдачу отменить нельзя, исправить на 7 можно, на 6 — нет', async () => {
    const { ks } = b.ids;
    const item = name('Хранение');
    await b.upload(b.con(ks), [{ name: item, qty: '12' }]);
    const put = await store(item);
    const back = await takeBack(item, '7');
    manager();

    const no = await b.act(put.id, 'revoke');
    expect(status(no)).toEqual([409, 'dependent_movements']);
    const body = no.json() as unknown as { message: string; details: { transfers: { displayId: number }[] } };
    expect(body.details.transfers.map((t) => t.displayId)).toEqual([back.displayId]);
    expect(body.message).toContain(`Сначала исправьте перемещение № ${back.displayId}:`);
    expect(body.message).toContain('на хранении получилось бы -7 шт');
    expect(status(await b.correct(put.id, ['6']))).toEqual([409, 'dependent_movements']);
    // Отказ ничего не записал.
    expect(await b.position(b.con(ks), item)).toMatchObject({ qty: '12', stored: { qty: '5' } });
    expect(kinds(await b.card(put.id))).not.toContain('corrected');

    const ok = await b.correct(put.id, ['7']);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(await b.position(b.con(ks), item)).toMatchObject({ qty: '12', free: { qty: '12' }, stored: { qty: '0' } });

    // Отменили возврат — теперь отменяется и сдача.
    expect((await b.act(back.id, 'revoke')).statusCode).toBe(200);
    const gone = await b.act(put.id, 'revoke');
    expect(gone.statusCode, gone.body).toBe(200);
    expect(await b.position(b.con(ks), item)).toMatchObject({ qty: '12', free: { qty: '12' }, stored: { qty: '0' } });
  });

  it('«Исправить количество»: меньше и больше, остаток отправителя, автоотгрузка, повтор, версия', async () => {
    const { ks, fx, mgrA } = b.ids;
    const item = name('Правка');
    await b.upload(b.con(ks), [{ name: item, qty: '12' }]);
    const body = (qty: string) => ({ from: b.side.con(ks), to: b.side.con(fx), items: [{ nameRaw: item, qty }] });
    const t = await b.pass(body('10'), { qty: ['4'] });
    manager();
    const line = t.items[0]!.id;
    const send = (version: number, qty: string) =>
      b.req('POST', `/api/v1/transfers/${t.id}/correct`, {
        version,
        reason: 'пересчитали',
        items: [{ transferItemId: line, qty }],
      });

    expect(status(await send(t.version - 1, '9'))).toEqual([409, 'version_conflict']);
    const up = await send(t.version, '9');
    expect(up.statusCode, up.body).toBe(200);
    const card = up.json() as unknown as Transfer;
    expect(card.items[0]).toMatchObject({ qty: '10', shippedQty: '9', receivedQty: '9' });
    expect(card.events.filter((e) => e.event === 'corrected')).toMatchObject([
      { actor: { id: mgrA }, details: { reason: 'пересчитали', lines: [{ from: '4', to: '9', requested: '10' }] } },
    ]);
    // Повтор узнаётся раньше версии и второй записи не делает.
    expect((await send(t.version, '9')).statusCode).toBe(200);
    expect(kinds(await b.card(t.id)).filter((e) => e === 'corrected')).toHaveLength(1);
    expect([await b.qty(b.con(ks), item), await b.qty(b.con(fx), item)]).toEqual(['3', '9']);

    expect(status(await b.correct(t.id, ['11']))).toEqual([400, 'over_requested']);
    expect(status(await b.correct(t.id, ['0']))).toEqual([400, 'use_revoke']);
    // Остальные 3 ушли другой заявкой — исправить на 10 уже нечем.
    await b.pass(body('3'));
    manager();
    expect(status(await b.correct(t.id, ['10']))).toEqual([409, 'not_enough_stock']);
    expect(await b.qty(b.con(fx), item)).toBe('12');
  });

  it('«Отменить передачу»: заявка отменена, резерва нет, пометку с операций не снять', async () => {
    const { ks, fx, admin } = b.ids;
    const item = name('Отмена');
    await b.upload(b.con(ks), [{ name: item, qty: '12' }]);
    const t = await b.pass({ from: b.side.con(ks), to: b.side.con(fx), items: [{ nameRaw: item, qty: '12' }] });
    manager();
    expect(t.allowedActions).toMatchObject({ correct: true, revoke: true });
    const gone = await b.act(t.id, 'revoke', { reason: 'не тому' });
    expect(gone.statusCode, gone.body).toBe(200);
    expect(gone.json()).toMatchObject({
      state: 'cancelled',
      cancelledReason: 'не тому',
      allowedActions: { correct: false, revoke: false, edit: false, approve: false },
    });
    expect(await b.position(b.con(ks), item)).toMatchObject({ qty: '12', available: '12' });
    expect(await b.qty(b.con(fx), item)).toBe('0');
    // Повтор — тот же ответ, одно событие.
    const again = await b.req('POST', `/api/v1/transfers/${t.id}/revoke`, { version: t.version, reason: 'не тому' });
    expect(again.statusCode, again.body).toBe(200);
    expect(kinds(await b.card(t.id)).filter((e) => e === 'revoked')).toHaveLength(1);
    expect(status(await b.act(t.id, 'correct', { items: [{ transferItemId: t.items[0]!.id, qty: '1' }] }))).toEqual([
      409,
      'transfer_cancelled',
    ]);

    const [ops] = await b.sql`
      SELECT (SELECT bool_and(pending_deletion_at IS NOT NULL) FROM deliveries WHERE transfer_id = ${t.id}) AS d,
             (SELECT bool_and(pending_deletion_at IS NOT NULL) FROM shipments WHERE transfer_id = ${t.id}) AS s,
             (SELECT id FROM shipments WHERE transfer_id = ${t.id} LIMIT 1) AS shipment`;
    expect([ops!.d, ops!.s]).toEqual([true, true]);
    b.as(admin, 'admin');
    const did = t.delivery!.id;
    expect(status(await b.req('POST', `/api/v1/deliveries/${did}/unmark-deletion`, {}))).toEqual([
      409,
      'transfer_cancelled',
    ]);
    expect(status(await b.req('POST', `/api/v1/shipments/${ops!.shipment}/unmark-deletion`, {}))).toEqual([
      409,
      'transfer_cancelled',
    ]);
    const bulk = await b.req('POST', '/api/v1/deliveries/bulk-unmark-deletion', { ids: [did] });
    expect(bulk.json()).toMatchObject({ deleted: [], skipped: [{ id: did, reason: 'transfer_locked' }] });
    // Окончательно удалить можно; заявка остаётся отменённой, остаток тот же.
    const hard = await b.req('DELETE', `/api/v1/deliveries/${did}`);
    expect(hard.statusCode, hard.body).toBe(200);
    expect((await b.card(t.id)).state).toBe('cancelled');
    expect(await b.qty(b.con(ks), item)).toBe('12');
  });

  it('администратор один проводит перемещение на объекте; повторы ничего не добавляют, нехватка запрещена', async () => {
    const { ks, fx, admin } = b.ids;
    const item = name('Один админ');
    await b.upload(b.con(ks), [{ name: item, qty: '10' }]);
    b.as(admin, 'admin');
    const body = { from: b.side.con(ks), to: b.side.con(fx), items: [{ nameRaw: item, qty: '7' }] };
    const { id, res } = await b.create(body);
    expect(res.statusCode, res.body).toBe(200);

    // Без согласования передачи нет и у администратора: это отдельный шаг.
    const early = await b.receive(id);
    expect(status(early)).toEqual([409, 'not_approved']);
    expect(early.body).not.toContain('другой сотрудник');

    const approve = async () =>
      b.req('POST', `/api/v1/transfers/${id}/approve`, { version: (await b.card(id)).version });
    expect((await approve()).statusCode).toBe(200);
    expect((await approve()).statusCode).toBe(200);

    const done = {
      deliveryId: randomUUID(),
      version: (await b.card(id)).version,
      items: (await b.card(id)).items.map((i) => ({ transferItemId: i.id, qty: i.qty })),
    };
    for (let i = 0; i < 2; i++) {
      const r = await b.req('POST', `/api/v1/transfers/${id}/receive`, done);
      expect(r.statusCode, r.body).toBe(200);
    }
    const t = await b.card(id);
    expect(t.state).toBe('received');
    expect(kinds(t).filter((e) => e === 'approved' || e === 'received')).toEqual(['approved', 'received']);
    expect([await b.qty(b.con(ks), item), await b.qty(b.con(fx), item)]).toEqual(['3', '7']);

    // Осталось 3: второй раз 7 не согласовать.
    b.as(admin, 'admin');
    const more = await b.create(body);
    const refused =
      more.res.statusCode === 200
        ? await b.req('POST', `/api/v1/transfers/${more.id}/approve`, { version: (await b.card(more.id)).version })
        : more.res;
    expect(refused.statusCode, refused.body).toBe(409);
    expect([await b.qty(b.con(ks), item), await b.qty(b.con(fx), item)]).toEqual(['3', '7']);
  });

  it('исправить и отменить может менеджер и администратор; между объектами — в карточке приёмки', async () => {
    const { ks, fx, kppA, siteA, siteB, admin } = b.ids;
    const here = await b.pass({ from: b.side.con(ks), to: b.side.con(fx), items: [{ nameRaw: name('Права'), qty: '2' }] });
    b.as(kppA, 'inspector_kpp', { siteId: siteA });
    for (const action of ['correct', 'revoke'] as const) {
      const res = await b.req('POST', `/api/v1/transfers/${here.id}/${action}`, {
        version: here.version,
        reason: 'x',
        items: [{ transferItemId: here.items[0]!.id, qty: '1' }],
      });
      expect(res.statusCode, action).toBe(403);
    }
    b.as(admin, 'admin');
    expect((await b.correct(here.id, ['1'])).statusCode).toBe(200);

    const far = await b.pass({ from: b.side.con(ks), to: b.side.con(fx, siteB), items: [{ nameRaw: name('Рейс'), qty: '2' }] });
    manager();
    expect(status(await b.act(far.id, 'revoke'))).toEqual([409, 'correct_in_delivery']);
    expect(far.allowedActions).toMatchObject({ correct: false, revoke: false });
    const open = await b.created({ from: b.side.con(ks), to: b.side.con(fx), items: [{ nameRaw: name('Рано'), qty: '2' }] });
    expect(status(await b.act(open.id, 'revoke'))).toEqual([409, 'not_received']);
  });

  it('приёмка рейса, материал которой передан дальше: портал — отказ на каждом входе', async () => {
    const { ks, fx, siteB, admin } = b.ids;
    const item = name('Цепочка');
    await b.upload(b.con(ks), [{ name: item, qty: '12' }]);
    const { first, second, deliveryId } = await chain(item, '10');
    b.as(admin, 'admin');

    const edit = await b.req('POST', '/api/v1/deliveries', await receiptBody(deliveryId, '7'));
    expect(status(edit)).toEqual([409, 'dependent_movements']);
    expect((edit.json() as unknown as { message: string }).message).toContain(`Сначала исправьте перемещение № ${second.displayId}:`);
    const mark = await b.req('POST', `/api/v1/deliveries/${deliveryId}/mark-deletion`, {});
    expect(status(mark)).toEqual([409, 'dependent_movements']);
    const bulk = await b.req('POST', '/api/v1/deliveries/bulk-mark-deletion', { ids: [deliveryId] });
    expect(bulk.json()).toMatchObject({ deleted: [], skipped: [{ id: deliveryId, reason: 'transfer_locked' }] });
    expect(await b.qty(b.con(fx), item, siteB)).toBe('2');
    expect((await b.card(first.id)).state).toBe('received');

    // Хватает — правка проходит.
    const ok = await b.req('POST', '/api/v1/deliveries', await receiptBody(deliveryId, '10'));
    expect(ok.statusCode, ok.body).toBe(200);
    expect(await b.qty(b.con(fx), item, siteB)).toBe('0');
    // Передачу дальше отменили — приёмку можно удалить.
    expect((await b.act(second.id, 'revoke')).statusCode).toBe(200);
    expect((await b.req('POST', `/api/v1/deliveries/${deliveryId}/mark-deletion`, {})).statusCode).toBe(200);
    expect(await b.qty(b.con(ks), item)).toBe('12');
  });

  it('«Сделать основной» с меньшим количеством — отказ, если не хватит на переданное дальше', async () => {
    const { ks, siteB, kppB } = b.ids;
    const item = name('Основная');
    await b.upload(b.con(ks), [{ name: item, qty: '12' }]);
    const { first, second } = await chain(item, '10');
    // Второе оформление той же заявки с планшета, принято 5.
    const dup = randomUUID();
    b.asMobile(kppB, siteB);
    const res = await b.req('POST', '/api/v1/deliveries', {
      id: dup,
      statusCode: 'confirmed_mol',
      siteId: siteB,
      transferId: first.id,
      items: [{ nameRaw: item, unit: 'шт', qtyActual: '5', lineNo: 1, transferItemId: first.items[0]!.id }],
    });
    expect(res.statusCode, res.body).toBe(200);
    manager();
    const card = await b.card(first.id);
    expect(card.flags).toMatchObject({ hasDuplicate: true, stockWarning: false });
    const swap = await b.req('POST', `/api/v1/transfers/${first.id}/make-primary`, {
      side: 'delivery',
      operationId: dup,
    });
    expect(status(swap)).toEqual([409, 'dependent_movements']);
    expect((swap.json() as unknown as { message: string }).message).toContain(`Сначала исправьте перемещение № ${second.displayId}:`);
  });

  it('факт с планшета не отклоняется: сохраняется, у перемещения предупреждение до правки менеджером', async () => {
    const { ks, fx, siteB, kppB } = b.ids;
    const item = name('Планшет');
    await b.upload(b.con(ks), [{ name: item, qty: '12' }]);
    const { first, second, deliveryId } = await chain(item, '10');
    // Правка приёмки, которую планшет сам подтвердил: предыдущее подтверждение — его.
    await b.sql`UPDATE transfer_events SET source = 'tablet' WHERE transfer_id = ${first.id} AND event = 'received'`;
    const body = await receiptBody(deliveryId, '7');
    b.asMobile(kppB, siteB);
    const res = await b.req('POST', '/api/v1/deliveries', body);
    expect(res.statusCode, res.body).toBe(200);
    manager();
    const card = await b.card(first.id);
    expect(card.items[0]!.receivedQty).toBe('7');
    expect(card.flags.stockWarning).toBe(true);
    const warning = card.events.find((e) => e.event === 'stock_warning')!;
    expect(warning.details).toMatchObject({ transfers: [{ displayId: second.displayId }] });
    expect(warning.details.text).toContain('получилось бы -3 шт');
    const list = async () =>
      ((await b.req('GET', `/api/v1/transfers?bucket=all&item=${encodeURIComponent(item)}`)).json() as unknown as {
        items: Transfer[];
      }).items.find((t) => t.id === first.id)!;
    expect((await list()).flags.stockWarning).toBe(true);
    // Менеджер исправил — предупреждение ушло.
    const fixed = await b.req('POST', '/api/v1/deliveries', await receiptBody(deliveryId, '12'));
    expect(fixed.statusCode, fixed.body).toBe(200);
    expect((await b.card(first.id)).flags.stockWarning).toBe(false);
    expect((await list()).flags.stockWarning).toBe(false);
    expect(await b.qty(b.con(fx), item, siteB)).toBe('2');
  });

  it('на одном объекте КПП-пути нет ни на одном входе', async () => {
    const { ks, fx, siteA, kppA, admin } = b.ids;
    const t = await b.created({ from: b.side.con(ks), to: b.side.con(fx), items: [{ nameRaw: name('Без рейса'), qty: '2' }] });
    expect((await b.approve(t.id)).statusCode).toBe(200);
    const line = t.items[0]!;
    const no = [409, 'same_site_no_trip'];
    const row = { nameRaw: line.nameRaw, unit: 'шт', qtyActual: '2', lineNo: 1, transferItemId: line.id };
    const [statusRow] = await b.sql`SELECT id FROM statuses WHERE entity_type = 'delivery' AND code = 'filled'`;
    const loose = randomUUID();
    await b.sql`INSERT INTO deliveries (id, site_id, status_id, arrived_at, version) VALUES (${loose}, ${siteA}, ${statusRow!.id}, now(), 1)`;

    const portal = async () => {
      const T = `/api/v1/transfers/${t.id}`;
      expect(status(await b.req('POST', `${T}/ship`, { shipmentId: randomUUID(), items: [{ transferItemId: line.id, qty: '2' }] })), 'ship').toEqual(no);
      expect(status(await b.req('POST', `${T}/arrive`, { deliveryId: randomUUID() })), 'arrive').toEqual(no);
      expect(status(await b.req('POST', `${T}/link`, { side: 'delivery', operationId: loose })), 'link').toEqual(no);
    };
    const operations = async (who: string) => {
      expect(
        status(await b.req('POST', '/api/v1/deliveries', { id: randomUUID(), statusCode: 'confirmed_mol', siteId: siteA, transferId: t.id, items: [row] })),
        `приёмка, ${who}`,
      ).toEqual(no);
      expect(
        status(await b.req('POST', '/api/v1/shipments', { id: randomUUID(), statusCode: 'shipped', kind: 'contractor', siteId: siteA, purpose: 'Перемещение на объект', transferId: t.id, items: [row] })),
        `отгрузка, ${who}`,
      ).toEqual(no);
    };
    manager();
    await portal();
    await operations('портал');
    // Планшету такие заявки не приходят, но его факт не теряется: обычная запись без связи.
    b.asMobile(kppA, siteA);
    const fact = randomUUID();
    const saved = await b.req('POST', '/api/v1/deliveries', { id: fact, statusCode: 'confirmed_mol', siteId: siteA, transferId: t.id, items: [row] });
    expect(saved.statusCode, saved.body).toBe(200);
    const [free] = await b.sql`SELECT transfer_id FROM deliveries WHERE id = ${fact}`;
    expect(free!.transfer_id).toBeNull();
    manager();

    const done = await b.receive(t.id);
    expect(done.statusCode, done.body).toBe(200);
    b.as(admin, 'admin');
    const did = (done.json() as unknown as Transfer).delivery!.id;
    const [s] = await b.sql`SELECT id, version FROM shipments WHERE transfer_id = ${t.id}`;
    expect(status(await b.req('POST', '/api/v1/deliveries', await receiptBody(did, '1'))), 'правка приёмки').toEqual(no);
    expect(status(await b.req('POST', `/api/v1/deliveries/${did}/mark-deletion`, {})), 'пометка приёмки').toEqual(no);
    expect(status(await b.req('POST', `/api/v1/shipments/${s!.id}/mark-deletion`, {})), 'пометка отгрузки').toEqual(no);
    for (const [kind, id] of [
      ['deliveries', did],
      ['shipments', s!.id as string],
    ] as const) {
      const bulk = await b.req('POST', `/api/v1/${kind}/bulk-mark-deletion`, { ids: [id] });
      expect(bulk.json(), kind).toMatchObject({ deleted: [], skipped: [{ id, reason: 'transfer_locked' }] });
    }
    const [{ n: count }] = (await b.sql`SELECT count(*)::int AS n FROM deliveries WHERE transfer_id = ${t.id}`) as never as [{ n: number }];
    expect(count).toBe(1);
  });

  it('приёмка с планшета: получатель — из заявки, а не из формы', async () => {
    const { ks, fx, mol2, mol3, siteB, kppB, opFx } = b.ids;
    const recipient = async (id: string) => {
      const [d] = await b.sql`SELECT recipient_mol_id, contractor_id FROM deliveries WHERE id = ${id}`;
      return { ...d };
    };
    const send = async (to: object, extra: object) => {
      const t = await b.created({ from: b.side.con(ks), to, items: [{ nameRaw: name('Получатель'), qty: '2' }] });
      expect((await b.approve(t.id)).statusCode).toBe(200);
      const id = randomUUID();
      b.asMobile(kppB, siteB);
      const row = { nameRaw: t.items[0]!.nameRaw, unit: 'шт', lineNo: 1, transferItemId: t.items[0]!.id };
      const base = { id, siteId: siteB, transferId: t.id };
      const first = await b.req('POST', '/api/v1/deliveries', { ...base, ...extra, statusCode: 'filled', items: [{ ...row, qtyPlanned: '2' }] });
      expect(first.statusCode, first.body).toBe(200);
      const [line] = await b.sql`SELECT id FROM delivery_items WHERE delivery_id = ${id}`;
      // Второй этап: поле получателя пустое — прежнего не стирает.
      const second = await b.req('POST', '/api/v1/deliveries', {
        id,
        siteId: siteB,
        statusCode: 'confirmed_mol',
        items: [{ ...row, id: line!.id, qtyActual: '2' }],
        baseVersion: 1,
      });
      expect(second.statusCode, second.body).toBe(200);
      return recipient(id);
    };
    expect(await send(b.side.mol(mol2, siteB), {})).toEqual({ recipient_mol_id: mol2, contractor_id: null });
    expect(await send(b.side.mol(mol2, siteB), { recipientMolId: mol3 })).toEqual({ recipient_mol_id: mol2, contractor_id: null });
    expect(await send(b.side.con(fx, siteB), { recipientMolId: mol3 })).toEqual({ recipient_mol_id: null, contractor_id: opFx });
  });

  it('«Что изменится» совпадает с проведённым — и в форме, и у подтверждающего', async () => {
    const { ks, fx, mol2, siteA, siteB, mgrB } = b.ids;
    for (const to of [siteA, siteB]) {
      const item = name('Обещано');
      await b.upload(b.con(ks), [{ name: item, qty: '12' }]);
      const body = {
        from: b.side.con(ks),
        to: b.side.con(fx, to),
        viaCentral: true,
        viaSiteId: siteA,
        viaMolId: mol2,
        centralCustody: 'su10',
        items: [{ nameRaw: item, qty: '9' }],
      };
      manager();
      const form = await b.preview(body);
      expect(form.res.statusCode, form.res.body).toBe(200);
      expect(form.body.lines).toMatchObject([{ status: 'ok', available: '12' }]);
      // «Через склад» — пометка: третьего держателя в «Что изменится» нет.
      const seen = form.body.changes.map((c) => [c.holder?.id, c.site.id, c.qty.before, c.qty.after, c.qty.delta]);
      expect(seen).toEqual([
        [ks, siteA, '12', '3', '-9'],
        [fx, to, '0', '9', '9'],
      ]);
      const t = await b.created(body);
      expect((await b.approve(t.id)).statusCode).toBe(200);
      b.as(mgrB);
      const cut = await b.req('POST', `/api/v1/transfers/${t.id}/preview`, {
        items: [{ transferItemId: t.items[0]!.id, qty: '5' }],
      });
      expect(cut.statusCode, cut.body).toBe(200);
      const promised = (cut.json() as unknown as { changes: { qty: { after: string } }[] }).changes.map((c) => c.qty.after);
      expect(promised).toEqual(['7', '5']);
      expect((await b.receive(t.id, ['5'])).statusCode).toBe(200);
      expect([await b.qty(b.con(ks), item), await b.qty(b.con(fx), item, to)]).toEqual(promised);
      expect(status(await b.req('POST', `/api/v1/transfers/${t.id}/preview`, {}))).toEqual([409, 'already_received']);
    }
  });

  it('предпросмотр: хранение, чужой остаток скрыт от инспектора, ничего не пишет', async () => {
    const { ks, siteA, kppA } = b.ids;
    const item = name('Просмотр');
    await b.upload(b.con(ks), [{ name: item, qty: '12' }]);
    manager();
    const [{ n: before }] = (await b.sql`SELECT count(*)::int AS n FROM transfers`) as never as [{ n: number }];
    const body = { from: b.side.con(ks), to: b.side.central(), centralCustody: 'owner', items: [{ nameRaw: item, qty: '5' }] };
    const p = await b.preview(body);
    expect(p.body.changes).toMatchObject([
      { holder: { id: ks }, qty: { before: '12', after: '12', delta: '0' }, stored: { before: '0', after: '5', delta: '5' } },
    ]);
    const [{ n: after }] = (await b.sql`SELECT count(*)::int AS n FROM transfers`) as never as [{ n: number }];
    expect(after).toBe(before);

    const t = await b.created(body);
    expect((await b.approve(t.id)).statusCode).toBe(200);
    b.as(kppA, 'inspector_kpp', { siteId: siteA });
    const seen = await b.req('POST', `/api/v1/transfers/${t.id}/preview`, {});
    expect(seen.statusCode, seen.body).toBe(200);
    expect(seen.json()).toMatchObject({
      changes: [{ qty: { before: null, after: null, delta: '0' }, stored: { before: null, after: null, delta: '5' } }],
    });
    expect((await b.preview(body)).res.statusCode).toBe(403);
  });
});
