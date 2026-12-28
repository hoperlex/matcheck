/**
 * Склады, этап Э2: загрузка остатков держателю на настоящем PostgreSQL.
 *   - шаблон; разбор Excel: колонки по заголовкам, объект по коду, единица по
 *     справочнику (иначе — ошибка строки), признак по подписи,
 *     ошибки по строкам, «было → станет»; без колонки объекта — объект для всех;
 *   - сохранение: только admin; до начала учёта / раньше начала / в будущем — отказ;
 *     повтор того же id — та же загрузка, другое тело — 409; загрузка заменяет
 *     держателя целиком; пустая — ноль; отмена возвращает предыдущую;
 *   - список: «действует» у последней неотменённой.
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
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as schema from '../../src/db/schema.js';
import type { Db } from '../../src/db/client.js';
import type { AuthUser } from '../../src/plugins/auth.js';
import type { WarehousePosition } from '@matcheck/contracts';

const { warehouseRoutes, WAREHOUSE_START_KEY } = await import('../../src/routes/warehouses.js');

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;
const RUN = String(Date.now()).slice(-6);
const BOUNDARY = 'warehouse-upload-boundary';

function multipartBody(content: Buffer) {
  return {
    payload: Buffer.concat([
      Buffer.from(
        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="ostatki.xlsx"\r\n` +
          'Content-Type: application/octet-stream\r\n\r\n',
        'utf8',
      ),
      content,
      Buffer.from(`\r\n--${BOUNDARY}--\r\n`),
    ]),
    headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
  };
}

async function xlsx(header: string[], rows: (string | number | null)[][]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Лист1');
  ws.addRow(header);
  for (const r of rows) ws.addRow(r);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

type ParseRow = { rowNo: number; siteId: string | null; unit: string; unitError: string | null; qty: string | null; purpose: string | null; errors: string[] };
type Parsed = { rows: ParseRow[]; withErrors: number; sha256: string; preview: { code: string; before: number; after: number }[] };

suite('склады: загрузка остатков держателю (реальный PostgreSQL)', { timeout: 120_000 }, () => {
  let app: FastifyInstance;
  let sql: ReturnType<typeof postgres>;
  const siteA = randomUUID();
  const siteB = randomUUID();
  const mol = randomUUID();
  const cc = randomUUID();
  const admin = randomUUID();
  const manager = randomUUID();
  const codeA = `UA${RUN}`;
  const codeB = `UB${RUN}`;
  const P = (s: string) => `${s} ${RUN}`;
  const holder = `mol:${mol}`;

  let currentUser = { id: admin, role: 'admin' } as unknown as AuthUser;
  const as = (id: string, role: AuthUser['role']) => {
    currentUser = { id, role, siteId: null, contractorCustomerId: null, siteIds: [] } as unknown as AuthUser;
  };
  const parse = async (file: Buffer, qs = 'asOfDate=2026-02-10') => {
    const res = await app.inject({ method: 'POST', url: `/api/v1/warehouses/holders/${holder}/uploads/parse?${qs}`, ...multipartBody(file) });
    return res;
  };
  const save = (body: object, h = holder) =>
    app.inject({ method: 'POST', url: `/api/v1/warehouses/holders/${h}/uploads`, payload: body });
  const positions = async (date: string) => {
    const res = await app.inject({ method: 'GET', url: `/api/v1/warehouses/holders/${holder}?date=${date}&siteId=${siteA},${siteB}` });
    expect(res.statusCode, res.body).toBe(200);
    return (res.json() as { items: WarehousePosition[] }).items.map((i) => [i.site.code, i.name, i.qty]);
  };
  const row = (site: string, name: string, qty: string, extra: object = {}) => ({ siteId: site, nameRaw: name, unit: 'шт', qty, ...extra });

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
    await app.register(multipart, { limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
    await app.register(warehouseRoutes);
    await app.ready();
    await sql`DELETE FROM settings WHERE key = ${WAREHOUSE_START_KEY}`;
    await sql`INSERT INTO sites (id, code, name) VALUES (${siteA}, ${codeA}, 'Загрузка А'), (${siteB}, ${codeB}, 'Загрузка Б')`;
    await sql`INSERT INTO responsible_persons (id, full_name, is_active) VALUES (${mol}, ${P('МОЛ загрузки')}, true)`;
    await sql`INSERT INTO customer_counterparties (id, inn, name) VALUES (${cc}, ${`78${RUN}0001`}, ${P('Подрядчик загрузки')})`;
    for (const [id, role] of [[admin, 'admin'], [manager, 'manager']] as const) {
      await sql`INSERT INTO users (id, email, password_hash, role, full_name) VALUES (${id}, ${`whu-${id}@test`}, 'x', ${role}, 'Админ Загрузок')`;
    }
  });

  afterAll(async () => {
    if (!sql) return;
    await app.close();
    await sql`DELETE FROM settings WHERE key = ${WAREHOUSE_START_KEY}`;
    await sql`DELETE FROM warehouse_uploads WHERE mol_id = ${mol} OR contractor_customer_id = ${cc}`;
    await sql`DELETE FROM users WHERE id IN (${admin}, ${manager})`;
    await sql`DELETE FROM responsible_persons WHERE id = ${mol}`;
    await sql`DELETE FROM customer_counterparties WHERE id = ${cc}`;
    await sql`DELETE FROM sites WHERE id IN (${siteA}, ${siteB})`;
    await sql.end();
  });

  it('шаблон отдаётся admin, остальным — нет', async () => {
    as(manager, 'manager');
    expect((await app.inject({ method: 'GET', url: '/api/v1/warehouses/uploads/template.xlsx' })).statusCode).toBe(403);
    as(admin, 'admin');
    const res = await app.inject({ method: 'GET', url: '/api/v1/warehouses/uploads/template.xlsx' });
    expect(res.statusCode).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.rawPayload as unknown as ArrayBuffer);
    const ws = wb.getWorksheet('Остатки')!;
    expect(ws.getRow(1).getCell(1).value).toBe('Объект (код)');

    // В столбце «Ед.» — список единиц справочника, до последней разрешённой строки.
    const codes = (await sql<{ code: string }[]>`SELECT code FROM units WHERE is_active ORDER BY code`).map((u) => u.code);
    const rule = { type: 'list', formulae: [`'Единицы'!$A$2:$A$${codes.length + 1}`] };
    expect(ws.getCell('C2').dataValidation).toMatchObject(rule);
    expect(ws.getCell('C5001').dataValidation).toMatchObject(rule);
    expect(ws.getCell('B2').dataValidation).toBeUndefined();
    const listed = wb.getWorksheet('Единицы')!.getColumn(1).values.slice(2);
    expect([...listed].sort()).toEqual([...codes].sort());

    // Заполненный шаблон читается обратно; пустой — «нет строк», лист единиц за остатки не принимается.
    const blankFile = await parse(res.rawPayload);
    expect((blankFile.json() as Parsed).rows).toEqual([]);
    ws.getRow(2).values = [codeA, P('Профиль'), 'пог.м', 396, 'материал', '', '', 'Давальческий акт'];
    const back = await parse(Buffer.from(await wb.xlsx.writeBuffer()));
    expect(back.statusCode, back.body).toBe(200);
    expect(back.json()).toMatchObject({
      withErrors: 0,
      rows: [{ siteId: siteA, unit: 'пог.м', unitError: null, qty: '396', purpose: 'tolling_act' }],
    });
  });

  it('разбор: колонки по заголовкам, ошибки по строкам, «было → станет»', async () => {
    as(admin, 'admin');
    const file = await xlsx(
      ['Количество', 'Номенклатура', 'Ед. изм.', 'Объект', 'Признак', 'Тип'],
      [
        ['396', P('Профиль'), 'пог. м', codeA.toLowerCase(), '', ''],
        ['10,5', P('Кабель'), 'м', codeA, 'Давальческий акт', ''],
        ['3', P('Лом'), 'пачки', codeB, '', ''],
        ['abc', P('Брак'), 'шт', 'НЕТ-ТАКОГО', 'Свой признак', ''],
        ['2', P('Перфоратор'), 'шт', codeB, '', 'ОС'],
        ['4', P('Щиток'), 'Компл.', codeB, '', ''],
        ['6', P('Саморезы'), 'уп', codeB, '', ''],
        ['1', P('Без единицы'), '', codeB, '', ''],
        [null, null, null, null, null, null],
      ],
    );
    const res = await parse(file);
    expect(res.statusCode, res.body).toBe(200);
    const p = res.json() as Parsed;
    expect(p.rows).toHaveLength(8);
    expect(p.withErrors).toBe(4);
    const [profile, cable, lom, brak, drill, set, pack, noUnit] = p.rows;
    expect(profile).toMatchObject({ siteId: siteA, unit: 'пог.м', unitError: null, qty: '396', errors: [] });
    expect(cable).toMatchObject({ qty: '10.5', purpose: 'tolling_act', errors: [] });
    // Не из справочника — ошибка строки; исходное написание остаётся: по нему форма
    // ставит выбранную единицу всем таким же строкам.
    const unknown = 'Единица «пачки» не из справочника — выберите из списка';
    expect(lom).toMatchObject({ unit: 'пачки', unitError: unknown, errors: [unknown] });
    expect(set).toMatchObject({ unit: 'комп', unitError: null, errors: [] });
    expect(pack).toMatchObject({ unit: 'упак', unitError: null, errors: [] });
    expect(noUnit).toMatchObject({ unit: '', unitError: 'Нет единицы', errors: ['Нет единицы'] });
    expect(brak!.errors).toEqual(
      expect.arrayContaining([expect.stringContaining('НЕТ-ТАКОГО'), expect.stringContaining('abc'), expect.stringContaining('Свой признак')]),
    );
    expect(drill!.errors).toEqual(['ОС — одна строка на экземпляр, количество 1']);
    expect(p.sha256).toMatch(/^[0-9a-f]{64}$/);
    // Учёт не начат — «было» ноль; «станет» — без строк с ошибками.
    expect(p.preview).toEqual([
      expect.objectContaining({ code: codeA, before: 0, after: 2 }),
      expect.objectContaining({ code: codeB, before: 0, after: 2 }),
    ]);

    // Без колонки «Объект» — нужен объект для всех строк.
    const noSite = await xlsx(['Наименование', 'Ед.', 'Кол-во'], [[P('Гвоздь'), 'кг', '5']]);
    expect((await parse(noSite)).statusCode).toBe(400);
    const withDefault = await parse(noSite, `asOfDate=2026-02-10&siteId=${siteB}`);
    expect(withDefault.statusCode, withDefault.body).toBe(200);
    expect((withDefault.json() as Parsed).rows[0]).toMatchObject({ siteId: siteB, errors: [] });
    // Не Excel.
    expect((await parse(Buffer.from('not xlsx'))).statusCode).toBe(400);
  });

  it('сохранение: права, начало учёта, даты, идемпотентность, замена целиком, отмена', async () => {
    const first = { id: randomUUID(), asOfDate: '2026-02-10', fileName: 'ostatki.xlsx', rows: [row(siteA, P('Профиль'), '396'), row(siteB, P('Лом'), '3')] };
    as(admin, 'admin');
    // Учёт не начат.
    expect((await save(first)).statusCode).toBe(409);
    await sql`INSERT INTO settings (key, value) VALUES (${WAREHOUSE_START_KEY}, '"2026-02-01"'::jsonb)`;
    // Не admin.
    as(manager, 'manager');
    expect((await save(first)).statusCode).toBe(403);
    as(admin, 'admin');
    // Раньше начала и в будущем.
    expect((await save({ ...first, id: randomUUID(), asOfDate: '2026-01-15' })).statusCode).toBe(400);
    expect((await save({ ...first, id: randomUUID(), asOfDate: '2099-01-01' })).statusCode).toBe(400);
    // ОС с количеством не 1.
    expect((await save({ ...first, id: randomUUID(), rows: [row(siteA, 'ОС', '2', { itemKind: 'asset' })] })).statusCode).toBe(400);
    // Держатель не из справочника.
    expect((await save(first, `contractor_op:${randomUUID()}`)).statusCode).toBe(404);

    const ok = await save(first);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ id: first.id, asOfDate: '2026-02-10', rowsCount: 2, active: true, uploadedBy: { id: admin } });
    // Повтор — та же загрузка; другое тело под тем же id — 409.
    expect((await save(first)).statusCode).toBe(200);
    expect((await save({ ...first, rows: [row(siteA, P('Профиль'), '1')] })).statusCode).toBe(409);
    expect(await positions('2026-02-10')).toEqual([
      [codeA, P('Профиль'), '396'],
      [codeB, P('Лом'), '3'],
    ]);

    // Повторная загрузка заменяет целиком: объекта Б в ней нет — там ноль.
    const second = { id: randomUUID(), asOfDate: '2026-02-12', rows: [row(siteA, P('Профиль'), '300')] };
    expect((await save(second)).statusCode).toBe(200);
    expect(await positions('2026-02-12')).toEqual([[codeA, P('Профиль'), '300']]);
    expect(await positions('2026-02-11')).toEqual([
      [codeA, P('Профиль'), '396'],
      [codeB, P('Лом'), '3'],
    ]);

    // Пустая загрузка — ноль.
    const empty = { id: randomUUID(), asOfDate: '2026-02-14', rows: [] };
    expect((await save(empty)).statusCode).toBe(200);
    expect(await positions('2026-02-14')).toEqual([]);

    // Отмена пустой — снова действует вторая; повтор отмены — без изменений.
    const cancel = await app.inject({ method: 'POST', url: `/api/v1/warehouses/uploads/${empty.id}/cancel` });
    expect(cancel.statusCode, cancel.body).toBe(200);
    expect(cancel.json()).toMatchObject({ active: false, cancelledBy: { id: admin } });
    expect((await app.inject({ method: 'POST', url: `/api/v1/warehouses/uploads/${empty.id}/cancel` })).statusCode).toBe(200);
    expect(await positions('2026-02-14')).toEqual([[codeA, P('Профиль'), '300']]);
    expect((await app.inject({ method: 'POST', url: `/api/v1/warehouses/uploads/${randomUUID()}/cancel` })).statusCode).toBe(404);

    // Список: действует вторая, остальные — нет.
    as(manager, 'manager');
    const list = await app.inject({ method: 'GET', url: `/api/v1/warehouses/holders/${holder}/uploads` });
    expect(list.statusCode, list.body).toBe(200);
    const items = (list.json() as { items: { id: string; active: boolean; sites: { code: string; rows: number }[] }[] }).items;
    expect(items.map((i) => [i.id, i.active])).toEqual([
      [empty.id, false],
      [second.id, true],
      [first.id, false],
    ]);
    expect(items[2]!.sites.map((s) => [s.code, s.rows])).toEqual([
      [codeA, 1],
      [codeB, 1],
    ]);

    // «Было → станет» на дату после загрузок.
    as(admin, 'admin');
    const file = await xlsx(['Объект', 'Наименование', 'Ед.', 'Кол-во'], [[codeB, P('Новое'), 'шт', '1']]);
    const pr = await parse(file, 'asOfDate=2026-02-20');
    expect((pr.json() as Parsed).preview).toEqual([
      expect.objectContaining({ code: codeA, before: 1, after: 0 }),
      expect.objectContaining({ code: codeB, before: 0, after: 1 }),
    ]);
  });

  it('единица не из справочника: отказ, ничего не записано; исправленная идёт с тем же номером', async () => {
    as(admin, 'admin');
    const id = randomUUID();
    const count = async () =>
      (await sql<{ n: number }[]>`
        SELECT (SELECT count(*) FROM warehouse_uploads WHERE id = ${id})::int
             + (SELECT count(*) FROM warehouse_upload_items WHERE upload_id = ${id})::int AS n`)[0]!.n;
    const body = (unit: string) => ({
      id,
      asOfDate: '2026-02-16',
      rows: [row(siteA, P('Профиль'), '10'), row(siteA, P('Биты'), '2', { unit })],
    });
    for (const unit of ['набор', 'ШТ', 'м2', 'Штука']) {
      const res = await save(body(unit));
      expect(res.statusCode, unit).toBe(400);
      expect(res.json()).toMatchObject({ error: 'unknown_unit', message: `Единица не из справочника: ${unit}` });
    }
    expect(await count()).toBe(0);
    expect(await positions('2026-02-16')).toEqual([[codeA, P('Профиль'), '300']]);

    expect((await save(body('комп'))).statusCode).toBe(200);
    expect(await count()).toBe(3);
  });

  it('повтор сохранённой загрузки — та же, даже если единицу выключили, а объект ушёл в архив', async () => {
    as(admin, 'admin');
    const unit = `т${RUN}`;
    await sql`INSERT INTO units (code, name) VALUES (${unit}, ${P('Тестовая единица')})`;
    try {
      const body = { id: randomUUID(), asOfDate: '2026-02-17', rows: [row(siteA, P('Профиль'), '7', { unit })] };
      const [a, b] = await Promise.all([save(body), save(body)]);
      expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
      await sql`UPDATE units SET is_active = false WHERE code = ${unit}`;
      await sql`UPDATE sites SET is_active = false WHERE id = ${siteA}`;
      const again = await save(body);
      expect(again.statusCode, again.body).toBe(200);
      const [n] = await sql<{ uploads: number; items: number }[]>`
        SELECT (SELECT count(*) FROM warehouse_uploads WHERE id = ${body.id})::int AS uploads,
               (SELECT count(*) FROM warehouse_upload_items WHERE upload_id = ${body.id})::int AS items`;
      expect(n).toEqual({ uploads: 1, items: 1 });
      // Другое содержимое под тем же номером и новая загрузка — по действующим правилам.
      expect((await save({ ...body, rows: [] })).statusCode).toBe(409);
      await sql`UPDATE sites SET is_active = true WHERE id = ${siteA}`;
      expect((await save({ ...body, id: randomUUID() })).json()).toMatchObject({ error: 'unknown_unit' });
    } finally {
      await sql`UPDATE sites SET is_active = true WHERE id = ${siteA}`;
      await sql`DELETE FROM units WHERE code = ${unit}`;
    }
  });

  it('подрядчику загрузка — по его записи справочника', async () => {
    as(admin, 'admin');
    const res = await save({ id: randomUUID(), asOfDate: '2026-02-10', rows: [row(siteA, P('Арматура'), '5', { purpose: 'tolling_act', unit: 'т' })] }, `contractor:${cc}`);
    expect(res.statusCode, res.body).toBe(200);
    const pos = await app.inject({ method: 'GET', url: `/api/v1/warehouses/holders/contractor:${cc}?date=2026-02-10` });
    expect((pos.json() as { items: WarehousePosition[] }).items.map((i) => [i.name, i.purpose, i.qty])).toEqual([
      [P('Арматура'), 'tolling_act', '5'],
    ]);
  });
});
