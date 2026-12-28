/**
 * Вложения к заявке и позиции из Excel (этап 1c) на настоящем PostgreSQL, S3 —
 * в памяти:
 *   - PDF с русским именем: запись, событие, повтор того же файла — та же запись
 *     без второго события; скачивание с именем в UTF-8; мягкое удаление и его повтор;
 *   - чужое расширение, подмена содержимого, инспектор, закрытая заявка — отказ;
 *   - разбор Excel: колонки по заголовку в любом порядке, единица по коду, названию и
 *     синониму, ОС без количества → 1, ошибки построчно, пустые строки пропущены;
 *   - шаблон скачивается и без позиций не разбирается.
 *
 * Запуск: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5444/<база>
 */
import { randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';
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

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;
const RUN = String(Date.now()).slice(-6);
const BOUNDARY = 'transfer-attachments-boundary';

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

const pdf = (marker: string) => Buffer.from(`%PDF-1.4\n%${marker}\n1 0 obj\n<<>>\nendobj\n%%EOF\n`);
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

type Card = {
  attachments: { id: string; fileName: string; mime: string; sizeBytes: number; uploadedBy: { id: string } | null }[];
  events: { event: string }[];
};

suite('перемещение: вложения и позиции из Excel (реальный PostgreSQL)', { timeout: 120_000 }, () => {
  let app: FastifyInstance;
  let sql: ReturnType<typeof postgres>;
  const siteA = randomUUID();
  const siteB = randomUUID();
  const molA = randomUUID();
  const molB = randomUUID();
  const manager = randomUUID();
  const reviewer = randomUUID();
  const kpp = randomUUID();
  const transferIds: string[] = [];

  const user = (id: string, role: AuthUser['role'], siteId: string | null = null) =>
    ({ id, role, siteId, contractorCustomerId: null, siteIds: [] }) as unknown as AuthUser;
  let currentUser: AuthUser = user(manager, 'manager');

  const newTransfer = async () => {
    const id = randomUUID();
    transferIds.push(id);
    currentUser = user(manager, 'manager');
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/transfers',
      payload: {
        id,
        fromSiteId: siteA,
        toSiteId: siteB,
        fromMolId: molA,
        toMolId: molB,
        items: [{ nameRaw: 'Опалубка', unit: 'шт', qty: '4' }],
      },
    });
    expect(res.statusCode).toBe(200);
    return id;
  };
  const upload = (id: string, fileName: string, content: Buffer) =>
    app.inject({ method: 'POST', url: `/api/v1/transfers/${id}/attachments`, ...multipartBody(fileName, content) });

  beforeAll(async () => {
    sql = postgres(TEST_DATABASE_URL!, { max: 4 });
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
    await app.register(multipart, { limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
    await app.register(transferRoutes);
    await app.ready();

    await sql`INSERT INTO sites (id, code, name) VALUES
      (${siteA}, ${`AA${RUN}`}, 'Отправитель (вложения)'), (${siteB}, ${`AB${RUN}`}, 'Получатель (вложения)')`;
    await sql`INSERT INTO responsible_persons (id, full_name, is_active) VALUES
      (${molA}, ${`МОЛ А ${RUN}`}, true), (${molB}, ${`МОЛ Б ${RUN}`}, true)`;
    for (const [id, role, site] of [
      [manager, 'manager', null],
      [reviewer, 'manager', null],
      [kpp, 'inspector_kpp', siteB],
    ] as const) {
      await sql`INSERT INTO users (id, email, password_hash, role, site_id, full_name)
        VALUES (${id}, ${`tra-${id}@test`}, 'x', ${role}, ${site}, 'Пользователь')`;
    }
  });

  afterAll(async () => {
    if (!sql) return;
    await app.close();
    await sql`DELETE FROM s3_cleanup_outbox WHERE entity_type = 'transfer_attachment' AND s3_key LIKE ANY(${transferIds.map((t) => `transfers/${t}/%`)})`;
    await sql`DELETE FROM transfer_events WHERE transfer_id = ANY(${transferIds})`;
    await sql`DELETE FROM transfers WHERE id = ANY(${transferIds})`;
    await sql`DELETE FROM users WHERE id IN (${manager}, ${reviewer}, ${kpp})`;
    await sql`DELETE FROM responsible_persons WHERE id IN (${molA}, ${molB})`;
    await sql`DELETE FROM sites WHERE id IN (${siteA}, ${siteB})`;
    await sql.end();
  });

  it('PDF: запись, повтор без копии, скачивание с русским именем, мягкое удаление', async () => {
    const id = await newTransfer();
    const file = pdf(`a-${RUN}`);
    const first = await upload(id, 'Накладная ОС-2 №5 (копия).pdf', file);
    expect(first.statusCode).toBe(200);
    let card = first.json() as Card;
    expect(card.attachments).toHaveLength(1);
    const att = card.attachments[0]!;
    expect(att).toMatchObject({
      fileName: 'Накладная ОС-2 №5 (копия).pdf',
      mime: 'application/pdf',
      sizeBytes: file.length,
      uploadedBy: { id: manager },
    });
    expect(store.files.get(`transfers/${id}/${att.id}`)).toEqual(file);

    // Повтор того же файла (двойное нажатие) — та же запись, событие одно.
    card = (await upload(id, 'другое имя.pdf', file)).json() as Card;
    expect(card.attachments.map((a) => a.id)).toEqual([att.id]);
    expect(card.events.filter((e) => e.event === 'attachment_added')).toHaveLength(1);

    // Скачивание видно и инспектору объекта-получателя.
    currentUser = user(kpp, 'inspector_kpp', siteB);
    const got = await app.inject({
      method: 'GET',
      url: `/api/v1/transfers/${id}/attachments/${att.id}/file`,
    });
    expect(got.statusCode).toBe(200);
    expect(got.headers['content-type']).toBe('application/pdf');
    expect(String(got.headers['content-disposition'])).toContain(
      `filename*=UTF-8''${encodeURIComponent('Накладная ОС-2 №5 ').replace(/'/g, '%27')}%28`,
    );
    expect(got.rawPayload).toEqual(file);
    // Инспектор прикладывать не может.
    expect((await upload(id, 'ещё.pdf', pdf(`b-${RUN}`))).statusCode).toBe(403);

    currentUser = user(manager, 'manager');
    const del = await app.inject({ method: 'DELETE', url: `/api/v1/transfers/${id}/attachments/${att.id}` });
    expect(del.statusCode).toBe(200);
    expect((del.json() as Card).attachments).toEqual([]);
    const again = await app.inject({ method: 'DELETE', url: `/api/v1/transfers/${id}/attachments/${att.id}` });
    expect((again.json() as Card).events.filter((e) => e.event === 'attachment_removed')).toHaveLength(1);
    expect(
      (await app.inject({ method: 'GET', url: `/api/v1/transfers/${id}/attachments/${att.id}/file` }))
        .statusCode,
    ).toBe(404);
    // После удаления тот же файл можно приложить снова — новая запись.
    const re = (await upload(id, 'Накладная.pdf', file)).json() as Card;
    expect(re.attachments).toHaveLength(1);
    expect(re.attachments[0]!.id).not.toBe(att.id);
  });

  it('отказы: тип, подмена содержимого, закрытая заявка', async () => {
    const id = await newTransfer();
    const exe = await upload(id, 'setup.exe', Buffer.from('MZ....'));
    expect(exe.statusCode).toBe(400);
    expect(exe.json()).toMatchObject({ error: 'unsupported_type' });
    const fake = await upload(id, 'скан.pdf', png);
    expect(fake.json()).toMatchObject({ error: 'type_mismatch' });
    expect((await upload(id, 'фото.png', png)).statusCode).toBe(200);

    currentUser = user(manager, 'manager');
    await app.inject({ method: 'POST', url: `/api/v1/transfers/${id}/cancel`, payload: { reason: 'не нужно' } });
    const closed = await upload(id, 'поздно.pdf', pdf(`c-${RUN}`));
    expect(closed.statusCode).toBe(409);
    expect(closed.json()).toMatchObject({ error: 'transfer_closed' });
  });

  it('Excel: колонки по заголовку, единицы по коду/названию/синониму, ошибки построчно', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Лист1');
    ws.addRow(['Кол-во', 'Наименование', 'Единица измерения', 'Тип', 'Инв. №', 'Примечание']);
    ws.addRow([12, 'Труба 32', 'Метр', '', '', 'со склада']);
    ws.addRow(['2,5', 'Плитка', 'м2', 'материал', '', '']);
    ws.addRow([null, 'Перфоратор', 'шт', 'ОС', 'INV-77', '']);
    ws.addRow([]);
    ws.addRow([3, 'Насос', 'шт', 'ОС', '', '']);
    ws.addRow(['ноль', 'Кабель', 'бочка', 'запчасть', '', '']);
    const buffer = Buffer.from(await wb.xlsx.writeBuffer());

    currentUser = user(manager, 'manager');
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/transfers/items-import',
      ...multipartBody('позиции.xlsx', buffer),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      rows: { rowNo: number; nameRaw: string; unit: string | null; qty: string | null; itemKind: string; inventoryNumber: string | null; comment: string | null; errors: string[] }[];
      withErrors: number;
    };
    expect(body.rows.map((r) => [r.rowNo, r.nameRaw, r.unit, r.qty, r.itemKind, r.errors.length])).toEqual([
      [2, 'Труба 32', 'м', '12', 'material', 0],
      [3, 'Плитка', 'м²', '2.5', 'material', 0],
      [4, 'Перфоратор', 'шт', '1', 'asset', 0],
      [6, 'Насос', 'шт', '3', 'asset', 1],
      [7, 'Кабель', null, null, 'material', 3],
    ]);
    expect(body.rows[0]!.comment).toBe('со склада');
    expect(body.rows[2]!.inventoryNumber).toBe('INV-77');
    expect(body.withErrors).toBe(2);
    expect(body.rows[4]!.errors.join(' | ')).toContain('«бочка» не из справочника');

    const tpl = await app.inject({ method: 'GET', url: '/api/v1/transfers/items-template.xlsx' });
    expect(tpl.statusCode).toBe(200);
    const empty = await app.inject({
      method: 'POST',
      url: '/api/v1/transfers/items-import',
      ...multipartBody('шаблон.xlsx', tpl.rawPayload),
    });
    expect(empty.statusCode).toBe(400);
    expect(empty.json()).toMatchObject({ error: 'empty_xlsx' });
    // В столбце «Ед.» — список единиц справочника; заполненный шаблон читается обратно.
    const form = new ExcelJS.Workbook();
    await form.xlsx.load(tpl.rawPayload as unknown as ArrayBuffer);
    const page = form.worksheets[0]!;
    const codes = (await sql<{ code: string }[]>`SELECT code FROM units WHERE is_active ORDER BY code`).map((u) => u.code);
    expect(page.getCell('B2').dataValidation).toMatchObject({
      type: 'list',
      formulae: [`'Единицы'!$A$2:$A$${codes.length + 1}`],
    });
    const listed = form.getWorksheet('Единицы')!.getColumn(1).values.slice(2);
    expect([...listed].sort()).toEqual([...codes].sort());
    page.getRow(2).values = ['Труба 32', 'м', 12];
    const filled = await app.inject({
      method: 'POST',
      url: '/api/v1/transfers/items-import',
      ...multipartBody('заполненный.xlsx', Buffer.from(await form.xlsx.writeBuffer())),
    });
    expect(filled.statusCode, filled.body).toBe(200);
    expect(filled.json()).toMatchObject({ withErrors: 0, rows: [{ nameRaw: 'Труба 32', unit: 'м', qty: '12' }] });
    const notXlsx = await app.inject({
      method: 'POST',
      url: '/api/v1/transfers/items-import',
      ...multipartBody('позиции.xlsx', pdf('x')),
    });
    expect(notXlsx.json()).toMatchObject({ error: 'bad_xlsx' });
  });
});
