/**
 * Сортировка строк в два захода (бета, план `temp/material-groups/plan-two-pass.md`, ред. 3;
 * основа — `plan.md`, ред. 7, этап Э3) на настоящем PostgreSQL со справочником из миграции 0167
 * (31 категория, 80 включённых подкатегорий): `POST /api/v1/sorting/run` и флаг `classify=1`
 * на `GET /api/v1/source-documents/:id` и `GET /api/v1/admin/rd/runs/:id/result`.
 *
 * Живых вызовов нет (решение владельца 07.12.2026): ключ подменён (`credentials.js`), глобальный
 * `fetch` — подставной OpenRouter по адресу `https://openrouter.test/…`; любой другой адрес
 * бросает, и набор это проверяет.
 *
 * Держим: права (только admin, решение владельца В4 08.12.2026; manager и остальные — 403;
 * `classify=1` у manager блока не даёт, окно RD manager открыто); выключено — 409, флаг не действует; строки документа по номеру строки, `sdi:<id>`; позиции последней попытки RD,
 * `rd:<попытка>:<номер>`; без флага ответ байт в байт тот же, что у роли без права с флагом, и
 * без единого вызова; нет ключа — 200 с блоком `error` и без вызовов; журнал — учёт вызова без
 * наименований.
 *
 * Запуск: TEST_DATABASE_URL (см. шапку auth-login.int.test.ts).
 */
