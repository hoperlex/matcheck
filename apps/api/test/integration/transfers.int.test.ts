/**
 * Заявки на перемещение (0172, routes/transfers.ts, domain/transfers/service.ts) на
 * настоящем PostgreSQL:
 *   - создание, повтор того же запроса — та же заявка без второго события;
 *     тот же id с другим содержимым — 409;
 *   - проверки тела: один объект, единица не из справочника, ОС с количеством 2,
 *     МОЛ в архиве;
 *   - согласует не автор, администратор — и свои; повтор согласования — без события; правка после
 *     согласования снимает его, id строк сохраняются; повтор правки со старой
 *     версией — не правка; другая правка со старой версией — 409;
 *   - отклонение и отмена окончательны, повторы — без событий;
 *   - факты (отгрузка/приёмка со ссылкой на заявку) двигают состояние и закрывают
 *     правку и отмену; факт после отмены не теряется;
 *   - ОФИС — обычный объект и откуда, и куда;
 *   - скоуп инспектора: свой объект (откуда или куда) — видно, чужой — 404;
 *   - события SSE — обоим объектам и только при изменении;
 *   - гонка: блокировка заявки берётся до проверки решения.
 *
 * Запуск: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5444/<база>
 * Без переменной набор пропускается.
 */
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { drizzle } from 'drizzle-orm/postgres-js';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../src/db/schema.js';
import type { Db } from '../../src/db/client.js';
import type { AuthUser } from '../../src/plugins/auth.js';
import type * as Events from '../../src/routes/events.js';

const events = vi.hoisted(() => ({ published: [] as { entityId?: string; siteId?: string }[] }));

vi.mock('../../src/routes/events.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Events>()),
  publishEvent: vi.fn((_app: unknown, event: { entityId?: string; siteId?: string }) => {
    events.published.push(event);
  }),
}));

const { transferRoutes } = await import('../../src/routes/transfers.js');

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;
const RUN = String(Date.now()).slice(-6);

type Card = {
  id: string;
  displayId: number;
  state: string;
  version: number;
  flags: Record<string, boolean>;
  items: { id: string; nameRaw: string; qty: string; receivedQty: string | null }[];
  events: { event: string; actor: { id: string } | null; source: string }[];
  allowedActions: Record<string, boolean>;
  toMol: { id: string } | null;
};

