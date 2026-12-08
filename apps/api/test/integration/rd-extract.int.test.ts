/**
 * Окно RD, Э3б: `POST /api/v1/admin/rd/runs/:id/extract` — извлечение полей документа вызовом
 * OpenRouter по тексту OCR из RD. Настоящий PostgreSQL + Fastify (`app.inject`); подменены
 * S3 (`getObject`), ключ OpenRouter (`loadRdOpenRouterCreds`) и сам OpenRouter (глобальный
 * `fetch`). Листы рисуются настоящим `renderRdPages` (Jimp, poppler), промты — из таблицы
 * `prompts`.
 *
 * Строки `rd_extraction_requests` / `rd_ocr_requests` вставляются напрямую: отправка и опрос
 * RD — работа Э2б, здесь важен только готовый результат OCR (`rdweb.document_ocr.result.v1`).
 *
 * Живых вызовов моделей нет: глобальный `fetch` по умолчанию БРОСАЕТ (любой неожиданный выход в
 * сеть — падение теста, см. `afterEach`), подставной OpenRouter включается явно
 * (`fakeOpenRouter`) и отвечает только по адресу `https://openrouter.test/…`.
 *
 * Запуск: нужен `TEST_DATABASE_URL` (миграции до 0168 накатаны); без него набор пропускается.
 */
import { vi } from 'vitest';
import type * as OrExtractModule from '../../src/domain/rd/or-extract.js';
import type * as RunsUtilModule from '../../src/domain/rd/runs-util.js';

const hold = vi.hoisted(() => {
  // Модульный db (resolvePrompt, настройки) создаётся на импорте.
  if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  return {
    objects: new Map<string, Buffer>(),
    /** Ключи S3, чтение которых падает «HTTP 503» (сбой хранилища). */
    s3Fail: new Set<string>(),
    creds: null as { apiKey: string; baseUrl: string } | null,
    /** Текст исключения, которое бросает чтение ключа (сбой расшифровки или БД); null — не бросает. */
    credsError: null as string | null,
    /** Сообщение `TypeError`, которым падает сборка блока OCR (неожиданный сбой после захвата); null — не падает. */
    blockThrows: null as string | null,
    /** Вызовы `reportUnexpected` (Sentry) — сам Sentry в тесте не нужен. */
    reported: [] as Array<{
      scope: string;
      info: { error_name: string; sqlstate: string | null; stack_frames: string[] };
    }>,
  };
});

vi.mock('../../src/domain/storage/s3.signer.js', () => ({
  getObject: async (key: string) => {
    if (hold.s3Fail.has(key)) throw new Error(`S3 GET ${key} failed: HTTP 503 SlowDown`);
    const b = hold.objects.get(key);
    if (!b) throw new Error(`S3 GET ${key} failed: HTTP 404`);
    return b;
  },
}));
vi.mock('../../src/domain/rd/or-extract.js', async (importOriginal) => {
  const actual = await importOriginal<typeof OrExtractModule>();
  return {
    ...actual,
    buildRdOcrBlock: (...args: Parameters<typeof actual.buildRdOcrBlock>) => {
      if (hold.blockThrows !== null) throw new TypeError(hold.blockThrows);
      return actual.buildRdOcrBlock(...args);
    },
  };
});
vi.mock('../../src/domain/rd/runs-util.js', async (importOriginal) => {
  const actual = await importOriginal<typeof RunsUtilModule>();
  return {
    ...actual,
    reportUnexpected: (scope: string, info: (typeof hold.reported)[number]['info']) => {
      hold.reported.push({ scope, info });
    },
  };
});
vi.mock('../../src/domain/rd/or-creds.js', () => ({
  loadRdOpenRouterCreds: async () => {
    if (hold.credsError !== null) throw new Error(hold.credsError);
    return hold.creds;
  },
}));

