/**
 * Заявки «Пользователя» (member, склады Э4b) — на настоящем PostgreSQL.
 *
 *   • создание: только свои материалы (держатель, «откуда» — где числится, «куда» — из
 *     вариантов формы); повтор того же id и тела — та же заявка, другое тело — 409;
 *   • видимость: только заявки своего держателя (исходящие и входящие), чужая — 404;
 *   • правка и отмена: только автор и только до согласования; повтор правки — без
 *     изменений и без нового события; повтор отмены — тот же ответ, одно событие;
 *     гонка «согласование против правки» — детерминированно, через блокировку строки;
 *   • ответ: без почт сотрудников, без id операций в событиях и без повторов;
 *   • вложения: прикладывает автор, тот же файл второй раз — та же запись; удаляет
 *     только свой файл и только до согласования; скачать — в пределах своих заявок;
 *   • Пользователь-подрядчик: свои объекты, скрытая связь — нельзя.
 *
 * Запуск: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5444/<база>
 */
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import { drizzle } from 'drizzle-orm/postgres-js';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../src/db/schema.js';
import type { Db } from '../../src/db/client.js';
import type { AuthUser } from '../../src/plugins/auth.js';
import type * as Events from '../../src/routes/events.js';
import type * as S3Signer from '../../src/domain/storage/s3.signer.js';

const store = vi.hoisted(() => ({ files: new Map<string, Buffer>() }));

vi.mock('../../src/routes/events.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Events>()),
  publishEvent: vi.fn(),
}));
vi.mock('../../src/domain/storage/s3.signer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof S3Signer>()),
  putObject: vi.fn(async (key: string, body: Buffer) => {
    store.files.set(key, body);
  }),
  getObject: vi.fn(async (key: string) => {
    const f = store.files.get(key);
    if (!f) throw new Error(`S3 GET ${key} failed: HTTP 404`);
    return f;
  }),
}));

const { transferRoutes } = await import('../../src/routes/transfers.js');
const { WAREHOUSE_START_KEY } = await import('../../src/domain/warehouse/member-options.js');

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;
const RUN = String(Date.now()).slice(-6);
const BOUNDARY = 'member-transfers-boundary';

