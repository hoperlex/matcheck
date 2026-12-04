/**
 * Источники сверки строк УПД приёмки (GET …/reconciliation-sources) — на
 * настоящем PostgreSQL.
 *
 * Обещания, которые проверяются базой, а не чтением кода:
 *   - без права чтения ЭДО поля `edo` в ответе нет вовсе;
 *   - с правом: УПД, найденная по номеру (computeEdoSummary), даёт строки
 *     разбора XML и подтверждённую идентичность; УПД блока с другим номером —
 *     «не подтверждена» с причиной;
 *   - сбой хранилища у одной УПД — `unavailable` только у неё, остальное
 *     отдаётся;
 *   - факт других приёмок той же УПД — без помеченных на удаление;
 *   - более полная загрузка находится по ключу номера, дате и проверенному ИНН
 *     (в том числе справочному), а чужой ИНН, служебная и неразобранная
 *     загрузки — нет;
 *   - фото попадает к своему документу; photo_v1 и ошибки — никуда;
 *   - служебный документ и накладная без строк в ответ не попадают;
 *   - чужой объект — 404.
 *
 * Запуск: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5444/matcheck_test
 * Без переменной набор пропускается.
 */
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { drizzle } from 'drizzle-orm/postgres-js';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ReconciliationSources, UserRole } from '@matcheck/contracts';
import * as schema from '../../src/db/schema.js';
import type { Db } from '../../src/db/client.js';
import { routeKey } from '../../src/lib/permissions/route-map.js';
import type { AuthUser } from '../../src/plugins/auth.js';
import type * as S3Signer from '../../src/domain/storage/s3.signer.js';

/** Файлы «хранилища» по ключу; нет ключа — чтение падает, как 404 у S3. */
const s3 = vi.hoisted(() => ({ files: new Map<string, Buffer>() }));

vi.mock('../../src/domain/storage/s3.signer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof S3Signer>()),
  getObject: vi.fn(async (key: string) => {
    const file = s3.files.get(key);
    if (!file) throw new Error(`S3 GET ${key} failed: HTTP 503`);
    return file;
  }),
}));

const { deliveryRoutes } = await import('../../src/routes/deliveries.js');

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

const RUN = String(Date.now()).slice(-6);
// Настоящие контрольные суммы ИНН.
const INN_A = '7701677700';
const INN_B = '7736255508';
const DOC_DATE = '2031-10-23';

const BIRKA = 'Бирка кабельная «У-136» белая (100 шт/уп) REXANT';
const ITEMS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<Файл ИдФайл="ON_NSCHFDOPPR_R${RUN}" ВерсФорм="5.03">
  <Документ КНД="1115131" Функция="СЧФДОП">
    <СвСчФакт НомерДок="УТ-${RUN}1" ДатаДок="23.10.2031">
      <СвПрод><ИдСв><СвЮЛУч НаимОрг="ООО «Фаворит-Электро»" ИННЮЛ="${INN_A}" КПП="770101001"/></ИдСв></СвПрод>
    </СвСчФакт>
    <ТаблСчФакт>
      <СведТов НомСтр="1" НаимТов="${BIRKA}" ОКЕИ_Тов="778"
               НаимЕдИзм="упак" КолТов="45" ЦенаТов="128.79" СтТовБезНДС="5795.55" НалСт="22%"
               СтТовУчНал="7070.57">
        <СумНал><СумНал>1275.02</СумНал></СумНал>
        <ДопСведТов ПрТовРаб="1"/>
      </СведТов>
      <СведТов НомСтр="2" НаимТов="Доставка" НаимЕдИзм="усл" КолТов="1" ЦенаТов="5827.73"
               СтТовБезНДС="5827.73" НалСт="22%" СтТовУчНал="7109.83">
        <СумНал><СумНал>1282.10</СумНал></СумНал>
        <ДопСведТов ПрТовРаб="3"/>
      </СведТов>
      <ВсегоОпл СтТовБезНДСВсего="11623.28" СтТовУчНалВсего="14180.40"><СумНалВсего><СумНал>2557.12</СумНал></СумНалВсего></ВсегоОпл>
    </ТаблСчФакт>
  </Документ>