suite('заявки на перемещение (реальный PostgreSQL)', { timeout: 120_000 }, () => {
  let app: FastifyInstance;
  let sql: ReturnType<typeof postgres>;

  const siteA = randomUUID();
  const siteB = randomUUID();
  const office = randomUUID();
  const siteC = randomUUID();
  const molA = randomUUID();
  const molB = randomUUID();
  const molArchived = randomUUID();
  const managerA = randomUUID();
  const managerB = randomUUID();
  const managerC = randomUUID();
  const admin = randomUUID();
  const inspectorA = randomUUID();
  const inspectorC = randomUUID();
  const transferIds: string[] = [];

  const user = (id: string, role: AuthUser['role'], siteId: string | null = null) =>
    ({ id, role, siteId, contractorCustomerId: null, siteIds: [] }) as unknown as AuthUser;
  const asA = () => user(managerA, 'manager');
  const asB = () => user(managerB, 'manager');
  let currentUser: AuthUser = asA();

  const body = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    fromSiteId: siteA,
    toSiteId: siteB,
    fromMolId: molA,
    toMolId: molB,
    comment: 'опалубка на 3 секцию',
    items: [
      { nameRaw: 'Опалубка', unit: 'шт', qty: '40' },
      { nameRaw: 'Труба', unit: 'шт', qty: '12.000' },
      {
        nameRaw: 'Электроинструмент',
        unit: 'шт',
        qty: '1',
        itemKind: 'asset',
        inventoryNumber: `INV-${RUN}`,
      },
    ],
    ...over,
  });

  const req = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) =>
    app.inject({ method, url, ...(payload ? { payload } : {}) });
  const create = async (id: string, over: Record<string, unknown> = {}) => {
    transferIds.push(id);
    return req('POST', '/api/v1/transfers', body(id, over));
  };
  const card = async (id: string) => {
    const res = await req('GET', `/api/v1/transfers/${id}`);
    expect(res.statusCode).toBe(200);
    return res.json() as Card;
  };
  const eventsOf = (c: Card) => c.events.map((e) => e.event);
  const statusId = async (entity: 'delivery' | 'shipment', code: string) =>
    (
      await sql<{ id: string }[]>`
        SELECT id FROM statuses WHERE entity_type = ${entity} AND code = ${code} LIMIT 1`
    )[0]!.id;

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
    await app.ready();

    await sql`INSERT INTO sites (id, code, name) VALUES
      (${siteA}, ${`TA${RUN}`}, 'БАЗА Химки (тест)'),
      (${siteB}, ${`TB${RUN}`}, 'ЖК Событие (тест)'),
      (${office}, ${`TO${RUN}`}, 'ОФИС (тест)'),
      (${siteC}, ${`TC${RUN}`}, 'Чужой объект (тест)')`;
    await sql`INSERT INTO responsible_persons (id, full_name, is_active) VALUES
      (${molA}, ${`Бегас Д.Ф. ${RUN}`}, true),
      (${molB}, ${`Асроров А.А. ${RUN}`}, true),
      (${molArchived}, ${`Архивный ${RUN}`}, false)`;
    for (const [id, role, site, name] of [
      [managerA, 'manager', null, 'Менеджер А'],
      [managerB, 'manager', null, 'Менеджер Б'],
      [managerC, 'manager', null, 'Менеджер В'],
      [admin, 'admin', null, 'Админ'],
      [inspectorA, 'inspector_kpp', siteA, 'КПП А'],
      [inspectorC, 'inspector_kpp', siteC, 'КПП В'],
    ] as const) {
      await sql`INSERT INTO users (id, email, password_hash, role, site_id, full_name)
        VALUES (${id}, ${`tr-${id}@test`}, 'x', ${role}, ${site}, ${name})`;
    }
  });

  beforeEach(() => {
    events.published.length = 0;
    currentUser = asA();
  });

  afterAll(async () => {
    if (!sql) return;
    await app.close();
    await sql`DELETE FROM delivery_items WHERE delivery_id IN
      (SELECT id FROM deliveries WHERE transfer_id = ANY(${transferIds}))`;
    await sql`DELETE FROM deliveries WHERE transfer_id = ANY(${transferIds})`;
    await sql`DELETE FROM shipments WHERE transfer_id = ANY(${transferIds})`;
    await sql`DELETE FROM transfer_events WHERE transfer_id = ANY(${transferIds})`;
    await sql`DELETE FROM transfers WHERE id = ANY(${transferIds})`;
    await sql`DELETE FROM users WHERE id IN (${managerA}, ${managerB}, ${managerC}, ${admin}, ${inspectorA}, ${inspectorC})`;
    await sql`DELETE FROM responsible_persons WHERE id IN (${molA}, ${molB}, ${molArchived})`;
    await sql`DELETE FROM sites WHERE id IN (${siteA}, ${siteB}, ${office}, ${siteC})`;
    await sql.end();
  });

  it('создание; повтор того же запроса — та же заявка без второго события; другой id-конфликт — 409', async () => {
    const id = randomUUID();
    const res = await create(id);
    expect(res.statusCode).toBe(200);
    const c = res.json() as Card;
    expect(c.state).toBe('requested');
    expect(c.items.map((i) => i.qty)).toEqual(['40', '12', '1']);
    expect(eventsOf(c)).toEqual(['created']);
    expect(events.published.map((e) => e.siteId).sort()).toEqual([siteA, siteB].sort());

    events.published.length = 0;
    const again = await req('POST', '/api/v1/transfers', body(id));
    expect(again.statusCode).toBe(200);
    const c2 = again.json() as Card;
    expect(c2.items.map((i) => i.id)).toEqual(c.items.map((i) => i.id));
    expect(eventsOf(c2)).toEqual(['created']);
    expect(events.published).toHaveLength(0);

    const other = await req('POST', '/api/v1/transfers', body(id, { comment: 'другое' }));
    expect(other.statusCode).toBe(409);
    expect(other.json().error).toBe('transfer_id_conflict');
  });

  it('проверки тела заявки', async () => {
    // Один объект разрешён (0177), но держатели должны быть разные.
    const same = await create(randomUUID(), { toSiteId: siteA, toMolId: molA });
    expect(same.statusCode).toBe(400);
    expect(same.json().error).toBe('same_holder');

    const unit = await create(randomUUID(), { items: [{ nameRaw: 'Х', unit: 'штуки', qty: '1' }] });
    expect(unit.statusCode).toBe(400);
    expect(unit.json().error).toBe('unknown_unit');

    const asset = await create(randomUUID(), {
      items: [{ nameRaw: 'Перфоратор', unit: 'шт', qty: '2', itemKind: 'asset' }],
    });
    expect(asset.statusCode).toBe(400);
    expect(asset.json().error).toBe('asset_qty');

    const archived = await create(randomUUID(), { toMolId: molArchived });
    expect(archived.statusCode).toBe(400);
    expect(archived.json().error).toBe('mol_inactive');

    const noMol = await create(randomUUID(), { toMolId: null });
    expect(noMol.statusCode).toBe(400);
    expect(noMol.json().error).toBe('mol_required');
  });

  it('согласует не автор; повтор — без события; правка снимает согласование и сохраняет id строк', async () => {
    const id = randomUUID();
    const created = (await create(id)).json() as Card;
    expect(created.allowedActions).toMatchObject({ edit: true, approve: false, cancel: true });

    const self = await req('POST', `/api/v1/transfers/${id}/approve`, {});
    expect(self.statusCode).toBe(403);
    expect(self.json().error).toBe('self_approval');

    currentUser = asB();
    const ok = await req('POST', `/api/v1/transfers/${id}/approve`, {});
    expect(ok.statusCode).toBe(200);
    expect((ok.json() as Card).state).toBe('approved');
    events.published.length = 0;
    const again = await req('POST', `/api/v1/transfers/${id}/approve`, {});
    expect(again.statusCode).toBe(200);
    expect(eventsOf(again.json() as Card)).toEqual(['created', 'approved']);
    expect(events.published).toHaveLength(0);

    // Автор нажал «Согласовать» уже после чужого согласования — тихий повтор, а не отказ.
    currentUser = asA();
    const late = await req('POST', `/api/v1/transfers/${id}/approve`, {});
    expect(late.statusCode).toBe(200);
    expect(eventsOf(late.json() as Card)).toEqual(['created', 'approved']);

    // Правит только автор.
    currentUser = asB();
    const foreign = await req('PATCH', `/api/v1/transfers/${id}`, {
      ...body(id),
      id: undefined,
      baseVersion: 2,
    });
    expect(foreign.statusCode).toBe(403);
    expect(foreign.json().error).toBe('not_author');

    currentUser = asA();
    const approved = await card(id);
    const edit = {
      ...body(id),
      id: undefined,
      items: [
        { ...body(id).items[0], id: approved.items[0]!.id, qty: '35' },
        { ...body(id).items[2], id: approved.items[2]!.id },
      ],
      baseVersion: approved.version,
    };
    const edited = await req('PATCH', `/api/v1/transfers/${id}`, edit);
    expect(edited.statusCode).toBe(200);
    const e = edited.json() as Card;
    expect(e.state).toBe('requested');
    expect(e.items.map((i) => i.id)).toEqual([approved.items[0]!.id, approved.items[2]!.id]);
    expect(e.items[0]!.qty).toBe('35');
    expect(eventsOf(e)).toEqual(['created', 'approved', 'approval_reset', 'edited']);

    // Повтор той же правки со старой версией — не правка.
    const retry = await req('PATCH', `/api/v1/transfers/${id}`, edit);
    expect(retry.statusCode).toBe(200);
    expect(eventsOf(retry.json() as Card)).toHaveLength(4);

    // Другая правка со старой версией — конфликт.
    const stale = await req('PATCH', `/api/v1/transfers/${id}`, { ...edit, comment: 'иначе' });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toBe('version_conflict');
  });

  it('администратор согласует и отклоняет свои заявки; менеджер — только чужие; счётчик — по роли', async () => {
    const waiting = async () => {
      const res = await req('GET', '/api/v1/transfers?bucket=all');
      expect(res.statusCode).toBe(200);
      return res.json().awaitingMyApproval as number;
    };
    const asAdmin = () => user(admin, 'admin');

    currentUser = asAdmin();
    const before = await waiting();
    currentUser = asA();
    const authorBefore = await waiting();
    currentUser = asB();
    const otherBefore = await waiting();

    // Своя заявка администратора: кнопки есть, в счётчике, согласование — с одним событием.
    currentUser = asAdmin();
    const own = randomUUID();
    expect(((await create(own)).json() as Card).allowedActions).toMatchObject({ approve: true, reject: true, edit: true });
    expect(await waiting()).toBe(before + 1);
    const ok = await req('POST', `/api/v1/transfers/${own}/approve`, {});
    expect(ok.statusCode, ok.body).toBe(200);
    expect((ok.json() as Card).state).toBe('approved');
    const again = await req('POST', `/api/v1/transfers/${own}/approve`, {});
    expect(again.statusCode).toBe(200);
    const c = again.json() as Card;
    expect(c.events.map((e) => [e.event, e.actor?.id])).toEqual([
      ['created', admin],
      ['approved', admin],
    ]);
    expect(await waiting()).toBe(before);

    const refused = randomUUID();
    await create(refused);
    const rej = await req('POST', `/api/v1/transfers/${refused}/reject`, { reason: 'проба' });
    expect((rej.json() as Card).state).toBe('rejected');

    // Менеджер: своя заявка — не согласовать и не отклонить, в его счётчике её нет.
    currentUser = asA();
    const mine = randomUUID();
    expect(((await create(mine)).json() as Card).allowedActions).toMatchObject({ approve: false, reject: false });
    expect(await waiting()).toBe(authorBefore);
    for (const [action, payload] of [
      ['approve', {}],
      ['reject', { reason: 'x' }],
    ] as const) {
      const res = await req('POST', `/api/v1/transfers/${mine}/${action}`, payload);
      expect([res.statusCode, res.json().error], action).toEqual([403, 'self_approval']);
    }
    currentUser = asB();
    expect(await waiting()).toBe(otherBefore + 1);
  });

  it('отклонение и отмена окончательны; повторы — без событий', async () => {
    const r = randomUUID();
    await create(r);
    currentUser = asB();
    const rej = await req('POST', `/api/v1/transfers/${r}/reject`, { reason: 'не нужно' });
    expect((rej.json() as Card).state).toBe('rejected');
    const rej2 = await req('POST', `/api/v1/transfers/${r}/reject`, { reason: 'ещё раз' });
    expect(eventsOf(rej2.json() as Card)).toEqual(['created', 'rejected']);
    expect((await req('POST', `/api/v1/transfers/${r}/approve`, {})).json().error).toBe(
      'transfer_closed',
    );
    expect((await req('POST', `/api/v1/transfers/${r}/cancel`, {})).statusCode).toBe(409);

    const c = randomUUID();
    await create(c);
    currentUser = asA();
    const can = await req('POST', `/api/v1/transfers/${c}/cancel`, { reason: 'передумали' });
    expect((can.json() as Card).state).toBe('cancelled');
    const can2 = await req('POST', `/api/v1/transfers/${c}/cancel`, {});
    expect(eventsOf(can2.json() as Card)).toEqual(['created', 'cancelled']);
  });

  it('факты двигают состояние, закрывают правку и отмену; факт после отмены не теряется', async () => {
    const id = randomUUID();
    const created = (await create(id)).json() as Card;
    const shipmentId = randomUUID();
    await sql`INSERT INTO shipments (id, site_id, dest_site_id, status_id, kind, receiver_mol_id, transfer_id, version)
      VALUES (${shipmentId}, ${siteA}, ${siteB}, ${await statusId('shipment', 'shipped')}, 'transfer',
              ${molB}, ${id}, 1)`;
    expect((await card(id)).state).toBe('shipped');

    const edit = await req('PATCH', `/api/v1/transfers/${id}`, {
      ...body(id),
      id: undefined,
      comment: 'поздно',
      baseVersion: created.version,
    });
    expect(edit.json().error).toBe('transfer_has_facts');
    expect((await req('POST', `/api/v1/transfers/${id}/cancel`, {})).json().error).toBe(
      'transfer_has_facts',
    );
    // Согласовать в пути можно.
    currentUser = asB();
    expect((await req('POST', `/api/v1/transfers/${id}/approve`, {})).statusCode).toBe(200);

    const deliveryId = randomUUID();
    await sql`INSERT INTO deliveries (id, site_id, status_id, recipient_mol_id, transfer_id, version)
      VALUES (${deliveryId}, ${siteB}, ${await statusId('delivery', 'confirmed_mol')}, ${molB}, ${id}, 1)`;
    const items = (await card(id)).items;
    await sql`INSERT INTO delivery_items (delivery_id, name_raw, qty_actual, unit, line_no, transfer_item_id) VALUES
      (${deliveryId}, 'Опалубка', '40', 'шт', 1, ${items[0]!.id}),
      (${deliveryId}, 'Труба', '10', 'шт', 2, ${items[1]!.id})`;
    const received = await card(id);
    expect(received.state).toBe('received');
    expect(received.items.map((i) => i.receivedQty)).toEqual(['40', '10', null]);
    expect(received.flags.discrepancy).toBe(true);

    // Отмена, затем поздний факт: статус по факту, признак — «после отмены».
    const late = randomUUID();
    await create(late);
    currentUser = asA();
    await req('POST', `/api/v1/transfers/${late}/cancel`, {});
    await sql`INSERT INTO shipments (id, site_id, dest_site_id, status_id, kind, transfer_id, version)
      VALUES (${randomUUID()}, ${siteA}, ${siteB}, ${await statusId('shipment', 'shipped')}, 'transfer', ${late}, 1)`;
    const lateCard = await card(late);
    expect(lateCard.state).toBe('shipped');
    expect(lateCard.flags.factAfterClose).toBe(true);
  });

  it('ОФИС — обычный объект и откуда, и куда', async () => {
    const out = await create(randomUUID(), { fromSiteId: office });
    expect(out.statusCode).toBe(200);
    const inn = await create(randomUUID(), { toSiteId: office });
    expect(inn.statusCode).toBe(200);
  });

  it('скоуп инспектора и список', async () => {
    const id = randomUUID();
    const c = (await create(id)).json() as Card;

    currentUser = user(inspectorA, 'inspector_kpp', siteA);
    expect((await req('GET', `/api/v1/transfers/${id}`)).statusCode).toBe(200);
    const search = (q: string) => req('GET', `/api/v1/transfers?bucket=all&q=${encodeURIComponent(q)}`);
    const mine = await search(String(c.displayId));
    // Номер — как на экране, без знака и как раньше («П-6»).
    for (const q of [`${c.displayId}`, `№ ${c.displayId}`, `№\u00a0${c.displayId}`, `№${c.displayId}`, `П-${c.displayId}`, `п ${c.displayId}`]) {
      expect((await search(q)).json().items.map((i: { id: string }) => i.id), q).toEqual([id]);
    }
    expect(mine.json().awaitingMyApproval).toBe(0);
    expect((await req('POST', '/api/v1/transfers', body(randomUUID()))).statusCode).toBe(403);

    currentUser = user(inspectorC, 'inspector_kpp', siteC);
    expect((await req('GET', `/api/v1/transfers/${id}`)).statusCode).toBe(404);
    const none = await req('GET', '/api/v1/transfers?bucket=all');
    expect(none.json().items.filter((i: { id: string }) => i.id === id)).toHaveLength(0);

    currentUser = asB();
    const incoming = await req('GET', `/api/v1/transfers?siteId=${siteB}&direction=incoming`);
    expect(incoming.json().items.some((i: { id: string }) => i.id === id)).toBe(true);
    const outgoing = await req('GET', `/api/v1/transfers?siteId=${siteB}&direction=outgoing`);
    expect(outgoing.json().items.some((i: { id: string }) => i.id === id)).toBe(false);
    const byMol = await req(
      'GET',
      `/api/v1/transfers?bucket=all&q=${encodeURIComponent(`Асроров А.А. ${RUN}`)}`,
    );
    expect(byMol.json().items.some((i: { id: string }) => i.id === id)).toBe(true);
    expect(byMol.json().awaitingMyApproval).toBeGreaterThan(0);

    currentUser = asA();
    const mineAsAuthor = await req('GET', `/api/v1/transfers?siteId=${siteA}`);
    const listed = mineAsAuthor
      .json()
      .items.find((i: { id: string }) => i.id === id) as { lastEvent: { event: string } };
    expect(listed.lastEvent.event).toBe('created');
  });

  it('гонка: решение проверяется под блокировкой заявки', async () => {
    const id = randomUUID();
    await create(id);
    // Чужая транзакция держит строку заявки и тем временем «согласует» её сама.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const lockedP = new Promise<void>((r) => (locked = r));
    const other = sql.begin(async (tx) => {
      await tx`SELECT 1 FROM transfers WHERE id = ${id} FOR UPDATE`;
      await tx`UPDATE transfers SET approved_at = now(), approved_by_user_id = ${managerC},
               version = version + 1 WHERE id = ${id}`;
      locked();
      await held;
    });
    await lockedP;
    currentUser = asB();
    const pending = req('POST', `/api/v1/transfers/${id}/approve`, {});
    await new Promise((r) => setTimeout(r, 300));
    release();
    await other;
    const res = await pending;
    expect(res.statusCode).toBe(200);
    // Запрос увидел уже стоящее согласование и события не добавил.
    const c = res.json() as Card;
    expect(eventsOf(c)).toEqual(['created']);
    expect(c.state).toBe('approved');
  });
});
