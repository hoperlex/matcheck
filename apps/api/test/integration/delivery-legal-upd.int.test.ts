/**
 * «Загрузить УПД» в окне «+ ЭДО»: УПД вручную, когда её нет в ЭДО (0165) —
 * на настоящем PostgreSQL.
 *
 * Обещания, которые проверяются базой, а не чтением кода:
 *   - файл становится юридической УПД приёмки: связь delivery_edo_matches с
 *     блоком или с приёмкой целиком, документ помечен legal_upload_delivery_id;
 *   - PDF/скан ждёт распознавания (processing), XML разбирается сразу;
 *   - позиции приёмки (факт) не меняются;
 *   - на планшет (/sync) ручная УПД не уходит, «Привязать УПД» её не берёт;
 *   - в тело 1С версии 2 и в XML-маршрут 1С она не попадает;
 *   - отвязка архивирует документ, только если других привязок не осталось.
 *
 * Запуск: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5444/matcheck_test
 * Без переменной набор пропускается.
 */
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import { drizzle } from 'drizzle-orm/postgres-js';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../src/db/schema.js';
import type { Db } from '../../src/db/client.js';
import type { AuthUser } from '../../src/plugins/auth.js';
import type * as S3Signer from '../../src/domain/storage/s3.signer.js';

const s3 = vi.hoisted(() => ({ files: new Map<string, Buffer>(), failPut: false }));

vi.mock('../../src/domain/storage/s3.signer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof S3Signer>()),
  putObject: vi.fn(async (key: string, body: Buffer) => {
    if (s3.failPut) throw new Error('S3 PUT failed: HTTP 503');
    s3.files.set(key, body);
  }),
  deleteObject: vi.fn(async (key: string) => {
    s3.files.delete(key);
  }),
  getObject: vi.fn(async (key: string) => {
    const file = s3.files.get(key);
    if (!file) throw new Error(`S3 GET ${key} failed: HTTP 404`);
    return file;
  }),
}));

const { deliveryRoutes } = await import('../../src/routes/deliveries.js');
const { syncRoutes } = await import('../../src/routes/sync.js');
const { sourceDocumentRoutes } = await import('../../src/routes/source-documents.js');
const { deleteObject } = await import('../../src/domain/storage/s3.signer.js');
const { resolveEdoMatchFile } = await import('../../src/domain/edo/edo-match-file.js');
const { loadDeliveryBundles } = await import('../../src/domain/onec/export-loader.js');
const { isLegalUpload, legalUpdDeliveries } = await import('../../src/domain/edo/legal-upd.js');

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

const RUN = String(Date.now()).slice(-6);
const BOUNDARY = '----matcheckLegalUpd';

function multipartBody(
  file: { filename: string; mime: string; content: Buffer } | null,
  fields: Record<string, string> = {},
): { payload: Buffer; headers: Record<string, string> } {
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(
      Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`),
    );
  }
  if (file) {
    parts.push(
      Buffer.from(
        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="${file.filename}"\r\n` +
          `Content-Type: ${file.mime}\r\n\r\n`,
      ),
      file.content,
      Buffer.from('\r\n'),
    );
  }
  parts.push(Buffer.from(`--${BOUNDARY}--\r\n`));
  return {
    payload: Buffer.concat(parts),
    headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
  };
}

const pdf = (marker: string) =>
  Buffer.from(`%PDF-1.4\n%${marker}\n1 0 obj\n<<>>\nendobj\ntrailer\n%%EOF\n`);