function multipartBody(fileName: string, content: Buffer) {
  return {
    payload: Buffer.concat([
      Buffer.from(
        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\n` +
          'Content-Type: application/octet-stream\r\n\r\n',
        'utf8',
      ),
      content,
      Buffer.from(`\r\n--${BOUNDARY}--\r\n`),
    ]),
    headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
  };
}

suite('заявки «Пользователя» (реальный PostgreSQL)', { timeout: 120_000 }, () => {
  let app: FastifyInstance;
  let sql: ReturnType<typeof postgres>;
  const siteA = randomUUID();
  const siteB = randomUUID();
  const siteD = randomUUID();
  const molMe = randomUUID();
  const molIn = randomUUID();
  const molFar = randomUUID();
  const cc = randomUUID();
  const uMe = randomUUID();
  const uIn = randomUUID();
  const uFar = randomUUID();
  const uCc = randomUUID();
  const uMgr = randomUUID();
  const uploadIds: string[] = [];

  const users: Record<string, AuthUser> = {
    me: { id: uMe, role: 'member', siteId: null, contractorCustomerId: null, responsiblePersonId: molMe, sessionId: 's' },
    in: { id: uIn, role: 'member', siteId: null, contractorCustomerId: null, responsiblePersonId: molIn, sessionId: 's' },
    far: { id: uFar, role: 'member', siteId: null, contractorCustomerId: null, responsiblePersonId: molFar, sessionId: 's' },
    cc: { id: uCc, role: 'member', siteId: null, contractorCustomerId: cc, responsiblePersonId: null, sessionId: 's' },
    mgr: { id: uMgr, role: 'manager', siteId: null, contractorCustomerId: null, sessionId: 's' },
  };
  let currentUser: AuthUser = users.me!;
  const as = (k: keyof typeof users) => {
    currentUser = users[k]!;
  };

  const molBody = (o: Partial<Record<string, unknown>> = {}) => ({
    ownerKind: 'mol',
    fromSiteId: siteA,
    toSiteId: siteB,
    fromMolId: molMe,
    toMolId: molIn,
    items: [{ itemKind: 'material', nameRaw: `Профиль ${RUN}`, unit: 'шт', qty: '2' }],
    ...o,
  });
  const create = (body: object, id = randomUUID()) =>
    app.inject({ method: 'POST', url: '/api/v1/transfers', payload: { id, ...body } });
  const card = (id: string) => app.inject({ method: 'GET', url: `/api/v1/transfers/${id}` });
  const patch = (id: string, body: object) =>
    app.inject({ method: 'PATCH', url: `/api/v1/transfers/${id}`, payload: body });
  const cancel = (id: string) =>
    app.inject({ method: 'POST', url: `/api/v1/transfers/${id}/cancel`, payload: {} });
  const approve = (id: string) =>
    app.inject({ method: 'POST', url: `/api/v1/transfers/${id}/approve`, payload: {} });
  const events = async (id: string) =>
    Number(
      (await sql<{ n: string }[]>`SELECT count(*)::text AS n FROM transfer_events WHERE transfer_id = ${id}`)[0]!.n,
    );

  const upload = async (holder: { mol?: string; cc?: string }, site: string, name: string) => {
    const id = randomUUID();
    uploadIds.push(id);
    await sql`INSERT INTO warehouse_uploads (id, mol_id, contractor_customer_id, as_of, request_hash, rows_count)
      VALUES (${id}, ${holder.mol ?? null}, ${holder.cc ?? null}, '2026-02-02T00:00:00+03', ${id.replace(/-/g, '')}, 1)`;
    await sql`INSERT INTO warehouse_upload_items (upload_id, row_no, site_id, name_raw, unit, qty)
      VALUES (${id}, 1, ${site}, ${name}, 'шт', 50)`;
  };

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
        async (r: { user?: AuthUser }, reply: { code: (c: number) => { send: (b: unknown) => void } }) => {
          if (!r.user || !roles.includes(r.user.role)) reply.code(403).send({ error: 'forbidden' });
        },
    );
    await app.register(multipart, { limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
    await app.register(transferRoutes);
    await app.ready();

    await sql`DELETE FROM settings WHERE key = ${WAREHOUSE_START_KEY}`;
    await sql`INSERT INTO settings (key, value) VALUES (${WAREHOUSE_START_KEY}, '"2026-02-01"'::jsonb)`;
    await sql`INSERT INTO sites (id, code, name, is_active) VALUES
      (${siteA}, ${`TA${RUN}`}, 'Заявки А', true),
      (${siteB}, ${`TB${RUN}`}, 'Заявки Б', true),
      (${siteD}, ${`TD${RUN}`}, 'Заявки Д', true)`;
    await sql`INSERT INTO responsible_persons (id, full_name, is_active) VALUES
      (${molMe}, ${`МОЛ я ${RUN}`}, true), (${molIn}, ${`МОЛ получатель ${RUN}`}, true),
      (${molFar}, ${`МОЛ посторонний ${RUN}`}, true)`;
    await sql`INSERT INTO customer_counterparties (id, inn, name) VALUES (${cc}, ${`79${RUN}0003`}, ${`Подрядчик ${RUN}`})`;
    for (const [site, manual] of [
      [siteA, null],
      [siteD, null],
      [siteB, 'none'],
    ] as const) {
      await sql`INSERT INTO customer_counterparty_sites (customer_counterparty_id, site_id, onec_kind,
                  onec_realization_docs, onec_realization_sum, onec_tolling_docs, onec_tolling_sum,
                  onec_loaded_at, manual_kind, manual_at)
        VALUES (${cc}, ${site}, 'realization', 1, 100, 0, 0, now(), ${manual},
                ${manual ? new Date().toISOString() : null})`;
    }
    // Учётки: у менеджера пустое ФИО — в ответе Пользователю почта не должна показаться.
    await sql`INSERT INTO users (id, email, password_hash, role, is_active, full_name, responsible_person_id, contractor_customer_id) VALUES
      (${uMe}, ${`mt-me-${RUN}@test`}, 'x', 'member', true, 'Я Пользователь', ${molMe}, NULL),
      (${uIn}, ${`mt-in-${RUN}@test`}, 'x', 'member', true, 'Получатель', ${molIn}, NULL),
      (${uFar}, ${`mt-far-${RUN}@test`}, 'x', 'member', true, 'Посторонний', ${molFar}, NULL),
      (${uCc}, ${`mt-cc-${RUN}@test`}, 'x', 'member', true, 'Сотрудник подрядчика', NULL, ${cc}),
      (${uMgr}, ${`mt-mgr-${RUN}@test`}, 'x', 'manager', true, NULL, NULL, NULL)`;
    await upload({ mol: molMe }, siteA, `Профиль ${RUN}`);
    // У получателя тоже есть остаток на А: его правка чужой заявки проходит проверку тела
    // и упирается именно в авторство.
    await upload({ mol: molIn }, siteA, `Профиль ${RUN}`);
    await upload({ cc }, siteA, `Арматура ${RUN}`);
  });

  afterAll(async () => {
    if (!sql) return;
    const ids = (
      await sql<{ id: string }[]>`SELECT id FROM transfers WHERE created_by_user_id IN (${uMe}, ${uCc}, ${uMgr})`
    ).map((r) => r.id);
    await sql`DELETE FROM transfer_attachments WHERE transfer_id = ANY(${ids}::uuid[])`;
    await sql`DELETE FROM transfer_events WHERE transfer_id = ANY(${ids}::uuid[])`;
    await sql`DELETE FROM transfer_items WHERE transfer_id = ANY(${ids}::uuid[])`;
    await sql`DELETE FROM transfers WHERE id = ANY(${ids}::uuid[])`;
    await sql`DELETE FROM warehouse_uploads WHERE id = ANY(${uploadIds}::uuid[])`;
    await sql`DELETE FROM users WHERE id IN (${uMe}, ${uIn}, ${uFar}, ${uCc}, ${uMgr})`;
    await sql`DELETE FROM customer_counterparty_sites WHERE customer_counterparty_id = ${cc}`;
    await sql`DELETE FROM customer_counterparties WHERE id = ${cc}`;
    await sql`DELETE FROM responsible_persons WHERE id IN (${molMe}, ${molIn}, ${molFar})`;
    await sql`DELETE FROM sites WHERE id IN (${siteA}, ${siteB}, ${siteD})`;
    await sql`DELETE FROM settings WHERE key = ${WAREHOUSE_START_KEY}`;
    await app?.close();
    await sql.end({ timeout: 5 });
  });

  it('создание своей заявки; повтор того же id и тела — та же заявка; другое тело — 409', async () => {
    as('me');
    const id = randomUUID();
    const first = await create(molBody(), id);
    expect(first.statusCode, first.body).toBe(200);
    const again = await create(molBody(), id);
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json().displayId).toBe(first.json().displayId);
    const rows = await sql`SELECT id FROM transfers WHERE id = ${id}`;
    expect(rows).toHaveLength(1);
    const other = await create(molBody({ comment: 'другое' }), id);
    expect(other.statusCode).toBe(409);
  });

  it('чужие материалы нельзя: чужой МОЛ, объект без остатка, заявка подрядчика', async () => {
    as('me');
    expect((await create(molBody({ fromMolId: molIn }))).json().error).toBe('foreign_holder');
    const noStock = await create(molBody({ fromSiteId: siteD, toSiteId: siteB }));
    expect(noStock.statusCode).toBe(400);
    expect(noStock.json().error).toBe('from_site_not_available');
    const asCc = await create({ ...molBody(), ownerKind: 'contractor', fromMolId: null, toMolId: null, contractorCustomerId: cc });
    expect(asCc.statusCode).toBe(403);
  });

  it('видимость: исходящая — автору, входящая — получателю, постороннему — 404', async () => {
    as('me');
    const t = (await create(molBody())).json();
    as('in');
    expect((await card(t.id)).statusCode).toBe(200);
    const listIn = await app.inject({ method: 'GET', url: '/api/v1/transfers?limit=200' });
    expect(listIn.json().items.map((i: { id: string }) => i.id)).toContain(t.id);
    as('far');
    expect((await card(t.id)).statusCode).toBe(404);
    const listFar = await app.inject({ method: 'GET', url: '/api/v1/transfers?limit=200' });
    expect(listFar.json().items.map((i: { id: string }) => i.id)).not.toContain(t.id);
    expect((await cancel(t.id)).statusCode).toBe(404);
  });

  it('правка: автор до согласования; повтор — без нового события; не автор — 403; после согласования — 409', async () => {
    as('me');
    const t = (await create(molBody())).json();
    const body = molBody({ comment: 'уточнил', baseVersion: t.version });
    const edited = await patch(t.id, body);
    expect(edited.statusCode, edited.body).toBe(200);
    const before = await events(t.id);
    const repeat = await patch(t.id, { ...body, baseVersion: edited.json().version });
    expect(repeat.statusCode, repeat.body).toBe(200);
    expect(repeat.json().version).toBe(edited.json().version);
    expect(await events(t.id)).toBe(before);

    as('in');
    const foreign = await patch(t.id, { ...body, fromMolId: molIn });
    expect(foreign.statusCode).toBe(403);
    expect(foreign.json().error).toBe('not_author');
    // Подставить чужого МОЛ-отправителя нельзя ещё до блокировки.
    expect((await patch(t.id, body)).json().error).toBe('foreign_holder');

    as('mgr');
    expect((await approve(t.id)).statusCode).toBe(200);
    as('me');
    const late = await patch(t.id, { ...body, baseVersion: edited.json().version + 1 });
    expect(late.statusCode).toBe(409);
    expect(late.json().error).toBe('transfer_approved');
    const lateCancel = await cancel(t.id);
    expect(lateCancel.statusCode).toBe(409);
    const view = (await card(t.id)).json();
    expect(view.allowedActions).toEqual({
      edit: false,
      approve: false,
      confirm: false,
      reject: false,
      cancel: false,
      correct: false,
      revoke: false,
    });
  });

  it('гонка «согласование против правки»: правка ждёт блокировку и видит согласование — 409', async () => {
    as('me');
    const t = (await create(molBody())).json();
    let pending: ReturnType<typeof patch> | undefined;
    await sql.begin(async (tx) => {
      await tx`SELECT 1 FROM transfers WHERE id = ${t.id} FOR UPDATE`;
      pending = patch(t.id, molBody({ comment: 'гонка', baseVersion: t.version }));
      await new Promise((r) => setTimeout(r, 300));
      await tx`UPDATE transfers SET approved_at = now(), approved_by_user_id = ${uMgr} WHERE id = ${t.id}`;
    });
    const res = await pending!;
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('transfer_approved');
  });

  it('отмена: автор до согласования; повтор — тот же ответ и одно событие отмены', async () => {
    as('me');
    const t = (await create(molBody())).json();
    const first = await cancel(t.id);
    expect(first.statusCode, first.body).toBe(200);
    const n = await events(t.id);
    const again = await cancel(t.id);
    expect(again.statusCode).toBe(200);
    expect(again.json().state).toBe(first.json().state);
    expect(await events(t.id)).toBe(n);
  });

  it('ответ Пользователю: без почт, без id операций и подробностей событий, без повторов', async () => {
    as('me');
    const t = (await create(molBody())).json();
    as('mgr');
    const mgrView = (await approve(t.id)).json();
    expect(mgrView.approvedBy.name).toBe(`mt-mgr-${RUN}@test`);
    as('me');
    const v = (await card(t.id)).json();
    expect(v.approvedBy.name).toBe('Сотрудник');
    expect(JSON.stringify(v)).not.toContain('@test');
    expect(v.duplicates).toEqual([]);
    for (const e of v.events) {
      expect(e.shipmentId).toBeNull();
      expect(e.deliveryId).toBeNull();
      expect(e.details).toEqual({});
    }
    const list = (await app.inject({ method: 'GET', url: '/api/v1/transfers?limit=200' })).json();
    expect(JSON.stringify(list)).not.toContain('@test');
  });

  it('вложения: тот же файл дважды — одна запись; чужой не удалить; после согласования — 409', async () => {
    as('me');
    const t = (await create(molBody())).json();
    const file = Buffer.from(`%PDF-1.4 member ${RUN}`);
    const up = () =>
      app.inject({ method: 'POST', url: `/api/v1/transfers/${t.id}/attachments`, ...multipartBody('акт.pdf', file) });
    const a1 = await up();
    expect(a1.statusCode, a1.body).toBe(200);
    const a2 = await up();
    expect(a2.json().attachments).toHaveLength(1);
    const attId = a1.json().attachments[0].id as string;

    as('in');
    const dl = await app.inject({ method: 'GET', url: `/api/v1/transfers/${t.id}/attachments/${attId}/file` });
    expect(dl.statusCode).toBe(200);
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/transfers/${t.id}/attachments/${attId}` })).statusCode).toBe(403);
    as('far');
    const dlFar = await app.inject({ method: 'GET', url: `/api/v1/transfers/${t.id}/attachments/${attId}/file` });
    expect(dlFar.statusCode).toBe(404);

    as('mgr');
    await approve(t.id);
    as('me');
    const del = await app.inject({ method: 'DELETE', url: `/api/v1/transfers/${t.id}/attachments/${attId}` });
    expect(del.statusCode).toBe(409);
  });

  it('удаление своего файла до согласования; повтор — тот же ответ', async () => {
    as('me');
    const t = (await create(molBody())).json();
    const a = await app.inject({
      method: 'POST',
      url: `/api/v1/transfers/${t.id}/attachments`,
      ...multipartBody('скан.pdf', Buffer.from(`%PDF-1.4 ${RUN} ${t.id}`)),
    });
    const attId = a.json().attachments[0].id as string;
    const url = `/api/v1/transfers/${t.id}/attachments/${attId}`;
    const d1 = await app.inject({ method: 'DELETE', url });
    expect(d1.statusCode, d1.body).toBe(200);
    const d2 = await app.inject({ method: 'DELETE', url });
    expect(d2.statusCode).toBe(200);
    expect(d2.json().attachments).toEqual(d1.json().attachments);
  });

  it('Пользователь-подрядчик: между своими объектами; скрытая связь — нельзя; видит только свои', async () => {
    as('cc');
    const body = {
      ownerKind: 'contractor',
      fromSiteId: siteA,
      toSiteId: siteD,
      contractorCustomerId: cc,
      items: [{ itemKind: 'material', nameRaw: `Арматура ${RUN}`, unit: 'шт', qty: '1' }],
    };
    const ok = await create(body);
    expect(ok.statusCode, ok.body).toBe(200);
    const hidden = await create({ ...body, toSiteId: siteB });
    expect(hidden.statusCode).toBe(400);
    expect(hidden.json().error).toBe('to_site_not_available');
    const list = (await app.inject({ method: 'GET', url: '/api/v1/transfers?limit=200' })).json();
    for (const i of list.items as { ownerKind: string }[]) expect(i.ownerKind).toBe('contractor');
    as('me');
    expect((await card(ok.json().id)).statusCode).toBe(404);
  });
});
