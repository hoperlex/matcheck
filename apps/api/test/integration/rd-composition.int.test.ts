/**
 * RD Web, блок Б2: состав файла заявки на реальной БД — сегмент пакета,
 * накладная без сегмента, одиночный УПД, М-15; блокировки состава; связка
 * «состав → байты → проверки → тело запроса каждого файла» (RD OCR v1: заявка на файл).
 *
 * Запуск: см. заголовок test/integration/upload-documents-characterization.int.test.ts.
 * Без TEST_DATABASE_URL набор пропускается. S3 подменён хелперами `s3.signer`.
 */
import { createHash, randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../../src/db/client.js';

const s3 = vi.hoisted(() => ({ objects: new Map<string, Buffer>() }));
vi.mock('../../src/domain/storage/s3.signer.js', () => ({
  getObject: async (key: string) => {
    const b = s3.objects.get(key);
    if (!b) throw new Error(`S3 GET ${key} failed: HTTP 404`);
    return b;
  },
}));

const { resolveRdComposition } = await import('../../src/domain/rd/composition.js');
const { materializeComposition } = await import('../../src/domain/rd/materialize.js');
const { runRdChecks, evaluateCanSend } = await import('../../src/domain/rd/checks.js');
const { buildRdOcrRequestBody, isValidRdExternalId } =
  await import('../../src/domain/rd/request-body.js');
const fx = await import('../fixtures/rd/files.js');

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

type Ref = { registryItemId: string | null; inputOrder: number; pageInFile: number };

suite('состав файла для RD (реальный PostgreSQL)', () => {
  let sql: ReturnType<typeof postgres>;
  let db: Db;
  const siteId = randomUUID();

  beforeAll(async () => {
    sql = postgres(TEST_DATABASE_URL!, { max: 4 });
    db = drizzle(sql) as unknown as Db;
    await sql`INSERT INTO sites (id, code, name)
              VALUES (${siteId}, ${`RDC${Date.now() % 10000}`}, 'Состав RD')`;
  });

  async function cleanup(): Promise<void> {
    await sql`DELETE FROM source_documents WHERE site_id = ${siteId}`;
    await sql`DELETE FROM source_bundles WHERE site_id = ${siteId}`;
  }

  afterAll(async () => {
    if (!sql) return;
    await cleanup();
    await sql`DELETE FROM sites WHERE id = ${siteId}`;
    await sql.end({ timeout: 5 });
  });

  beforeEach(async () => {
    s3.objects.clear();
    await cleanup();
  });

  // ─── Заготовка данных ──────────────────────────────────────────────────────

  async function seedBundle(over: { activeGen?: number; status?: string } = {}): Promise<string> {
    const [b] = await sql<{ id: string }[]>`
      INSERT INTO source_bundles
        (bundle_hash, kind, direction, site_id, status, origin, active_upload_generation)
      VALUES (${randomUUID().replace(/-/g, '')}, 'mixed', 'inbound', ${siteId},
              ${over.status ?? 'parsed'}, 'manual_pdf', ${over.activeGen ?? 1})
      RETURNING id`;
    return b!.id;
  }

  async function seedItem(
    bundleId: string,
    o: { key: string; filename: string; order: number; gen?: number | null },
  ): Promise<string> {
    const [r] = await sql<{ id: string }[]>`
      INSERT INTO bundle_import_items
        (bundle_id, source_filename, input_s3_key, mime_type, size_bytes,
         upload_generation, input_order, processing_mode, status)
      VALUES (${bundleId}, ${o.filename}, ${o.key}, 'application/octet-stream', 1000,
              ${o.gen === undefined ? 1 : o.gen}, ${o.order}, 'auto', 'accepted')
      RETURNING id`;
    return r!.id;
  }

  async function seedDoc(kind: string, parseMode: string | null = null): Promise<string> {
    const [d] = await sql<{ id: string }[]>`
      INSERT INTO source_documents
        (kind, direction, status, origin, site_id, parse_mode, doc_number, doc_date, total_sum)
      VALUES (${kind}, 'inbound', 'parsed', 'manual_pdf', ${siteId}, ${parseMode},
              'RD-1', '2026-06-01', '100.00')
      RETURNING id`;
    return d!.id;
  }

  async function seedAtt(
    docId: string,
    o: {
      key: string;
      filename: string;
      bytes?: Buffer;
      role?: 'original' | 'extracted_text';
      createdAt?: string;
      size?: number | null;
    },
  ): Promise<string> {
    if (o.bytes) s3.objects.set(o.key, o.bytes);
    const size = o.size === undefined ? (o.bytes?.length ?? null) : o.size;
    const [a] = await sql<{ id: string }[]>`
      INSERT INTO source_document_attachments
        (source_document_id, s3_key, filename, mime_type, size_bytes, role, created_at)
      VALUES (${docId}, ${o.key}, ${o.filename}, null, ${size},
              ${o.role ?? 'original'}, ${o.createdAt ?? new Date().toISOString()}::timestamptz)
      RETURNING id`;
    return a!.id;
  }

  async function seedSegment(
    bundleId: string,
    docId: string,
    refs: Ref[],
    o: { gen?: number; index?: number } = {},
  ): Promise<void> {
    await sql`
      INSERT INTO bundle_segments (bundle_id, generation, segment_index, source_document_id, page_refs)
      VALUES (${bundleId}, ${o.gen ?? 1}, ${o.index ?? 0}, ${docId}, ${JSON.stringify(refs)}::jsonb)`;
  }

  const ref = (registryItemId: string | null, inputOrder: number, pageInFile: number): Ref => ({
    registryItemId,
    inputOrder,
    pageInFile,
  });

  // ─── Сегмент пакета ────────────────────────────────────────────────────────

  describe('сегмент пакета', () => {
    it('часть листов многостраничного PDF — один файл cut с пометкой листов', async () => {
      const bundle = await seedBundle();
      const item = await seedItem(bundle, { key: 'k/scan.pdf', filename: 'scan.pdf', order: 0 });
      const doc = await seedDoc('upd');
      const attId = await seedAtt(doc, {
        key: 'k/scan.pdf',
        filename: 'scan.pdf',
        bytes: fx.pdfWithMarkers(4),
      });
      await seedSegment(bundle, doc, [ref(item, 0, 2), ref(item, 0, 3)]);

      const res = await resolveRdComposition(db, doc);

      expect(res.blockers).toEqual([]);
      expect(res.files).toEqual([
        {
          fileIndex: 0,
          attachmentId: attId,
          s3Key: 'k/scan.pdf',
          name: 'scan (листы 2–3).pdf',
          attachmentName: 'scan.pdf',
          sizeBytes: fx.pdfWithMarkers(4).length,
          pages: [2, 3],
          method: 'cut',
        },
      ]);

      // и вырезка по этому составу содержит ровно листы 2 и 3
      const mat = await materializeComposition(res.files, { maxFileBytes: 64 * 1024 * 1024 });
      expect(mat.blockers).toEqual([]);
      expect(fx.pdfPageTexts(mat.files[0]!.bytes!)).toEqual(['LIST-2', 'LIST-3']);
    });

    it('все листы PDF — после чтения байтов as_is с именем вложения', async () => {
      const bundle = await seedBundle();
      const item = await seedItem(bundle, { key: 'k/all.pdf', filename: 'all.pdf', order: 0 });
      const doc = await seedDoc('upd');
      await seedAtt(doc, { key: 'k/all.pdf', filename: 'all.pdf', bytes: fx.pdfWithMarkers(3) });
      await seedSegment(bundle, doc, [ref(item, 0, 1), ref(item, 0, 2), ref(item, 0, 3)]);

      const res = await resolveRdComposition(db, doc);
      expect(res.blockers).toEqual([]);
      expect(res.files).toHaveLength(1);
      expect(res.files[0]!.pages).toEqual([1, 2, 3]);

      const mat = await materializeComposition(res.files, { maxFileBytes: 64 * 1024 * 1024 });
      expect(mat.files[0]).toMatchObject({ method: 'as_is', name: 'all.pdf', pageCount: 3 });
      expect(mat.files[0]!.bytes).toBeUndefined();
    });

    it('листы из двух вложений — два файла в порядке листов, а не загрузки вложений', async () => {
      const bundle = await seedBundle();
      const a = await seedItem(bundle, { key: 'k/a.jpg', filename: 'a.jpg', order: 0 });
      const b = await seedItem(bundle, { key: 'k/b.jpg', filename: 'b.jpg', order: 1 });
      const doc = await seedDoc('upd');
      // вложение b загружено раньше a, но лист a — первый
      const bId = await seedAtt(doc, {
        key: 'k/b.jpg',
        filename: 'b.jpg',
        bytes: fx.jpegBytes(),
        createdAt: '2026-11-01T10:00:00Z',
      });
      const aId = await seedAtt(doc, {
        key: 'k/a.jpg',
        filename: 'a.jpg',
        bytes: fx.jpegBytes(),
        createdAt: '2026-11-01T10:05:00Z',
      });
      await seedSegment(bundle, doc, [ref(a, 0, 1), ref(b, 1, 1)]);

      const res = await resolveRdComposition(db, doc);

      expect(res.blockers).toEqual([]);
      expect(
        res.files.map((f) => [f.fileIndex, f.attachmentId, f.name, f.method, f.pages]),
      ).toEqual([
        [0, aId, 'a.jpg', 'as_is', [1]],
        [1, bId, 'b.jpg', 'as_is', [1]],
      ]);
    });

    it('листы вперемешку (a, b, a) — три файла: порядок листов важнее склейки по вложению', async () => {
      const bundle = await seedBundle();
      const a = await seedItem(bundle, { key: 'k/a.pdf', filename: 'a.pdf', order: 0 });
      const b = await seedItem(bundle, { key: 'k/b.jpg', filename: 'b.jpg', order: 1 });
      const doc = await seedDoc('upd');
      await seedAtt(doc, { key: 'k/a.pdf', filename: 'a.pdf', bytes: fx.pdfWithMarkers(3) });
      await seedAtt(doc, { key: 'k/b.jpg', filename: 'b.jpg', bytes: fx.jpegBytes() });
      await seedSegment(bundle, doc, [ref(a, 0, 1), ref(b, 1, 1), ref(a, 0, 2), ref(a, 0, 3)]);

      const res = await resolveRdComposition(db, doc);

      expect(res.files.map((f) => [f.fileIndex, f.name, f.pages])).toEqual([
        [0, 'a (лист 1).pdf', [1]],
        [1, 'b.jpg', [1]],
        [2, 'a (листы 2–3).pdf', [2, 3]],
      ]);
    });

    it('манифест устарел (поколение пакета ушло вперёд) — блокировка', async () => {
      const bundle = await seedBundle({ activeGen: 2 });
      const item = await seedItem(bundle, { key: 'k/x.pdf', filename: 'x.pdf', order: 0, gen: 2 });
      const doc = await seedDoc('upd');
      await seedAtt(doc, { key: 'k/x.pdf', filename: 'x.pdf', bytes: fx.pdfWithMarkers(2) });
      await seedSegment(bundle, doc, [ref(item, 0, 1)], { gen: 1 });

      const res = await resolveRdComposition(db, doc);

      expect(res.files).toEqual([]);
      expect(res.blockers.map((b) => b.code)).toEqual(['segment_manifest_stale']);
      expect(res.blockers[0]!.message).toMatch(/пересобран/);
    });

    it('комплект пересобирается — блокировка', async () => {
      const bundle = await seedBundle({ status: 'processing' });
      const item = await seedItem(bundle, { key: 'k/x.pdf', filename: 'x.pdf', order: 0 });
      const doc = await seedDoc('upd');
      await seedAtt(doc, { key: 'k/x.pdf', filename: 'x.pdf', bytes: fx.pdfWithMarkers(2) });
      await seedSegment(bundle, doc, [ref(item, 0, 1)]);

      const res = await resolveRdComposition(db, doc);

      expect(res.files).toEqual([]);
      expect(res.blockers.map((b) => b.code)).toEqual(['assembly_busy']);
    });

    it('лист не привязан к вложению — блокировка с номером позиции, а не пропуск', async () => {
      const bundle = await seedBundle();
      const a = await seedItem(bundle, { key: 'k/a.jpg', filename: 'a.jpg', order: 0 });
      const lost = await seedItem(bundle, { key: 'k/lost.jpg', filename: 'lost.jpg', order: 1 });
      const doc = await seedDoc('upd');
      await seedAtt(doc, { key: 'k/a.jpg', filename: 'a.jpg', bytes: fx.jpegBytes() });
      // у документа нет вложения для lost.jpg
      await seedSegment(bundle, doc, [ref(a, 0, 1), ref(lost, 1, 1)]);

      const res = await resolveRdComposition(db, doc);

      expect(res.files).toEqual([]);
      expect(res.blockers).toHaveLength(1);
      expect(res.blockers[0]!.code).toBe('segment_page_unbound');
      expect(res.blockers[0]!.message).toContain('2');
    });

    it('ключ реестра есть, а вложения с ним нет — не угадываем единственное вложение', async () => {
      const bundle = await seedBundle();
      const other = await seedItem(bundle, { key: 'k/other.jpg', filename: 'o.jpg', order: 0 });
      const doc = await seedDoc('upd');
      await seedAtt(doc, { key: 'k/mine.jpg', filename: 'm.jpg', bytes: fx.jpegBytes() });
      await seedSegment(bundle, doc, [ref(other, 0, 1)]);

      const res = await resolveRdComposition(db, doc);

      expect(res.blockers.map((b) => b.code)).toEqual(['segment_page_unbound']);
    });

    it('registryItemId есть, а строки реестра нет — единственное вложение не подставляется', async () => {
      const bundle = await seedBundle();
      const doc = await seedDoc('upd');
      await seedAtt(doc, { key: 'k/only.jpg', filename: 'only.jpg', bytes: fx.jpegBytes() });
      await seedSegment(bundle, doc, [ref(randomUUID(), 0, 1)]);

      const res = await resolveRdComposition(db, doc);

      expect(res.files).toEqual([]);
      expect(res.blockers.map((b) => b.code)).toEqual(['segment_page_unbound']);
    });

    it('повтор листа внутри серии одного файла — блокировка, а не молчаливый пропуск', async () => {
      const bundle = await seedBundle();
      const item = await seedItem(bundle, { key: 'k/x.pdf', filename: 'x.pdf', order: 0 });
      const doc = await seedDoc('upd');
      await seedAtt(doc, { key: 'k/x.pdf', filename: 'x.pdf', bytes: fx.pdfWithMarkers(3) });
      await seedSegment(bundle, doc, [ref(item, 0, 1), ref(item, 0, 2), ref(item, 0, 1)]);

      const res = await resolveRdComposition(db, doc);

      expect(res.files).toEqual([]);
      expect(res.blockers.map((b) => b.code)).toEqual(['segment_page_duplicate']);
      expect(res.blockers[0]!.message).toContain('3');
    });

    it('пакет до реестра (registryItemId = null): по inputOrder; без реестра — только при одном вложении', async () => {
      // по порядку файла в реестре
      const bundle = await seedBundle();
      await seedItem(bundle, { key: 'k/p0.jpg', filename: 'p0.jpg', order: 0 });
      await seedItem(bundle, { key: 'k/p1.jpg', filename: 'p1.jpg', order: 1 });
      const doc = await seedDoc('upd');
      await seedAtt(doc, { key: 'k/p0.jpg', filename: 'p0.jpg', bytes: fx.jpegBytes() });
      const p1 = await seedAtt(doc, { key: 'k/p1.jpg', filename: 'p1.jpg', bytes: fx.jpegBytes() });
      await seedSegment(bundle, doc, [ref(null, 1, 1)]);
      const byOrder = await resolveRdComposition(db, doc);
      expect(byOrder.files.map((f) => f.attachmentId)).toEqual([p1]);

      // реестра нет совсем, вложение одно — привязка однозначна
      const bundle2 = await seedBundle();
      const doc2 = await seedDoc('upd');
      const only = await seedAtt(doc2, {
        key: 'k/only.pdf',
        filename: 'only.pdf',
        bytes: fx.pdfWithMarkers(2),
      });
      await seedSegment(bundle2, doc2, [ref(null, 0, 2)]);
      const single = await resolveRdComposition(db, doc2);
      expect(single.blockers).toEqual([]);
      expect(single.files.map((f) => [f.attachmentId, f.pages])).toEqual([[only, [2]]]);

      // реестра нет, вложений два — привязать нечем
      const bundle3 = await seedBundle();
      const doc3 = await seedDoc('upd');
      await seedAtt(doc3, { key: 'k/m1.jpg', filename: 'm1.jpg', bytes: fx.jpegBytes() });
      await seedAtt(doc3, { key: 'k/m2.jpg', filename: 'm2.jpg', bytes: fx.jpegBytes() });
      await seedSegment(bundle3, doc3, [ref(null, 0, 1)]);
      const ambiguous = await resolveRdComposition(db, doc3);
      expect(ambiguous.blockers.map((b) => b.code)).toEqual(['segment_page_unbound']);
    });

    it('неверный номер листа в манифесте — блокировка', async () => {
      const bundle = await seedBundle();
      const item = await seedItem(bundle, { key: 'k/x.pdf', filename: 'x.pdf', order: 0 });
      const doc = await seedDoc('upd');
      await seedAtt(doc, { key: 'k/x.pdf', filename: 'x.pdf', bytes: fx.pdfWithMarkers(1) });
      await seedSegment(bundle, doc, [ref(item, 0, 0)]);

      const res = await resolveRdComposition(db, doc);

      expect(res.blockers.map((b) => b.code)).toEqual(['segment_page_invalid']);
    });
  });

  // ─── Документы без сегмента ────────────────────────────────────────────────

  describe('накладная без сегмента', () => {
    it('все оригиналы: порядок created_at, затем имя файла; extracted_text не берётся', async () => {
      const doc = await seedDoc('transport_waybill');
      const t0 = '2026-11-01T10:00:00Z';
      await seedAtt(doc, {
        key: 'k/b.jpg',
        filename: 'b.jpg',
        bytes: fx.jpegBytes(),
        createdAt: t0,
      });
      await seedAtt(doc, {
        key: 'k/a.jpg',
        filename: 'a.jpg',
        bytes: fx.jpegBytes(),
        createdAt: t0,
      });
      await seedAtt(doc, {
        key: 'k/c.jpg',
        filename: 'c.jpg',
        bytes: fx.jpegBytes(),
        createdAt: '2026-11-01T09:00:00Z',
      });
      await seedAtt(doc, {
        key: 'k/text.txt',
        filename: 'text.txt',
        role: 'extracted_text',
        bytes: Buffer.from('текст'),
        createdAt: '2026-11-01T08:00:00Z',
      });

      const first = await resolveRdComposition(db, doc);
      const second = await resolveRdComposition(db, doc);

      expect(first.blockers).toEqual([]);
      expect(first.files.map((f) => [f.fileIndex, f.name, f.method, f.pages])).toEqual([
        [0, 'c.jpg', 'as_is', []],
        [1, 'a.jpg', 'as_is', []],
        [2, 'b.jpg', 'as_is', []],
      ]);
      expect(second).toEqual(first);
    });
  });

  describe('одиночный документ', () => {
    it('УПД: одно вложение role=original целиком', async () => {
      const doc = await seedDoc('upd');
      const att = await seedAtt(doc, {
        key: 'k/u.pdf',
        filename: 'УПД 5.pdf',
        bytes: fx.pdfWithMarkers(2),
      });
      await seedAtt(doc, {
        key: 'k/u.txt',
        filename: 'u.txt',
        role: 'extracted_text',
        bytes: Buffer.from('x'),
      });

      const res = await resolveRdComposition(db, doc);

      expect(res.blockers).toEqual([]);
      expect(res.files).toEqual([
        expect.objectContaining({
          fileIndex: 0,
          attachmentId: att,
          name: 'УПД 5.pdf',
          method: 'as_is',
          pages: [],
        }),
      ]);
    });

    it('М-15 (parse_mode m15_vision): одно вложение', async () => {
      const doc = await seedDoc('transport_waybill', 'm15_vision');
      await seedAtt(doc, { key: 'k/m15.jpg', filename: 'm15.jpg', bytes: fx.jpegBytes() });

      const res = await resolveRdComposition(db, doc);

      expect(res.blockers).toEqual([]);
      expect(res.files.map((f) => f.name)).toEqual(['m15.jpg']);
    });

    it('несколько оригиналов у одиночного УПД — блокировка, а не произвольный выбор', async () => {
      const doc = await seedDoc('upd');
      await seedAtt(doc, { key: 'k/1.pdf', filename: '1.pdf', bytes: fx.pdfWithMarkers(1) });
      await seedAtt(doc, { key: 'k/2.pdf', filename: '2.pdf', bytes: fx.pdfWithMarkers(1) });

      const res = await resolveRdComposition(db, doc);

      expect(res.files).toEqual([]);
      expect(res.blockers.map((b) => b.code)).toEqual(['ambiguous_original']);
      expect(res.blockers[0]!.message).toContain('исходных файлов (2)');
    });

    it('нет оригинала — блокировка (в том числе когда есть только extracted_text)', async () => {
      const bare = await seedDoc('upd');
      const onlyText = await seedDoc('upd');
      await seedAtt(onlyText, { key: 'k/t.txt', filename: 't.txt', role: 'extracted_text' });
      const wb = await seedDoc('transport_waybill');

      for (const id of [bare, onlyText, wb]) {
        const res = await resolveRdComposition(db, id);
        expect(res.files).toEqual([]);
        expect(res.blockers.map((b) => b.code)).toEqual(['no_original']);
      }
    });

    it('документа нет — блокировка', async () => {
      const res = await resolveRdComposition(db, randomUUID());
      expect(res.blockers.map((b) => b.code)).toEqual(['document_not_found']);
    });
  });

  // ─── Состав → байты → проверки → тело ──────────────────────────────────────

  describe('сквозной путь', () => {
    const MB = 1024 * 1024;
    const limits = {
      enabled: true,
      /** Лимиты RD OCR v1 — на КАЖДЫЙ файл. */
      maxFileBytes: 64 * MB,
      maxPages: 50,
      allowedMimeTypes: [
        'application/pdf',
        'image/jpeg',
        'image/png',
        'image/tiff',
        'image/webp',
        'image/bmp',
      ],
    };

    async function pipeline(docId: string, lim = limits) {
      const composition = await resolveRdComposition(db, docId);
      const mat = composition.blockers.length
        ? { files: [], blockers: [] }
        : await materializeComposition(composition.files, {
            maxFileBytes: lim.maxFileBytes,
          });
      const blockers = [...composition.blockers, ...mat.blockers];
      const checks = runRdChecks({
        limits: lim,
        files: mat.files.map((f) => ({
          name: f.name,
          mime: f.mime,
          size: f.size,
          pageCount: f.pageCount,
        })),
        blockers,
      });
      return { mat, checks, verdict: evaluateCanSend(checks) };
    }

    it('одиночный PDF: mime/size/sha256 в теле файла совпадают с байтами вложения', async () => {
      const pdf = fx.pdfWithMarkers(3);
      const doc = await seedDoc('upd');
      await seedAtt(doc, { key: 'k/u.pdf', filename: 'УПД.pdf', bytes: pdf });

      const { mat, verdict } = await pipeline(doc);

      expect(verdict).toEqual({ canSend: true, reason: null });
      expect(mat.files).toHaveLength(1);
      const f = mat.files[0]!;
      const key = `matcheck:sd:${doc}:${randomUUID()}:f${f.fileIndex}`;
      expect(isValidRdExternalId(key)).toBe(true);
      const body = buildRdOcrRequestBody({
        externalRequestId: key,
        externalProjectId: 'matcheck',
        projectName: 'MatCheck',
        file: { name: f.name, displayName: f.name, mime: f.mime, size: f.size, sha256: f.sha256 },
      });
      expect(JSON.parse(body)).toEqual({
        external_request_id: key,
        external_project_id: 'matcheck',
        project_name: 'MatCheck',
        file_name: 'УПД.pdf',
        display_name: 'УПД.pdf',
        mime_type: 'application/pdf',
        size_bytes: pdf.length,
        sha256: createHash('sha256').update(pdf).digest('hex'),
      });
    });

    it('xlsx — «RD не принимает тип», отправить нельзя', async () => {
      const doc = await seedDoc('upd');
      await seedAtt(doc, { key: 'k/s.xlsx', filename: 'смета.xlsx', bytes: fx.xlsxBytes() });

      const { mat, verdict } = await pipeline(doc);

      expect(mat.files).toEqual([]);
      expect(verdict.canSend).toBe(false);
      expect(verdict.reason).toMatch(/RD не принимает тип/);
    });

    it('россыпь фото — отправить можно: один файл на заявку, у каждого своё тело и свой ключ :f<i>', async () => {
      const doc = await seedDoc('transport_waybill');
      for (const i of [1, 2]) {
        await seedAtt(doc, {
          key: `k/${i}.jpg`,
          filename: `${i}.jpg`,
          bytes: Buffer.concat([fx.jpegBytes(), Buffer.from(`-${i}`)]),
          createdAt: `2026-11-01T10:0${i}:00Z`,
        });
      }

      const res = await pipeline(doc);
      expect(res.verdict).toEqual({ canSend: true, reason: null });
      expect(res.mat.files.map((f) => f.fileIndex)).toEqual([0, 1]);
      const bodies = res.mat.files.map((f) =>
        JSON.parse(
          buildRdOcrRequestBody({
            externalRequestId: `matcheck:sd:${doc}:run:f${f.fileIndex}`,
            externalProjectId: 'matcheck',
            projectName: 'MatCheck',
            file: {
              name: f.name,
              displayName: f.name,
              mime: f.mime,
              size: f.size,
              sha256: f.sha256,
            },
          }),
        ),
      );
      expect(bodies.map((b) => b.external_request_id)).toEqual([
        `matcheck:sd:${doc}:run:f0`,
        `matcheck:sd:${doc}:run:f1`,
      ]);
      expect(bodies.map((b) => b.file_name)).toEqual(['1.jpg', '2.jpg']);
      expect(new Set(bodies.map((b) => b.sha256)).size).toBe(2);
      for (const b of bodies) expect(b).not.toHaveProperty('files');
    });

    it('лимит RD — на каждый файл: сумма больше лимита не мешает, файл больше лимита — блокирует', async () => {
      const doc = await seedDoc('transport_waybill');
      for (const [i, extra] of [0, 0, 200].entries()) {
        await seedAtt(doc, {
          key: `k/p${i}.jpg`,
          filename: `p${i}.jpg`,
          bytes: Buffer.concat([fx.jpegBytes(), Buffer.alloc(extra), Buffer.from(`-${i}`)]),
          createdAt: `2026-11-01T10:0${i}:00Z`,
        });
      }
      // Файлы ≈ 66, 66 и 266 байт: вместе 398, но лимит — на каждый файл.
      const ok = await pipeline(doc, { ...limits, maxFileBytes: 300 });
      expect(ok.verdict.canSend).toBe(true);
      expect(ok.mat.files).toHaveLength(3);
      // Лимит 150: третий файл больше (отсекается ДО скачивания по размеру из БД: предел чтения —
      // меньшее из потолка окна и лимита RD), первые два — в порядке (вместе 398 < 3 × 150).
      const tooBig = await pipeline(doc, { ...limits, maxFileBytes: 150 });
      expect(tooBig.verdict.canSend).toBe(false);
      expect(tooBig.verdict.reason).toMatch(/больше предела чтения/);
      expect(tooBig.verdict.reason).toContain('p2.jpg');
      expect(tooBig.verdict.reason).not.toContain('p0.jpg');
    });

    it('одно вложение больше предела чтения — блокировка без чтения из S3', async () => {
      const doc = await seedDoc('upd');
      // размер в БД огромный, байтов в S3 нет вовсе: чтение упало бы исключением
      await seedAtt(doc, { key: 'k/huge.pdf', filename: 'huge.pdf', size: 70 * MB });

      const { mat, verdict } = await pipeline(doc);

      expect(mat.files).toEqual([]);
      expect(verdict.canSend).toBe(false);
      expect(verdict.reason).toMatch(/huge\.pdf.*больше предела чтения/);
    });
  });
});