const XML = `<?xml version="1.0" encoding="UTF-8"?>
<Файл ИдФайл="ON_NSCHFDOPPR_LEGAL_${RUN}" ВерсФорм="5.03">
  <Документ КНД="1115131" Функция="СЧФДОП">
    <СвСчФакт НомерДок="РУЧ-${RUN}" ДатаДок="02.12.2031">
      <СвПрод><ИдСв><СвЮЛУч НаимОрг="ООО «Поставщик»" ИННЮЛ="7716965027" КПП="771601001"/></ИдСв></СвПрод>
    </СвСчФакт>
    <ТаблСчФакт>
      <СведТов НомСтр="1" НаимТов="Газобетонный блок D500" ОКЕИ_Тов="113" НаимЕдИзм="м3"
               КолТов="12.5" ЦенаТов="6000" СтТовБезНДС="75000" НалСт="20%" СтТовУчНал="90000">
        <СумНал><СумНал>15000</СумНал></СумНал>
      </СведТов>
      <ВсегоОпл СтТовБезНДСВсего="75000" СтТовУчНалВсего="90000"><СумНалВсего><СумНал>15000</СумНал></СумНалВсего></ВсегоОпл>
    </ТаблСчФакт>
  </Документ>
</Файл>`;

type Linked = { id: string; documentId: string; operator: string; sectionDocumentId: string | null };

