/**
 * Миграция 0168 и DTO попыток извлечения OpenRouter (`domain/rd/extractions-dto.ts`) на
 * настоящем PostgreSQL: пустой прогон, две попытки (вставка строк напрямую), сырой ответ
 * из `llm_calls`, ограничения таблиц, каскад, вид документа из БД (`loadRdDocKind`).
 *
 * Запуск: нужен `TEST_DATABASE_URL` (миграции до 0168 накатаны); без него набор пропускается.
 */
import { vi, afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

vi.hoisted(() => {
  // Модульный db (domain/rd/extractions-dto.ts → db/client.ts) создаётся на импорте.
  if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
});

import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { RdOrExtractionSchema } from '@matcheck/contracts';
import * as schema from '../../src/db/schema.js';
import type { Db } from '../../src/db/client.js';
import { listExtractionRaws, listExtractionsForRun } from '../../src/domain/rd/extractions-dto.js';
import { loadRdDocKind } from '../../src/domain/rd/or-verdict.js';

const URL_ = process.env.TEST_DATABASE_URL;
const suite = URL_ ? describe : describe.skip;

suite('rd_or_extractions: DTO и ограничения (реальный PostgreSQL)', () => {
  let sql: ReturnType<typeof postgres>;
  let db: Db;
  const tag = randomUUID().slice(0, 8);
  const docIds: string[] = [];

  /** Документ и открытый прогон по нему; возвращает id прогона. */
  async function newRun(docId?: string): Promise<{ runId: string; docId: string }> {
    const id = docId ?? randomUUID();
    if (!docId) {
      await sql`INSERT INTO source_documents (id, kind, origin, original_filename, doc_number)
        VALUES (${id}, 'upd', 'manual_pdf', ${`rd-or-${tag}.pdf`}, 'T-1')`;
      docIds.push(id);
    }
    const runId = randomUUID();
    await sql`INSERT INTO rd_extraction_requests
      (id, source_document_id, phase, external_request_id, request_body, files)
      VALUES (${runId}, ${id}, 'finished', ${`matcheck:sd:${id}:${runId}`}, '{}', '[]'::jsonb)`;
    return { runId, docId: id };
  }

  async function newCall(raw: string | null): Promise<string> {
    const [row] = await sql<{ id: string }[]>`INSERT INTO llm_calls
      (doc_kind, model, request_messages, response_raw, latency_ms)
      VALUES ('rd_or_upd', 'google/gemini-3-flash-preview', '[]'::jsonb, ${raw}, 1200)
      RETURNING id`;
    return row!.id;
  }

  beforeAll(async () => {
    sql = postgres(URL_!, { max: 4, onnotice: () => {} });
    db = drizzle(sql, { schema, casing: 'snake_case' }) as unknown as Db;
  });

  beforeEach(async () => {
    // Документы уносят каскадом прогоны, заявки OCR и попытки.
    if (docIds.length) await sql`DELETE FROM source_documents WHERE id IN ${sql(docIds)}`;
    docIds.length = 0;
    await sql`DELETE FROM llm_calls WHERE doc_kind = 'rd_or_upd' AND model = 'google/gemini-3-flash-preview'
      AND request_messages = '[]'::jsonb`;
  });

  afterAll(async () => {
    if (docIds.length) await sql`DELETE FROM source_documents WHERE id IN ${sql(docIds)}`;
    await sql`DELETE FROM llm_calls WHERE doc_kind = 'rd_or_upd' AND model = 'google/gemini-3-flash-preview'
      AND request_messages = '[]'::jsonb`;
    await sql?.end({ timeout: 5 });
  });

  describe('listExtractionsForRun / listExtractionRaws', () => {
    it('прогон без попыток — пустые массивы', async () => {
      const { runId } = await newRun();
      expect(await listExtractionsForRun(runId, db)).toEqual([]);
      expect(await listExtractionRaws(runId, db)).toEqual([]);
    });

    it('неизвестный прогон — пустые массивы, не ошибка', async () => {
      expect(await listExtractionsForRun(randomUUID(), db)).toEqual([]);
      expect(await listExtractionRaws(randomUUID(), db)).toEqual([]);
    });

    it('две попытки: по attempt_no, поля как в таблице, result без правок и обрезки', async () => {
      const { runId } = await newRun();
      const callOk = await newCall('{"docNumber":"17","extra":1}');
      const result = { docNumber: '17', extraFieldFromModel: { a: [1, 2] }, items: [] };
      // Вставляем в обратном порядке: сортировка должна идти по attempt_no.
      await sql`INSERT INTO rd_or_extractions
        (run_id, attempt_no, phase, model, prompt_doc_kind, started_at, finished_at, latency_ms,
         prompt_tokens, completion_tokens, reasoning_tokens, cost_usd, finish_reason, llm_call_id,
         result_json, pages)
        VALUES (${runId}, 2, 'finished', 'google/gemini-3-flash-preview', 'upd',
         '2026-12-07T10:00:00Z', '2026-12-07T10:00:05Z', 5000, 10200, 980, 0, 0.00741234, 'stop', ${callOk},
         ${JSON.stringify(result)}::jsonb, ${JSON.stringify([{ page: 1, w: 1700, h: 2400 }])}::jsonb)`;
      await sql`INSERT INTO rd_or_extractions
        (run_id, attempt_no, phase, model, prompt_doc_kind, started_at, finished_at, latency_ms,
         finish_reason, error_code, error_message)
        VALUES (${runId}, 1, 'finished', 'google/gemini-3-flash-preview', 'upd',
         '2026-12-07T09:00:00Z', '2026-12-07T09:03:00Z', 180000, 'length', 'output_truncated', 'Ответ обрезан')`;

      const list = await listExtractionsForRun(runId, db);
      expect(list.map((e) => e.attemptNo)).toEqual([1, 2]);

      const [a1, a2] = list as [(typeof list)[number], (typeof list)[number]];
      expect(a1).toMatchObject({
        phase: 'finished',
        model: 'google/gemini-3-flash-preview',
        promptDocKind: 'upd',
        startedAt: '2026-12-07T09:00:00.000Z',
        finishedAt: '2026-12-07T09:03:00.000Z',
        latencyMs: 180000,
        costUsd: null,
        finishReason: 'length',
        llmCallId: null,
        result: null,
        errorCode: 'output_truncated',
        errorMessage: 'Ответ обрезан',
        pages: null,
        leaseUntil: null,
        promptId: null,
        createdBy: null,
      });
      expect(a2).toMatchObject({
        errorCode: null,
        promptTokens: 10200,
        completionTokens: 980,
        reasoningTokens: 0,
        // numeric → число, без округления до центов.
        costUsd: 0.00741234,
        finishReason: 'stop',
        llmCallId: callOk,
        pages: [{ page: 1, w: 1700, h: 2400 }],
      });
      // result отдаётся как хранится: незнакомое поле модели не обрезано.
      expect(a2.result).toEqual(result);
      // Форма проходит схему контракта (схема ответа обрежет лишнее, но не уронит).
      for (const e of list) expect(RdOrExtractionSchema.safeParse(e).success).toBe(true);

      expect(await listExtractionRaws(runId, db)).toEqual([
        { attemptNo: 1, responseRaw: null },
        { attemptNo: 2, responseRaw: '{"docNumber":"17","extra":1}' },
      ]);
    });

    it('строка журнала удалена — llm_call_id обнуляется, сырой ответ null, попытка цела', async () => {
      const { runId } = await newRun();
      const call = await newCall('сырой ответ');
      await sql`INSERT INTO rd_or_extractions (run_id, attempt_no, phase, llm_call_id)
        VALUES (${runId}, 1, 'running', ${call})`;
      await sql`DELETE FROM llm_calls WHERE id = ${call}`;
      const [e] = await listExtractionsForRun(runId, db);
      expect(e?.llmCallId).toBeNull();
      expect(await listExtractionRaws(runId, db)).toEqual([{ attemptNo: 1, responseRaw: null }]);
    });

    it('leaseLive — по часам БД: running с будущей арендой — true; истёкшая, пустая аренда и завершённая — false', async () => {
      const { runId } = await newRun();
      // Попыток одной незавершённой на прогон — индекс не даёт больше: проверяем по очереди.
      const live = async (): Promise<boolean> =>
        (await listExtractionsForRun(runId, db)).find((e) => e.attemptNo === 1)!.leaseLive;

      await sql`INSERT INTO rd_or_extractions (run_id, attempt_no, phase, lease_until)
        VALUES (${runId}, 1, 'running', now() + interval '2 minutes')`;
      expect(await live()).toBe(true);

      await sql`UPDATE rd_or_extractions SET lease_until = now() - interval '1 second' WHERE run_id = ${runId}`;
      expect(await live()).toBe(false); // аренда истекла — «оборвана»

      await sql`UPDATE rd_or_extractions SET lease_until = NULL WHERE run_id = ${runId}`;
      expect(await live()).toBe(false);

      // Завершённая попытка не «живая», даже если аренда в строке осталась в будущем.
      await sql`UPDATE rd_or_extractions SET phase = 'finished', lease_until = now() + interval '2 minutes' WHERE run_id = ${runId}`;
      expect(await live()).toBe(false);
      // Схема контракта требует поле.
      for (const e of await listExtractionsForRun(runId, db)) {
        expect(RdOrExtractionSchema.parse(e).leaseLive).toBe(false);
      }
    });

    it('попытки разных прогонов не смешиваются', async () => {
      const a = await newRun();
      const b = await newRun();
      await sql`INSERT INTO rd_or_extractions (run_id, attempt_no, phase) VALUES
        (${a.runId}, 1, 'finished'), (${b.runId}, 1, 'finished'), (${b.runId}, 2, 'finished')`;
      expect(await listExtractionsForRun(a.runId, db)).toHaveLength(1);
      expect(await listExtractionsForRun(b.runId, db)).toHaveLength(2);
    });
  });

  describe('ограничения таблиц 0168', () => {
    it('одна незавершённая попытка на прогон; после finished — можно следующую', async () => {
      const { runId } = await newRun();
      await sql`INSERT INTO rd_or_extractions (run_id, attempt_no, phase) VALUES (${runId}, 1, 'running')`;
      await expect(
        sql`INSERT INTO rd_or_extractions (run_id, attempt_no, phase) VALUES (${runId}, 2, 'running')`,
      ).rejects.toMatchObject({ code: '23505', constraint_name: 'rd_or_extractions_open_run_uq' });
      await sql`UPDATE rd_or_extractions SET phase = 'finished' WHERE run_id = ${runId}`;
      await sql`INSERT INTO rd_or_extractions (run_id, attempt_no, phase) VALUES (${runId}, 2, 'running')`;
      // Завершённых может быть сколько угодно.
      await sql`INSERT INTO rd_or_extractions (run_id, attempt_no, phase) VALUES (${runId}, 3, 'finished')`;
      expect(await listExtractionsForRun(runId, db)).toHaveLength(3);
    });

    it('attempt_no уникален в прогоне; фаза — только running/finished', async () => {
      const { runId } = await newRun();
      await sql`INSERT INTO rd_or_extractions (run_id, attempt_no, phase) VALUES (${runId}, 1, 'finished')`;
      await expect(
        sql`INSERT INTO rd_or_extractions (run_id, attempt_no, phase) VALUES (${runId}, 1, 'finished')`,
      ).rejects.toMatchObject({
        code: '23505',
        constraint_name: 'rd_or_extractions_run_attempt_uq',
      });
      await expect(
        sql`INSERT INTO rd_or_extractions (run_id, attempt_no, phase) VALUES (${runId}, 9, 'queued')`,
      ).rejects.toMatchObject({ code: '23514', constraint_name: 'rd_or_extractions_phase_check' });
    });

    it('rd_ocr_requests: уникальны (run, file_index) и external_request_id; фаза по умолчанию pending', async () => {
      const { runId } = await newRun();
      await sql`INSERT INTO rd_ocr_requests (run_id, file_index, external_request_id, request_body)
        VALUES (${runId}, 0, ${`x:${tag}:f0`}, '{}')`;
      const [row] = await sql<{ phase: string; result_fetch_attempts: number }[]>`
        SELECT phase, result_fetch_attempts FROM rd_ocr_requests WHERE run_id = ${runId}`;
      expect(row).toEqual({ phase: 'pending', result_fetch_attempts: 0 });
      await expect(
        sql`INSERT INTO rd_ocr_requests (run_id, file_index, external_request_id, request_body)
          VALUES (${runId}, 0, ${`x:${tag}:other`}, '{}')`,
      ).rejects.toMatchObject({ code: '23505', constraint_name: 'rd_ocr_requests_run_file_uq' });
      await expect(
        sql`INSERT INTO rd_ocr_requests (run_id, file_index, external_request_id, request_body)
          VALUES (${runId}, 1, ${`x:${tag}:f0`}, '{}')`,
      ).rejects.toMatchObject({
        code: '23505',
        constraint_name: 'rd_ocr_requests_external_request_id_uq',
      });
      await expect(
        sql`INSERT INTO rd_ocr_requests (run_id, file_index, external_request_id, request_body, phase)
          VALUES (${runId}, 2, ${`x:${tag}:f2`}, '{}', 'done')`,
      ).rejects.toMatchObject({ code: '23514', constraint_name: 'rd_ocr_requests_phase_check' });
    });

    it('удаление прогона уносит заявки по файлам и попытки; журнал llm_calls остаётся', async () => {
      const { runId } = await newRun();
      const call = await newCall('ответ');
      await sql`INSERT INTO rd_ocr_requests (run_id, file_index, external_request_id, request_body)
        VALUES (${runId}, 0, ${`x:${tag}:c0`}, '{}')`;
      await sql`INSERT INTO rd_or_extractions (run_id, attempt_no, phase, llm_call_id)
        VALUES (${runId}, 1, 'finished', ${call})`;
      await sql`DELETE FROM rd_extraction_requests WHERE id = ${runId}`;
      const [{ n: reqs }] = await sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM rd_ocr_requests WHERE run_id = ${runId}`;
      const [{ n: exts }] = await sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM rd_or_extractions WHERE run_id = ${runId}`;
      const [{ n: calls }] = await sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM llm_calls WHERE id = ${call}`;
      expect({ reqs, exts, calls }).toEqual({ reqs: 0, exts: 0, calls: 1 });
    });
  });

  describe('loadRdDocKind — вид документа из БД', () => {
    const mk = async (kind: string, parseMode: string | null): Promise<string> => {
      const id = randomUUID();
      await sql`INSERT INTO source_documents (id, kind, origin, parse_mode, doc_number)
        VALUES (${id}, ${kind}::source_kind, 'manual_pdf', ${parseMode}, 'T-1')`;
      docIds.push(id);
      return id;
    };

    it('УПД → upd; заявка → request; ОС-2 → os2_transfer', async () => {
      expect(await loadRdDocKind(db, await mk('upd', 'vision_pdf'))).toBe('upd');
      expect(await loadRdDocKind(db, await mk('request', null))).toBe('request');
      expect(await loadRdDocKind(db, await mk('os2_transfer', null))).toBe('os2_transfer');
    });

    it('накладная с parse_mode m15_vision → m15; с другим → transport_waybill', async () => {
      expect(await loadRdDocKind(db, await mk('transport_waybill', 'm15_vision'))).toBe('m15');
      expect(await loadRdDocKind(db, await mk('transport_waybill', 'waybill_batch'))).toBe(
        'transport_waybill',
      );
    });

    it('накладная без parse_mode: решает реестр импорта (detected_kind = m15)', async () => {
      const m15 = await mk('transport_waybill', null);
      const tn = await mk('transport_waybill', null);
      const bundleId = randomUUID();
      await sql`INSERT INTO source_bundles (id, bundle_hash, direction)
        VALUES (${bundleId}, ${randomUUID().replaceAll('-', '')}, 'inbound')`;
      await sql`INSERT INTO bundle_import_items
        (bundle_id, source_filename, detected_kind, created_document_ids)
        VALUES (${bundleId}, 'a.pdf', 'm15', ${JSON.stringify([m15])}::jsonb)`;
      expect(await loadRdDocKind(db, m15)).toBe('m15');
      expect(await loadRdDocKind(db, tn)).toBe('transport_waybill');
      await sql`DELETE FROM source_bundles WHERE id = ${bundleId}`;
    });

    it('документа нет → null', async () => {
      expect(await loadRdDocKind(db, randomUUID())).toBeNull();
    });
  });
});