</Файл>`;

type DocBody = ReconciliationSources['documents'][number];

suite('источники сверки строк УПД (реальный PostgreSQL)', { timeout: 120_000 }, () => {
  let app: FastifyInstance;
  let sql: ReturnType<typeof postgres>;
  let currentUser: AuthUser;

  const siteId = randomUUID();
  const otherSiteId = randomUUID();
  const managerId = randomUUID();
  const accountId = randomUUID();
  const directoryId = randomUUID();

  const deliveryId = randomUUID();
  const neighborId = randomUUID();
  const deletedNeighborId = randomUUID();

  const doc = {
    a: randomUUID(),
    b: randomUUID(),
    waybillRows: randomUUID(),
    waybillEmpty: randomUUID(),
    technical: randomUUID(),
    fuller: randomUUID(),
    fullerOtherInn: randomUUID(),
    fullerTechnical: randomUUID(),
    fullerFailed: randomUUID(),
    fullerSameSize: randomUUID(),
  };
  const docARowId = randomUUID();
  const neighborItemId = randomUUID();
  const exportByNumber = randomUUID();
  const exportBySection = randomUUID();
  const matchByNumber = randomUUID();
  const matchBySection = randomUUID();
  const photoUpd = randomUUID();
  const photoV1 = randomUUID();
  const photoUnknown = randomUUID();
  const photoFailed = randomUUID();

  const as = (role: UserRole, extra: Partial<AuthUser> = {}): AuthUser =>
    ({
      id: randomUUID(),
      role,
      siteId: null,
      contractorCustomerId: null,
      sessionId: randomUUID(),
      ...extra,
    }) as AuthUser;

  async function sources(id = deliveryId) {
    return app.inject({ method: 'GET', url: `/api/v1/deliveries/${id}/reconciliation-sources` });
  }

  async function body(): Promise<ReconciliationSources> {
    const res = await sources();
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as ReconciliationSources;
  }

  const byId = (b: ReconciliationSources, id: string): DocBody => {
    const found = b.documents.find((d) => d.documentId === id);
    expect(found, id).toBeDefined();
    return found!;
  };

  beforeAll(async () => {
    sql = postgres(TEST_DATABASE_URL!, { max: 4 });
    const db = drizzle(sql, { schema, casing: 'snake_case' }) as unknown as Db;
    app = Fastify({ logger: false });
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.decorate('db', db as never);
    // Матрица выключена — дефолты ролей. Allow-list чтения ЭДО — как у боевого
    // GET …/edo-matches: возможность link_source есть у admin и manager.
    app.decorate('permissions', {
      enforced: false,
      get: async () => new Map(),
      routeRoles: new Map([
        [routeKey('GET', '/api/v1/deliveries/:id/edo-matches'), ['admin', 'manager']],
      ]),
      invalidateLocal: () => {},
      invalidateEverywhere: async () => {},
    } as never);
    app.decorate('authenticate', async (req: { user?: AuthUser }) => {
      req.user = currentUser;
    });
    app.decorate('authorize', () => async () => undefined);
    await app.register(deliveryRoutes);
    await app.ready();

    await sql`INSERT INTO sites (id, code, name) VALUES
      (${siteId}, ${`RS${RUN}`}, 'Сверка строк'), (${otherSiteId}, ${`RO${RUN}`}, 'Чужой объект')`;
    await sql`INSERT INTO users (id, email, password_hash, role)
      VALUES (${managerId}, ${`rs-${managerId}@test`}, 'x', 'manager')`;
    await sql`INSERT INTO suppliers (id, inn, name) VALUES (${directoryId}, ${INN_A}, 'ООО «Фаворит-Электро»')`;
    await sql`INSERT INTO edo_accounts (id, provider, auth_mode, name, credentials_encrypted, box_id)
      VALUES (${accountId}, 'sbis', 'sbis_service_key', ${`СБИС ${RUN}`}, '{}', ${`sbis-rs-${RUN}`})`;

    const status = async (code: string) =>
      (
        await sql<{ id: string }[]>`
          SELECT id FROM statuses WHERE entity_type = 'delivery' AND code = ${code} LIMIT 1`
      )[0]!.id;
    const confirmed = await status('confirmed_mol');
    const notFilled = await status('not_filled');
    await sql`INSERT INTO deliveries (id, site_id, status_id, version) VALUES
      (${deliveryId}, ${siteId}, ${confirmed}, 1),
      (${neighborId}, ${siteId}, ${notFilled}, 1),
      (${deletedNeighborId}, ${siteId}, ${notFilled}, 1)`;
    await sql`UPDATE deliveries SET pending_deletion_at = now(), pending_deletion_by_user_id = ${managerId}
      WHERE id = ${deletedNeighborId}`;

    // ── Документы приёмки ──
    const insertDoc = async (o: {
      id: string;
      kind?: string;
      status?: string;
      number: string;
      inn?: string | null;
      directory?: string | null;
      technical?: boolean;
      createdAt: string;
      filename?: string | null;
    }) => {
      await sql`INSERT INTO source_documents
          (id, kind, direction, status, origin, site_id, doc_number, doc_date,
           supplier_inn_raw, supplier_directory_id, is_technical, created_at, original_filename)
        VALUES (${o.id}, ${o.kind ?? 'upd'}, 'inbound', ${o.status ?? 'parsed'}, 'manual_pdf', ${siteId},
                ${o.number}, ${DOC_DATE}, ${o.inn === undefined ? INN_A : o.inn},
                ${o.directory ?? null}, ${o.technical ?? false}, ${o.createdAt}, ${o.filename ?? null})`;
    };
    const insertRows = async (docId: string, count: number, firstId?: string) => {
      for (let i = 1; i <= count; i++) {
        await sql`INSERT INTO source_document_items
            (id, source_document_id, line_no, row_no, name_raw, qty, unit, price, sum)
          VALUES (${i === 1 && firstId ? firstId : randomUUID()}, ${docId}, ${i}, ${i},
                  ${i === 1 ? BIRKA : `Позиция ${i}`}, ${i === 1 ? '45.0000' : '2.0000'},
                  ${i === 1 ? 'упак' : 'шт'}, ${i === 1 ? '128.7900' : '10.0000'},
                  ${i === 1 ? '7070.57' : '24.40'})`;
      }
    };

    await insertDoc({ id: doc.a, number: `УТ-${RUN}1`, createdAt: '2031-10-24T05:00:00Z' });
    await insertRows(doc.a, 1, docARowId);
    await insertDoc({ id: doc.b, number: `УТ-${RUN}2`, createdAt: '2031-10-24T05:01:00Z' });
    await sql`INSERT INTO source_document_items (source_document_id, line_no, row_no, name_raw, qty, unit)
      VALUES (${doc.b}, 1, 1, 'Муфта разборная d16', '200', 'шт')`;
    await insertDoc({
      id: doc.waybillRows,
      kind: 'transport_waybill',
      number: `ТН-${RUN}`,
      createdAt: '2031-10-24T05:02:00Z',
    });
    await sql`INSERT INTO source_document_items (source_document_id, line_no, name_raw, qty, unit)
      VALUES (${doc.waybillRows}, 1, 'Груз', '1', 'шт')`;
    await insertDoc({
      id: doc.waybillEmpty,
      kind: 'transport_waybill',
      number: `ТН0-${RUN}`,
      createdAt: '2031-10-24T05:03:00Z',
    });
    await insertDoc({
      id: doc.technical,
      number: `ТЕХ-${RUN}`,
      technical: true,
      createdAt: '2031-10-24T05:04:00Z',
    });
    for (const id of [doc.a, doc.b, doc.waybillRows, doc.waybillEmpty, doc.technical]) {
      await sql`INSERT INTO delivery_sources (delivery_id, source_document_id) VALUES (${deliveryId}, ${id})`;
    }
    await sql`INSERT INTO delivery_items
        (delivery_id, source_document_id, source_document_item_id, name_raw, qty_actual, unit, line_no)
      VALUES (${deliveryId}, ${doc.a}, ${docARowId}, ${BIRKA}, 45, 'упак', 1)`;

    // ── Другие загрузки того же УПД (не привязаны к приёмке) ──
    // Настоящая «более полная»: номер записан иначе, ИНН — только справочный.
    await insertDoc({
      id: doc.fuller,
      number: `ут 0${RUN}1`,
      inn: null,
      directory: directoryId,
      createdAt: '2031-10-24T06:14:00Z',
      filename: 'УПД полная.pdf',
    });
    await insertRows(doc.fuller, 3);
    // Чужой ИНН, служебная, не разобранная — строк больше, но не годятся.
    await insertDoc({
      id: doc.fullerOtherInn,
      number: `УТ-${RUN}1`,
      inn: INN_B,
      createdAt: '2031-10-24T07:00:00Z',
    });
    await insertRows(doc.fullerOtherInn, 5);
    await insertDoc({
      id: doc.fullerTechnical,
      number: `УТ-${RUN}1`,
      technical: true,
      createdAt: '2031-10-24T07:01:00Z',
    });
    await insertRows(doc.fullerTechnical, 6);
    await insertDoc({
      id: doc.fullerFailed,
      number: `УТ-${RUN}1`,
      status: 'parse_failed',
      createdAt: '2031-10-24T07:02:00Z',
    });
    await insertRows(doc.fullerFailed, 7);
    // Столько же строк, сколько у документа, — не «более полная».
    await insertDoc({
      id: doc.fullerSameSize,
      number: `УТ-${RUN}1`,
      createdAt: '2031-10-24T07:03:00Z',
    });
    await insertRows(doc.fullerSameSize, 1);

    // ── УПД из ЭДО ──
    const exportDoc = async (id: string, number: string, s3Key: string) => {
      await sql`INSERT INTO edo_export_documents
          (id, edo_account_id, message_id, entity_id, document_type, document_number, document_date,
           supplier_inn, seller_inns, supplier_name, total_sum, vat_sum, content_category,
           status, s3_key, content_sha256, size_bytes, received_at)
        VALUES (${id}, ${accountId}, ${`m-${id}`}, ${`e-${id}`}, 'UniversalTransferDocument',
                ${number}, ${DOC_DATE}, ${INN_A}, ${[INN_A]}, 'ООО «Фаворит-Электро»', 14180.40, 2557.12,
                'materials', 'stored', ${s3Key}, ${id.replace(/-/g, '').padEnd(64, '0')},
                ${Buffer.byteLength(ITEMS_XML)}, '2031-10-23T09:00:00Z')`;
    };
    const numberKey = `edo/rs/${exportByNumber}.xml`;
    s3.files.set(numberKey, Buffer.from(ITEMS_XML, 'utf8'));
    await exportDoc(exportByNumber, `УТ-${RUN}1`, numberKey);
    // Файла в хранилище нет — чтение упадёт.
    await exportDoc(exportBySection, `УТ-${RUN}9`, `edo/rs/${exportBySection}.xml`);

    // Без блока — пара с документом A по номеру (computeEdoSummary).
    await sql`INSERT INTO delivery_edo_matches (id, delivery_id, export_document_id, linked_by_user_id)
      VALUES (${matchByNumber}, ${deliveryId}, ${exportByNumber}, ${managerId})`;
    // К блоку документа B, но номер другой.
    await sql`INSERT INTO delivery_edo_matches
        (id, delivery_id, export_document_id, section_document_id, linked_by_user_id)
      VALUES (${matchBySection}, ${deliveryId}, ${exportBySection}, ${doc.b}, ${managerId})`;
    // Та же УПД у соседа (вся приёмка) и у помеченного на удаление.
    for (const id of [neighborId, deletedNeighborId]) {
      await sql`INSERT INTO delivery_edo_matches (delivery_id, export_document_id, linked_by_user_id)
        VALUES (${id}, ${exportByNumber}, ${managerId})`;
    }
    await sql`INSERT INTO delivery_items (id, delivery_id, name_raw, qty_actual, unit, line_no)
      VALUES (${neighborItemId}, ${neighborId}, ${BIRKA}, 5, 'упак', 1)`;
    await sql`INSERT INTO delivery_items (delivery_id, name_raw, qty_actual, unit, line_no)
      VALUES (${deletedNeighborId}, ${BIRKA}, 100, 'упак', 1)`;

    // ── Фото ──
    const photo = async (
      id: string,
      o: { parser: string; number: string | null; items: unknown[]; error?: string },
    ) => {
      await sql`INSERT INTO delivery_photos (id, delivery_id, kind, stage, s3_key, content_hash, taken_at)
        VALUES (${id}, ${deliveryId}, 'document', 'before', ${`test/${id}.jpg`},
                ${id.replace(/-/g, '')}, now())`;
      await sql`INSERT INTO photo_recognized_items
          (id, delivery_photo_id, parser, doc_number, items, error_message)
        VALUES (${randomUUID()}, ${id}, ${o.parser}, ${o.number},
                ${JSON.stringify(o.items)}::jsonb, ${o.error ?? null})`;
    };
    const photoRows = [{ rowNo: 1, nameRaw: BIRKA, qty: 40, unit: 'упак', price: 128.79 }];
    await photo(photoUpd, { parser: 'upd_vision', number: `УТ-${RUN}1`, items: photoRows });
    await photo(photoV1, { parser: 'photo_v1', number: `УТ-${RUN}1`, items: photoRows });
    await photo(photoFailed, {
      parser: 'upd_vision',
      number: `УТ-${RUN}1`,
      items: photoRows,
      error: 'timeout',
    });
    await photo(photoUnknown, {
      parser: 'upd_vision',
      number: null,
      items: [{ rowNo: 1, nameRaw: 'Кирпич облицовочный', qty: 1000, unit: 'шт' }],
    });
  });

  afterAll(async () => {
    if (!sql) return;
    await app?.close();
    await sql`DELETE FROM deliveries WHERE id IN (${deliveryId}, ${neighborId}, ${deletedNeighborId})`;
    await sql`DELETE FROM edo_export_documents WHERE edo_account_id = ${accountId}`;
    await sql`DELETE FROM source_documents WHERE id = ANY(${Object.values(doc)})`;
    await sql`DELETE FROM suppliers WHERE id = ${directoryId}`;
    await sql`DELETE FROM edo_accounts WHERE id = ${accountId}`;
    await sql`DELETE FROM users WHERE id = ${managerId}`;
    await sql`DELETE FROM sites WHERE id IN (${siteId}, ${otherSiteId})`;
    await sql.end({ timeout: 5 });
  });

  it('без права ЭДО: поля edo нет вовсе, остальные источники отдаются', async () => {
    // Монитор видит карточку, но привязки ЭДО ему по умолчанию закрыты.
    currentUser = as('monitor');
    const b = await body();
    expect(b.edoAllowed).toBe(false);
    expect(b.confirmed).toBe(true);
    expect(b.documents.map((d) => d.documentId)).toEqual([doc.a, doc.b, doc.waybillRows]);
    for (const d of b.documents) expect('edo' in d, d.documentId).toBe(false);
    expect(byId(b, doc.a).rows).toHaveLength(1);
    expect(byId(b, doc.a).fuller?.documentId).toBe(doc.fuller);
  });

  it('служебный документ и накладная без строк в ответ не попадают; строки — числами', async () => {
    currentUser = as('manager', { id: managerId });
    const b = await body();
    const ids = b.documents.map((d) => d.documentId);
    expect(ids).not.toContain(doc.technical);
    expect(ids).not.toContain(doc.waybillEmpty);
    expect(byId(b, doc.a)).toMatchObject({
      docNumber: `УТ-${RUN}1`,
      rows: [
        {
          id: docARowId,
          rowNo: 1,
          nameRaw: BIRKA,
          qty: 45,
          unit: 'упак',
          price: 128.79,
          sum: 7070.57,
        },
      ],
    });
    expect(byId(b, doc.waybillRows).rows).toEqual([
      expect.objectContaining({ nameRaw: 'Груз', qty: 1, rowNo: null, price: null, sum: null }),
    ]);
  });

  it('с правом: УПД по номеру — строки ЭДО и подтверждённая пара; факт соседа без удалённых', async () => {
    currentUser = as('manager', { id: managerId });
    const b = await body();
    expect(b.edoAllowed).toBe(true);
    const edo = byId(b, doc.a).edo!;
    expect(edo).toMatchObject({
      matchId: matchByNumber,
      docNumber: `УТ-${RUN}1`,
      docDate: DOC_DATE,
      identity: 'confirmed',
      identityReasons: [],
      state: 'ready',
    });
    expect(edo.rows).toEqual([
      { rowNo: 1, nameRaw: BIRKA, qty: 45, unit: 'упак', price: 128.79, sum: 7070.57 },
      { rowNo: 2, nameRaw: 'Доставка', qty: 1, unit: 'усл', price: 5827.73, sum: 7109.83 },
    ]);
    expect(edo.shared).toEqual({
      deliveries: 1,
      factRows: [
        {
          key: neighborItemId,
          sourceDocumentId: null,
          sourceDocumentItemId: null,
          nameRaw: BIRKA,
          qtyActual: 5,
          unit: 'упак',
        },
      ],
    });
    // Накладной пара по содержанию не подбирается.
    expect(byId(b, doc.waybillRows).edo).toBeNull();
  });

  it('сбой хранилища — unavailable только у своей УПД; номер блока другой — не подтверждена', async () => {
    currentUser = as('manager', { id: managerId });
    const b = await body();
    expect(byId(b, doc.b).edo).toEqual({
      matchId: matchBySection,
      docNumber: `УТ-${RUN}9`,
      docDate: DOC_DATE,
      identity: 'unconfirmed',
      identityReasons: [`номер другой: УТ-${RUN}2 / УТ-${RUN}9`],
      state: 'unavailable',
      rows: [],
      shared: null,
    });
    // Соседний документ отдан целиком.
    expect(byId(b, doc.a).edo?.state).toBe('ready');
    expect(byId(b, doc.b).rows).toHaveLength(1);
  });

  it('более полная загрузка: ключ номера, дата, справочный ИНН; чужие и неразобранные — нет', async () => {
    currentUser = as('manager', { id: managerId });
    const b = await body();
    const fuller = byId(b, doc.a).fuller!;
    expect(fuller.documentId).toBe(doc.fuller);
    // 06:14 UTC — 09:14 по Москве.
    expect(fuller.label).toBe('24.10 09:14, УПД полная.pdf');
    expect(fuller.rows.map((r) => r.nameRaw)).toEqual([BIRKA, 'Позиция 2', 'Позиция 3']);
    // У документа B других загрузок нет.
    expect(byId(b, doc.b).fuller).toBeNull();
  });

  it('фото — к своему документу по номеру; photo_v1, ошибка и неопознанное — никуда', async () => {
    currentUser = as('manager', { id: managerId });
    const b = await body();
    const a = byId(b, doc.a);
    expect(a.photoByNumber).toBe(true);
    expect(a.photos).toEqual([[{ rowNo: 1, nameRaw: BIRKA, qty: 40, unit: 'упак' }]]);
    expect(byId(b, doc.b)).toMatchObject({ photos: [], photoByNumber: false });
    expect(byId(b, doc.waybillRows).photos).toEqual([]);
  });

  it('приёмка не подтверждена МОЛ — confirmed=false', async () => {
    currentUser = as('manager', { id: managerId });
    const res = await sources(neighborId);
    expect(res.statusCode).toBe(200);
    const b = res.json() as ReconciliationSources;
    expect(b.confirmed).toBe(false);
    expect(b.documents).toEqual([]);
  });

  it('чужой объект и несуществующая приёмка — 404', async () => {
    currentUser = as('inspector_kpp', { siteId: otherSiteId });
    expect((await sources()).statusCode).toBe(404);
    currentUser = as('observer', { siteIds: [otherSiteId] } as Partial<AuthUser>);
    expect((await sources()).statusCode).toBe(404);
    currentUser = as('manager', { id: managerId });
    expect((await sources(randomUUID())).statusCode).toBe(404);
    // Инспектор своего объекта видит, но без ЭДО.
    currentUser = as('inspector_kpp', { siteId });
    const res = await sources();
    expect(res.statusCode).toBe(200);
    expect((res.json() as ReconciliationSources).edoAllowed).toBe(false);
  });
});
