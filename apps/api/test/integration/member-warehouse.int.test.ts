/**
 * «Мои материалы» (склады, этап Э4b): /warehouses/me, /me/history, /me/trail,
 * /me/transfer-options — на настоящем PostgreSQL.
 *
 * Проверяется:
 *   • держатель берётся из привязки учётки (МОЛ или подрядчик), чужого не подставить;
 *   • без привязки — 404 not_bound (менеджер без записи МОЛ);
 *   • Пользователю — без id приёмок и отгрузок (номера остаются), путь — только свой;
 *     менеджеру с привязкой — как в «Складах»;
 *   • варианты формы: откуда — где есть остаток; куда — у МОЛ активные объекты, у
 *     подрядчика его объекты без скрытых и неактивных; получатели и единицы;
 *   • повтор чтения — тот же ответ (никаких побочных записей).
 *
 * Запуск: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5444/<база>
 */
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { drizzle } from 'drizzle-orm/postgres-js';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as schema from '../../src/db/schema.js';
import type { Db } from '../../src/db/client.js';
import type { AuthUser } from '../../src/plugins/auth.js';

const { warehouseRoutes, WAREHOUSE_START_KEY } = await import('../../src/routes/warehouses.js');

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;
const RUN = String(Date.now()).slice(-6);

