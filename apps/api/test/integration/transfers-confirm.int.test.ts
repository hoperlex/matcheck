/**
 * Подтверждает получатель (решения владельца 25.12.2026) — на настоящем PostgreSQL.
 *
 *   - кто решает: получатель-МОЛ и получатель-подрядчик, менеджер и «Мониторинг» (не свою),
 *     админ; отправитель, посторонний, МОЛ склада и вторая учётка того же подрядчика — нет;
 *   - «Подтвердить передачу»: согласование и передача одной записью; повтор и два
 *     одновременных нажатия — одна приёмка и одна отгрузка; отказ не оставляет следов;
 *   - остаток: проверяется подтверждённое количество; получатель чужих чисел не видит ни в
 *     предпросмотре, ни в тексте и подробностях отказа;
 *   - самому себе: сразу «Согласовано», только если вся заявка есть в остатках; правка,
 *     отмена, повтор создания; после отгрузки — заперто; видно планшету;
 *   - гонки «подтвердить / отклонить / изменить»: побеждает один, второй ничего не пишет;
 *   - счётчик и фильтр «ждут меня» совпадают с кнопками; воронки «От кого», «Кому», «Номер».
 *
 * Запуск: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5444/<база>
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Transfer, TransferListResponse, TransferPreviewResponse } from '@matcheck/contracts';
import type * as Events from '../../src/routes/events.js';
import { sidesBench, type Line, type SidesBench } from '../helpers/transfer-sides.js';

vi.mock('../../src/routes/events.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Events>()),
  publishEvent: vi.fn(),
}));

const URL = process.env.TEST_DATABASE_URL;
const suite = URL ? describe : describe.skip;

suite('подтверждает получатель (реальный PostgreSQL)', { timeout: 180_000 }, () => {
  let b: SidesBench;
  let n = 0;
  const name = (s: string) => b.P(`${s} ${++n}`);
  /** Остатки: одна загрузка на держателя, у каждого теста — своя позиция. */
  const stock = Array.from({ length: 60 }, (_, i) => i);
  const molItem = (i: number) => b.P(`Кабель МОЛ ${i}`);
  const ksItem = (i: number) => b.P(`Кабель КС ${i}`);
  let nextItem = 0;

  let sender: () => void;
  let recipient: () => void;
  let outsider: () => void;
  let ksOne: () => void;
  let ksTwo: () => void;
  let fxUser: () => void;
  let monitor: () => void;

  beforeAll(async () => {
    b = await sidesBench(URL!);
    const { mol1, mol2, mol3, ks, fx } = b.ids;
    await b.upload(b.mol(mol1), stock.map((i) => ({ name: molItem(i), qty: '100' })));
    await b.upload(b.con(ks), stock.map((i) => ({ name: ksItem(i), qty: '100' })));
    sender = await b.user('member', { molId: mol1 });
    recipient = await b.user('member', { molId: mol2 });
    outsider = await b.user('member', { molId: mol3 });
    ksOne = await b.user('member', { contractorId: ks });
    ksTwo = await b.user('member', { contractorId: ks }, 'второй');
    fxUser = await b.user('member', { contractorId: fx });
    monitor = await b.user('monitor');
  });
  afterAll(async () => {
    await b?.close();
  });

  const ok = async (p: ReturnType<SidesBench['req']>) => {
    const res = await p;
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as unknown as Transfer;
  };
  const refused = async (p: ReturnType<SidesBench['req']>, status: number, error: string) => {
    const res = await p;
    expect({ status: res.statusCode, error: res.json().error }, res.body).toEqual({ status, error });
    return res.json() as unknown as { message: string; details?: Record<string, unknown> };
  };
  /** Заявка от имени того, кто сейчас вошёл. */
  const send = async (from: object, to: object, items: Line[]) =>
    ok(b.create({ from, to, items }).then((r) => r.res));
  /** МОЛ-отправитель → МОЛ-получатель; на объекте или между объектами. */
  const toMol2 = async (o: { away?: boolean; qty?: string; item?: string } = {}) => {
    sender();
    const item = o.item ?? molItem(nextItem++);
    const t = await send(
      b.side.mol(b.ids.mol1),
      b.side.mol(b.ids.mol2, o.away ? b.ids.siteB : b.ids.siteA),
      [{ nameRaw: item, qty: o.qty ?? '10' }],
    );
    return { t, item };
  };
  const confirmBody = (t: Transfer, qty?: string, extra: object = {}) => ({
    deliveryId: randomUUID(),
    version: t.version,
    items: t.items.map((i) => ({ transferItemId: i.id, qty: qty ?? i.qty })),
    ...extra,
  });
  const confirm = (t: Transfer, qty?: string, extra: object = {}) =>
    b.req('POST', `/api/v1/transfers/${t.id}/confirm`, confirmBody(t, qty, extra));
  const approve = (t: Transfer) =>
    b.req('POST', `/api/v1/transfers/${t.id}/approve`, { version: t.version });
  const reject = (t: Transfer) =>
    b.req('POST', `/api/v1/transfers/${t.id}/reject`, { reason: 'не моё' });

  /** Всё, что подтверждение могло записать. */
  const trace = async (id: string) => {
    const [row] = await b.sql<
      { version: number; state: string; approved: boolean; d: number; s: number; e: number }[]
    >`SELECT t.version, t.state, t.approved_at IS NOT NULL AS approved,
             (SELECT count(*)::int FROM deliveries WHERE transfer_id = t.id) AS d,
             (SELECT count(*)::int FROM shipments WHERE transfer_id = t.id) AS s,
             (SELECT count(*)::int FROM transfer_events WHERE transfer_id = t.id) AS e
        FROM transfers t WHERE t.id = ${id}`;
    return { ...row! };
  };

  describe('кто подтверждает', () => {
    it('получатель-МОЛ: на объекте — «Подтвердить передачу», между объектами — «Подтвердить»', async () => {
      const here = await toMol2();
      expect(here.t.allowedActions).toMatchObject({ approve: false, confirm: false, reject: false });
      recipient();
      expect((await b.card(here.t.id)).allowedActions).toMatchObject({
        edit: false,
        approve: true,
        confirm: true,
        reject: true,
        cancel: false,
        correct: false,
        revoke: false,
      });
      expect((await ok(confirm(here.t))).state).toBe('received');

      const away = await toMol2({ away: true });
      recipient();
      expect((await b.card(away.t.id)).allowedActions).toMatchObject({ approve: true, confirm: false });
      await refused(confirm(away.t), 409, 'not_same_site');
      const approved = await ok(approve(away.t));
      expect(approved.state).toBe('approved');
      expect(approved.allowedActions).toMatchObject({ approve: false, confirm: false, reject: false });
    });

    it('отправитель, посторонний и «Пользователь» без привязки — нет', async () => {
      const { t } = await toMol2();
      const before = await trace(t.id);
      sender();
      await refused(confirm(t), 403, 'self_approval');
      await refused(approve(t), 403, 'self_approval');
      await refused(reject(t), 403, 'self_approval');
      outsider();
      await refused(confirm(t), 404, 'not_found');
      b.as(randomUUID(), 'member');
      await refused(confirm(t), 404, 'not_found');
      // Инспектор объекта передачу на месте не решает.
      b.as(b.ids.kppA, 'inspector_kpp', { siteId: b.ids.siteA });
      expect((await confirm(t)).statusCode).toBe(403);
      expect(await trace(t.id)).toEqual(before);
    });

    it('получатель-подрядчик подтверждает и отклоняет направленное ему', async () => {
      sender();
      const item = molItem(nextItem++);
      const one = await send(b.side.mol(b.ids.mol1), b.side.con(b.ids.fx), [{ nameRaw: item, qty: '3' }]);
      const two = await send(b.side.mol(b.ids.mol1), b.side.con(b.ids.fx), [{ nameRaw: item, qty: '2' }]);
      fxUser();
      expect((await ok(confirm(one))).state).toBe('received');
      const no = await ok(reject(two));
      expect(no.state).toBe('rejected');
      expect(no.rejectedReason).toBe('не моё');
      const again = await trace(two.id);
      await ok(reject(two));
      expect(await trace(two.id)).toEqual(again);
      expect(await b.qty(b.con(b.ids.fx), item)).toBe('3');
      expect(await b.qty(b.mol(b.ids.mol1), item)).toBe('97');
    });

    it('«Мониторинг» — и свою; менеджер — не свою; без выданных прав исправление «Мониторингу» закрыто', async () => {
      const { t } = await toMol2();
      monitor();
      expect((await b.card(t.id)).allowedActions).toMatchObject({
        approve: true,
        confirm: true,
        reject: true,
        cancel: false,
        correct: false,
        revoke: false,
      });
      expect((await ok(confirm(t))).state).toBe('received');
      // Стенд без матрицы прав: маршруты создания, исправления и отмены закрыты списком ролей.
      // С выданными правами — transfers-monitor.int.
      await refused(b.correct(t.id, ['5']), 403, 'forbidden');
      await refused(b.act(t.id, 'revoke'), 403, 'forbidden');

      const mine = await toMol2();
      monitor();
      await b.sql`UPDATE transfers SET created_by_user_id = ${b.me().id} WHERE id = ${mine.t.id}`;
      expect((await b.card(mine.t.id)).allowedActions).toMatchObject({ approve: true, confirm: true, reject: true });
      expect((await ok(confirm(mine.t))).state).toBe('received');

      const own = await b.created({
        from: b.side.mol(b.ids.mol1),
        to: b.side.mol(b.ids.mol2),
        items: [{ nameRaw: molItem(nextItem++), qty: '1' }],
      });
      await refused(confirm(own), 403, 'self_approval');
      b.as(b.ids.mgrB);
      expect((await ok(confirm(own))).state).toBe('received');
    });

    it('Центральный склад: МОЛ склада как «Пользователь» не подтверждает, менеджер — да', async () => {
      const t = await b.created({
        from: b.side.mol(b.ids.mol1),
        to: b.side.central(b.ids.siteA, b.ids.mol2),
        items: [{ nameRaw: molItem(nextItem++), qty: '1' }],
      });
      recipient();
      expect((await b.card(t.id)).allowedActions).toMatchObject({ approve: false, confirm: false });
      await refused(confirm(t), 403, 'not_recipient');
      b.as(b.ids.mgrB);
      expect((await ok(confirm(t))).state).toBe('received');
    });

    it('вторая учётка того же подрядчика не подтверждает его перемещение самому себе', async () => {
      ksOne();
      const t = await send(b.side.con(b.ids.ks), b.side.con(b.ids.ks, b.ids.siteB), [
        { nameRaw: ksItem(nextItem++), qty: '500' },
      ]);
      expect(t.state).toBe('requested');
      ksTwo();
      expect((await b.card(t.id)).allowedActions).toMatchObject({ approve: false, reject: false });
      await refused(approve(t), 403, 'self_transfer');
      await refused(reject(t), 403, 'self_transfer');
      expect((await trace(t.id)).approved).toBe(false);
      monitor();
      expect((await ok(approve(t))).state).toBe('approved');
    });

    it('МОЛ получателя и «за кем числится» меняют админ, менеджер, «Мониторинг» — не получатель', async () => {
      const { t } = await toMol2();
      const before = await trace(t.id);
      recipient();
      await refused(confirm(t, undefined, { toMolId: b.ids.mol3 }), 403, 'quantity_only');
      expect(await trace(t.id)).toEqual(before);
      b.as(b.ids.mgrB);
      const done = await ok(confirm(t, undefined, { toMolId: b.ids.mol3 }));
      expect(done.to.mol?.id).toBe(b.ids.mol3);
    });
  });

  describe('«Подтвердить передачу» одной кнопкой', () => {
    it('одна приёмка, одна отгрузка, остатки верны; повтор ничего не добавляет', async () => {
      const { t, item } = await toMol2();
      recipient();
      const body = confirmBody(t, '7');
      const path = `/api/v1/transfers/${t.id}/confirm`;
      const done = await ok(b.req('POST', path, body));
      expect(done).toMatchObject({ state: 'received', flags: { discrepancy: true } });
      const after = await trace(t.id);
      expect(after).toMatchObject({ state: 'received', approved: true, d: 1, s: 1 });

      // Повтор того же запроса — версия в нём уже старая.
      await ok(b.req('POST', path, body));
      // Второе окно: те же количества, другой id приёмки.
      await ok(confirm(t, '7'));
      expect(await trace(t.id)).toEqual(after);
      await refused(confirm(t, '8'), 409, 'already_received');
      expect(await trace(t.id)).toEqual(after);

      expect(await b.qty(b.mol(b.ids.mol1), item)).toBe('93');
      expect(await b.qty(b.mol(b.ids.mol2), item)).toBe('7');

      // В истории для людей остаётся одна запись о передаче: две другие помечены.
      const visible = done.events.filter((e) => e.details.auto !== true && e.details.withReceipt !== true);
      expect(visible.map((e) => e.event)).toEqual(['created', 'received']);
    });

    it('два одновременных нажатия — одна приёмка', async () => {
      const { t, item } = await toMol2();
      recipient();
      const [one, two] = await Promise.all([confirm(t), confirm(t)]);
      expect([one!.statusCode, two!.statusCode]).toEqual([200, 200]);
      expect(await trace(t.id)).toMatchObject({ state: 'received', d: 1, s: 1 });
      expect(await b.qty(b.mol(b.ids.mol2), item)).toBe('10');
    });

    it('заявлено 100, осталось 60: принять 100 нельзя и ничего не записано, 50 — можно', async () => {
      const { mol3 } = b.ids;
      const item = name('Труба');
      const first = await b.upload(b.mol(mol3), [{ name: item, qty: '100' }]);
      outsider();
      const t = await send(b.side.mol(mol3), b.side.mol(b.ids.mol2), [{ nameRaw: item, qty: '100' }]);
      await b.dropUpload(first);
      const second = await b.upload(b.mol(mol3), [{ name: item, qty: '60' }]);
      const before = await trace(t.id);

      recipient();
      const no = await refused(confirm(t), 409, 'not_enough_stock');
      expect(no.message).toBe(`${item}: у отправителя числится меньше, чем указано`);
      expect(no.details).toEqual({ lines: [{ lineNo: 1, fromStorage: false }] });
      expect(await trace(t.id)).toEqual(before);
      // Согласовать целиком — тот же отказ и тоже без чисел.
      expect((await refused(approve(t), 409, 'not_enough_stock')).message).toBe(no.message);
      expect(await trace(t.id)).toEqual(before);

      monitor();
      expect((await refused(confirm(t), 409, 'not_enough_stock')).message).toBe(
        `${item}: доступно 60, указано 100`,
      );

      recipient();
      expect((await ok(confirm(t, '50'))).state).toBe('received');
      expect(await b.qty(b.mol(mol3), item)).toBe('10');
      await b.dropUpload(second);
    });

    it('все нули, не все строки, больше заявленного, старая версия — отказ без следов', async () => {
      const { t } = await toMol2();
      const before = await trace(t.id);
      recipient();
      const zero = await refused(confirm(t, '0'), 400, 'nothing_received');
      expect(zero.message).toContain('Отклонить');
      await refused(confirm(t, '11'), 400, 'over_requested');
      await refused(confirm(t, undefined, { items: [{ transferItemId: t.items[0]!.id, qty: null }] }), 400, 'unchecked_lines');
      await refused(confirm(t, undefined, { version: 7 }), 409, 'version_conflict');
      expect(await trace(t.id)).toEqual(before);

      // Прежним маршрутом (открытая старая вкладка) пустую передачу тоже не записать.
      b.as(b.ids.mgrB);
      await ok(approve(t));
      const mid = await trace(t.id);
      await refused(b.receive(t.id, ['0']), 400, 'nothing_received');
      expect(await trace(t.id)).toEqual(mid);
    });

    it('согласованную со старой вкладки получатель завершает той же кнопкой, отправитель — нет', async () => {
      const { t } = await toMol2();
      b.as(b.ids.mgrB);
      const approved = await ok(approve(t));
      sender();
      await refused(confirm(approved), 403, 'self_approval');
      recipient();
      const fresh = await b.card(t.id);
      expect(fresh.allowedActions).toMatchObject({ approve: false, confirm: true, reject: false });
      const done = await ok(confirm(fresh));
      expect(done.state).toBe('received');
      expect(await trace(t.id)).toMatchObject({ d: 1, s: 1 });
    });

    it('поздний повтор после «Отменить передачу» ничего не создаёт', async () => {
      const { t, item } = await toMol2();
      recipient();
      const body = confirmBody(t);
      await ok(b.req('POST', `/api/v1/transfers/${t.id}/confirm`, body));
      b.as(b.ids.mgrB);
      await ok(b.act(t.id, 'revoke'));
      const after = await trace(t.id);
      recipient();
      await refused(b.req('POST', `/api/v1/transfers/${t.id}/confirm`, body), 409, 'transfer_closed');
      expect(await trace(t.id)).toEqual(after);
      expect(await b.qty(b.mol(b.ids.mol1), item)).toBe('100');
      expect(await b.qty(b.mol(b.ids.mol2), item)).toBe('0');
    });
  });

  describe('гонки: побеждает один', () => {
    it('«Подтвердить» и «Отклонить» одновременно', async () => {
      for (let i = 0; i < 4; i++) {
        const { t } = await toMol2();
        recipient();
        const pair = i % 2 ? [confirm(t), reject(t)] : [reject(t), confirm(t)];
        const res = await Promise.all(pair);
        const [c, r] = i % 2 ? res : [res[1]!, res[0]!];
        const end = await trace(t.id);
        if (c!.statusCode === 200) {
          expect(r!.statusCode).toBe(409);
          expect(end).toMatchObject({ state: 'received', d: 1, s: 1 });
        } else {
          expect([c!.statusCode, c!.json().error, r!.statusCode]).toEqual([409, 'transfer_closed', 200]);
          expect(end).toMatchObject({ state: 'rejected', approved: false, d: 0, s: 0 });
        }
      }
    });

    it('«Подтвердить» и правка автора: подтверждается ровно то, что видел получатель', async () => {
      for (let i = 0; i < 4; i++) {
        const { t, item } = await toMol2();
        const edit = () => {
          sender();
          return b.req('PATCH', `/api/v1/transfers/${t.id}`, {
            from: b.side.mol(b.ids.mol1),
            to: b.side.mol(b.ids.mol2),
            items: [{ id: t.items[0]!.id, nameRaw: item, unit: 'шт', qty: '4' }],
            baseVersion: t.version,
          });
        };
        const sure = () => {
          recipient();
          return confirm(t);
        };
        // Пользователь берётся в момент запроса: запускаем строго по очереди, ждём вместе.
        const first = i % 2 ? edit() : sure();
        await new Promise((r) => setTimeout(r, 5));
        const second = i % 2 ? sure() : edit();
        const [x, y] = await Promise.all([first, second]);
        const [e, c] = i % 2 ? [x!, y!] : [y!, x!];
        const end = await trace(t.id);
        if (c.statusCode === 200) {
          expect(e.statusCode).toBe(409);
          expect(end).toMatchObject({ state: 'received', d: 1, s: 1 });
        } else {
          expect([c.statusCode, c.json().error, e.statusCode]).toEqual([409, 'version_conflict', 200]);
          expect(end).toMatchObject({ state: 'requested', approved: false, d: 0, s: 0 });
        }
      }
    });
  });

  describe('чужой остаток', () => {
    const preview = async (t: Transfer) => {
      const res = await b.req('POST', `/api/v1/transfers/${t.id}/preview`, {});
      expect(res.statusCode, res.body).toBe(200);
      return res.json() as unknown as TransferPreviewResponse;
    };

    it('получателю — статус строки и свои «было → станет»; «Мониторингу» — всё', async () => {
      const { t } = await toMol2({ away: true, qty: '150' });
      recipient();
      const mine = await preview(t);
      expect(mine.lines[0]).toMatchObject({ status: 'not_enough', available: null, candidates: [] });
      expect(mine.changes.find((c) => c.holder?.id === b.ids.mol1)!.qty).toEqual({
        before: null,
        after: null,
        delta: '-150',
      });
      expect(mine.changes.find((c) => c.holder?.id === b.ids.mol2)!.qty).toEqual({
        before: '0',
        after: '150',
        delta: '150',
      });
      sender();
      expect((await preview(t)).lines[0]!.available).toBe('100');
      monitor();
      expect((await preview(t)).lines[0]!.available).toBe('100');
      b.as(b.ids.kppA, 'inspector_kpp', { siteId: b.ids.siteA });
      expect((await preview(t)).lines[0]!.available).toBeNull();
    });

    it('между объектами получатель вправе подтвердить и больше, чем числится', async () => {
      const { t } = await toMol2({ away: true, qty: '150' });
      recipient();
      expect((await ok(approve(t))).state).toBe('approved');
    });

    it('в истории у «Пользователя» — только пометки, по которым прячутся записи системы', async () => {
      const { t } = await toMol2();
      recipient();
      await ok(confirm(t));
      const card = await b.card(t.id);
      expect(card.events.map((e) => [e.event, e.details])).toEqual([
        ['created', {}],
        ['approved', { withReceipt: true }],
        ['received', {}],
        ['shipped', { auto: true }],
      ]);
    });
  });

  describe('самому себе на другой объект', () => {
    const selfBody = (item: string, qty: string) => ({
      from: b.side.mol(b.ids.mol1),
      to: b.side.mol(b.ids.mol1, b.ids.siteB),
      items: [{ nameRaw: item, qty }],
    });
    const approvals = async (id: string) =>
      Number(
        (await b.sql`SELECT count(*) AS n FROM transfer_events WHERE transfer_id = ${id} AND event = 'approved'`)[0]!.n,
      );
    const syncIds = async (kpp: string, site: string) => {
      b.asMobile(kpp, site);
      const res = await b.req('GET', '/api/v1/sync');
      expect(res.statusCode, res.body.slice(0, 300)).toBe(200);
      const body = res.json() as unknown as {
        transfers?: { id: string; state: string; approvedAt: string | null }[];
      };
      return body.transfers ?? [];
    };

    it('сразу «Согласовано», видно планшетам обоих объектов; повтор создания ничего не добавляет', async () => {
      sender();
      const id = randomUUID();
      const body = selfBody(molItem(nextItem++), '10');
      const t = await ok(b.create(body, id).then((r) => r.res));
      expect(t).toMatchObject({ state: 'approved', version: 1 });
      expect(t.approvedAt).not.toBeNull();
      expect(t.allowedActions).toMatchObject({ edit: true, cancel: true, approve: false, reject: false });
      const after = await trace(id);
      await ok(b.create(body, id).then((r) => r.res));
      expect(await trace(id)).toEqual(after);
      expect(await approvals(id)).toBe(1);

      for (const [kpp, site] of [
        [b.ids.kppA, b.ids.siteA],
        [b.ids.kppB, b.ids.siteB],
      ] as const) {
        const seen = (await syncIds(kpp, site)).find((x) => x.id === id);
        expect(seen).toMatchObject({ state: 'approved' });
        expect(seen!.approvedAt).not.toBeNull();
      }
    });

    it('больше, чем числится, или позиция не числится — ждёт менеджера', async () => {
      sender();
      const item = molItem(nextItem++);
      const over = await ok(b.create(selfBody(item, '101')).then((r) => r.res));
      expect(over).toMatchObject({ state: 'requested', approvedAt: null });
      const unknown = await ok(b.create(selfBody(name('Нигде не числится'), '1')).then((r) => r.res));
      expect(unknown).toMatchObject({ state: 'requested', approvedAt: null });
      const mixed = await ok(
        b
          .create({
            ...selfBody(item, '1'),
            items: [
              { nameRaw: item, qty: '1' },
              { nameRaw: name('Нет такого'), qty: '1' },
            ],
          })
          .then((r) => r.res),
      );
      expect(mixed.state).toBe('requested');
    });

    it('чужое, на одном объекте и за другого человека — не «самому себе»', async () => {
      // Менеджер оформляет перемещение МОЛ на другой объект: держатель — не он.
      const t = await b.created(selfBody(molItem(nextItem++), '1'));
      expect(t.state).toBe('requested');
      const { t: other } = await toMol2({ away: true });
      expect(other.state).toBe('requested');
    });

    it('правка: хватает — остаётся согласованной, не хватает — снова ждёт, хватает — опять согласована', async () => {
      sender();
      const item = molItem(nextItem++);
      const t = await ok(b.create(selfBody(item, '10')).then((r) => r.res));
      const patch = (c: Transfer, qty: string) =>
        b.req('PATCH', `/api/v1/transfers/${t.id}`, {
          ...selfBody(item, qty),
          items: [{ id: c.items[0]!.id, nameRaw: item, unit: 'шт', qty }],
          baseVersion: c.version,
        });
      const more = await ok(patch(t, '20'));
      expect(more).toMatchObject({ state: 'approved', approvedAt: t.approvedAt });
      expect(await approvals(t.id)).toBe(1);
      const same = await trace(t.id);
      await ok(patch(t, '20'));
      expect(await trace(t.id)).toEqual(same);

      const over = await ok(patch(more, '101'));
      expect(over).toMatchObject({ state: 'requested', approvedAt: null, approvedBy: null });
      const back = await ok(patch(over, '5'));
      expect(back.state).toBe('approved');
      expect(await approvals(t.id)).toBe(2);
    });

    it('правит админ — держатель считается по автору', async () => {
      sender();
      const item = molItem(nextItem++);
      const t = await ok(b.create(selfBody(item, '10')).then((r) => r.res));
      b.as(b.ids.admin, 'admin');
      const edited = await ok(
        b.req('PATCH', `/api/v1/transfers/${t.id}`, {
          ...selfBody(item, '12'),
          items: [{ id: t.items[0]!.id, nameRaw: item, unit: 'шт', qty: '12' }],
          baseVersion: t.version,
        }),
      );
      expect(edited).toMatchObject({ state: 'approved', approvedAt: t.approvedAt });
    });

    it('согласованную менеджером (не хватало остатка) автор уже не правит и не отменяет', async () => {
      sender();
      const item = molItem(nextItem++);
      const t = await ok(b.create(selfBody(item, '101')).then((r) => r.res));
      b.as(b.ids.mgrB);
      const approved = await ok(approve(t));
      sender();
      expect((await b.card(t.id)).allowedActions).toMatchObject({ edit: false, cancel: false });
      await refused(b.req('POST', `/api/v1/transfers/${t.id}/cancel`, {}), 409, 'transfer_approved');
      await refused(
        b.req('PATCH', `/api/v1/transfers/${t.id}`, { ...selfBody(item, '5'), items: [{ nameRaw: item, unit: 'шт', qty: '5' }], baseVersion: approved.version }),
        409,
        'transfer_approved',
      );
    });

    it('отмена до отгрузки — можно, повтор — без событий; после отгрузки — ни правки, ни отмены', async () => {
      sender();
      const gone = await ok(b.create(selfBody(molItem(nextItem++), '1')).then((r) => r.res));
      const cancel = () => b.req('POST', `/api/v1/transfers/${gone.id}/cancel`, {});
      expect((await ok(cancel())).state).toBe('cancelled');
      const after = await trace(gone.id);
      await ok(cancel());
      expect(await trace(gone.id)).toEqual(after);

      const item = molItem(nextItem++);
      const t = await ok(b.create(selfBody(item, '1')).then((r) => r.res));
      b.as(b.ids.mgrB);
      await ok(
        b.req('POST', `/api/v1/transfers/${t.id}/ship`, {
          shipmentId: randomUUID(),
          items: t.items.map((i) => ({ transferItemId: i.id, qty: i.qty })),
        }),
      );
      sender();
      expect((await b.card(t.id)).allowedActions).toMatchObject({ edit: false, cancel: false });
      await refused(b.req('POST', `/api/v1/transfers/${t.id}/cancel`, {}), 409, 'transfer_has_facts');
      await refused(
        b.req('PATCH', `/api/v1/transfers/${t.id}`, { ...selfBody(item, '2'), items: [{ nameRaw: item, unit: 'шт', qty: '2' }], baseVersion: t.version }),
        409,
        'transfer_has_facts',
      );
    });

    it('подрядчик самому себе: в остатках есть — сразу «Согласовано»', async () => {
      ksOne();
      const t = await send(b.side.con(b.ids.ks), b.side.con(b.ids.ks, b.ids.siteB), [
        { nameRaw: ksItem(nextItem++), qty: '1' },
      ]);
      expect(t.state).toBe('approved');
    });
  });

  describe('список', () => {
    const list = async (query: string) => {
      const res = await b.req('GET', `/api/v1/transfers?limit=200&${query}`);
      expect(res.statusCode, res.body).toBe(200);
      return res.json() as unknown as TransferListResponse;
    };

    it('счётчик и «ждут меня» совпадают с кнопками в карточках — у каждой роли', async () => {
      await toMol2();
      const mid = await toMol2();
      b.as(b.ids.mgrB);
      await ok(approve(mid.t));
      // Уехала без согласования: кнопка «Подтвердить» остаётся, заявка — в счётчике.
      const gone = await toMol2({ away: true });
      // Своя заявка «Мониторинга» ждёт его же решения.
      const own = await toMol2();
      monitor();
      await b.sql`UPDATE transfers SET created_by_user_id = ${b.me().id} WHERE id = ${own.t.id}`;
      b.as(b.ids.mgrB);
      await ok(
        b.req('POST', `/api/v1/transfers/${gone.t.id}/ship`, {
          shipmentId: randomUUID(),
          items: gone.t.items.map((i) => ({ transferItemId: i.id, qty: i.qty })),
        }),
      );
      const actors: [string, () => void][] = [
        ['отправитель', sender],
        ['получатель', recipient],
        ['посторонний', outsider],
        ['подрядчик', ksTwo],
        ['«Мониторинг»', monitor],
        ['менеджер', () => b.as(b.ids.mgrA)],
        ['админ', () => b.as(b.ids.admin, 'admin')],
        ['инспектор', () => b.as(b.ids.kppA, 'inspector_kpp', { siteId: b.ids.siteA })],
      ];
      for (const [label, become] of actors) {
        become();
        const all = await list('bucket=all');
        const can: string[] = [];
        for (const i of all.items) {
          const { allowedActions: a } = await b.card(i.id);
          if (a.approve || a.confirm) can.push(i.id);
        }
        const mine = await list('bucket=all&awaiting=true');
        expect(mine.items.map((i) => i.id).sort(), label).toEqual(can.sort());
        expect(all.awaitingMyApproval, label).toBe(can.length);
        // Фильтры списка счётчик не меняют.
        expect((await list('bucket=closed&number=1')).awaitingMyApproval, label).toBe(can.length);
      }
      monitor();
      expect((await list('awaiting=true')).items.map((i) => i.id)).toContain(own.t.id);
      recipient();
      const { items } = await list('awaiting=true');
      expect(items.map((i) => i.id)).toEqual(expect.arrayContaining([mid.t.id, gone.t.id]));
    });

    it('«От кого» и «Кому» — вместе; «Номер» — точно, не по названиям', async () => {
      const { t } = await toMol2({ away: true });
      b.as(b.ids.mgrA);
      const { siteA, siteB } = b.ids;
      const both = await list(`bucket=all&fromSiteId=${siteA}&toSiteId=${siteB}`);
      expect(both.items.map((i) => i.id)).toContain(t.id);
      expect(both.items.every((i) => i.fromSite.id === siteA && i.toSite.id === siteB)).toBe(true);
      expect((await list(`bucket=all&fromSiteId=${siteB}&toSiteId=${siteA}`)).total).toBe(0);
      const byNumber = await list(`bucket=all&number=${t.displayId}`);
      expect(byNumber.items.map((i) => i.id)).toEqual([t.id]);
      expect((await b.req('GET', '/api/v1/transfers?number=АЛ13')).statusCode).toBe(400);
    });

    it('последнее действие: согласование системой помечено, передача — одной записью', async () => {
      sender();
      const self = await ok(
        b
          .create({
            from: b.side.mol(b.ids.mol1),
            to: b.side.mol(b.ids.mol1, b.ids.siteB),
            items: [{ nameRaw: molItem(nextItem++), qty: '1' }],
          })
          .then((r) => r.res),
      );
      const { t } = await toMol2();
      recipient();
      await ok(confirm(t));
      b.as(b.ids.mgrA);
      const last = async (x: Transfer) =>
        (await list(`bucket=all&number=${x.displayId}`)).items[0]!.lastEvent;
      expect(await last(self)).toMatchObject({ event: 'approved', auto: true });
      expect(await last(t)).toMatchObject({ event: 'received', auto: false });
    });
  });
});
