/**
 * «Мониторинг» ведёт перемещение сам (решения владельца 29.12.2026) — настоящая цепочка:
 * токен → plugins/auth → plugins/permissions (матрица из БД) → боевые маршруты.
 *
 *  - без выданных прав — как раньше: только подтвердить и отклонить;
 *  - с «Создавать», «Редактировать», «Удалять» — создаёт, подтверждает свою заявку,
 *    исправляет и отменяет любую проведённую передачу на одном объекте;
 *  - права снимаются по одному: кнопка карточки есть тогда и только тогда, когда маршрут
 *    отвечает 200, а счётчик равен числу карточек с кнопкой подтверждения;
 *  - менеджер свою заявку по-прежнему не подтверждает.
 *
 * Запуск: TEST_DATABASE_URL=… npx vitest run test/integration/transfers-monitor.int.test.ts
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  process.env.PERMISSIONS_ENFORCE = '1';
  process.env.REDIS_URL = 'redis://127.0.0.1:6399';
});

import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import type { MePermissionsResponse, Transfer, TransferAllowedActions, TransferListResponse } from '@matcheck/contracts';
import authPlugin from '../../src/plugins/auth.js';
import permissionsPlugin from '../../src/plugins/permissions.js';
import { registerErrorHandler } from '../../src/lib/error-handler.js';
import { signAccessToken } from '../../src/domain/auth/jwt.js';
import { deliveryRoutes } from '../../src/routes/deliveries.js';
import { meRoutes } from '../../src/routes/me.js';
import { transferRoutes } from '../../src/routes/transfers.js';
import { warehouseRoutes } from '../../src/routes/warehouses.js';
import { sidesBench, type Line, type SidesBench } from '../helpers/transfer-sides.js';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

type Who = 'monitor' | 'manager' | 'manager2';
type Grants = { create: boolean; edit: boolean; delete: boolean; review: boolean };
type Method = 'GET' | 'POST' | 'PATCH';
const ALL: Grants = { create: true, edit: true, delete: true, review: true };
const NONE: Grants = { create: false, edit: false, delete: false, review: false };

suite('«Мониторинг» и перемещения: матрица, вход и маршруты настоящие', { timeout: 60_000 }, () => {
  let b: SidesBench;
  let app: FastifyInstance;
  let saved: Record<string, unknown>[] = [];
  const user: Record<Who, string> = { monitor: randomUUID(), manager: randomUUID(), manager2: randomUUID() };
  const token = {} as Record<Who, string>;
  let nextItem = 0;

  /** Строка матрицы «Мониторинга»; null — строки нет, действует умолчание. */
  const grant = async (page: string, g: Grants | null) => {
    await b.sql`DELETE FROM role_page_permissions WHERE role = 'monitor' AND page_id = ${page}`;
    if (g) {
      await b.sql`INSERT INTO role_page_permissions (role, page_id, can_view, can_create, can_edit, can_delete, can_review)
        VALUES ('monitor', ${page}, true, ${g.create}, ${g.edit}, ${g.delete}, ${g.review})`;
    }
    app.permissions.invalidateLocal();
  };
  const transfersGrant = (g: Grants | null) => grant('operations.transfers', g);

  const call = (who: Who, method: Method, url: string, payload?: object) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${token[who]}` }, ...(payload ? { payload } : {}) });
  const ok = async <T = Transfer>(res: ReturnType<typeof call>): Promise<T> => {
    const r = await res;
    expect(r.statusCode, r.body).toBe(200);
    return r.json() as T;
  };
  const refused = async (res: ReturnType<typeof call>, status: number, error: string) => {
    const r = await res;
    expect({ status: r.statusCode, error: r.json().error }, r.body).toEqual({ status, error });
    return r.json() as { message: string };
  };

  const lines = (items: Line[]) => items.map((i) => ({ unit: 'шт', itemKind: 'material', ...i }));
  const createReq = (who: Who, from: object, to: object, items: Line[]) => {
    const id = randomUUID();
    b.transferIds.push(id);
    return call(who, 'POST', '/api/v1/transfers', { id, from, to, items: lines(items) });
  };
  /** Своя позиция на каждый тест: 100 шт у МОЛ 1. */
  const item = () => b.P(`Материал ${nextItem++}`);
  const molToMol = async (who: Who, o: { qty?: string; item?: string; away?: boolean } = {}) =>
    ok(
      createReq(
        who,
        b.side.mol(b.ids.mol1),
        b.side.mol(b.ids.mol2, o.away ? b.ids.siteB : b.ids.siteA),
        [{ nameRaw: o.item ?? item(), qty: o.qty ?? '10' }],
      ),
    );
  const card = (who: Who, id: string) => ok(call(who, 'GET', `/api/v1/transfers/${id}`));
  const list = (who: Who, query: string) =>
    ok<TransferListResponse>(call(who, 'GET', `/api/v1/transfers?limit=200&${query}`));
  const facts = (t: Transfer, qty?: string) => t.items.map((i) => ({ transferItemId: i.id, qty: qty ?? i.qty }));
  const act = {
    edit: (who: Who, t: Transfer) =>
      call(who, 'PATCH', `/api/v1/transfers/${t.id}`, {
        from: b.side.mol(b.ids.mol1),
        to: b.side.mol(b.ids.mol2, t.toSite.id),
        items: lines(t.items.map((i) => ({ id: i.id, nameRaw: i.nameRaw, qty: '7' }))),
        baseVersion: t.version,
      }),
    approve: (who: Who, t: Transfer) => call(who, 'POST', `/api/v1/transfers/${t.id}/approve`, { version: t.version }),
    confirm: (who: Who, t: Transfer, qty?: string) =>
      call(who, 'POST', `/api/v1/transfers/${t.id}/confirm`, {
        deliveryId: randomUUID(),
        version: t.version,
        items: facts(t, qty),
      }),
    reject: (who: Who, t: Transfer) => call(who, 'POST', `/api/v1/transfers/${t.id}/reject`, { reason: 'ошибка' }),
    cancel: (who: Who, t: Transfer) => call(who, 'POST', `/api/v1/transfers/${t.id}/cancel`, {}),
    correct: (who: Who, t: Transfer, qty = '4') =>
      call(who, 'POST', `/api/v1/transfers/${t.id}/correct`, {
        version: t.version,
        reason: 'ошибка',
        items: facts(t, qty),
      }),
    revoke: (who: Who, t: Transfer) =>
      call(who, 'POST', `/api/v1/transfers/${t.id}/revoke`, { version: t.version, reason: 'ошибка' }),
  } satisfies Record<keyof TransferAllowedActions, (who: Who, t: Transfer) => ReturnType<typeof call>>;
  const moved = async (who: Who, name?: string) => {
    const t = await molToMol('manager', { item: name });
    return ok(act.confirm(who === 'manager' ? 'manager2' : who, t));
  };
  const authors = async (id: string) => {
    const [r] = await b.sql<{ created: string; approved: string | null; receipts: number }[]>`
      SELECT created_by_user_id AS created, approved_by_user_id AS approved,
             (SELECT count(*)::int FROM deliveries WHERE transfer_id = t.id) AS receipts
        FROM transfers t WHERE id = ${id}`;
    return { ...r! };
  };
  const position = async (holder: string, name: string) => {
    const p = await b.position(holder, name);
    return p && { qty: p.qty, available: p.available };
  };

  beforeAll(async () => {
    b = await sidesBench(TEST_DATABASE_URL!);
    app = Fastify({ logger: false });
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    registerErrorHandler(app);
    await app.register(cookie);
    await app.register(multipart);
    app.decorate('db', b.db as never);
    app.decorate('redis', { publish: async () => 0, get: async () => null, set: async () => 'OK' } as never);
    app.decorate('queues', new Proxy({}, { get: () => ({ add: async () => ({}) }) }) as never);
    await app.register(authPlugin);
    await app.register(permissionsPlugin);
    for (const routes of [transferRoutes, deliveryRoutes, warehouseRoutes, meRoutes]) await app.register(routes);
    await app.ready();

    // Строки роли общие с другими наборами — вернём в afterAll.
    saved = await b.sql`SELECT * FROM role_page_permissions WHERE role = 'monitor'`;
    await b.sql`DELETE FROM role_page_permissions WHERE role = 'monitor'`;
    for (const [who, id] of Object.entries(user) as [Who, string][]) {
      const role = who === 'monitor' ? 'monitor' : 'manager';
      b.extraUsers.push(id);
      await b.sql`INSERT INTO users (id, email, password_hash, role, is_active, full_name)
        VALUES (${id}, ${`tm-${id}@test`}, 'x', ${role}, true, ${who})`;
      const sid = randomUUID();
      await b.sql`INSERT INTO sessions (id, user_id) VALUES (${sid}, ${id})`;
      token[who] = await signAccessToken({ sub: id, role, sid, aal: 'aal1' });
    }
    await b.upload(
      b.mol(b.ids.mol1),
      Array.from({ length: 80 }, (_, n) => ({ name: b.P(`Материал ${n}`), qty: '100' })),
    );
  }, 60_000);
  beforeEach(async () => {
    await transfersGrant(ALL);
    await grant('operations.deliveries', null);
    await grant('operations.shipments', null);
  });
  afterAll(async () => {
    if (!b) return;
    await b.sql`DELETE FROM role_page_permissions WHERE role = 'monitor'`;
    for (const r of saved) await b.sql`INSERT INTO role_page_permissions ${b.sql(r)}`;
    await app?.close();
    await b.sql`DELETE FROM sessions WHERE user_id = ANY(${Object.values(user)})`;
    await b.close();
  });

  it('без выданных прав — как раньше: подтверждает чужую, остальное закрыто', async () => {
    await transfersGrant(null);
    const me = await ok<MePermissionsResponse>(call('monitor', 'GET', '/api/v1/me/permissions'));
    expect(me.pages['operations.transfers']).toMatchObject({ view: true, create: false, edit: false, delete: false, review: true });
    const from = b.side.mol(b.ids.mol1);
    expect((await createReq('monitor', from, b.side.mol(b.ids.mol2), [{ nameRaw: item(), qty: '1' }])).statusCode).toBe(403);
    const done = await moved('monitor');
    expect(done.state).toBe('received');
    expect(done.allowedActions).toMatchObject({ correct: false, revoke: false });
    expect((await act.correct('monitor', done)).statusCode).toBe(403);
    expect((await act.revoke('monitor', done)).statusCode).toBe(403);
  });

  it('МОЛ → МОЛ на одном объекте: создал, материал в резерве, сам подтвердил', async () => {
    const name = item();
    const t = await molToMol('monitor', { item: name });
    expect(t.allowedActions).toEqual({
      edit: true, approve: true, confirm: true, reject: true, cancel: true, correct: false, revoke: false,
    });
    expect(await position(b.mol(b.ids.mol1), name)).toEqual({ qty: '100', available: '90' });
    expect((await list('monitor', 'awaiting=true')).items.map((i) => i.id)).toContain(t.id);

    const done = await ok(act.confirm('monitor', t));
    expect(done.state).toBe('received');
    expect(await authors(t.id)).toEqual({ created: user.monitor, approved: user.monitor, receipts: 1 });
    expect(await position(b.mol(b.ids.mol1), name)).toEqual({ qty: '90', available: '90' });
    expect(await position(b.mol(b.ids.mol2), name)).toEqual({ qty: '10', available: '10' });
    expect((await list('monitor', 'awaiting=true')).items.map((i) => i.id)).not.toContain(t.id);
    // Рейса не было — в списке приёмок передачи нет.
    const deliveries = await ok<{ items: { id: string }[] }>(
      call('monitor', 'GET', `/api/v1/deliveries?siteId=${b.ids.siteA}&limit=100`),
    );
    expect(deliveries.items.map((d) => d.id)).not.toContain(done.delivery!.id);
  });

  it('МОЛ → подрядчик: материал числится за подрядчиком', async () => {
    const name = item();
    const t = await ok(createReq('monitor', b.side.mol(b.ids.mol1), b.side.con(b.ids.fx), [{ nameRaw: name, qty: '3' }]));
    await ok(act.confirm('monitor', t));
    expect(await authors(t.id)).toEqual({ created: user.monitor, approved: user.monitor, receipts: 1 });
    expect(await b.qty(b.con(b.ids.fx), name)).toBe('3');
    expect(await b.qty(b.mol(b.ids.mol1), name)).toBe('97');
  });

  it('менеджер свою заявку не решает — ни подтвердить, ни отклонить', async () => {
    const t = await molToMol('manager');
    expect(t.allowedActions).toMatchObject({ approve: false, confirm: false, reject: false, cancel: true });
    await refused(act.confirm('manager', t), 403, 'self_approval');
    await refused(act.approve('manager', t), 403, 'self_approval');
    await refused(act.reject('manager', t), 403, 'self_approval');
    expect((await list('manager', 'awaiting=true')).items.map((i) => i.id)).not.toContain(t.id);
  });

  it('чужая проведённая передача — исправляет и отменяет; чужую заявку до приёмки — не отменяет', async () => {
    const name = item();
    const done = await moved('manager', name);
    const seen = await card('monitor', done.id);
    expect(seen.allowedActions).toMatchObject({ correct: true, revoke: true });
    const fixed = await ok(act.correct('monitor', seen, '4'));
    expect(await b.qty(b.mol(b.ids.mol2), name)).toBe('4');
    expect((await ok(act.revoke('monitor', fixed))).state).toBe('cancelled');
    expect(await position(b.mol(b.ids.mol1), name)).toEqual({ qty: '100', available: '100' });

    const open = await molToMol('manager');
    expect((await card('monitor', open.id)).allowedActions).toMatchObject({ edit: false, cancel: false });
    await refused(act.cancel('monitor', open), 403, 'not_author');
    await refused(act.edit('monitor', open), 403, 'not_author');
  });

  it('права по одному: кнопка есть ровно тогда, когда маршрут отвечает 200', async () => {
    const own = ['edit', 'approve', 'confirm', 'reject', 'cancel'] as const;
    const after = ['correct', 'revoke'] as const;
    const needs: Record<keyof TransferAllowedActions, keyof Grants> = {
      edit: 'edit', correct: 'edit', cancel: 'delete', revoke: 'delete', approve: 'review', confirm: 'review', reject: 'review',
    };
    for (const off of [null, 'create', 'edit', 'delete', 'review'] as const) {
      const g: Grants = off ? { ...ALL, [off]: false } : ALL;
      await transfersGrant(ALL);
      const open = [];
      for (const _ of own) open.push(await molToMol('monitor'));
      const received = [];
      for (const _ of after) received.push(await moved('manager'));
      await transfersGrant(g);

      const all = await list('monitor', 'bucket=active');
      let mine = 0;
      for (const i of all.items) {
        const { allowedActions: a } = await card('monitor', i.id);
        if (a.approve || a.confirm) mine += 1;
      }
      expect(all.awaitingMyApproval, `счётчик без «${off}»`).toBe(mine);
      expect((await list('monitor', 'awaiting=true')).total, `фильтр без «${off}»`).toBe(mine);
      expect(mine > 0, `решает без «${off}»`).toBe(g.review);

      for (const [n, action] of [...own.entries(), ...after.entries()]) {
        const t = await card('monitor', ((own as readonly string[]).includes(action) ? open : received)[n]!.id);
        const label = `«${action}» без «${off}»`;
        expect(t.allowedActions[action], label).toBe(g[needs[action]]);
        const res = await act[action]('monitor', t);
        expect(res.statusCode, `${label}: ${res.body}`).toBe(g[needs[action]] ? 200 : 403);
      }
      const made = await createReq('monitor', b.side.mol(b.ids.mol1), b.side.mol(b.ids.mol2), [{ nameRaw: item(), qty: '1' }]);
      expect(made.statusCode, `создать без «${off}»`).toBe(g.create ? 200 : 403);
    }
  });

  it('форма: предпросмотр, шаблон и Excel — с «Создавать» или «Редактировать»', async () => {
    const t = await molToMol('monitor');
    const form = async () => {
      const preview = await call('monitor', 'POST', '/api/v1/transfers/preview', {
        transferId: t.id,
        from: b.side.mol(b.ids.mol1),
        to: b.side.mol(b.ids.mol2),
        items: lines([{ nameRaw: t.items[0]!.nameRaw, qty: '7' }]),
      });
      const template = await call('monitor', 'GET', '/api/v1/transfers/items-template.xlsx');
      const boundary = 'x-test';
      const parsed = await app.inject({
        method: 'POST',
        url: '/api/v1/transfers/items-import',
        headers: { authorization: `Bearer ${token.monitor}`, 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload: Buffer.concat([
          Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.xlsx"\r\n\r\n`),
          template.rawPayload,
          Buffer.from(`\r\n--${boundary}--\r\n`),
        ]),
      });
      return [preview.statusCode, template.statusCode, parsed.statusCode === 403 ? 403 : 200];
    };
    await transfersGrant({ ...NONE, edit: true });
    expect(await form()).toEqual([200, 200, 200]);
    expect((await ok(act.edit('monitor', await card('monitor', t.id)))).items[0]!.qty).toBe('7');
    await transfersGrant({ ...NONE, create: true });
    expect(await form()).toEqual([200, 200, 200]);
    await transfersGrant({ ...ALL, create: false, edit: false });
    expect(await form()).toEqual([403, 403, 403]);
  });

  it('между объектами: рейс ведёт только с правами «Отгрузок» и «Приёмок»', async () => {
    const name = item();
    const t = await molToMol('monitor', { item: name, away: true });
    const approved = await ok(act.approve('monitor', t));
    expect(approved.state).toBe('approved');
    expect(await b.qty(b.mol(b.ids.mol1), name)).toBe('100');
    const ship = () =>
      call('monitor', 'POST', `/api/v1/transfers/${t.id}/ship`, { shipmentId: randomUUID(), items: facts(t) });
    const arrive = () => call('monitor', 'POST', `/api/v1/transfers/${t.id}/arrive`, { deliveryId: randomUUID() });
    const receive = (version: number) =>
      call('monitor', 'POST', `/api/v1/transfers/${t.id}/receive`, { deliveryId: randomUUID(), version, items: facts(t) });
    for (const step of [ship, arrive, () => receive(approved.version)]) expect((await step()).statusCode).toBe(403);

    await grant('operations.shipments', { ...ALL });
    expect((await ok(ship())).state).toBe('shipped');
    expect((await arrive()).statusCode).toBe(403);
    await grant('operations.deliveries', { ...ALL });
    const arrived = await ok(arrive());
    const done = await ok(receive(arrived.version));
    expect(done.state).toBe('received');
    expect(await b.qty(b.mol(b.ids.mol1), name)).toBe('90');
    expect(await b.qty(b.mol(b.ids.mol2), name, b.ids.siteB)).toBe('10');
    // Проведённый рейс исправляют в карточке приёмки, а не здесь.
    expect(done.allowedActions).toMatchObject({ correct: false, revoke: false });
    await refused(act.revoke('monitor', done), 409, 'correct_in_delivery');
  });

  it('остатки: нехватка — отказ, ненайденная позиция проходит, израсходованное дальше не отменить', async () => {
    const known = item();
    const from = b.side.mol(b.ids.mol1);
    const short = await refused(createReq('monitor', from, b.side.mol(b.ids.mol2), [{ nameRaw: known, qty: '101' }]), 409, 'not_enough_stock');
    expect(short.message).toBe(`${known}: доступно 100, указано 101`);

    const ghost = b.P('Вписано вручную');
    const t = await ok(createReq('monitor', from, b.side.mol(b.ids.mol2), [{ nameRaw: ghost, qty: '5' }]));
    await ok(act.confirm('monitor', t));
    expect(await b.qty(b.mol(b.ids.mol1), ghost)).toBe('-5');

    const first = await ok(act.confirm('monitor', await molToMol('monitor', { item: known })));
    const second = await ok(
      createReq('monitor', b.side.mol(b.ids.mol2), b.side.mol(b.ids.mol3), [{ nameRaw: known, qty: '8' }]),
    );
    const next = await ok(act.confirm('monitor', second));
    const no = await refused(act.revoke('monitor', first), 409, 'dependent_movements');
    expect(no.message).toContain(`№ ${next.displayId}`);
    // Остаётся ровно столько, сколько ушло дальше, — исправить можно.
    await ok(act.correct('monitor', first, '8'));
    expect(await b.qty(b.mol(b.ids.mol2), known)).toBe('0');
  });
});