suite('«Мои материалы»: /warehouses/me* (реальный PostgreSQL)', { timeout: 120_000 }, () => {
  let app: FastifyInstance;
  let sql: ReturnType<typeof postgres>;
  const siteA = randomUUID();
  const siteB = randomUUID();
  const siteOff = randomUUID();
  const mol = randomUUID();
  const molOther = randomUUID();
  const cc = randomUUID();
  const admin = randomUUID();
  const deliveryIds: string[] = [];
  const P = (s: string) => `${s} ${RUN}`;

  let currentUser: AuthUser;
  const as = (u: Partial<AuthUser> & Pick<AuthUser, 'role'>) => {
    currentUser = {
      id: randomUUID(),
      siteId: null,
      contractorCustomerId: null,
      responsiblePersonId: null,
      siteIds: [],
      sessionId: 's',
      ...u,
    } as AuthUser;
  };
  const get = (url: string) => app.inject({ method: 'GET', url });

  beforeAll(async () => {
    sql = postgres(TEST_DATABASE_URL!, { max: 4, prepare: false });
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
        async (r: { user?: AuthUser }, reply: { code: (c: number) => { send: (b: unknown) => void } }) => {
          if (!r.user || !roles.includes(r.user.role)) reply.code(403).send({ error: 'forbidden' });
        },
    );
    await app.register(warehouseRoutes);
    await app.ready();

    await sql`DELETE FROM settings WHERE key = ${WAREHOUSE_START_KEY}`;
    await sql`INSERT INTO settings (key, value) VALUES (${WAREHOUSE_START_KEY}, '"2026-02-01"'::jsonb)`;
    await sql`INSERT INTO sites (id, code, name, is_active) VALUES
      (${siteA}, ${`MA${RUN}`}, 'Мои А', true),
      (${siteB}, ${`MB${RUN}`}, 'Мои Б', true),
      (${siteOff}, ${`MX${RUN}`}, 'Мои выключен', false)`;
    await sql`INSERT INTO responsible_persons (id, full_name, is_active) VALUES
      (${mol}, ${P('МОЛ мой')}, true), (${molOther}, ${P('МОЛ чужой')}, true)`;
    await sql`INSERT INTO customer_counterparties (id, inn, name) VALUES (${cc}, ${`77${RUN}0002`}, ${P('Подрядчик мой')})`;
    // Связи подрядчика: А — из 1С, Б — вручную скрыта, выключенный объект — из 1С.
    for (const [site, manual] of [
      [siteA, null],
      [siteB, 'none'],
      [siteOff, null],
    ] as const) {
      await sql`INSERT INTO customer_counterparty_sites (customer_counterparty_id, site_id, onec_kind,
                  onec_realization_docs, onec_realization_sum, onec_tolling_docs, onec_tolling_sum,
                  onec_loaded_at, manual_kind, manual_at)
        VALUES (${cc}, ${site}, 'realization', 1, 100, 0, 0, now(), ${manual},
                ${manual ? new Date().toISOString() : null})`;
    }
    await sql`INSERT INTO users (id, email, password_hash, role, full_name, is_active)
      VALUES (${admin}, ${`wm-${admin}@test`}, 'x', 'admin', 'Админ', true)`;

    // Загрузка остатков МОЛ на 2026-02-05: две позиции на А.
    as({ id: admin, role: 'admin' });
    const up = await app.inject({
      method: 'POST',
      url: `/api/v1/warehouses/holders/mol:${mol}/uploads`,
      payload: {
        id: randomUUID(),
        asOfDate: '2026-02-05',
        rows: [
          { siteId: siteA, nameRaw: P('Профиль'), unit: 'шт', qty: '10' },
          { siteId: siteA, nameRaw: P('Держатель'), unit: 'шт', qty: '4' },
        ],
      },
    });
    expect(up.statusCode, up.body).toBe(200);
    // Приёмка на МОЛ после загрузки: +3 профиля на А.
    const [status] = await sql<{ id: string }[]>`
      SELECT id FROM statuses WHERE entity_type = 'delivery' AND code = 'confirmed_mol' LIMIT 1`;
    const did = randomUUID();
    deliveryIds.push(did);
    await sql`INSERT INTO deliveries (id, site_id, status_id, arrived_at, recipient_mol_id, version)
      VALUES (${did}, ${siteA}, ${status!.id}, '2026-02-10T09:00:00Z', ${mol}, 1)`;
    await sql`INSERT INTO delivery_items (delivery_id, name_raw, qty_actual, unit, line_no)
      VALUES (${did}, ${P('Профиль')}, '3', 'шт', 1)`;
  });

  afterAll(async () => {
    if (!sql) return;
    await sql`DELETE FROM delivery_items WHERE delivery_id = ANY(${deliveryIds}::uuid[])`;
    await sql`DELETE FROM deliveries WHERE id = ANY(${deliveryIds}::uuid[])`;
    await sql`DELETE FROM warehouse_uploads WHERE mol_id = ${mol}`;
    await sql`DELETE FROM customer_counterparty_sites WHERE customer_counterparty_id = ${cc}`;
    await sql`DELETE FROM customer_counterparties WHERE id = ${cc}`;
    await sql`DELETE FROM responsible_persons WHERE id IN (${mol}, ${molOther})`;
    await sql`DELETE FROM sites WHERE id IN (${siteA}, ${siteB}, ${siteOff})`;
    await sql`DELETE FROM users WHERE id = ${admin}`;
    await sql`DELETE FROM settings WHERE key = ${WAREHOUSE_START_KEY}`;
    await app?.close();
    await sql.end({ timeout: 5 });
  });

  it('Пользователь-МОЛ видит свои материалы; повтор — тот же ответ', async () => {
    as({ role: 'member', responsiblePersonId: mol });
    const res = await get('/api/v1/warehouses/me?date=2026-02-20');
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body.holder.holder).toBe(`mol:${mol}`);
    const qty = Object.fromEntries(
      (body.items as { name: string; qty: string }[]).map((i) => [i.name, Number(i.qty)]),
    );
    expect(qty).toEqual({ [P('Профиль')]: 13, [P('Держатель')]: 4 });
    const again = await get('/api/v1/warehouses/me?date=2026-02-20');
    expect(again.json()).toEqual(body);
  });

  it('история Пользователя — без id приёмок, номер остаётся; менеджеру — с id', async () => {
    as({ role: 'member', responsiblePersonId: mol });
    const res = await get('/api/v1/warehouses/me/history?to=2026-02-20');
    expect(res.statusCode, res.body).toBe(200);
    const receipt = (res.json().items as { kind: string; deliveryId: string | null; deliveryDisplayId: number | null }[])
      .find((e) => e.kind === 'receipt');
    expect(receipt).toBeDefined();
    expect(receipt!.deliveryId).toBeNull();
    expect(receipt!.deliveryDisplayId).not.toBeNull();

    as({ role: 'manager', responsiblePersonId: mol });
    const mgr = await get('/api/v1/warehouses/me/history?to=2026-02-20');
    const mgrReceipt = (mgr.json().items as { kind: string; deliveryId: string | null }[]).find(
      (e) => e.kind === 'receipt',
    );
    expect(mgrReceipt!.deliveryId).toBe(deliveryIds[0]);
  });

  it('путь материала Пользователя — только записи его держателя, без id операций', async () => {
    as({ role: 'member', responsiblePersonId: mol });
    const me = await get('/api/v1/warehouses/me?date=2026-02-20');
    const key = (me.json().items as { name: string; key: string }[]).find((i) => i.name === P('Профиль'))!.key;
    const res = await get(`/api/v1/warehouses/me/trail?key=${encodeURIComponent(key)}`);
    expect(res.statusCode, res.body).toBe(200);
    const trail = res.json();
    expect(trail.entries.length).toBeGreaterThan(0);
    for (const e of trail.entries) {
      expect(e.holder.holder).toBe(`mol:${mol}`);
      expect(e.deliveryId).toBeNull();
      expect(e.shipmentId).toBeNull();
    }
    for (const n of trail.now) expect(n.holder.holder).toBe(`mol:${mol}`);
  });

  it('варианты формы у МОЛ: откуда — где есть остаток; куда — активные объекты; получатели и единицы', async () => {
    as({ role: 'member', responsiblePersonId: mol });
    const res = await get('/api/v1/warehouses/me/transfer-options');
    expect(res.statusCode, res.body).toBe(200);
    const o = res.json();
    expect(o.fromSites.map((s: { id: string }) => s.id)).toEqual([siteA]);
    const to = o.toSites.map((s: { id: string }) => s.id);
    expect(to).toEqual(expect.arrayContaining([siteA, siteB]));
    expect(to).not.toContain(siteOff);
    const rec = o.recipients.map((r: { id: string }) => r.id);
    expect(rec).toEqual(expect.arrayContaining([mol, molOther]));
    expect(o.units.length).toBeGreaterThan(0);
  });

  it('варианты формы у подрядчика: только его объекты, без скрытых и выключенных; откуда — и без остатка', async () => {
    as({ role: 'member', contractorCustomerId: cc });
    const res = await get('/api/v1/warehouses/me/transfer-options');
    expect(res.statusCode, res.body).toBe(200);
    const o = res.json();
    expect(o.holder.holder).toBe(`contractor:${cc}`);
    expect(o.toSites.map((s: { id: string }) => s.id)).toEqual([siteA]);
    // Остатка в MatCheck нет — начать заявку можно со своих объектов (0177).
    expect(o.fromSites.map((s: { id: string }) => s.id)).toEqual([siteA]);
    expect(o.recipients.map((r: { id: string }) => r.id)).toEqual(expect.arrayContaining([mol, molOther]));
    expect(o.contractors).toContainEqual(expect.objectContaining({ id: cc, siteIds: [siteA] }));
  });

  it('без привязки — 404 not_bound; привязка к подрядчику у менеджера не считается', async () => {
    as({ role: 'manager' });
    for (const url of [
      '/api/v1/warehouses/me',
      '/api/v1/warehouses/me/history',
      '/api/v1/warehouses/me/trail?key=x',
      '/api/v1/warehouses/me/transfer-options',
    ]) {
      const res = await get(url);
      expect(res.statusCode, url).toBe(404);
      expect(res.json().error).toBe('not_bound');
    }
    as({ role: 'manager', contractorCustomerId: cc });
    expect((await get('/api/v1/warehouses/me')).statusCode).toBe(404);
  });

  it('держатель не подставляется из запроса: чужой МОЛ в параметрах игнорируется', async () => {
    as({ role: 'member', responsiblePersonId: molOther });
    const res = await get(`/api/v1/warehouses/me?date=2026-02-20&holder=mol:${mol}`);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().holder.holder).toBe(`mol:${molOther}`);
    expect(res.json().items).toEqual([]);
  });
});
