/**
 * Общий стенд интеграционных тестов прогонов RD OCR v1: настоящий PostgreSQL,
 * Fastify с маршрутами `rdExtractionRoutes` (авторизация подменена), подставной RD v1
 * (`helpers/fake-rd.ts`), подмена S3 и конфигурации RD — их `vi.mock` пишет сам
 * тестовый файл (хойстинг), а сюда приходит общий держатель `hold`. Живых вызовов RD и
 * OpenRouter в тестах нет.
 *
 * Не тестовый файл (нет `.test.`): vitest его сам не запускает.
 */
import { createHash, randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import type { RdRunDetail } from '@matcheck/contracts';
import postgres from 'postgres';
import * as schema from '../../src/db/schema.js';
import type { Db } from '../../src/db/client.js';
import type { AuthUser } from '../../src/plugins/auth.js';
import { rdExtractionRoutes } from '../../src/routes/admin/rd-extraction.js';
import { FakeRd, type FakeRdOptions } from '../helpers/fake-rd.js';
import * as fx from '../fixtures/rd/files.js';

export type RdHold = {
  fake: { config(): unknown } | null;
  objects: Map<string, Buffer>;
  /** Ключи S3, чтение которых падает «HTTP 503» (сбой хранилища, а не отсутствие объекта). */
  s3Fail: Set<string>;
  clientTimeouts?: { jsonMs?: number; resultMs?: number } | undefined;
};

export const sha256 = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');

type Ref = { registryItemId: string | null; inputOrder: number; pageInFile: number };

/** Даты — строками: drizzle() переключает парсеры timestamptz клиента на «как есть». */
export type RunRowDb = {
  id: string;
  phase: string;
  error_code: string | null;
  error_message: string | null;
  send_lease_until: string | null;
  cancel_requested_at: string | null;
  request_body: string;
  files: Array<Record<string, unknown>>;
  checks: Array<{ code: string; ok: boolean; severity: string; message: string }>;
  external_request_id: string;
  finished_at: string | null;
  submitted_at: string | null;
  created_at: string;
};

/** Заявка файла (`rd_ocr_requests`) без тела результата (он читается отдельно). */
export type OcrRowDb = {
  id: string;
  run_id: string;
  file_index: number;
  external_request_id: string;
  request_body: string;
  phase: string;
  send_lease_until: string | null;
  next_send_at: string | null;
  rd_request_id: string | null;
  rd_state: string | null;
  last_status: Record<string, unknown> | null;
  next_poll_at: string | null;
  last_x_request_id: string | null;
  result_raw: string | null;
  result_etag: string | null;
  result_fetch_attempts: number;
  error_code: string | null;
  error_message: string | null;
  submitted_at: string | null;
  finished_at: string | null;
  cancel_requested_at: string | null;
};

export class RdHarness {
  sql!: ReturnType<typeof postgres>;
  app!: FastifyInstance;
  fake: FakeRd | null = null;
  user!: AuthUser;
  readonly logLines: string[] = [];
  readonly siteId = randomUUID();
  readonly adminId = randomUUID();
  readonly managerId = randomUUID();
  readonly tag = randomUUID().slice(0, 8);

  constructor(private readonly hold: RdHold) {}

  as(id: string, role: AuthUser['role']): AuthUser {
    return { id, role, siteId: null, contractorCustomerId: null, sessionId: 'sess' } as AuthUser;
  }

  async init(): Promise<void> {
    const url = process.env.TEST_DATABASE_URL!;
    this.sql = postgres(url, { max: 10, onnotice: () => {} });
    const db = drizzle(this.sql, { schema, casing: 'snake_case' }) as unknown as Db;
    const logLines = this.logLines;
    this.app = Fastify({
      logger: {
        level: 'debug',
        stream: {
          write(line: string) {
            logLines.push(line);
          },
        },
      },
    });
    this.app.setValidatorCompiler(validatorCompiler);
    this.app.setSerializerCompiler(serializerCompiler);
    this.app.decorate('db', db as never);
    this.app.decorate('authenticate', async (req: { user?: AuthUser }) => {
      req.user = this.user;
    });
    this.app.decorate(
      'authorize',
      (...roles: AuthUser['role'][]) =>
        async (
          req: { user?: AuthUser },
          reply: { code: (c: number) => { send: (b: unknown) => void } },
        ) => {
          if (!req.user || !roles.includes(req.user.role)) {
            reply.code(403).send({ error: 'forbidden', message: 'Insufficient role' });
          }
        },
    );
    await this.app.register(rdExtractionRoutes);
    await this.app.ready();
    await this.sql`INSERT INTO sites (id, code, name)
      VALUES (${this.siteId}, ${`RDR${Date.now() % 100000}`}, 'Прогоны RD')`;
    await this.sql`INSERT INTO users (id, email, password_hash, role, full_name) VALUES
      (${this.adminId}, ${`rda-${this.tag}@t.local`}, 'x', 'admin', 'Админ RD'),
      (${this.managerId}, ${`rdm-${this.tag}@t.local`}, 'x', 'manager', 'Менеджер RD')`;
  }

  async destroy(): Promise<void> {
    if (this.fake) await this.fake.close();
    await this.app?.close();
    if (!this.sql) return;
    await this.cleanup();
    await this.sql`DELETE FROM users WHERE id IN (${this.adminId}, ${this.managerId})`;
    await this.sql`DELETE FROM sites WHERE id = ${this.siteId}`;
    await this.sql.end({ timeout: 5 });
  }

  async cleanup(): Promise<void> {
    // Каскад: документы уносят вложения, сегменты, прогоны и байты вырезок.
    await this.sql`DELETE FROM source_documents WHERE site_id = ${this.siteId}`;
    await this.sql`DELETE FROM source_bundles WHERE site_id = ${this.siteId}`;
  }

  /** Перед каждым тестом: чистая БД стенда, свежий подставной RD, админ. */
  async reset(fakeOptions: FakeRdOptions | null = {}): Promise<void> {
    this.hold.objects.clear();
    this.hold.s3Fail.clear();
    this.hold.clientTimeouts = undefined;
    this.logLines.length = 0;
    this.user = this.as(this.adminId, 'admin');
    await this.cleanup();
    if (this.fake) {
      await this.fake.close();
      this.fake = null;
      this.hold.fake = null;
    }
    if (fakeOptions) await this.startFake(fakeOptions);
  }

  async startFake(options: FakeRdOptions = {}): Promise<FakeRd> {
    if (this.fake) await this.fake.close();
    this.fake = await FakeRd.start(options);
    this.hold.fake = this.fake;
    return this.fake;
  }

  get rd(): FakeRd {
    if (!this.fake) throw new Error('подставной RD не запущен');
    return this.fake;
  }

  // ─── HTTP ─────────────────────────────────────────────────────────────────
  readonly runsUrl = (docId: string) => `/api/v1/admin/rd/source-documents/${docId}/runs`;
  readonly draftUrl = (docId: string) => `/api/v1/admin/rd/source-documents/${docId}/draft`;
  readonly runUrl = (runId: string) => `/api/v1/admin/rd/runs/${runId}`;

  runs(docId: string) {
    return this.app.inject({ method: 'GET', url: this.runsUrl(docId) });
  }
  draft(docId: string) {
    return this.app.inject({ method: 'POST', url: this.draftUrl(docId) });
  }
  getRun(runId: string) {
    return this.app.inject({ method: 'GET', url: this.runUrl(runId) });
  }
  result(runId: string) {
    return this.app.inject({ method: 'GET', url: `${this.runUrl(runId)}/result` });
  }
  send(runId: string) {
    return this.app.inject({ method: 'POST', url: `${this.runUrl(runId)}/send` });
  }
  cancel(runId: string) {
    return this.app.inject({ method: 'POST', url: `${this.runUrl(runId)}/cancel` });
  }

  /** Собрать черновик и вернуть его DTO; не 201 — тест падает с телом ответа. */
  async mustDraft(docId: string): Promise<RdRunDetail> {
    const res = await this.draft(docId);
    if (res.statusCode !== 201) {
      throw new Error(`draft: ${res.statusCode} ${res.body}`);
    }
    return res.json();
  }

  async mustSend(runId: string): Promise<RdRunDetail> {
    const res = await this.send(runId);
    if (res.statusCode !== 200) throw new Error(`send: ${res.statusCode} ${res.body}`);
    return res.json();
  }

  // ─── БД ───────────────────────────────────────────────────────────────────
  async row(runId: string): Promise<RunRowDb | null> {
    const [r] = await this.sql<
      RunRowDb[]
    >`SELECT * FROM rd_extraction_requests WHERE id = ${runId}`;
    return r ?? null;
  }

  async rowsOf(docId: string): Promise<RunRowDb[]> {
    return this.sql<RunRowDb[]>`
      SELECT * FROM rd_extraction_requests WHERE source_document_id = ${docId} ORDER BY created_at`;
  }

  async fileRows(runId: string): Promise<Array<{ file_index: number; len: number }>> {
    return this.sql<Array<{ file_index: number; len: number }>>`
      SELECT file_index, length(bytes) AS len FROM rd_extraction_files
      WHERE request_id = ${runId} ORDER BY file_index`;
  }

  /** Заявки файлов прогона по `file_index` (без тела результата). */
  async ocrRows(runId: string): Promise<OcrRowDb[]> {
    return this.sql<OcrRowDb[]>`
      SELECT id, run_id, file_index, external_request_id, request_body, phase, send_lease_until,
             next_send_at, rd_request_id, rd_state, last_status, next_poll_at, last_x_request_id,
             result_raw, result_etag, result_fetch_attempts, error_code, error_message,
             submitted_at, finished_at, cancel_requested_at
      FROM rd_ocr_requests WHERE run_id = ${runId} ORDER BY file_index`;
  }

  /** Заявка одного файла; нет — тест падает. */
  async ocr(runId: string, fileIndex: number): Promise<OcrRowDb> {
    const r = (await this.ocrRows(runId)).find((x) => x.file_index === fileIndex);
    if (!r) throw new Error(`нет заявки файла ${fileIndex} прогона ${runId}`);
    return r;
  }

  /** Срок следующего опроса — сейчас у всех отправленных файлов: имитация «прошло poll_after_sec». */
  async makePollDue(runId: string): Promise<void> {
    await this.sql`UPDATE rd_ocr_requests SET next_poll_at = now() - interval '1 second'
      WHERE run_id = ${runId} AND phase = 'submitted'`;
  }

  /** Пауза досылки вышла у всех неотправленных файлов: имитация «прошёл Retry-After». */
  async makeSendDue(runId: string): Promise<void> {
    await this.sql`UPDATE rd_ocr_requests SET next_send_at = now() - interval '1 second'
      WHERE run_id = ${runId} AND phase = 'pending' AND next_send_at IS NOT NULL`;
  }

  /** Номер заявки RD у файла прогона (в подставном RD). */
  async rdIdOf(runId: string, fileIndex: number): Promise<string> {
    const id = (await this.ocr(runId, fileIndex)).rd_request_id;
    if (!id) throw new Error(`у файла ${fileIndex} нет rd_request_id`);
    return id;
  }

  /** Шагнуть подставным RD по заявке файла (`FakeRd.advance`); возвращает состояние. */
  async advanceFile(runId: string, fileIndex: number, steps = 1): Promise<string> {
    return this.rd.advance(await this.rdIdOf(runId, fileIndex), steps);
  }

  /** Довести заявки всех отправленных файлов до терминала у RD (опрос ещё нужно сделать). */
  async finishAtRd(runId: string): Promise<void> {
    for (const r of await this.ocrRows(runId)) {
      if (r.rd_request_id) this.rd.advanceUntilTerminal(r.rd_request_id);
    }
  }

  /**
   * Опросить прогон `times` раз: каждый раз срок опроса «вышел» (у всех файлов), затем
   * `GET /runs/:id` — опрос и досылка. Возвращает последний ответ.
   */
  async pollRun(runId: string, times = 1) {
    let res!: Awaited<ReturnType<RdHarness['getRun']>>;
    for (let i = 0; i < times; i += 1) {
      await this.makePollDue(runId);
      await this.makeSendDue(runId);
      res = await this.getRun(runId);
    }
    return res;
  }

  // ─── Заготовка документов ─────────────────────────────────────────────────
  async seedDoc(kind = 'upd', parseMode: string | null = null): Promise<string> {
    const [d] = await this.sql<{ id: string }[]>`
      INSERT INTO source_documents
        (kind, direction, status, origin, site_id, parse_mode, doc_number, doc_date, total_sum)
      VALUES (${kind}, 'inbound', 'parsed', 'manual_pdf', ${this.siteId}, ${parseMode},
              'RD-1', '2026-06-01', '100.00')
      RETURNING id`;
    return d!.id;
  }

  async seedAtt(
    docId: string,
    o: { filename: string; bytes?: Buffer; key?: string; createdAt?: string; size?: number | null },
  ): Promise<{ id: string; key: string }> {
    const key = o.key ?? `rdrun/${randomUUID()}/${o.filename}`;
    if (o.bytes) this.hold.objects.set(key, o.bytes);
    const size = o.size === undefined ? (o.bytes?.length ?? null) : o.size;
    const [a] = await this.sql<{ id: string }[]>`
      INSERT INTO source_document_attachments
        (source_document_id, s3_key, filename, mime_type, size_bytes, role, created_at)
      VALUES (${docId}, ${key}, ${o.filename}, null, ${size}, 'original',
              ${o.createdAt ?? new Date().toISOString()}::timestamptz)
      RETURNING id`;
    return { id: a!.id, key };
  }

  /** Одиночный УПД из одного файла (по умолчанию — JPEG). */
  async seedSingle(
    o: { filename?: string; bytes?: Buffer } = {},
  ): Promise<{ docId: string; key: string; bytes: Buffer; attId: string }> {
    const bytes = o.bytes ?? fx.jpegBytes();
    const docId = await this.seedDoc('upd');
    const att = await this.seedAtt(docId, { filename: o.filename ?? 'скан.jpg', bytes });
    return { docId, key: att.key, bytes, attId: att.id };
  }

  /** Накладная из нескольких фото (без сегмента): порядок — по времени загрузки. */
  async seedPhotos(count: number): Promise<{ docId: string; bytes: Buffer[]; keys: string[] }> {
    const docId = await this.seedDoc('transport_waybill');
    const bytes: Buffer[] = [];
    const keys: string[] = [];
    for (let i = 0; i < count; i += 1) {
      // Разные байты у каждого листа: перепутанный file_index сразу виден по sha256.
      const b = Buffer.concat([fx.jpegBytes(), Buffer.from(`лист-${i}`)]);
      bytes.push(b);
      const att = await this.seedAtt(docId, {
        filename: `лист${i + 1}.jpg`,
        bytes: b,
        createdAt: `2026-11-01T10:0${i}:00Z`,
      });
      keys.push(att.key);
    }
    return { docId, bytes, keys };
  }

  /** Сегмент пакета: часть листов многостраничного PDF → вырезка `cut`. */
  async seedCutSegment(
    pages: number[],
    total = 4,
  ): Promise<{ docId: string; pdf: Buffer; key: string }> {
    const pdf = fx.pdfWithMarkers(total);
    const key = `rdrun/${randomUUID()}/scan.pdf`;
    const [b] = await this.sql<{ id: string }[]>`
      INSERT INTO source_bundles
        (bundle_hash, kind, direction, site_id, status, origin, active_upload_generation)
      VALUES (${randomUUID().replace(/-/g, '')}, 'mixed', 'inbound', ${this.siteId},
              'parsed', 'manual_pdf', 1)
      RETURNING id`;
    const [item] = await this.sql<{ id: string }[]>`
      INSERT INTO bundle_import_items
        (bundle_id, source_filename, input_s3_key, mime_type, size_bytes,
         upload_generation, input_order, processing_mode, status)
      VALUES (${b!.id}, 'scan.pdf', ${key}, 'application/octet-stream', 1000,
              1, 0, 'auto', 'accepted')
      RETURNING id`;
    const docId = await this.seedDoc('upd');
    await this.seedAtt(docId, { filename: 'scan.pdf', bytes: pdf, key });
    const refs: Ref[] = pages.map((p) => ({
      registryItemId: item!.id,
      inputOrder: 0,
      pageInFile: p,
    }));
    await this.sql`
      INSERT INTO bundle_segments (bundle_id, generation, segment_index, source_document_id, page_refs)
      VALUES (${b!.id}, 1, 0, ${docId}, ${JSON.stringify(refs)}::jsonb)`;
    return { docId, pdf, key };
  }
}
