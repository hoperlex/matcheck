/**
 * Стенд «Перемещения v2»: два объекта, три МОЛ, подрядчики КС и ФОРТЭКС (связаны с обоими
 * объектами и сопоставлены операционным контрагентам по ИНН), «Третий» — без связи.
 * Данные — свои на каждый запуск; close() убирает всё за собой.
 */
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { drizzle } from 'drizzle-orm/postgres-js';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import postgres from 'postgres';
import { expect } from 'vitest';
import type { Transfer, TransferPreviewResponse, WarehousePosition } from '@matcheck/contracts';
import * as schema from '../../src/db/schema.js';
import type { Db } from '../../src/db/client.js';
import type { AuthUser } from '../../src/plugins/auth.js';

export type Line = {
  id?: string;
  nameRaw: string;
  unit?: string;
  qty: string;
  itemKind?: 'material' | 'asset';
  inventoryNumber?: string;
  sourceKey?: string;
  purpose?: string;
  holder?: { molId: string } | { contractorId: string };
  fromStorage?: boolean;
};
type Reply = { statusCode: number; body: string; json: () => Record<string, never> };

export async function sidesBench(url: string) {
  const RUN = String(Date.now()).slice(-7);
  const sql = postgres(url, { max: 8, prepare: false });
  const db = drizzle(sql, { schema, casing: 'snake_case' }) as unknown as Db;
  const { transferRoutes } = await import('../../src/routes/transfers.js');
  const { deliveryRoutes } = await import('../../src/routes/deliveries.js');
  const { shipmentRoutes } = await import('../../src/routes/shipments.js');
  const { reportRoutes } = await import('../../src/routes/reports.js');
  const { syncRoutes } = await import('../../src/routes/sync.js');
  const { warehouseRoutes, WAREHOUSE_START_KEY } = await import('../../src/routes/warehouses.js');
  const { mskDayStart, mskToday } = await import('../../src/domain/warehouse/key.js');

  const ids = {
    siteA: randomUUID(),
    siteB: randomUUID(),
    mol1: randomUUID(),
    mol2: randomUUID(),
    mol3: randomUUID(),
    ks: randomUUID(),
    fx: randomUUID(),
    third: randomUUID(),
    opKs: randomUUID(),
    opFx: randomUUID(),
    admin: randomUUID(),
    mgrA: randomUUID(),
    mgrB: randomUUID(),
    kppA: randomUUID(),
    kppB: randomUUID(),
  };
  const P = (s: string) => `${s} ${RUN}`;

  let current: AuthUser;
  let mobile = false;
  const as = (id: string, role: AuthUser['role'] = 'manager', extra: Partial<AuthUser> = {}) => {
    current = {
      id,
      role,
      siteId: null,
      contractorCustomerId: null,
      responsiblePersonId: null,
      siteIds: [],
      ...extra,
    } as unknown as AuthUser;
    mobile = false;
  };
  as(ids.mgrA);

  const app = Fastify({ logger: false });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorate('db', db as never);
  app.decorate('authenticate', async (r: { user?: AuthUser }) => {
    r.user = current;
  });
  app.decorate(
    'authorize',
    (...roles: AuthUser['role'][]) =>
      async (
        r: { user?: AuthUser },
        reply: { code: (c: number) => { send: (b: unknown) => void } },
      ) => {
        // Наблюдателю просмотр открывает матрица прав — здесь считаем, что открыт.
        if (r.user?.role === 'observer') return;
        if (!r.user || !roles.includes(r.user.role)) reply.code(403).send({ error: 'forbidden' });
      },
  );
  for (const plugin of [
    transferRoutes,
    deliveryRoutes,
    shipmentRoutes,
    reportRoutes,
    syncRoutes,
    warehouseRoutes,
  ]) {
    await app.register(plugin);
  }
  await app.ready();

  const day = (offset: number) => {
    const d = new Date(mskDayStart(mskToday()).getTime() + offset * 86_400_000 + 3_600_000 * 12);
    return d.toLocaleDateString('en-CA', { timeZone: 'Europe/Moscow' });
  };
  const [before] = await sql`SELECT value FROM settings WHERE key = ${WAREHOUSE_START_KEY}`;
  await sql`INSERT INTO settings (key, value) VALUES (${WAREHOUSE_START_KEY}, to_jsonb(${day(-10)}::text))
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  await sql`INSERT INTO sites (id, code, name) VALUES
    (${ids.siteA}, ${`SA${RUN}`}, 'Стороны А'), (${ids.siteB}, ${`SB${RUN}`}, 'Стороны Б')`;
  await sql`INSERT INTO responsible_persons (id, full_name, is_active) VALUES
    (${ids.mol1}, ${P('Ващук')}, true), (${ids.mol2}, ${P('Кенгашев')}, true), (${ids.mol3}, ${P('Абдурахмонов')}, true)`;
  const inn = (n: number) => `9${RUN}${String(n).padStart(2, '0')}`;
  await sql`INSERT INTO customer_counterparties (id, inn, name) VALUES
    (${ids.ks}, ${inn(1)}, ${P('ООО КС')}), (${ids.fx}, ${inn(2)}, ${P('ООО ФОРТЭКС')}), (${ids.third}, ${inn(3)}, ${P('ООО Третий')})`;
  await sql`INSERT INTO counterparties (id, inn, name) VALUES
    (${ids.opKs}, ${inn(1)}, ${P('КС опер.')}), (${ids.opFx}, ${inn(2)}, ${P('ФОРТЭКС опер.')})`;
  for (const c of [ids.ks, ids.fx]) {
    for (const s of [ids.siteA, ids.siteB]) {
      await sql`INSERT INTO customer_counterparty_sites (customer_counterparty_id, site_id, manual_kind, manual_at)
        VALUES (${c}, ${s}, 'realization', now())`;
    }
  }
  const extraUsers: string[] = [];
  for (const [id, role, site] of [
    [ids.admin, 'admin', null],
    [ids.mgrA, 'manager', null],
    [ids.mgrB, 'manager', null],
    [ids.kppA, 'inspector_kpp', ids.siteA],
    [ids.kppB, 'inspector_kpp', ids.siteB],
  ] as const) {
    await sql`INSERT INTO users (id, email, password_hash, role, site_id, full_name)
      VALUES (${id}, ${`sd-${id}@test`}, 'x', ${role}, ${site}, 'Сотрудник')`;
  }

  const req = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, payload?: object) =>
    app.inject({
      method,
      url: path,
      ...(payload ? { payload } : {}),
      ...(mobile ? { headers: { 'x-client-type': 'mobile' } } : {}),
    }) as unknown as Promise<Reply>;

  const transferIds: string[] = [];
  const side = {
    central: (siteId: string = ids.siteA, molId?: string) => ({ kind: 'central', siteId, ...(molId ? { molId } : {}) }),
    mol: (molId: string, siteId: string = ids.siteA) => ({ kind: 'mol', siteId, molId }),
    con: (contractorId: string, siteId: string = ids.siteA) => ({ kind: 'contractor', siteId, contractorId }),
  };
  const lines = (list: Line[]) => list.map((l) => ({ unit: 'шт', ...l }));

  const create = async (body: Record<string, unknown> & { items: Line[] }, id: string = randomUUID()) => {
    transferIds.push(id);
    const res = await req('POST', '/api/v1/transfers', { id, ...body, items: lines(body.items) });
    return { id, res };
  };
  const created = async (body: Record<string, unknown> & { items: Line[] }) => {
    as(ids.mgrA);
    const { res } = await create(body);
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as unknown as Transfer;
  };
  const card = async (id: string) => {
    const res = await req('GET', `/api/v1/transfers/${id}`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as unknown as Transfer;
  };
  const approve = async (id: string, extra: object = {}) => {
    as(ids.mgrB);
    const { version } = await card(id);
    return req('POST', `/api/v1/transfers/${id}/approve`, { version, ...extra });
  };
  /** Принять: количества по порядку строк; не заданы — как заявлено. */
  const receive = async (id: string, qty?: string[], extra: object = {}) => {
    const c = await card(id);
    return req('POST', `/api/v1/transfers/${id}/receive`, {
      deliveryId: randomUUID(),
      version: c.version,
      items: c.items.map((i, n) => ({ transferItemId: i.id, qty: qty?.[n] ?? i.qty })),
      ...extra,
    });
  };
  /** Создать, согласовать и подтвердить — весь путь. */
  const pass = async (body: Record<string, unknown> & { items: Line[] }, o: { approve?: object; qty?: string[] } = {}) => {
    const t = await created(body);
    const ok = await approve(t.id, o.approve);
    expect(ok.statusCode, ok.body).toBe(200);
    const done = await receive(t.id, o.qty);
    expect(done.statusCode, done.body).toBe(200);
    as(ids.mgrA);
    return done.json() as unknown as Transfer;
  };
  const act = async (id: string, action: 'correct' | 'revoke', body: object = {}) => {
    const { version } = await card(id);
    return req('POST', `/api/v1/transfers/${id}/${action}`, { version, reason: 'ошибка', ...body });
  };
  const correct = async (id: string, qty: string[]) => {
    const c = await card(id);
    return act(id, 'correct', { items: c.items.map((i, n) => ({ transferItemId: i.id, qty: qty[n]! })) });
  };
  const preview = async (body: Record<string, unknown> & { items: Line[] }) => {
    const res = await req('POST', '/api/v1/transfers/preview', { ...body, items: lines(body.items) });
    return { res, body: res.json() as unknown as TransferPreviewResponse };
  };

  const upload = async (
    holder: string,
    rows: {
      name: string;
      qty: string;
      site?: string;
      unit?: string;
      purpose?: string;
      kind?: 'material' | 'asset';
      inv?: string;
      account?: string;
      onecName?: string;
    }[],
    o: { at?: Date } = {},
  ) => {
    const id = randomUUID();
    const [kind, hid] = holder.split(':') as [string, string];
    const at = (o.at ?? mskDayStart(day(-5))).toISOString();
    await sql`INSERT INTO warehouse_uploads (id, mol_id, contractor_customer_id, as_of, rows_count, uploaded_by_user_id, request_hash)
      VALUES (${id}, ${kind === 'mol' ? hid : null}, ${kind === 'contractor' ? hid : null}, ${at}, ${rows.length}, ${ids.admin}, ${id})`;
    let n = 0;
    for (const r of rows) {
      n += 1;
      await sql`INSERT INTO warehouse_upload_items (upload_id, row_no, site_id, name_raw, unit, qty, purpose, item_kind, inventory_number, account_code, onec_name)
        VALUES (${id}, ${n}, ${r.site ?? ids.siteA}, ${r.name}, ${r.unit ?? 'шт'}, ${r.qty}, ${r.purpose ?? null},
                ${r.kind ?? 'material'}, ${r.inv ?? null}, ${r.account ?? null}, ${r.onecName ?? null})`;
    }
    return id;
  };
  /** Свежая загрузка заслонила бы загрузки следующих тестов: действует последняя по дате. */
  const dropUpload = async (id: string) => {
    await sql`DELETE FROM warehouse_uploads WHERE id = ${id}`;
  };
  /** Всё, что числится (и на хранении) по названию у держателя на объекте. */
  const position = async (holder: string, name: string, siteId: string = ids.siteA) => {
    const was = current;
    as(ids.admin, 'admin');
    const res = await req(
      'GET',
      `/api/v1/warehouses/holders/${holder}?siteId=${siteId}&includeZero=true&limit=200`,
    );
    current = was;
    expect(res.statusCode, res.body).toBe(200);
    return (res.json() as unknown as { items: WarehousePosition[] }).items.find((i) => i.name === name) ?? null;
  };
  const qty = async (holder: string, name: string, siteId: string = ids.siteA) =>
    (await position(holder, name, siteId))?.qty ?? '0';
  const stored = async (holder: string, name: string, siteId: string = ids.siteA) =>
    (await position(holder, name, siteId))?.stored?.qty ?? '0';

  /**
   * Учётка «Пользователь»: одна на МОЛ — повторный вызов возвращает ту же. У подрядчика
   * учёток бывает несколько: вторую даёт другой tag.
   */
  const members = new Map<string, () => void>();
  const user = async (
    role: 'member' | 'manager' | 'monitor',
    bind: { molId?: string; contractorId?: string } = {},
    tag = '',
  ) => {
    const ref = `${role}|${bind.molId}|${bind.contractorId}|${tag}`;
    if (members.has(ref)) return members.get(ref)!;
    const id = randomUUID();
    extraUsers.push(id);
    members.set(ref, () =>
      as(id, role, {
        responsiblePersonId: bind.molId ?? null,
        contractorCustomerId: bind.contractorId ?? null,
      } as Partial<AuthUser>),
    );
    await sql`INSERT INTO users (id, email, password_hash, role, full_name, responsible_person_id, contractor_customer_id)
      VALUES (${id}, ${`sd-${id}@test`}, 'x', ${role}, 'Пользователь', ${bind.molId ?? null}, ${bind.contractorId ?? null})`;
    return members.get(ref)!;
  };

  const close = async () => {
    const own = [ids.siteA, ids.siteB];
    await app.close();
    if (before) await sql`UPDATE settings SET value = ${JSON.stringify(before.value)}::text::jsonb WHERE key = ${WAREHOUSE_START_KEY}`;
    else await sql`DELETE FROM settings WHERE key = ${WAREHOUSE_START_KEY}`;
    await sql`DELETE FROM warehouse_uploads WHERE uploaded_by_user_id = ${ids.admin}`;
    await sql`DELETE FROM deliveries WHERE site_id = ANY(${own})`;
    await sql`DELETE FROM shipments WHERE site_id = ANY(${own})`;
    await sql`DELETE FROM entity_deletions WHERE site_id = ANY(${own})`;
    await sql`DELETE FROM transfer_events WHERE transfer_id = ANY(${transferIds})`;
    await sql`DELETE FROM transfers WHERE id = ANY(${transferIds})`;
    await sql`DELETE FROM assets WHERE code LIKE ${`%${RUN}`}`;
    await sql`DELETE FROM users WHERE id = ANY(${[...extraUsers, ids.admin, ids.mgrA, ids.mgrB, ids.kppA, ids.kppB]})`;
    await sql`DELETE FROM responsible_persons WHERE id = ANY(${[ids.mol1, ids.mol2, ids.mol3]})`;
    await sql`DELETE FROM counterparties WHERE id = ANY(${[ids.opKs, ids.opFx]})`;
    await sql`DELETE FROM customer_counterparties WHERE id = ANY(${[ids.ks, ids.fx, ids.third]})`;
    await sql`DELETE FROM sites WHERE id = ANY(${own})`;
    await sql.end();
  };

  return {
    RUN, P, sql, db, ids, side, as, req, day, create, created, card, approve, receive, pass,
    act, correct, preview, upload, dropUpload, position, qty, stored, user, close,
    /** Заявки и учётки, заведённые мимо помощников: close() уберёт и их. */
    transferIds, extraUsers,
    /** Кто сейчас вошёл. */
    me: () => current,
    asMobile: (id: string, siteId: string) => {
      as(id, 'inspector_kpp', { siteId } as Partial<AuthUser>);
      mobile = true;
    },
    mol: (id: string) => `mol:${id}`,
    con: (id: string) => `contractor:${id}`,
  };
}
export type SidesBench = Awaited<ReturnType<typeof sidesBench>>;