import { vi, afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// Модульный db (настройки) создаётся на импорте — до beforeAll.
vi.hoisted(() => {
  if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
});

const creds = vi.hoisted(() => ({ ok: true }));
const KEY = 'sk-or-test-SORTING-SECRET-42';

vi.mock('../../src/instrument.js', () => ({}));
vi.mock('../../src/domain/storage/s3.signer.js', () => ({
  getObject: vi.fn(),
  deleteObject: vi.fn(),
  presign: vi.fn().mockResolvedValue('https://s3.example/signed'),
}));
vi.mock('../../src/domain/sorting/credentials.js', () => ({
  loadOpenRouterEndpoint: vi.fn(async () => {
    if (!creds.ok) throw new Error('Нет ключа OpenRouter');
    return { apiBaseUrl: 'https://openrouter.test/api/v1', apiKey: 'sk-or-test-SORTING-SECRET-42' };
  }),
}));

import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { drizzle } from 'drizzle-orm/postgres-js';
import Fastify, { type FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import postgres from 'postgres';
import { CLASSIFICATION_NONE_KEY, type Classification } from '@matcheck/contracts';
import * as schema from '../../src/db/schema.js';
import type { AuthUser } from '../../src/plugins/auth.js';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

const SORTING_KEYS = [
  'sorting.enabled',
  'sorting.decision_model',
  'sorting.category_floor',
  'sorting.category_threshold',
  'sorting.subcategory_floor',
  'sorting.subcategory_threshold',
  'sorting.concurrency',
];

/** Категория из 0167 с подкатегориями — для «Бетона»; прочие строки — первая категория (АРМАТУРА, без подкатегорий). */
const BETON = 'beton_rastvor_puskovaya_smes';
const DECISIONS_URL = 'https://openrouter.test/api/alpha/decisions';

type Call = { url: string; body: Record<string, unknown>; auth: string | null };

suite(
  'сортировка строк: маршрут и флаг classify (реальный PostgreSQL)',
  { timeout: 60_000 },
  () => {
    let sql: ReturnType<typeof postgres>;
    let app: FastifyInstance;
    let currentUser: AuthUser;
    let logLines: string[] = [];
    let calls: Call[] = [];
    let saved: { key: string; value: unknown }[] = [];

    const siteId = randomUUID();
    const docId = randomUUID();
    const emptyDocId = randomUUID();
    const runId = randomUUID();
    const noResultRunId = randomUUID();
    const itemIds = [randomUUID(), randomUUID(), randomUUID()];
    /** Наименования — ни одно не должно попасть в журнал. */
    const NAMES = [
      'Бетон товарный В25 П4 F150 W6',
      'Арматура А500С d12',
      'Кирпич керамический М150',
    ];

    const as = (role: AuthUser['role'], over: Partial<AuthUser> = {}): AuthUser =>
      ({
        id: randomUUID(),
        role,
        siteId: null,
        contractorCustomerId: null,
        sessionId: 'sess',
        ...over,
      }) as AuthUser;

    const run = (payload: unknown, query = '') =>
      app.inject({ method: 'POST', url: `/api/v1/sorting/run${query}`, payload: payload as never });
    const putSetting = async (key: string, value: unknown) => {
      await sql`INSERT INTO settings (key, value) VALUES (${key}, ${JSON.stringify(value)}::jsonb)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    };
    /** Тело без времени проверки сумм (`validation.checkedAt` считается на каждый запрос). */
    const stable = (body: string) => body.replace(/"checkedAt":"[^"]*"/g, '"checkedAt":"…"');

    /**
     * Подставной OpenRouter Decisions, вероятность выбора 0,9. Заход 1: строка с «Бетон» —
     * категория `BETON` (есть подкатегории), прочие — первая категория вопроса (АРМАТУРА,
     * подкатегорий нет). Заход 2: первая подкатегория вопроса.
     */
    const fakeFetch = vi.fn(async (input: unknown, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      const headers = new Headers(init?.headers);
      calls.push({ url, body, auth: headers.get('authorization') });
      if (url === DECISIONS_URL) {
        const rows = (body.state as { rows: { n: number; name: string }[] }).rows;
        const questions = body.questions as Record<string, { criteria: Record<string, string> }>;
        const answers = Object.fromEntries(
          Object.entries(questions).map(([key, q]) => {
            const codes = Object.keys(q.criteria).filter((c) => c !== CLASSIFICATION_NONE_KEY);
            const name = rows.find((r) => `r${r.n}` === key)?.name ?? '';
            const choice = codes.includes(BETON) && /Бетон/.test(name) ? BETON : codes[0]!;
            const probabilities = Object.fromEntries(
              Object.keys(q.criteria).map((c) => [c, c === choice ? 0.9 : 0.001]),
            );
            return [key, { type: 'choice', choice, probabilities }];
          }),
        );
        return Response.json({
          id: `gen-dec-${calls.length}`,
          model: body.model,
          provider: 'Fake',
          answers,
          usage: { input_tokens: 100, output_tokens: 0, cost: 0.000002 },
        });
      }
      throw new Error(`fetch вне подставного OpenRouter: ${url.slice(0, 60)}`);
    });

    beforeAll(async () => {
      sql = postgres(TEST_DATABASE_URL!, { max: 4 });
      saved = await sql<{ key: string; value: unknown }[]>`
      SELECT key, value FROM settings WHERE key IN ${sql(SORTING_KEYS)}`;
      const [counted] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM sort_categories`;
      if (!counted || counted.n === 0)
        throw new Error('Справочник sort_categories пуст: нужна миграция 0167');

      await sql`INSERT INTO sites (id, code, name, is_active)
              VALUES (${siteId}, ${`SR${Date.now() % 100000}`}, 'Объект сортировки', true)`;
      for (const id of [docId, emptyDocId]) {
        await sql`INSERT INTO source_documents (id, kind, direction, status, origin, site_id)
                VALUES (${id}, 'transport_waybill', 'inbound', 'parsed', 'manual_pdf', ${siteId})`;
      }
      // Номера строк не по порядку вставки: сортировщик берёт порядок документа.
      const lines = [3, 1, 2];
      for (let i = 0; i < 3; i++) {
        await sql`INSERT INTO source_document_items (id, source_document_id, name_raw, qty, unit, line_no)
                VALUES (${itemIds[i]!}, ${docId}, ${NAMES[i]!}, 1, 'шт', ${lines[i]!})`;
      }
      for (const id of [runId, noResultRunId]) {
        await sql`INSERT INTO rd_extraction_requests
                  (id, source_document_id, phase, external_request_id, request_body, files)
                VALUES (${id}, ${docId}, 'finished', ${`ext-${id}`}, '{}', '[]'::jsonb)`;
      }
      // Результат OCR файла — иначе окно RD отвечает 404 «нет сохранённого результата».
      await sql`INSERT INTO rd_ocr_requests (run_id, file_index, external_request_id, request_body, result_raw)
              VALUES (${runId}, 0, ${`ext-${runId}-f0`}, '{}', '{"pages":[]}')`;
      const result = (name: string) => ({
        items: [{ nameRaw: name, unit: 'м3' }, 'не объект', { name_raw: 'Песок', unit: null }],
      });
      await sql`INSERT INTO rd_or_extractions (run_id, attempt_no, phase, result_json)
              VALUES (${runId}, 1, 'finished', ${sql.json(result('Старая попытка'))}),
                     (${runId}, 2, 'finished', ${sql.json(result('Бетон В30'))}),
                     (${runId}, 3, 'finished', NULL)`;

      vi.resetModules();
      const { sourceDocumentRoutes } = await import('../../src/routes/source-documents.js');
      const { sortingRoutes } = await import('../../src/routes/sorting.js');
      const { rdExtractionRoutes } = await import('../../src/routes/admin/rd-extraction.js');

      const stream = new Writable({
        write(chunk, _enc, cb) {
          logLines.push(String(chunk));
          cb();
        },
      });
      app = Fastify({ logger: { level: 'info', stream } });
      app.setValidatorCompiler(validatorCompiler);
      app.setSerializerCompiler(serializerCompiler);
      await app.register(multipart, { limits: { fileSize: 1024 * 1024, files: 1 } });
      app.decorate('db', drizzle(sql, { schema, casing: 'snake_case' }) as never);
      app.decorate('queues', { updParse: { add: vi.fn() }, s3Cleanup: { add: vi.fn() } } as never);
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
      await app.register(sourceDocumentRoutes);
      await app.register(sortingRoutes);
      await app.register(rdExtractionRoutes);
      await app.ready();
    });

    beforeEach(async () => {
      currentUser = as('admin');
      creds.ok = true;
      calls = [];
      logLines = [];
      fakeFetch.mockClear();
      vi.stubGlobal('fetch', fakeFetch);
      await sql`DELETE FROM settings WHERE key IN ${sql(SORTING_KEYS)}`;
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      // Ни одного выхода мимо подставного OpenRouter.
      expect(calls.filter((c) => !c.url.startsWith('https://openrouter.test/'))).toEqual([]);
    });

    afterAll(async () => {
      await app?.close();
      await sql`DELETE FROM settings WHERE key IN ${sql(SORTING_KEYS)}`;
      for (const r of saved) await putSetting(r.key, r.value);
      await sql`DELETE FROM rd_extraction_requests WHERE id IN (${runId}, ${noResultRunId})`;
      await sql`DELETE FROM source_documents WHERE site_id = ${siteId}`;
      await sql`DELETE FROM sites WHERE id = ${siteId}`;
      await sql.end({ timeout: 5 });
    });

    describe('POST /api/v1/sorting/run', () => {
      it('документ: строки по номеру строки, sdi:<id>, каждая ровно один раз; ключ — в заголовке', async () => {
        const res = await run({ target: { kind: 'source_document', id: docId } });
        expect(res.statusCode).toBe(200);
        const c = res.json().classification as Classification;
        expect(c.items.map((i) => i.rowKey)).toEqual([
          `sdi:${itemIds[1]}`,
          `sdi:${itemIds[2]}`,
          `sdi:${itemIds[0]}`,
        ]);
        expect(c.items.map((i) => i.text)).toEqual([NAMES[1], NAMES[2], NAMES[0]]);
        expect(c.status).toBe('ok');
        expect(c.summary).toMatchObject({ total: 3, classified: 3, errors: 0 });
        expect(c.classifier).toMatchObject({
          decisionModel: 'perplexity/pplx-decider-v1.2',
          categories: 31,
          subcategories: 80,
          thresholds: {
            category: { floor: 0.02, lowConfidence: 0.6 },
            subcategory: { floor: 0.02, lowConfidence: 0.6 },
          },
        });
        // Строка «Бетон…» (третья по номеру строки) — категория с подкатегориями, два захода.
        expect(c.items[2]).toMatchObject({
          status: 'classified',
          group: { code: BETON },
          subgroup: { code: expect.any(String) },
          category: { status: 'classified', confidence: 0.9 },
          subcategory: { status: 'classified', confidence: 0.9 },
          subcategorySkipped: null,
        });
        for (const item of c.items.slice(0, 2)) {
          expect(item).toMatchObject({
            status: 'classified',
            group: { code: 'armatura' },
            subgroup: null,
            subcategory: null,
            subcategorySkipped: 'no_subcategories',
          });
        }
        // Часть до 25 строк — два вызова Decisions (заход 1 и заход 2), эмбеддингов нет.
        expect(calls.map((x) => x.url)).toEqual([DECISIONS_URL, DECISIONS_URL]);
        expect(c.usage).toMatchObject({ calls: 2, callsByPass: { category: 1, subcategory: 1 } });
        const pass2 = calls[1]!.body as { state: { rows: { n: number }[] } };
        expect(pass2.state.rows.map((r) => r.n)).toEqual([3]);
        expect(calls.every((x) => x.auth === `Bearer ${KEY}`)).toBe(true);
        expect(res.body).not.toContain(KEY);
        expect(c.debug).toBeUndefined();
      });

      it('часть, где ни одной строке не нужен заход 2, — один вызов Decisions', async () => {
        const res = await run({
          rows: [
            { rowKey: 'a', name: 'Арматура А500С', unit: 'т' },
            { rowKey: 'b', name: 'Кирпич М150', unit: 'шт' },
          ],
        });
        expect(res.statusCode).toBe(200);
        expect(calls).toHaveLength(1);
        expect(res.json().classification.usage).toMatchObject({
          calls: 1,
          callsByPass: { category: 1, subcategory: 0 },
        });
      });

      it('rows: строки клиента в его порядке; пустое наименование — unclassified без вызова по нему', async () => {
        const res = await run({
          rows: [
            { rowKey: 'rd:2:0', name: 'Бетон В30', unit: 'м3' },
            { rowKey: 'rd:2:1', name: '  ', unit: null },
          ],
        });
        expect(res.statusCode).toBe(200);
        const c = res.json().classification as Classification;
        expect(c.items.map((i) => [i.rowKey, i.status])).toEqual([
          ['rd:2:0', 'classified'],
          ['rd:2:1', 'unclassified'],
        ]);
        expect(c.items[1]!.reason).toBe('empty_name');
      });

      it('rd_run: последняя попытка с результатом; не объект пропущен, номер позиции сохранён', async () => {
        const res = await run({ target: { kind: 'rd_run', id: runId } });
        expect(res.statusCode).toBe(200);
        const c = res.json().classification as Classification;
        expect(c.items.map((i) => [i.rowKey, i.text, i.unit])).toEqual([
          ['rd:2:0', 'Бетон В30', 'м3'],
          ['rd:2:2', 'Песок', null],
        ]);
      });

      it('rd_run: указанная попытка; попытка без результата и прогон без попыток — 422', async () => {
        const first = await run({ target: { kind: 'rd_run', id: runId, attemptNo: 1 } });
        expect(first.json().classification.items[0].text).toBe('Старая попытка');
        calls = [];
        const third = await run({ target: { kind: 'rd_run', id: runId, attemptNo: 3 } });
        expect(third.statusCode).toBe(422);
        expect(third.json().error).toBe('sorting_no_result');
        const none = await run({ target: { kind: 'rd_run', id: noResultRunId } });
        expect(none.statusCode).toBe(422);
        expect(calls).toHaveLength(0);
      });

      it('нет документа или прогона — 404; документ без позиций — 422 sorting_no_rows', async () => {
        expect(
          (await run({ target: { kind: 'source_document', id: randomUUID() } })).statusCode,
        ).toBe(404);
        expect((await run({ target: { kind: 'rd_run', id: randomUUID() } })).statusCode).toBe(404);
        const empty = await run({ target: { kind: 'source_document', id: emptyDocId } });
        expect(empty.statusCode).toBe(422);
        expect(empty.json().error).toBe('sorting_no_rows');
        expect(calls).toHaveLength(0);
      });

      it.each(['manager', 'inspector_kpp', 'monitor', 'observer', 'contractor'] as const)(
        '%s — 403, без вызовов (маршрут только для admin)',
        async (role) => {
          currentUser = as(role);
          const res = await run({ target: { kind: 'source_document', id: docId } });
          expect(res.statusCode).toBe(403);
          expect(calls).toHaveLength(0);
        },
      );

      it('debug=1: admin получает сырые вызовы без ключа; manager не получает ничего — 403 и с флагом', async () => {
        currentUser = as('admin');
        const admin = await run({ target: { kind: 'source_document', id: docId } }, '?debug=1');
        const c = admin.json().classification as Classification;
        expect(c.debug?.calls.map((x) => [x.purpose, x.chunk])).toEqual([
          ['category', 0],
          ['subcategory', 0],
        ]);
        expect(Object.keys(c.debug!)).toEqual(['calls']);
        expect(admin.body).not.toContain(KEY);

        calls = [];
        currentUser = as('manager');
        const manager = await run({ target: { kind: 'source_document', id: docId } }, '?debug=1');
        expect(manager.statusCode).toBe(403);
        expect(manager.json()).not.toHaveProperty('classification');
        expect(calls).toHaveLength(0);
      });

      it('выключено в настройках — 409 sorting_disabled, без вызовов', async () => {
        await putSetting('sorting.enabled', false);
        const res = await run({ target: { kind: 'source_document', id: docId } });
        expect(res.statusCode).toBe(409);
        expect(res.json()).toMatchObject({ error: 'sorting_disabled' });
        expect(calls).toHaveLength(0);
      });

      it('настройки применяются: модель решений, пороги категории и подкатегории — раздельно', async () => {
        await putSetting('sorting.decision_model', 'typesafe/jev-1.14');
        await putSetting('sorting.category_threshold', 0.95);
        await putSetting('sorting.subcategory_floor', 0.95);
        await putSetting('sorting.subcategory_threshold', 0.97);
        const res = await run({ target: { kind: 'source_document', id: docId } });
        const c = res.json().classification as Classification;
        expect(c.classifier).toMatchObject({
          decisionModel: 'typesafe/jev-1.14',
          thresholds: {
            category: { floor: 0.02, lowConfidence: 0.95 },
            subcategory: { floor: 0.95, lowConfidence: 0.97 },
          },
        });
        // 0,9 < 0,95: категория назначена с «низкой уверенностью»; подкатегория ниже отсечки.
        expect(c.items.every((i) => i.status === 'low_confidence' && i.group !== null)).toBe(true);
        expect(c.items[2]).toMatchObject({
          subgroup: null,
          subcategory: { reason: 'below_floor', candidate: { confidence: 0.9 } },
        });
        expect(calls.every((x) => x.body.model === 'typesafe/jev-1.14')).toBe(true);
        const criteria = Object.values(
          calls[0]!.body.questions as Record<string, { criteria: Record<string, string> }>,
        )[0]!.criteria;
        expect(Object.keys(criteria)).toHaveLength(31 + 1);
      });

      it('испорченный порог при отсечке выше значения по умолчанию — пара нормализована, сортировка работает', async () => {
        await putSetting('sorting.category_floor', 0.99);
        await putSetting('sorting.category_threshold', 'испорчено');
        const res = await run({ target: { kind: 'source_document', id: docId } });
        expect(res.statusCode).toBe(200);
        const c = res.json().classification as Classification;
        expect(c.classifier.thresholds.category).toEqual({ floor: 0.6, lowConfidence: 0.6 });
        expect(c.status).toBe('ok');
        expect(c.summary.classified).toBe(3);
      });

      it('нет ключа OpenRouter — 200, блок error/sorting_not_configured, ни одного вызова', async () => {
        creds.ok = false;
        const res = await run({ target: { kind: 'source_document', id: docId } });
        expect(res.statusCode).toBe(200);
        const c = res.json().classification as Classification;
        expect(c.status).toBe('error');
        expect(c.error?.code).toBe('sorting_not_configured');
        expect(c.summary).toMatchObject({ total: 3, errors: 3 });
        for (const item of c.items) {
          expect(item).toMatchObject({
            status: 'error',
            reason: 'call_failed',
            group: null,
            subgroup: null,
            category: null,
            subcategory: null,
            subcategorySkipped: null,
          });
        }
        expect(c.usage).toEqual({
          calls: 0,
          inputTokens: 0,
          costUsd: 0,
          callsByPass: { category: 0, subcategory: 0 },
        });
        expect(c.classifier).toMatchObject({ categories: 31, subcategories: 80 });
        expect(calls).toHaveLength(0);
      });

      it('сбой OpenRouter — 200, блок error с причиной, основной ответ цел', async () => {
        fakeFetch.mockImplementationOnce(async (input) => {
          calls.push({ url: String(input), body: {}, auth: null });
          return new Response('{"error":{"message":"Route POST:/api/alpha/decisions not found"}}', {
            status: 404,
          });
        });
        const res = await run({ target: { kind: 'source_document', id: docId } });
        expect(res.statusCode).toBe(200);
        const c = res.json().classification as Classification;
        expect(c.status).toBe('error');
        expect(c.items.every((i) => i.status === 'error' && i.reason === 'call_failed')).toBe(true);
        expect(c.items.every((i) => i.subcategorySkipped === 'category_not_assigned')).toBe(true);
      });

      it('журнал: учёт вызова без наименований, ответов и ключа', async () => {
        await run({ target: { kind: 'source_document', id: docId } });
        const line = logLines.find((l) => l.includes('sorting: прогон'));
        expect(line).toBeDefined();
        const entry = JSON.parse(line!) as { sorting: Record<string, unknown> };
        expect(entry.sorting).toMatchObject({
          source: 'source_document',
          rows: 3,
          status: 'ok',
          calls: 2,
          callsByPass: { category: 1, subcategory: 1 },
          decisionModel: 'perplexity/pplx-decider-v1.2',
          thresholds: {
            category: { floor: 0.02, lowConfidence: 0.6 },
            subcategory: { floor: 0.02, lowConfidence: 0.6 },
          },
        });
        expect(entry.sorting).not.toHaveProperty('embeddingModel');
        const all = logLines.join('\n');
        for (const name of NAMES) expect(all).not.toContain(name);
        expect(all).not.toContain(KEY);
      });

      it('тело: категории от клиента и пустой список — 400', async () => {
        const withCats = await run({
          rows: [{ rowKey: 'a', name: 'x', unit: null }],
          categories: [],
        });
        expect(withCats.statusCode).toBe(400);
        expect((await run({ rows: [] })).statusCode).toBe(400);
      });
    });

    describe('флаг classify на маршрутах чтения', () => {
      const doc = (query = '') =>
        app.inject({ method: 'GET', url: `/api/v1/source-documents/${docId}${query}` });

      it('без флага — нет поля, нет вызовов; ответ байт в байт как у роли без права с флагом', async () => {
        currentUser = as('admin');
        const plain = await doc();
        expect(plain.statusCode).toBe(200);
        expect(plain.json()).not.toHaveProperty('classification');
        expect(calls).toHaveLength(0);

        currentUser = as('monitor');
        const flagged = await doc('?classify=1&debug=1');
        expect(flagged.statusCode).toBe(200);
        expect(calls).toHaveLength(0);
        currentUser = as('monitor');
        const monitorPlain = await doc();
        expect(stable(flagged.body)).toBe(stable(monitorPlain.body));
        expect(stable(monitorPlain.body)).toBe(stable(plain.body));

        // manager — тоже «роль без права»: с флагами ответ тот же, вызовов нет.
        currentUser = as('manager');
        const managerFlagged = await doc('?classify=1&debug=1');
        expect(managerFlagged.statusCode).toBe(200);
        expect(stable(managerFlagged.body)).toBe(stable(plain.body));
        expect(calls).toHaveLength(0);

        currentUser = as('admin');
        expect(stable((await doc('?classify=0')).body)).toBe(stable(plain.body));
        // Прочие параметры строки запроса, как и раньше, не отклоняются.
        expect(stable((await doc('?foo=bar')).body)).toBe(stable(plain.body));
      });

      it('выключено — флаг не действует: ответ тот же, вызовов нет', async () => {
        currentUser = as('admin');
        const plain = await doc();
        await putSetting('sorting.enabled', false);
        const flagged = await doc('?classify=1');
        expect(stable(flagged.body)).toBe(stable(plain.body));
        expect(calls).toHaveLength(0);
      });

      it('manager с classify=1 — блока нет, ответ как без флага, вызовов нет; admin с debug=1 — блок и debug', async () => {
        currentUser = as('manager');
        const plain = await doc();
        const res = await doc('?classify=1&debug=1');
        expect(res.statusCode).toBe(200);
        const body = res.json();
        expect(body.items).toHaveLength(3);
        expect(body).not.toHaveProperty('classification');
        expect(stable(res.body)).toBe(stable(plain.body));
        expect(calls).toHaveLength(0);

        currentUser = as('admin');
        const admin = await doc('?classify=1&debug=1');
        expect(admin.json().classification.summary.total).toBe(3);
        expect(admin.json().classification.debug.calls.length).toBeGreaterThan(0);
      });

      it('нет ключа — основной ответ цел, блок со статусом error', async () => {
        creds.ok = false;
        const res = await doc('?classify=1');
        expect(res.statusCode).toBe(200);
        expect(res.json().items).toHaveLength(3);
        expect(res.json().classification.status).toBe('error');
      });

      it('результат прогона RD: classify=1 — позиции последней попытки; без флага поля нет', async () => {
        const url = `/api/v1/admin/rd/runs/${runId}/result`;
        const plain = await app.inject({ method: 'GET', url });
        expect(plain.statusCode).toBe(200);
        expect(plain.json()).not.toHaveProperty('classification');
        expect(calls).toHaveLength(0);
        const res = await app.inject({ method: 'GET', url: `${url}?classify=1` });
        expect(res.statusCode).toBe(200);
        expect((res.json().classification as Classification).items.map((i) => i.rowKey)).toEqual([
          'rd:2:0',
          'rd:2:2',
        ]);
      });

      it('окно RD открыто manager, но блока classification у него нет даже с classify=1; inspector_kpp — 403', async () => {
        const url = `/api/v1/admin/rd/runs/${runId}/result`;
        currentUser = as('manager');
        const plain = await app.inject({ method: 'GET', url });
        expect(plain.statusCode).toBe(200);
        const flagged = await app.inject({ method: 'GET', url: `${url}?classify=1&debug=1` });
        expect(flagged.statusCode).toBe(200);
        expect(flagged.json()).not.toHaveProperty('classification');
        expect(flagged.body).toBe(plain.body);
        expect(calls).toHaveLength(0);

        currentUser = as('inspector_kpp');
        expect((await app.inject({ method: 'GET', url })).statusCode).toBe(403);
      });
    });
  },
);