suite('УПД вручную вместо ЭДО (реальный PostgreSQL)', { timeout: 120_000 }, () => {
  let app: FastifyInstance;
  let sql: ReturnType<typeof postgres>;
  let db: Db;
  const queueAdd = vi.fn(async () => ({ id: `job-${RUN}` }));

  const siteId = randomUUID();
  const otherSiteId = randomUUID();
  const managerId = randomUUID();
  const deliveryId = randomUUID();
  const neighbourId = randomUUID();
  const foreignDeliveryId = randomUUID();
  const scanId = randomUUID();
  const strayScanId = randomUUID();
  const factItemId = randomUUID();

  const manager = { id: managerId, role: 'manager', siteId: null } as unknown as AuthUser;
  const inspector = { id: randomUUID(), role: 'inspector_kpp', siteId } as unknown as AuthUser;
  let currentUser: AuthUser = manager;

  const upload = (
    file: { filename: string; mime: string; content: Buffer } | null,
    fields: Record<string, string> = {},
    delivery = deliveryId,
  ) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/deliveries/${delivery}/legal-upd`,
      ...multipartBody(file, fields),
    });

  async function linked(delivery = deliveryId): Promise<Linked[]> {
    const res = await app.inject({ method: 'GET', url: `/api/v1/deliveries/${delivery}/edo-matches` });
    expect(res.statusCode).toBe(200);
    return (res.json() as { items: Linked[] }).items;
  }

  async function items(matchId: string, delivery = deliveryId) {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/deliveries/${delivery}/edo-matches/${matchId}/items`,
    });
    expect(res.statusCode).toBe(200);
    return res.json() as {
      state: string;
      label: { operator: string; docNumber: string | null };
      items: { nameRaw: string; qty: number; itemKind: number | null }[];
      reasons: string[];
    };
  }

  beforeAll(async () => {
    sql = postgres(TEST_DATABASE_URL!, { max: 4 });
    db = drizzle(sql, { schema, casing: 'snake_case' }) as unknown as Db;
    app = Fastify({ logger: false });
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.decorate('db', db as never);
    app.decorate('queues', { updParse: { add: queueAdd } } as never);
    app.decorate('permissions', {
      enforced: false,
      get: async () => new Map(),
      routeRoles: new Map(),
      invalidateLocal: () => {},
      invalidateEverywhere: async () => {},
    } as never);
    app.decorate('authenticate', async (req: { user?: AuthUser }) => {
      req.user = currentUser;
    });
    app.decorate(
      'authorize',
      (...roles: AuthUser['role'][]) =>
        async (
          req: { user?: AuthUser },
          reply: { code: (c: number) => { send: (b: unknown) => void } },
        ) => {
          if (!req.user || !roles.includes(req.user.role)) {
            reply.code(403).send({ error: 'forbidden' });
          }
        },
    );
    await app.register(multipart, { limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
    await app.register(deliveryRoutes);
    await app.register(syncRoutes);
    await app.register(sourceDocumentRoutes);
    await app.ready();

    await sql`INSERT INTO sites (id, code, name) VALUES
      (${siteId}, ${`LU${RUN}`}, 'Ручная УПД'),
      (${otherSiteId}, ${`LX${RUN}`}, 'Другой объект')`;
    await sql`INSERT INTO users (id, email, password_hash, role, site_id)
              VALUES (${managerId}, ${`legal-${managerId}@test`}, 'x', 'manager', NULL)`;
    // «Не оформлена» и строки без цены: отчёты, которые читают всю базу,
    // такие приёмки не считают.
    const statusId = (
      await sql<{ id: string }[]>`
        SELECT id FROM statuses WHERE entity_type = 'delivery' AND code = 'not_filled' LIMIT 1`
    )[0]!.id;
    for (const [id, site] of [
      [deliveryId, siteId],
      [neighbourId, siteId],
      [foreignDeliveryId, otherSiteId],
    ] as const) {
      await sql`INSERT INTO deliveries (id, site_id, inspector_id, status_id, arrived_at, version)
                VALUES (${id}, ${site}, ${managerId}, ${statusId}, '2031-12-02T07:00:00Z', 3)`;
    }
    // Скан УПД из «Документов» — блок материалов приёмки, и его факт.
    for (const [id, number] of [
      [scanId, `153-${RUN}`],
      [strayScanId, `154-${RUN}`],
    ] as const) {
      await sql`INSERT INTO source_documents
                  (id, kind, direction, status, origin, site_id, doc_number, doc_date)
                VALUES (${id}, 'upd', 'inbound', 'parsed', 'manual_pdf', ${siteId}, ${number}, '2031-12-02')`;
    }
    await sql`INSERT INTO delivery_sources (delivery_id, source_document_id) VALUES (${deliveryId}, ${scanId})`;
    await sql`INSERT INTO delivery_items (id, delivery_id, source_document_id, name_raw, qty_actual, unit, line_no)
              VALUES (${factItemId}, ${deliveryId}, ${scanId}, 'Газобетон', 12, 'м3', 1)`;
  });

  beforeEach(() => {
    currentUser = manager;
    s3.failPut = false;
    queueAdd.mockClear();
    vi.mocked(deleteObject).mockClear();
  });

  afterAll(async () => {
    if (!sql) return;
    await app.close();
    const ids = [deliveryId, neighbourId, foreignDeliveryId];
    await sql`DELETE FROM delivery_edo_matches WHERE delivery_id = ANY(${ids})`;
    await sql`DELETE FROM deliveries WHERE id = ANY(${ids})`;
    await sql`DELETE FROM source_documents WHERE site_id IN (${siteId}, ${otherSiteId})`;
    await sql`DELETE FROM users WHERE id = ${managerId}`;
    await sql`DELETE FROM sites WHERE id IN (${siteId}, ${otherSiteId})`;
    await sql.end({ timeout: 5 });
  });

  let pdfMatchId = '';
  let pdfDocumentId = '';

  it('PDF к блоку: связь с блоком, документ помечен, распознавание в очереди, факт не тронут', async () => {
    const res = await upload(
      { filename: 'upd-153.pdf', mime: 'application/pdf', content: pdf(`a-${RUN}`) },
      { sectionDocumentId: scanId },
    );
    expect(res.statusCode).toBe(201);
    const body = res.json() as { matchId: string; documentId: string; status: string };
    expect(body.status).toBe('queued');
    pdfMatchId = body.matchId;
    pdfDocumentId = body.documentId;

    const [doc] = await sql<
      { origin: string; status: string; site_id: string; legal_upload_delivery_id: string | null }[]
    >`SELECT origin, status, site_id, legal_upload_delivery_id FROM source_documents WHERE id = ${pdfDocumentId}`;
    expect(doc).toEqual({
      origin: 'manual_pdf',
      status: 'queued',
      site_id: siteId,
      legal_upload_delivery_id: deliveryId,
    });
    const [attachment] = await sql<{ s3_key: string; role: string }[]>`
      SELECT s3_key, role FROM source_document_attachments WHERE source_document_id = ${pdfDocumentId}`;
    expect(attachment!.role).toBe('original');
    expect(s3.files.has(attachment!.s3_key)).toBe(true);
    expect(queueAdd).toHaveBeenCalledWith('parse', {
      sourceDocumentId: pdfDocumentId,
      s3Key: attachment!.s3_key,
    });

    const list = await linked();
    expect(list).toEqual([
      expect.objectContaining({ id: pdfMatchId, documentId: pdfDocumentId, operator: 'manual', sectionDocumentId: scanId }),
    ]);
    // Факт приёмки — как был: ни новых позиций, ни правки старой.
    const facts = await sql<{ id: string }[]>`SELECT id FROM delivery_items WHERE delivery_id = ${deliveryId}`;
    expect(facts.map((f) => f.id)).toEqual([factItemId]);
    // Не в связях документов приёмки — это не «Привязать УПД».
    const sources = await sql`SELECT 1 FROM delivery_sources WHERE source_document_id = ${pdfDocumentId}`;
    expect(sources).toHaveLength(0);
  });

  it('пока распознаётся — processing без строк; после разбора — строки и подпись «manual»', async () => {
    expect(await items(pdfMatchId)).toMatchObject({ state: 'processing', items: [], label: { operator: 'manual' } });

    // Воркер разобрал документ (как handleJob: статус, реквизиты, строки).
    await sql`UPDATE source_documents
                 SET status = 'parsed', doc_number = ${`153-${RUN}`}, doc_date = '2031-12-02',
                     total_sum = 90000, vat_sum = 15000
               WHERE id = ${pdfDocumentId}`;
    await sql`INSERT INTO source_document_items (id, source_document_id, line_no, name_raw, qty, unit, price, sum, vat_rate, vat_sum)
              VALUES (${randomUUID()}, ${pdfDocumentId}, 1, 'Газобетонный блок D500', 12.5, 'м3', 6000, 90000, 20, 15000)`;
    const ready = await items(pdfMatchId);
    expect(ready.state).toBe('ready');
    expect(ready.label).toMatchObject({ operator: 'manual', docNumber: `153-${RUN}` });
    expect(ready.items).toEqual([expect.objectContaining({ nameRaw: 'Газобетонный блок D500', qty: 12.5 })]);
  });

  it('«Документы»: номер приёмки у ручной УПД в списке и карточке; в «непринятых» её нет', async () => {
    const [d] = await sql<{ display_id: number }[]>`SELECT display_id::int AS display_id FROM deliveries WHERE id = ${deliveryId}`;
    const list = await app.inject({
      method: 'GET',
      url: `/api/v1/source-documents?siteIds=${siteId}&limit=200`,
    });
    expect(list.statusCode, list.body).toBe(200);
    const rows = (list.json() as { items: { id: string; legalUploadDeliveryDisplayId?: number | null }[] }).items;
    expect(rows.find((r) => r.id === pdfDocumentId)?.legalUploadDeliveryDisplayId).toBe(d!.display_id);
    expect(rows.find((r) => r.id === strayScanId)?.legalUploadDeliveryDisplayId).toBeNull();
    const detail = await app.inject({ method: 'GET', url: `/api/v1/source-documents/${pdfDocumentId}` });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json()).toMatchObject({ legalUploadDeliveryDisplayId: d!.display_id });
    const unaccepted = await app.inject({
      method: 'GET',
      url: `/api/v1/source-documents?siteIds=${siteId}&limit=200&unaccepted=true`,
    });
    expect(unaccepted.statusCode, unaccepted.body).toBe(200);
    const ids = (unaccepted.json() as { items: { id: string }[] }).items.map((r) => r.id);
    expect(ids).toContain(strayScanId);
    expect(ids).not.toContain(pdfDocumentId);
  });

  it('не распознана — parse_failed с причиной, а не пустая УПД', async () => {
    const res = await upload(
      { filename: 'bad.pdf', mime: 'application/pdf', content: pdf(`bad-${RUN}`) },
      {},
      neighbourId,
    );
    expect(res.statusCode).toBe(201);
    const { matchId, documentId } = res.json() as { matchId: string; documentId: string };
    await sql`UPDATE source_documents SET status = 'parse_failed' WHERE id = ${documentId}`;
    const body = await items(matchId, neighbourId);
    expect(body.state).toBe('parse_failed');
    expect(body.reasons.length).toBeGreaterThan(0);
    // Убрать за собой: отвязка архивирует.
    const del = await app.inject({
      method: 'DELETE',
      url: `/api/v1/deliveries/${neighbourId}/edo-matches/${matchId}`,
    });
    expect(del.statusCode).toBe(200);
  });

  it('XML ко всей приёмке — разобран сразу, без очереди и модели', async () => {
    const res = await upload({ filename: 'upd.xml', mime: 'application/xml', content: Buffer.from(XML, 'utf8') });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { matchId: string; documentId: string; status: string };
    expect(body.status).toBe('parsed');
    expect(queueAdd).not.toHaveBeenCalled();
    const [doc] = await sql<{ origin: string; doc_number: string; supplier_inn_raw: string; total_sum: string }[]>`
      SELECT origin, doc_number, supplier_inn_raw, total_sum::text FROM source_documents WHERE id = ${body.documentId}`;
    expect(doc).toEqual({
      origin: 'manual_xml',
      doc_number: `РУЧ-${RUN}`,
      supplier_inn_raw: '7716965027',
      total_sum: '90000.00',
    });
    const parsed = await items(body.matchId);
    expect(parsed.state).toBe('ready');
    expect(parsed.items).toEqual([expect.objectContaining({ nameRaw: 'Газобетонный блок D500', qty: 12.5 })]);
    const list = await linked();
    expect(list.find((l) => l.id === body.matchId)).toMatchObject({ operator: 'manual', sectionDocumentId: null });
  });

  it('XML: признак продавца ПрТовРаб у строк сохраняется — доставка-услуга видна в строках (0170)', async () => {
    const xml = XML.replace(`ON_NSCHFDOPPR_LEGAL_${RUN}`, `ON_NSCHFDOPPR_LEGAL_KIND_${RUN}`)
      .replace(`РУЧ-${RUN}`, `РУЧ-К-${RUN}`)
      .replace(
        '<СумНал><СумНал>15000</СумНал></СумНал>\n      </СведТов>',
        `<СумНал><СумНал>15000</СумНал></СумНал>
        <ДопСведТов ПрТовРаб="1"/>
      </СведТов>
      <СведТов НомСтр="2" НаимТов="Доставка" ОКЕИ_Тов="796" НаимЕдИзм="шт"
               КолТов="1" ЦенаТов="5000" СтТовБезНДС="5000" НалСт="20%" СтТовУчНал="6000">
        <СумНал><СумНал>1000</СумНал></СумНал>
        <ДопСведТов ПрТовРаб="3"/>
      </СведТов>`,
      );
    expect(xml).toContain('ПрТовРаб="3"');
    const res = await upload({
      filename: 'upd-kind.xml',
      mime: 'application/xml',
      content: Buffer.from(xml, 'utf8'),
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { matchId: string; documentId: string };
    const stored = await sql<{ name_raw: string; item_kind: number | null }[]>`
      SELECT name_raw, item_kind FROM source_document_items
       WHERE source_document_id = ${body.documentId} ORDER BY line_no`;
    expect(stored).toEqual([
      { name_raw: 'Газобетонный блок D500', item_kind: 1 },
      { name_raw: 'Доставка', item_kind: 3 },
    ]);
    // Реквизиты счёта-фактуры из XML (0171) — сохранены при загрузке.
    const [meta] = await sql<{ invoice_meta: unknown }[]>`
      SELECT invoice_meta FROM source_documents WHERE id = ${body.documentId}`;
    expect(meta!.invoice_meta).toEqual({
      function: 'СЧФДОП',
      correction: null,
      sellerInn: '7716965027',
      sellerKpp: '771601001',
    });
    const parsed = await items(body.matchId);
    expect(parsed.items.map((i) => [i.nameRaw, i.itemKind])).toEqual([
      ['Газобетонный блок D500', 1],
      ['Доставка', 3],
    ]);
  });

  it('тот же файл в ту же приёмку — 409, лишний файл из хранилища удалён', async () => {
    const res = await upload(
      { filename: 'upd-153.pdf', mime: 'application/pdf', content: pdf(`a-${RUN}`) },
      { sectionDocumentId: scanId },
    );
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'already_uploaded' });
    expect(deleteObject).toHaveBeenCalledTimes(1);
  });

  it('отказы до записи в хранилище: чужой блок, пустой, не тот формат, нет файла', async () => {
    const before = s3.files.size;
    const foreign = await upload(
      { filename: 'x.pdf', mime: 'application/pdf', content: pdf(`b-${RUN}`) },
      { sectionDocumentId: strayScanId },
    );
    expect(foreign.statusCode).toBe(409);
    expect(foreign.json()).toMatchObject({ error: 'section_not_linked' });
    const empty = await upload({ filename: 'x.pdf', mime: 'application/pdf', content: Buffer.alloc(0) });
    expect(empty.statusCode).toBe(400);
    const word = await upload({ filename: 'x.docx', mime: 'application/msword', content: Buffer.from('doc') });
    expect(word.statusCode).toBe(400);
    expect(word.json()).toMatchObject({ error: 'bad_mime' });
    const brokenXml = await upload({ filename: 'x.xml', mime: 'application/xml', content: Buffer.from('<a/>') });
    expect(brokenXml.statusCode).toBe(400);
    expect(brokenXml.json()).toMatchObject({ error: 'upd_parse_failed' });
    const none = await upload(null);
    expect(none.statusCode).toBe(400);
    expect(s3.files.size).toBe(before);
  });

  it('хранилище недоступно — 503, документа нет', async () => {
    s3.failPut = true;
    const res = await upload({ filename: 'x.pdf', mime: 'application/pdf', content: pdf(`c-${RUN}`) });
    expect(res.statusCode).toBe(503);
    const docs = await sql`SELECT 1 FROM source_documents WHERE legal_upload_delivery_id = ${deliveryId} AND original_filename = 'x.pdf'`;
    expect(docs).toHaveLength(0);
  });

  it('инспектор — 403; приёмки нет — 404', async () => {
    currentUser = inspector;
    const forbidden = await upload({ filename: 'x.pdf', mime: 'application/pdf', content: pdf(`d-${RUN}`) });
    expect(forbidden.statusCode).toBe(403);
    currentUser = manager;
    const missing = await upload(
      { filename: 'x.pdf', mime: 'application/pdf', content: pdf(`e-${RUN}`) },
      {},
      randomUUID(),
    );
    expect(missing.statusCode).toBe(404);
  });

  it('/sync ручную УПД не отдаёт, обычный скан того же объекта — отдаёт', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/sync?windowDays=90' });
    expect(res.statusCode).toBe(200);
    const ids = (res.json() as { sourceDocuments: { id: string }[] }).sourceDocuments.map((d) => d.id);
    expect(ids).toContain(strayScanId);
    expect(ids).not.toContain(pdfDocumentId);
  });

  it('«Привязать УПД» ручную УПД не берёт — 409 с номером приёмки', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/deliveries/${neighbourId}/link-source`,
      payload: { sourceDocumentId: pdfDocumentId },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'legal_upd' });
  });

  it('«К другим приёмкам»: привязывается к приёмке объекта, к чужому объекту — нет', async () => {
    const ok = await app.inject({
      method: 'POST',
      url: `/api/v1/deliveries/${neighbourId}/edo-matches`,
      payload: { documentId: pdfDocumentId, source: 'import' },
    });
    expect(ok.statusCode).toBe(200);
    expect((await linked(neighbourId)).map((l) => l.operator)).toContain('manual');
    const foreign = await app.inject({
      method: 'POST',
      url: `/api/v1/deliveries/${foreignDeliveryId}/edo-matches`,
      payload: { documentId: pdfDocumentId, source: 'import' },
    });
    expect(foreign.statusCode).toBe(409);
    expect(foreign.json()).toMatchObject({ error: 'foreign_site' });
    // Обычный скан «Документов» через тот же маршрут — по-прежнему нельзя.
    const scan = await app.inject({
      method: 'POST',
      url: `/api/v1/deliveries/${neighbourId}/edo-matches`,
      payload: { documentId: strayScanId, source: 'import' },
    });
    expect(scan.statusCode).toBe(404);
    expect(await legalUpdDeliveries(db, pdfDocumentId)).toHaveLength(2);
    expect(await isLegalUpload(db, pdfDocumentId)).toBe(true);
    expect(await isLegalUpload(db, strayScanId)).toBe(false);
  });

  it('1С версии 2: ручной УПД нет ни в теле, ни в XML-маршруте', async () => {
    const bundles = await loadDeliveryBundles(db as never, [deliveryId]);
    expect(bundles.get(deliveryId)!.edo).toEqual([]);
    const forOnec = await resolveEdoMatchFile(db, deliveryId, pdfMatchId, { edoOnly: true });
    expect(forOnec.kind).toBe('not_found');
    // Портал файл открывает.
    const forPortal = await resolveEdoMatchFile(db, deliveryId, pdfMatchId);
    expect(forPortal.kind).toBe('ok');
  });

  it('гонка: отвязка и «К другим приёмкам» одновременно — в архиве только УПД без привязок', async () => {
    for (let round = 0; round < 10; round++) {
      const up = await upload(
        { filename: `race-${round}.pdf`, mime: 'application/pdf', content: pdf(`race-${RUN}-${round}`) },
        {},
      );
      expect(up.statusCode).toBe(201);
      const { matchId, documentId } = up.json() as { matchId: string; documentId: string };
      await sql`UPDATE source_documents SET status = 'parsed', doc_number = ${`R${round}-${RUN}`} WHERE id = ${documentId}`;
      const [unlink, share] = await Promise.all([
        app.inject({ method: 'DELETE', url: `/api/v1/deliveries/${deliveryId}/edo-matches/${matchId}` }),
        app.inject({
          method: 'POST',
          url: `/api/v1/deliveries/${neighbourId}/edo-matches`,
          payload: { documentId, source: 'import' },
        }),
      ]);
      expect(unlink.statusCode).toBe(200);
      expect([200, 404]).toContain(share.statusCode);
      const [doc] = await sql<{ status: string }[]>`SELECT status FROM source_documents WHERE id = ${documentId}`;
      const links = await sql`SELECT 1 FROM delivery_edo_matches WHERE source_document_id = ${documentId}`;
      // Инвариант: в архиве ⇔ привязок не осталось.
      expect(doc!.status === 'archived').toBe(links.length === 0);
      expect(share.statusCode === 200).toBe(links.length === 1);
      await sql`DELETE FROM delivery_edo_matches WHERE source_document_id = ${documentId}`;
    }
  });

  it('отвязка: пока УПД стоит в другой приёмке — жива, отвязана отовсюду — в архиве', async () => {
    const first = await app.inject({
      method: 'DELETE',
      url: `/api/v1/deliveries/${deliveryId}/edo-matches/${pdfMatchId}`,
    });
    expect(first.statusCode).toBe(200);
    const [alive] = await sql<{ status: string }[]>`SELECT status FROM source_documents WHERE id = ${pdfDocumentId}`;
    expect(alive!.status).toBe('parsed');

    const neighbourMatch = (await linked(neighbourId)).find((l) => l.documentId === pdfDocumentId)!;
    const last = await app.inject({
      method: 'DELETE',
      url: `/api/v1/deliveries/${neighbourId}/edo-matches/${neighbourMatch.id}`,
    });
    expect(last.statusCode).toBe(200);
    const [archived] = await sql<{ status: string }[]>`SELECT status FROM source_documents WHERE id = ${pdfDocumentId}`;
    expect(archived!.status).toBe('archived');
  });
});