import { createHash, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/postgres-js';
import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { Jimp } from 'jimp';
import postgres from 'postgres';
import { RdExtractResponseSchema, type RdOrExtraction } from '@matcheck/contracts';
import * as schema from '../../src/db/schema.js';
import type { Db } from '../../src/db/client.js';
import { RD_OCR_NO_TEXT } from '../../src/domain/rd/or-extract.js';
import { rdOrSlot } from '../../src/domain/rd/or-limiter.js';
import { rdOrTuning, type RdOrAttemptPages } from '../../src/domain/rd/or-run.js';
import type { AuthUser } from '../../src/plugins/auth.js';
import { rdExtractRoutes } from '../../src/routes/admin/rd-extract.js';
import { makeTextPdfPages } from '../helpers/make-pdf.js';
import * as fx from '../fixtures/rd/files.js';

const URL_ = process.env.TEST_DATABASE_URL;
const suite = URL_ ? describe : describe.skip;

const KEY = 'sk-or-v1-EXTRACTKEY-0123456789';
const CREDS = { apiKey: KEY, baseUrl: 'https://openrouter.test/api/v1' };
const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

const ANSWER = { docNumber: '1241', docDate: '2026-06-01', items: [], confidence: 0.9 };
const ANSWER_JSON = JSON.stringify(ANSWER);
const OCR_SECRET = 'СЕКРЕТНЫЙ-ТЕКСТ-OCR-77';

const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();

/** Подставной OpenRouter: отвечает только по адресу из ключей теста, любой другой адрес — ошибка. */
function fakeOpenRouter(
  handler: (init: RequestInit, callNo: number) => Response | Promise<Response>,
) {
  let callNo = 0;
  fetchMock.mockImplementation(async (url, init) => {
    if (!String(url).startsWith(`${CREDS.baseUrl}/`)) {
      throw new Error(`fetch вне подставного OpenRouter: ${String(url).slice(0, 60)}`);
    }
    callNo += 1;
    return handler(init, callNo);
  });
}
/** Модель всегда отвечает одним и тем же содержимым. */
const fakeAnswer = (content: string = ANSWER_JSON, finishReason = 'stop') =>
  fakeOpenRouter(() => envelope(content, finishReason));

function envelope(content: string | null, finishReason = 'stop'): Response {
  return new Response(
    JSON.stringify({
      choices: [{ finish_reason: finishReason, message: { content } }],
      usage: {
        prompt_tokens: 1500,
        completion_tokens: 300,
        cost: 0.00123,
        completion_tokens_details: { reasoning_tokens: 40 },
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

const gate = () => {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
};

/** Ответ RD `rdweb.document_ocr.result.v1`: листы с `page_index` с нуля. */
type OcrPageSpec = {
  status?: string;
  markdown?: string | null;
  blank?: boolean;
  reason?: string | null;
};
function ocrResult(pages: OcrPageSpec[]): string {
  return JSON.stringify({
    schema_version: 'rdweb.document_ocr.result.v1',
    request_id: 'rd-req',
    state: 'completed',
    page_count: pages.length,
    pages: pages.map((p, i) => {
      const status = p.status ?? 'recognized';
      return {
        page_index: i,
        status,
        markdown: status === 'recognized' ? (p.markdown ?? `текст листа ${i + 1}`) : null,
        text: status === 'recognized' ? (p.markdown ?? `текст листа ${i + 1}`) : null,
        blank: p.blank ?? false,
        reason: p.reason ?? null,
      };
    }),
    markdown: 'склейка',
    text: 'склейка',
    recognition: { job_id: 'j', model_id: 'chandra', prompt_profile_id: 'p' },
    generated_at: '2026-12-07T10:00:00Z',
  });
}

async function pngBytes(width = 400, height = 300, color = 0x3366ffff): Promise<Buffer> {
  return (await new Jimp({ width, height, color }).getBuffer('image/png')) as Buffer;
}
async function jpegBytes(): Promise<Buffer> {
  return (await new Jimp({ width: 320, height: 240, color: 0xcc8833ff }).getBuffer(
    'image/jpeg',
  )) as Buffer;
}

type SeedFile = {
  bytes: Buffer;
  mime: string;
  name?: string;
  /** Листов в файле по составу (по умолчанию 1). */
  pageCount?: number;
  /** true — вырезка: байты в `rd_extraction_files`, а не в S3. */
  derived?: boolean;
  /** Результат OCR файла (`result_raw`); `null` — строки заявки нет вовсе. */
  ocr: string | null;
  ocrState?: string;
  ocrPhase?: string;
};

suite('POST /admin/rd/runs/:id/extract (реальный PostgreSQL, OpenRouter подменён)', () => {
  let sql: ReturnType<typeof postgres>;
  let app: FastifyInstance;
  let user: AuthUser;
  const logLines: string[] = [];
  const tag = randomUUID().slice(0, 8);
  const adminId = randomUUID();
  const managerId = randomUUID();
  const docIds: string[] = [];
  const tuningSaved = { ...rdOrTuning };

  const as = (id: string, role: AuthUser['role']): AuthUser =>
    ({ id, role, siteId: null, contractorCustomerId: null, sessionId: 'sess' }) as AuthUser;

  beforeAll(async () => {
    sql = postgres(URL_!, { max: 10, onnotice: () => {} });
    const db = drizzle(sql, { schema, casing: 'snake_case' }) as unknown as Db;
    app = Fastify({
      logger: {
        level: 'debug',
        stream: {
          write(line: string) {
            logLines.push(line);
          },
        },
      },
    });
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.decorate('db', db as never);
    app.decorate('authenticate', async (req: { user?: AuthUser }) => {
      req.user = user;
    });
    app.decorate(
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
    await app.register(rdExtractRoutes);
    await app.ready();
    await sql`INSERT INTO users (id, email, password_hash, role, full_name) VALUES
      (${adminId}, ${`rdx-a-${tag}@t.local`}, 'x', 'admin', 'Админ извлечения'),
      (${managerId}, ${`rdx-m-${tag}@t.local`}, 'x', 'manager', 'Менеджер извлечения')`;
  });

  async function cleanup(): Promise<void> {
    if (docIds.length) {
      // Журнал LLM привязан к документу SET NULL-ом — убираем явно, иначе строки осиротеют.
      await sql`DELETE FROM llm_calls WHERE source_document_id IN ${sql(docIds)}`;
      // Документ уносит каскадом прогоны, заявки OCR, попытки и байты вырезок.
      await sql`DELETE FROM source_documents WHERE id IN ${sql(docIds)}`;
    }
    docIds.length = 0;
  }

  beforeEach(async () => {
    await cleanup();
    hold.objects.clear();
    hold.s3Fail.clear();
    hold.creds = CREDS;
    hold.credsError = null;
    hold.blockThrows = null;
    hold.reported.length = 0;
    Object.assign(rdOrTuning, tuningSaved);
    user = as(adminId, 'admin');
    logLines.length = 0;
    fetchMock.mockReset();
    // По умолчанию любой выход в сеть — ошибка; подставной OpenRouter включает сам тест.
    fetchMock.mockImplementation(async (url) => {
      throw new Error(`неожиданный fetch в тесте: ${String(url).slice(0, 60)}`);
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    // Ядро глотает исключения сети в код `openrouter_http`: страхуемся по самим вызовам.
    const outside = fetchMock.mock.calls.filter(
      ([u]) => !String(u).startsWith(`${CREDS.baseUrl}/`),
    );
    vi.unstubAllGlobals();
    expect(outside, 'вызовы fetch вне подставного OpenRouter').toEqual([]);
  });

  afterAll(async () => {
    await cleanup();
    await sql`DELETE FROM users WHERE id IN (${adminId}, ${managerId})`;
    await app?.close();
    await sql?.end({ timeout: 5 });
  });

  // ─── Заготовки ──────────────────────────────────────────────────────────────

  async function seedDoc(kind = 'upd', parseMode: string | null = null): Promise<string> {
    const [d] = await sql<{ id: string }[]>`
      INSERT INTO source_documents
        (kind, direction, status, origin, parse_mode, original_filename, doc_number, doc_date, total_sum)
      VALUES (${kind}, 'inbound', 'parsed', 'manual_pdf', ${parseMode}, ${`rdx-${tag}.pdf`},
              'RD-1', '2026-06-01', '100.00')
      RETURNING id`;
    docIds.push(d!.id);
    return d!.id;
  }

  /** Прогон документа с составом файлов и готовым OCR; возвращает id прогона. */
  async function seedRun(docId: string, files: SeedFile[]): Promise<string> {
    const runId = randomUUID();
    const stored = files.map((f, i) => {
      const key = f.derived ? null : `rdx/${runId}/${i}`;
      if (key) hold.objects.set(key, f.bytes);
      return {
        file_index: i,
        name: f.name ?? `файл-${i}`,
        mime: f.mime,
        size: f.bytes.length,
        sha256: sha256(f.bytes),
        pages: [1],
        page_count: f.pageCount ?? 1,
        attachment_id: randomUUID(),
        s3_key: key,
        derived: f.derived === true,
      };
    });
    await sql`INSERT INTO rd_extraction_requests
      (id, source_document_id, phase, external_request_id, request_body, files)
      VALUES (${runId}, ${docId}, 'finished', ${`matcheck:sd:${docId}:${runId}`}, '{}',
              ${JSON.stringify(stored)}::jsonb)`;
    for (let i = 0; i < files.length; i += 1) {
      const f = files[i]!;
      if (f.derived) {
        await sql`INSERT INTO rd_extraction_files (request_id, file_index, bytes)
          VALUES (${runId}, ${i}, ${f.bytes})`;
      }
      if (f.ocr !== null) {
        await sql`INSERT INTO rd_ocr_requests
          (run_id, file_index, external_request_id, request_body, phase, rd_state, result_raw)
          VALUES (${runId}, ${i}, ${`matcheck:sd:${docId}:${runId}:f${i}`}, '{}',
                  ${f.ocrPhase ?? 'finished'}, ${f.ocrState ?? 'completed'}, ${f.ocr})`;
      }
    }
    return runId;
  }

  /** Один файл-фото (PNG) с готовым OCR — основной сценарий. */
  async function seedSimpleRun(
    docKind = 'upd',
    ocr = ocrResult([{ markdown: OCR_SECRET }]),
  ): Promise<{ docId: string; runId: string }> {
    const docId = await seedDoc(docKind);
    const runId = await seedRun(docId, [{ bytes: await pngBytes(), mime: 'image/png', ocr }]);
    return { docId, runId };
  }

  const extract = (runId: string) =>
    app.inject({ method: 'POST', url: `/api/v1/admin/rd/runs/${runId}/extract` });

  async function okExtraction(runId: string): Promise<RdOrExtraction> {
    const res = await extract(runId);
    expect(res.statusCode, res.body).toBe(200);
    return RdExtractResponseSchema.parse(res.json()).extraction;
  }

  type AttemptRow = {
    id: string;
    attempt_no: number;
    phase: string;
    lease_until: string | null;
    error_code: string | null;
    error_message: string | null;
    result_json: unknown;
    pages: RdOrAttemptPages | null;
    llm_call_id: string | null;
    cost_usd: string | null;
    created_by: string | null;
  };
  const attempts = (runId: string) =>
    sql<AttemptRow[]>`SELECT * FROM rd_or_extractions WHERE run_id = ${runId} ORDER BY attempt_no`;

  type CallRow = {
    id: string;
    doc_kind: string;
    model: string | null;
    provider_id: string | null;
    prompt_id: string | null;
    source_document_id: string | null;
    request_messages: unknown;
    response_raw: string | null;
    error_code: string | null;
    latency_ms: number;
    prompt_tokens: number | null;
  };
  const callsOf = (docId: string) =>
    sql<
      CallRow[]
    >`SELECT * FROM llm_calls WHERE source_document_id = ${docId} ORDER BY created_at, id`;

  /** Тело n-го запроса к OpenRouter: текст промта и число картинок. */
  function sentBody(n = 0): { model: string; text: string; images: string[] } {
    const init = fetchMock.mock.calls[n]![1];
    const body = JSON.parse(init.body as string) as {
      model: string;
      messages: Array<{
        content: Array<{ type: string; text?: string; image_url?: { url: string } }>;
      }>;
    };
    const parts = body.messages[0]!.content;
    return {
      model: body.model,
      text: parts
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('\n'),
      images: parts.filter((p) => p.type === 'image_url').map((p) => p.image_url!.url),
    };
  }

  /**
   * Лист блока OCR с маркерами метки ЭТОГО вызова: метка случайна, поэтому берётся из самого
   * промта (первый маркер начала) и проверяется на форму — 8 hex-символов.
   */
  function ocrPage(promptText: string, n: number, body: string): string {
    const tag = /<<<OCR_PAGE 1 #([0-9a-f]{8})\n/.exec(promptText)?.[1];
    if (!tag) throw new Error('в промте нет маркера начала листа 1 с меткой');
    return `<<<OCR_PAGE ${n} #${tag}\n${body}\nOCR_PAGE ${n} #${tag}>>>`;
  }

  /** Ворота: ответ-ошибка, строки попытки нет, модель не вызывалась. */
  async function expectGate(runId: string, status: number, error: string) {
    const res = await extract(runId);
    expect(res.statusCode, res.body).toBe(status);
    expect(res.json().error).toBe(error);
    expect(typeof res.json().message).toBe('string');
    expect(await attempts(runId)).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
    return res;
  }

  // ─── Успех ──────────────────────────────────────────────────────────────────

  describe('успех', () => {
    it('попытка закрыта с результатом, стоимостью и llm_call_id; llm_calls без картинок и без текста OCR', async () => {
      fakeAnswer();
      const { docId, runId } = await seedSimpleRun();
      const ex = await okExtraction(runId);

      expect(ex).toMatchObject({
        attemptNo: 1,
        phase: 'finished',
        leaseUntil: null,
        leaseLive: false,
        promptDocKind: 'upd',
        errorCode: null,
        errorMessage: null,
        finishReason: 'stop',
        promptTokens: 1500,
        completionTokens: 300,
        reasoningTokens: 40,
        costUsd: 0.00123,
        createdBy: adminId,
      });
      expect(ex.result).toMatchObject({ docNumber: '1241' });
      expect(ex.llmCallId).toBeTruthy();
      expect(ex.promptId).toBeTruthy();
      expect(ex.latencyMs).toBeGreaterThanOrEqual(0);
      expect(ex.finishedAt).toBeTruthy();

      // Модели ушёл один лист и блок OCR с маркерами.
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const sent = sentBody();
      expect(ex.model).toBe(sent.model);
      expect(sent.images).toHaveLength(1);
      expect(sent.text).toContain(ocrPage(sent.text, 1, OCR_SECRET));

      // Попытка в БД.
      const [row] = await attempts(runId);
      expect(row).toMatchObject({ attempt_no: 1, phase: 'finished', lease_until: null });
      expect(row!.pages).toMatchObject({
        v: 1,
        bodyBytes: expect.any(Number),
        pages: [{ no: 1, fileIndex: 0, pageInFile: 1, ocr: 'recognized', ocrReason: null }],
        ocrMismatch: [],
        attempts: [{ attemptNo: 1, llmCallId: ex.llmCallId, costUsd: 0.00123 }],
      });

      // Журнал: ровно одна строка, без base64 / картинок / текста OCR.
      const calls = await callsOf(docId);
      expect(calls).toHaveLength(1);
      const call = calls[0]!;
      expect(call.id).toBe(ex.llmCallId);
      expect(call).toMatchObject({
        doc_kind: 'rd_or_upd',
        provider_id: null,
        model: sent.model,
        response_raw: ANSWER_JSON,
        error_code: null,
        prompt_tokens: 1500,
      });
      expect(call.prompt_id).toBe(ex.promptId);
      const messages = JSON.stringify(call.request_messages);
      expect(messages).toContain('[rd-or attempt=1');
      expect(messages).not.toMatch(/base64|data:image|image_url/i);
      expect(messages).not.toContain(OCR_SECRET);
      expect(messages).not.toContain('<<<OCR_PAGE');
      expect(messages.length).toBeLessThan(6_000);

      // Документ не тронут, позиций нет; ни ключа, ни текста OCR, ни ответа модели в логах сервера.
      const [doc] =
        await sql`SELECT doc_number, status, total_sum FROM source_documents WHERE id = ${docId}`;
      expect(doc).toMatchObject({ doc_number: 'RD-1', status: 'parsed', total_sum: '100.00' });
      const logs = logLines.join('\n');
      expect(logs).not.toContain(KEY);
      expect(logs).not.toContain(OCR_SECRET);
      expect(logs).not.toContain('1241');
    });

    it('«Извлечь заново»: attempt_no = 2, первая попытка и её журнал сохранены', async () => {
      fakeAnswer();
      const { docId, runId } = await seedSimpleRun();
      const first = await okExtraction(runId);
      fakeAnswer(JSON.stringify({ ...ANSWER, docNumber: '9999' }));
      const second = await okExtraction(runId);

      expect(first.attemptNo).toBe(1);
      expect(second.attemptNo).toBe(2);
      expect(second.id).not.toBe(first.id);
      const rows = await attempts(runId);
      expect(rows.map((r) => [r.attempt_no, r.phase])).toEqual([
        [1, 'finished'],
        [2, 'finished'],
      ]);
      expect(rows[0]!.result_json).toMatchObject({ docNumber: '1241' });
      expect(rows[1]!.result_json).toMatchObject({ docNumber: '9999' });
      expect((await callsOf(docId)).map((c) => c.id).sort()).toEqual(
        [first.llmCallId, second.llmCallId].sort(),
      );
    });

    it('М-15: промт m15 и doc_kind rd_or_m15 в журнале', async () => {
      fakeAnswer();
      const docId = await seedDoc('transport_waybill', 'm15_vision');
      const runId = await seedRun(docId, [
        { bytes: await pngBytes(), mime: 'image/png', ocr: ocrResult([{}]) },
      ]);
      const ex = await okExtraction(runId);
      expect(ex.promptDocKind).toBe('m15');
      const [call] = await callsOf(docId);
      expect(call!.doc_kind).toBe('rd_or_m15');
      const [prompt] = await sql<
        { doc_kind: string }[]
      >`SELECT doc_kind FROM prompts WHERE id = ${ex.promptId!}`;
      expect(prompt!.doc_kind).toBe('m15');
    });
  });

  // ─── Несколько файлов ───────────────────────────────────────────────────────

  describe('несколько файлов', () => {
    it('фото + фото + вырезка PDF: сквозные номера листов, blank и missing помечены', async () => {
      fakeAnswer();
      const docId = await seedDoc('upd');
      const pdf = makeTextPdfPages([['ЛИСТ-3'], ['ЛИСТ-4']]);
      const runId = await seedRun(docId, [
        {
          bytes: await pngBytes(),
          mime: 'image/png',
          ocr: ocrResult([{ markdown: 'ТЕКСТ-ФОТО-1' }]),
        },
        {
          bytes: await jpegBytes(),
          mime: 'image/jpeg',
          ocr: ocrResult([{ markdown: '', blank: true }]),
        },
        {
          bytes: pdf,
          mime: 'application/pdf',
          derived: true,
          pageCount: 2,
          ocr: ocrResult([
            { markdown: 'ТЕКСТ-PDF-1' },
            { status: 'failed', reason: 'page_render_failed' },
          ]),
        },
      ]);
      const ex = await okExtraction(runId);
      expect(ex.errorCode).toBeNull();

      const sent = sentBody();
      expect(sent.images).toHaveLength(4);
      // Лист 1 — фото 1; лист 2 — фото 2 (пустой); листы 3 и 4 — страницы PDF (4 — без текста).
      expect(sent.text).toContain(ocrPage(sent.text, 1, 'ТЕКСТ-ФОТО-1'));
      expect(sent.text).toContain(ocrPage(sent.text, 2, RD_OCR_NO_TEXT));
      expect(sent.text).toContain(ocrPage(sent.text, 3, 'ТЕКСТ-PDF-1'));
      expect(sent.text).toContain(ocrPage(sent.text, 4, RD_OCR_NO_TEXT));
      expect(sent.text.indexOf('<<<OCR_PAGE 1')).toBeLessThan(sent.text.indexOf('<<<OCR_PAGE 2'));
      expect(sent.text.indexOf('<<<OCR_PAGE 3')).toBeLessThan(sent.text.indexOf('<<<OCR_PAGE 4'));

      const [row] = await attempts(runId);
      const pages = row!.pages!;
      expect(pages.pages.map((p) => [p.no, p.fileIndex, p.pageInFile, p.ocr, p.ocrReason])).toEqual(
        [
          [1, 0, 1, 'recognized', null],
          [2, 1, 1, 'blank', null],
          [3, 2, 1, 'recognized', null],
          [4, 2, 2, 'missing', 'page_render_failed'],
        ],
      );
      expect(
        pages.files.map((f) => [f.fileIndex, f.composedPages, f.renderedPages, f.ocrPages]),
      ).toEqual([
        [0, 1, 1, 1],
        [1, 1, 1, 1],
        [2, 2, 2, 2],
      ]);
      expect(pages.ocrMismatch).toEqual([]);
      // Картинки в журнале не хранятся ни в каком виде.
      expect(JSON.stringify(pages)).not.toMatch(/base64|data:image/);
    });

    it('в результате OCR листов меньше, чем отрисовано: лишний лист — missing, расхождение записано', async () => {
      fakeAnswer();
      const docId = await seedDoc('upd');
      const runId = await seedRun(docId, [
        {
          bytes: makeTextPdfPages([['A'], ['B']]),
          mime: 'application/pdf',
          pageCount: 2,
          ocr: ocrResult([{ markdown: 'ТОЛЬКО-ПЕРВЫЙ' }]),
        },
      ]);
      const ex = await okExtraction(runId);
      expect(ex.errorCode).toBeNull();
      const sent = sentBody();
      expect(sent.text).toContain(ocrPage(sent.text, 1, 'ТОЛЬКО-ПЕРВЫЙ'));
      expect(sent.text).toContain(ocrPage(sent.text, 2, RD_OCR_NO_TEXT));
      const [row] = await attempts(runId);
      expect(row!.pages!.pages[1]).toMatchObject({
        no: 2,
        ocr: 'missing',
        ocrReason: 'not_in_result',
      });
      expect(row!.pages!.ocrMismatch).toEqual([{ fileIndex: 0, rendered: 2, ocr: 1 }]);
    });
  });

  // ─── Двойной запуск и аренда ────────────────────────────────────────────────

  describe('двойной запуск и аренда', () => {
    it('три одновременных запроса: один 200, остальные 409 extraction_in_progress, ни одного 500', async () => {
      const { runId } = await seedSimpleRun();
      const g = gate();
      fakeOpenRouter(async () => {
        await g.promise;
        return envelope(ANSWER_JSON);
      });
      const pending = [extract(runId), extract(runId), extract(runId)];
      // Проигравшие отвечают сразу, победитель ждёт модель.
      const settled: number[] = [];
      pending.forEach((p) => void p.then((r) => settled.push(r.statusCode)));
      try {
        await vi.waitFor(() => expect(settled).toHaveLength(2), { timeout: 20_000, interval: 25 });
        expect(settled).toEqual([409, 409]);
      } finally {
        // Шлюз открывается и при провале проверки: иначе слот ограничителя остался бы занятым.
        g.open();
      }
      const all = await Promise.all(pending);
      expect(all.map((r) => r.statusCode).sort()).toEqual([200, 409, 409]);
      for (const r of all.filter((x) => x.statusCode === 409)) {
        expect(r.json().error).toBe('extraction_in_progress');
      }
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(await attempts(runId)).toHaveLength(1);
    });

    it('живая аренда: 409 extraction_in_progress, новой строки нет', async () => {
      const { runId } = await seedSimpleRun();
      await sql`INSERT INTO rd_or_extractions (run_id, attempt_no, phase, lease_until, model)
        VALUES (${runId}, 1, 'running', now() + interval '5 minutes', 'm')`;
      const res = await extract(runId);
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe('extraction_in_progress');
      expect(fetchMock).not.toHaveBeenCalled();
      expect((await attempts(runId)).map((r) => [r.attempt_no, r.phase])).toEqual([[1, 'running']]);
    });

    it('истёкшая аренда: старая закрыта lease_expired, создана новая попытка', async () => {
      fakeAnswer();
      const { runId } = await seedSimpleRun();
      await sql`INSERT INTO rd_or_extractions (run_id, attempt_no, phase, lease_until, model)
        VALUES (${runId}, 1, 'running', now() - interval '1 minute', 'm')`;
      const ex = await okExtraction(runId);
      expect(ex.attemptNo).toBe(2);
      expect(ex.errorCode).toBeNull();
      const rows = await attempts(runId);
      expect(rows.map((r) => [r.attempt_no, r.phase, r.error_code, r.lease_until])).toEqual([
        [1, 'finished', 'lease_expired', null],
        [2, 'finished', null, null],
      ]);
      expect(rows[0]!.error_message).toBeTruthy();
    });

    it('попытку закрыли по истёкшей аренде, пока шёл вызов: ответ — её актуальное состояние, результат не затирает', async () => {
      const { runId } = await seedSimpleRun();
      fakeOpenRouter(async () => {
        // «Другой запрос» закрыл нашу попытку, пока модель думала.
        await sql`UPDATE rd_or_extractions SET phase = 'finished', error_code = 'lease_expired',
          finished_at = now(), lease_until = NULL WHERE run_id = ${runId}`;
        return envelope(ANSWER_JSON);
      });
      const ex = await okExtraction(runId);
      expect(ex).toMatchObject({
        attemptNo: 1,
        phase: 'finished',
        errorCode: 'lease_expired',
        result: null,
      });
      const [row] = await attempts(runId);
      expect(row!.result_json).toBeNull();
      expect(row!.error_code).toBe('lease_expired');
    });

    it('аренда истекла, пока попытка стояла в очереди за слотом: модель не вызывается, ответ — состояние попытки', async () => {
      const { runId } = await seedSimpleRun();
      const g = gate();
      const holder = rdOrSlot(() => g.promise); // слот занят «чужим» извлечением
      const pending = extract(runId);
      try {
        await vi.waitFor(async () => expect(await attempts(runId)).toHaveLength(1), {
          timeout: 20_000,
          interval: 25,
        });
        await sql`UPDATE rd_or_extractions SET phase = 'finished', error_code = 'lease_expired',
          finished_at = now(), lease_until = NULL WHERE run_id = ${runId}`;
      } finally {
        g.open();
      }
      await holder;
      const res = await pending;
      expect(res.statusCode, res.body).toBe(200);
      expect(RdExtractResponseSchema.parse(res.json()).extraction).toMatchObject({
        errorCode: 'lease_expired',
        phase: 'finished',
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  // ─── Ответ модели хранится как есть (схема УПД — ворота) ────────────────────

  describe('ответ модели хранится как есть: схема УПД — ворота, а не преобразование', () => {
    const MODEL_ANSWER = {
      docNumber: '1241',
      docDate: '2026-06-01',
      pricing: 'yes',
      itemsCount: '12 наименований',
      extraNote: 'ключ не из схемы',
      confidence: 0.9,
      items: [
        { name_raw: 'Труба', unit: null, row_no: 2, qty: 3 },
        { nameRaw: 'Кабель', unit: '', rowNo: '1а' },
      ],
    };

    it('result_json и ответ маршрута — ответ модели без правок (unit null, лишний ключ, snake-ключи); llm_calls.response_parsed — после схемы (unit «шт»), response_raw — как пришёл', async () => {
      const raw = '```json\n[' + JSON.stringify(MODEL_ANSWER) + ']\n```';
      fakeAnswer(raw);
      const { runId } = await seedSimpleRun();
      const ex = await okExtraction(runId);

      expect(ex.errorCode).toBeNull();
      expect(ex.result).toEqual(MODEL_ANSWER);
      const [row] = await attempts(runId);
      expect(row!.result_json).toEqual(MODEL_ANSWER);

      const [call] = await sql<
        {
          response_raw: string;
          response_parsed: { items: Array<{ unit: string }> } & Record<string, unknown>;
        }[]
      >`SELECT response_raw, response_parsed FROM llm_calls WHERE id = ${ex.llmCallId!}`;
      expect(call!.response_raw).toBe(raw);
      // Как в бою: после схемы — единица подставлена, лишнего ключа нет.
      expect(call!.response_parsed.items.map((i) => i.unit)).toEqual(['шт', 'шт']);
      expect(call!.response_parsed).not.toHaveProperty('extraNote');
    });

    it('нулевой символ в ответе модели: попытка закрыта успешно (не 500), результат без NUL, журнал записан', async () => {
      const answer = { ...ANSWER, docNumber: '12\u000041', items: [{ nameRaw: 'Тру\u0000ба' }] };
      fakeAnswer(JSON.stringify(answer));
      const { runId } = await seedSimpleRun();
      const ex = await okExtraction(runId);

      expect(ex).toMatchObject({ phase: 'finished', errorCode: null });
      // Нулевой символ — единственная правка значения: вырезан, остальное как вернула модель.
      expect(ex.result).toMatchObject({ docNumber: '1241', items: [{ nameRaw: 'Труба' }] });
      expect(ex.llmCallId).toBeTruthy(); // вставка в llm_calls не упала молча
      const [row] = await attempts(runId);
      expect(row).toMatchObject({ phase: 'finished', error_code: null });
    });
  });

  // ─── Неожиданные сбои после захвата ─────────────────────────────────────────

  describe('неожиданный сбой после захвата попытки', () => {
    it('попытка закрыта internal_error; в журнал — безопасный описатель, в Sentry — reportUnexpected; текст ошибки нигде не светится', async () => {
      fakeAnswer();
      const { runId } = await seedSimpleRun();
      hold.blockThrows = 'СЕКРЕТНЫЙ-СБОЙ-OCR';
      const ex = await okExtraction(runId);

      expect(ex).toMatchObject({ phase: 'finished', errorCode: 'internal_error', result: null });
      expect(fetchMock).not.toHaveBeenCalled();
      const line = logLines
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .find((l) => l.msg === 'rd: сбой извлечения после захвата попытки');
      expect(line).toMatchObject({ error_name: 'TypeError', sqlstate: null });
      expect((line!.stack_frames as string[]).length).toBeGreaterThan(0);
      expect(hold.reported).toHaveLength(1);
      expect(hold.reported[0]).toMatchObject({
        scope: 'extract',
        info: { error_name: 'TypeError' },
      });
      expect(logLines.join('\n')).not.toContain('СЕКРЕТНЫЙ-СБОЙ-OCR');
      expect(JSON.stringify(ex)).not.toContain('СЕКРЕТНЫЙ-СБОЙ-OCR');
    });

    /** Временный триггер: закрытие попытки (`phase = 'finished'` при условии `when`) падает. */
    async function failClosingWhen(when: string): Promise<void> {
      await sql.unsafe(`CREATE OR REPLACE FUNCTION rdx_fail_close() RETURNS trigger
        LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'rdx test: закрытие запрещено'; END $$`);
      await sql.unsafe(`CREATE TRIGGER rdx_fail_close_trg BEFORE UPDATE ON rd_or_extractions
        FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION rdx_fail_close()`);
    }
    async function dropFailClosing(): Promise<void> {
      await sql.unsafe('DROP TRIGGER IF EXISTS rdx_fail_close_trg ON rd_or_extractions');
      await sql.unsafe('DROP FUNCTION IF EXISTS rdx_fail_close()');
    }

    it('сбой самого закрытия попытки: повторное закрытие internal_error проходит, в Sentry одно событие', async () => {
      fakeAnswer();
      const { runId } = await seedSimpleRun();
      // Закрытие с результатом падает, а закрытие без результата (internal_error) — нет.
      await failClosingWhen(`NEW.phase = 'finished' AND NEW.result_json IS NOT NULL`);
      try {
        const ex = await okExtraction(runId);
        expect(ex).toMatchObject({ phase: 'finished', errorCode: 'internal_error', result: null });
        expect(hold.reported).toHaveLength(1);
        expect(hold.reported[0]).toMatchObject({ scope: 'extract' });
      } finally {
        await dropFailClosing();
      }
    });

    it('сбой и в ходе попытки, и обоих закрытий: ответ 500, но в Sentry ровно одно событие на попытку (не три)', async () => {
      fakeAnswer();
      const { runId } = await seedSimpleRun();
      hold.blockThrows = 'СБОЙ-ХОДА';
      await failClosingWhen(`NEW.phase = 'finished'`);
      try {
        const res = await extract(runId);
        expect(res.statusCode, res.body).toBe(500);
        expect(res.json().error).toBe('rd_internal_error');
        expect(hold.reported).toHaveLength(1);
        expect(hold.reported[0]).toMatchObject({ scope: 'extract' });
      } finally {
        await dropFailClosing();
      }
    });

    it('прогон (документ) удалён посреди извлечения: 404 run_not_found, а не 500 и не событие в Sentry', async () => {
      const { docId, runId } = await seedSimpleRun();
      fakeOpenRouter(async () => {
        await sql`DELETE FROM source_documents WHERE id = ${docId}`;
        return envelope(ANSWER_JSON);
      });
      const res = await extract(runId);
      expect(res.statusCode, res.body).toBe(404);
      expect(res.json().error).toBe('run_not_found');
      expect(hold.reported).toEqual([]);
    });
  });

  // ─── Авто-запуск окна: «ровно один раз на прогон» держит сервер ─────────────

  describe('тело { auto: true } — авто-запуск окна', () => {
    const post = (runId: string, payload?: unknown) =>
      app.inject({
        method: 'POST',
        url: `/api/v1/admin/rd/runs/${runId}/extract`,
        ...(payload !== undefined ? { payload: payload as object } : {}),
      });

    it('попыток ещё нет — обычная попытка', async () => {
      fakeAnswer();
      const { runId } = await seedSimpleRun();
      const res = await post(runId, { auto: true });
      expect(res.statusCode, res.body).toBe(200);
      expect(await attempts(runId)).toHaveLength(1);
    });

    it('у прогона уже есть закрытая попытка — 409 extraction_already_attempted: ни новой строки, ни вызова модели', async () => {
      fakeAnswer();
      const { runId } = await seedSimpleRun();
      await okExtraction(runId);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const res = await post(runId, { auto: true });
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().error).toBe('extraction_already_attempted');
      expect(typeof res.json().message).toBe('string');
      expect(await attempts(runId)).toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('у прогона идёт попытка — для авто-запуска это тоже «уже запускалось»: 409 extraction_already_attempted', async () => {
      const { runId } = await seedSimpleRun();
      await sql`INSERT INTO rd_or_extractions (run_id, attempt_no, phase, lease_until, model)
        VALUES (${runId}, 1, 'running', now() + interval '5 minutes', 'm')`;
      const res = await post(runId, { auto: true });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe('extraction_already_attempted');
      expect(await attempts(runId)).toHaveLength(1);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('без тела и с auto: false — новая попытка, как «Извлечь заново»', async () => {
      fakeAnswer();
      const { runId } = await seedSimpleRun();
      await okExtraction(runId); // без тела
      const again = await post(runId, { auto: false });
      expect(again.statusCode, again.body).toBe(200);
      expect(RdExtractResponseSchema.parse(again.json()).extraction.attemptNo).toBe(2);
      const empty = await post(runId, {});
      expect(empty.statusCode, empty.body).toBe(200);
      expect(await attempts(runId)).toHaveLength(3);
    });

    it('тело не по схеме (auto не boolean, лишний ключ) — 400, попыток нет', async () => {
      const { runId } = await seedSimpleRun();
      expect((await post(runId, { auto: 'yes' })).statusCode).toBe(400);
      expect((await post(runId, { auto: true, force: true })).statusCode).toBe(400);
      expect(await attempts(runId)).toHaveLength(0);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  // ─── Аренда попытки: сердцебиение и потеря аренды ───────────────────────────

  // Тесты с реальным ожиданием (до 3,2 с) и очередью — на нагруженной машине 5 с мало.
  describe('аренда попытки: сердцебиение, потеря аренды', { timeout: 60_000 }, () => {
    const msOf = (v: unknown): number => new Date(v as string).getTime();

    it('модель думает дольше аренды: сердцебиение продлевает её, параллельный запрос — 409 extraction_in_progress (а не новая попытка), оплаченный результат не теряется', async () => {
      // Аренда 2 с, удар раз в 250 мс; вызов модели держим 3,2 с — без продления аренда истекла бы.
      rdOrTuning.leaseSec = 2;
      rdOrTuning.heartbeatMs = 250;
      const { runId } = await seedSimpleRun();
      const g = gate();
      fakeOpenRouter(async () => {
        await g.promise;
        return envelope(ANSWER_JSON);
      });
      const first = extract(runId);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1), {
        timeout: 20_000,
        interval: 25,
      });
      const lease0 = msOf((await attempts(runId))[0]!.lease_until);

      await new Promise((resolve) => setTimeout(resolve, 3_200));

      const [mid] = await attempts(runId);
      expect(mid).toMatchObject({ phase: 'running' });
      expect(msOf(mid!.lease_until)).toBeGreaterThan(lease0); // аренда продлена
      const second = await extract(runId);
      expect(second.statusCode, second.body).toBe(409);
      expect(second.json().error).toBe('extraction_in_progress');

      g.open();
      const res = await first;
      expect(res.statusCode, res.body).toBe(200);
      const ex = RdExtractResponseSchema.parse(res.json()).extraction;
      expect(ex).toMatchObject({
        attemptNo: 1,
        phase: 'finished',
        errorCode: null,
        leaseLive: false,
      });
      expect(ex.result).toMatchObject({ docNumber: '1241' });
      expect(await attempts(runId)).toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(1); // платили один раз
    });

    it('аренду закрыла другая попытка посреди вызова: сердцебиение замечает, вызов к модели прерывается сигналом, ответ — состояние закрытой попытки', async () => {
      rdOrTuning.heartbeatMs = 200;
      const { runId } = await seedSimpleRun();
      let sawAbort = false;
      fakeOpenRouter(
        (init) =>
          new Promise<Response>((_resolve, reject) => {
            const sig = init.signal!;
            const onAbort = () => {
              sawAbort = true;
              const err = new Error('The operation was aborted');
              err.name = 'AbortError';
              reject(err);
            };
            if (sig.aborted) onAbort();
            else sig.addEventListener('abort', onAbort, { once: true });
          }),
      );
      const pending = extract(runId);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1), {
        timeout: 20_000,
        interval: 25,
      });
      // «Другой запрос» закрыл нашу попытку по истёкшей аренде.
      await sql`UPDATE rd_or_extractions SET phase = 'finished', error_code = 'lease_expired',
        finished_at = now(), lease_until = NULL WHERE run_id = ${runId}`;

      const outcome = await Promise.race([
        pending,
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 15_000)),
      ]);
      expect(outcome, 'вызов к модели не прерван потерей аренды').not.toBe('timeout');
      const res = outcome as Awaited<typeof pending>;
      expect(res.statusCode, res.body).toBe(200);
      expect(sawAbort).toBe(true);
      expect(RdExtractResponseSchema.parse(res.json()).extraction).toMatchObject({
        errorCode: 'lease_expired',
        phase: 'finished',
        result: null,
      });
      const [row] = await attempts(runId);
      expect(row).toMatchObject({ phase: 'finished', error_code: 'lease_expired' });
      expect(row!.result_json).toBeNull();
    });

    it('аренда потеряна, пока попытка стоит в очереди за слотом: ожидание прерывается сразу, место в очереди освобождается, модель не вызывается', async () => {
      rdOrTuning.heartbeatMs = 200;
      const { runId } = await seedSimpleRun();
      const g = gate();
      const holder = rdOrSlot(() => g.promise); // слот занят «чужим» извлечением
      try {
        const pending = extract(runId);
        await vi.waitFor(async () => expect(await attempts(runId)).toHaveLength(1), {
          timeout: 20_000,
          interval: 25,
        });
        expect(rdOrSlot.stats().queued).toBe(1);
        await sql`UPDATE rd_or_extractions SET phase = 'finished', error_code = 'lease_expired',
          finished_at = now(), lease_until = NULL WHERE run_id = ${runId}`;

        // Слот ещё занят: ответ приходит потому, что сердцебиение прервало ожидание.
        const outcome = await Promise.race([
          pending,
          new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 15_000)),
        ]);
        expect(outcome, 'ожидание слота не прервано потерей аренды').not.toBe('timeout');
        const res = outcome as Awaited<typeof pending>;
        expect(res.statusCode, res.body).toBe(200);
        expect(RdExtractResponseSchema.parse(res.json()).extraction.errorCode).toBe(
          'lease_expired',
        );
        expect(rdOrSlot.stats().queued).toBe(0);
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        g.open();
        await holder;
      }
    });
  });

  // ─── Ворота без попытки ─────────────────────────────────────────────────────

  describe('ворота (без строки попытки и без вызова модели)', () => {
    it('прогона нет → 404 run_not_found', async () => {
      const res = await extract(randomUUID());
      expect(res.statusCode).toBe(404);
      expect(res.json().error).toBe('run_not_found');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('не-uuid в пути → 400', async () => {
      const res = await app.inject({ method: 'POST', url: '/api/v1/admin/rd/runs/nope/extract' });
      expect(res.statusCode).toBe(400);
    });

    it('ocr_not_ready: у файла нет заявки OCR', async () => {
      const docId = await seedDoc('upd');
      const runId = await seedRun(docId, [
        { bytes: await pngBytes(), mime: 'image/png', ocr: ocrResult([{}]) },
        { bytes: await pngBytes(), mime: 'image/png', ocr: null },
      ]);
      const res = await expectGate(runId, 409, 'ocr_not_ready');
      expect(res.json().details.notReady).toEqual([{ fileIndex: 1, reason: 'no_request' }]);
    });

    it('ocr_not_ready: заявка не завершена', async () => {
      const docId = await seedDoc('upd');
      const runId = await seedRun(docId, [
        {
          bytes: await pngBytes(),
          mime: 'image/png',
          ocr: ocrResult([{}]),
          ocrPhase: 'submitted',
          ocrState: 'running',
        },
      ]);
      const res = await expectGate(runId, 409, 'ocr_not_ready');
      expect(res.json().details.notReady).toEqual([{ fileIndex: 0, reason: 'not_finished' }]);
    });

    it('ocr_not_ready: failed с частичным результатом — для извлечения «без результата»', async () => {
      const docId = await seedDoc('upd');
      const runId = await seedRun(docId, [
        { bytes: await pngBytes(), mime: 'image/png', ocr: ocrResult([{}]), ocrState: 'failed' },
      ]);
      const res = await expectGate(runId, 409, 'ocr_not_ready');
      expect(res.json().details.notReady).toEqual([{ fileIndex: 0, reason: 'not_completed' }]);
    });

    it('ocr_not_ready: результат не разбирается — отказ до захвата, текст результата в ответ не попадает', async () => {
      const docId = await seedDoc('upd');
      const runId = await seedRun(docId, [
        { bytes: await pngBytes(), mime: 'image/png', ocr: `{"секрет-ocr":"${OCR_SECRET}"` },
      ]);
      const res = await expectGate(runId, 409, 'ocr_not_ready');
      expect(res.json().details.notReady).toEqual([{ fileIndex: 0, reason: 'parse_failed' }]);
      expect(res.body).not.toContain(OCR_SECRET);
    });

    it('ocr_not_ready: другая версия схемы результата', async () => {
      const docId = await seedDoc('upd');
      const runId = await seedRun(docId, [
        {
          bytes: await pngBytes(),
          mime: 'image/png',
          ocr: JSON.stringify({ schema_version: 'rdweb.document_ocr.result.v9', pages: [] }),
        },
      ]);
      const res = await expectGate(runId, 409, 'ocr_not_ready');
      expect(res.json().details.notReady[0].reason).toBe('parse_failed');
    });

    it('no_prompt_for_kind: заявка (request) — промта нет → 422', async () => {
      const { runId } = await seedSimpleRun('request');
      const res = await expectGate(runId, 422, 'no_prompt_for_kind');
      expect(res.json().details.verdict).toMatchObject({
        available: false,
        reason: 'no_prompt_for_kind',
        docKind: 'request',
        promptDocKind: null,
      });
    });

    it('too_many_pages: 6 листов по составу → 422, файлы не читаются и не рендерятся', async () => {
      const docId = await seedDoc('upd');
      const runId = await seedRun(docId, [
        { bytes: await pngBytes(), mime: 'image/png', pageCount: 3, ocr: ocrResult([{}]) },
        { bytes: await pngBytes(), mime: 'image/png', pageCount: 3, ocr: ocrResult([{}]) },
      ]);
      hold.s3Fail.add(`rdx/${runId}/0`); // чтение упало бы — но до него дело не доходит
      const res = await expectGate(runId, 422, 'too_many_pages');
      expect(res.json().details.verdict).toMatchObject({
        pageCount: 6,
        maxPages: 5,
        reason: 'too_many_pages',
      });
    });

    it('ровно 5 листов — проходит ворота', async () => {
      fakeAnswer();
      const docId = await seedDoc('upd');
      const runId = await seedRun(docId, [
        {
          bytes: makeTextPdfPages(Array.from({ length: 5 }, (_, i) => [`P${i + 1}`])),
          mime: 'application/pdf',
          pageCount: 5,
          ocr: ocrResult(Array.from({ length: 5 }, () => ({}))),
        },
      ]);
      const ex = await okExtraction(runId);
      expect(ex.errorCode).toBeNull();
      expect(sentBody().images).toHaveLength(5);
    });

    it('creds_missing: ключа OpenRouter нет → 503', async () => {
      const { runId } = await seedSimpleRun();
      hold.creds = null;
      await expectGate(runId, 503, 'creds_missing');
    });

    it('creds_missing: ключ не читается или не расшифровывается → 503, текст исходной ошибки не отдаётся', async () => {
      const { runId } = await seedSimpleRun();
      hold.credsError = 'decrypt failed: iv=SECRET-ENVELOPE';
      const res = await expectGate(runId, 503, 'creds_missing');
      expect(res.body).not.toContain('SECRET-ENVELOPE');
    });

    it('limiter_busy: слот и очередь заняты → 503, Retry-After, строки попытки нет', async () => {
      const { runId } = await seedSimpleRun();
      const g = gate();
      const busy = [
        rdOrSlot(() => g.promise),
        rdOrSlot(() => g.promise),
        rdOrSlot(() => g.promise),
      ];
      try {
        const res = await extract(runId);
        expect(res.statusCode, res.body).toBe(503);
        expect(res.json().error).toBe('limiter_busy');
        expect(res.headers['retry-after']).toBeTruthy();
        expect(await attempts(runId)).toHaveLength(0);
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        g.open();
        await Promise.all(busy);
      }
      // Слот свободен — тот же запрос проходит.
      fakeAnswer();
      expect((await okExtraction(runId)).errorCode).toBeNull();
    });

    // manager окно RD открыто (решение владельца 03.12); прочим ролям — нет.
    it('не admin и не manager → 403, попыток нет', async () => {
      const { runId } = await seedSimpleRun();
      user = as(managerId, 'inspector_kpp');
      const res = await extract(runId);
      expect(res.statusCode).toBe(403);
      expect(await attempts(runId)).toHaveLength(0);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  // ─── Попытка закрыта с кодом ────────────────────────────────────────────────

  describe('ошибка извлечения — итог попытки (200 + errorCode)', () => {
    /** Закрытая попытка с кодом: строка есть, фаза finished, результата нет. */
    async function expectClosedWith(runId: string, ex: RdOrExtraction, code: string) {
      expect(ex).toMatchObject({
        phase: 'finished',
        errorCode: code,
        result: null,
        leaseUntil: null,
      });
      expect(ex.errorMessage).toBeTruthy();
      const rows = await attempts(runId);
      expect(rows.at(-1)).toMatchObject({ phase: 'finished', error_code: code, lease_until: null });
    }

    it('source_changed: sha256 файла не совпал — вызова модели нет', async () => {
      const { runId } = await seedSimpleRun();
      hold.objects.set(`rdx/${runId}/0`, await pngBytes(401, 300));
      const ex = await okExtraction(runId);
      await expectClosedWith(runId, ex, 'source_changed');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(ex.errorMessage).not.toContain('rdx/'); // ключ S3 в текст не попадает
    });

    it('source_changed: объекта нет в хранилище (404)', async () => {
      const { runId } = await seedSimpleRun();
      hold.objects.delete(`rdx/${runId}/0`);
      const ex = await okExtraction(runId);
      await expectClosedWith(runId, ex, 'source_changed');
      expect(ex.errorMessage).not.toContain('rdx/');
    });

    it('source_changed: байтов вырезки нет в БД', async () => {
      const docId = await seedDoc('upd');
      const runId = await seedRun(docId, [
        {
          bytes: makeTextPdfPages([['A']]),
          mime: 'application/pdf',
          derived: true,
          ocr: ocrResult([{}]),
        },
      ]);
      await sql`DELETE FROM rd_extraction_files WHERE request_id = ${runId}`;
      const ex = await okExtraction(runId);
      await expectClosedWith(runId, ex, 'source_changed');
    });

    it('storage_failed: хранилище не отдало файл (503), ключ в тексте не светится', async () => {
      const { runId } = await seedSimpleRun();
      hold.s3Fail.add(`rdx/${runId}/0`);
      const ex = await okExtraction(runId);
      await expectClosedWith(runId, ex, 'storage_failed');
      expect(ex.errorMessage).not.toContain('rdx/');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('render_failed: файл не декодируется как картинка', async () => {
      const docId = await seedDoc('upd');
      const bytes = fx.jpegBytes(); // сигнатура есть, изображения нет
      const runId = await seedRun(docId, [{ bytes, mime: 'image/jpeg', ocr: ocrResult([{}]) }]);
      const ex = await okExtraction(runId);
      await expectClosedWith(runId, ex, 'render_failed');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(await callsOf(docId)).toHaveLength(0);
    });

    it('output_truncated: finish_reason=length — без повтора, журнал с кодом', async () => {
      const { docId, runId } = await seedSimpleRun();
      fakeAnswer('{"docNumber":"12', 'length');
      const ex = await okExtraction(runId);
      await expectClosedWith(runId, ex, 'output_truncated');
      expect(ex.finishReason).toBe('length');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const calls = await callsOf(docId);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        error_code: 'output_truncated',
        response_raw: '{"docNumber":"12',
      });
      expect(ex.llmCallId).toBe(calls[0]!.id);
    });

    it('invalid_json дважды: две попытки модели, две строки llm_calls, токены и стоимость суммируются', async () => {
      const { docId, runId } = await seedSimpleRun();
      fakeAnswer('это не JSON');
      const ex = await okExtraction(runId);
      await expectClosedWith(runId, ex, 'invalid_json');
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const calls = await callsOf(docId);
      expect(calls).toHaveLength(2);
      expect(calls.every((c) => c.error_code === 'invalid_json')).toBe(true);
      // Последняя попытка модели — llm_call_id; сумма по обеим — токены и стоимость.
      expect(ex.llmCallId).toBe(calls[1]!.id);
      expect(ex.promptTokens).toBe(3000);
      expect(ex.costUsd).toBeCloseTo(0.00246, 8);
      const [row] = await attempts(runId);
      expect(row!.pages!.attempts.map((a) => [a.attemptNo, a.errorCode])).toEqual([
        [1, 'invalid_json'],
        [2, 'invalid_json'],
      ]);
    });

    it('invalid_json, затем успех: итог — результат второй попытки', async () => {
      const { docId, runId } = await seedSimpleRun();
      fakeOpenRouter((_init, n) => envelope(n === 1 ? 'не JSON' : ANSWER_JSON));
      const ex = await okExtraction(runId);
      expect(ex).toMatchObject({ errorCode: null, phase: 'finished' });
      expect(ex.result).toMatchObject({ docNumber: '1241' });
      expect(await callsOf(docId)).toHaveLength(2);
    });

    it('openrouter_http: 400 — без повтора; тело ответа провайдера в текст не идёт', async () => {
      const { runId } = await seedSimpleRun();
      fakeOpenRouter(
        () => new Response(JSON.stringify({ error: { message: 'bad request' } }), { status: 400 }),
      );
      const ex = await okExtraction(runId);
      await expectClosedWith(runId, ex, 'openrouter_http');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(ex.errorMessage).not.toContain(KEY);
    });
  });

  // ─── Модель ─────────────────────────────────────────────────────────────────

  it('модель берётся из настройки/умолчания и записывается в попытку и журнал одинаково', async () => {
    fakeAnswer();
    const { docId, runId } = await seedSimpleRun();
    const ex = await okExtraction(runId);
    const [call] = await callsOf(docId);
    expect(ex.model).toBeTruthy();
    expect(call!.model).toBe(ex.model);
    expect(sentBody().model).toBe(ex.model);
  });
});
