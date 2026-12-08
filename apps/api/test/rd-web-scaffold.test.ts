/**
 * Каркас «RD Web» (фундамент): общий договор схем ответа и запросов.
 * Права проверяет sort-categories-permissions.test.ts, реестр прав —
 * permissions-registry.test.ts; здесь — только то, что ломается молча:
 *  - сериализатор ответа выбрасывает незнакомые поля, поэтому сырой статус RD
 *    (у заявки каждого файла) обязан идти через z.unknown();
 *  - деталь прогона OCR v1 проходит схему целиком: заявки файлов, вердикт извлечения, попытки,
 *    ocrReady — все обязательны; полей v2 (promptHint, requestBody, lastStatus прогона…) в схеме нет;
 *  - ответ /result: файлы и сырые ответы OpenRouter обязательны, resultRaw прогона нет;
 *  - union ответа отмены отдаёт оба вида тела;
 *  - PATCH категории принимает `code` (ответит 422 обработчик), но не чужие поля;
 *  - формат `code` при создании схема НЕ проверяет (это 422 обработчика);
 *  - схема запроса отсекает его до обработчика (не uuid — 400);
 *  - блок сортировки `classification` в ответе /result сериализатор не выбрасывает.
 * Поведение маршрутов прогонов RD — в test/integration/rd-extraction-*.int.test.ts.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  RdCancelResponseSchema,
  RdRunDetailSchema,
  RdRunResultResponseSchema,
  SortCategoryCreateSchema,
  SortCategoryPatchSchema,
  type RdRunDetail,
} from '@matcheck/contracts';
import { asZod } from '../src/lib/fastify.js';
import { rdExtractionRoutes } from '../src/routes/admin/rd-extraction.js';

const ID = '00000000-0000-4000-8000-000000000001';

const DETAIL: RdRunDetail = {
  id: ID,
  phase: 'submitted',
  rdState: 'running',
  externalRequestId: `matcheck:sd:${ID}:${ID}`,
  createdAt: '2026-11-30T10:00:00.000Z',
  submittedAt: '2026-11-30T10:01:00.000Z',
  finishedAt: null,
  errorCode: null,
  sourceDocumentId: ID,
  files: [
    {
      fileIndex: 0,
      name: 'upd.pdf',
      mime: 'application/pdf',
      size: 10,
      sha256: 'a'.repeat(64),
      pages: [1, 2],
      attachmentId: ID,
      method: 'cut',
    },
  ],
  checks: [{ code: 'enabled', ok: true, severity: 'block', message: 'Приём включён' }],
  canSend: false,
  sendBlockedReason: 'Уже отправлено',
  sendInProgress: false,
  draftExpired: false,
  nextPollAt: null,
  cancelRequestedAt: null,
  errorMessage: null,
  hasResult: false,
  rdHost: 'rd.example',
  ocrRequests: [
    {
      fileIndex: 0,
      phase: 'submitted',
      externalRequestId: `matcheck:sd:${ID}:${ID}:f0`,
      requestBody: '{"external_request_id":"x"}',
      rdRequestId: 'dococr_1',
      rdState: 'running',
      // Незнакомые поля статуса RD v1 (layout, pages, свои поля «из будущего») не режутся.
      lastStatus: {
        state: 'running',
        pages: { total: 3, recognized: 1, failed: 0 },
        x_future: { note: 'не из контракта' },
      },
      nextSendAt: null,
      nextPollAt: '2026-11-30T10:02:00.000Z',
      lastXRequestId: 'fake-1',
      errorCode: null,
      errorMessage: null,
      hasResult: false,
      submittedAt: '2026-11-30T10:01:00.000Z',
      finishedAt: null,
      cancelRequestedAt: null,
    },
  ],
  extraction: {
    docKind: 'upd',
    promptDocKind: 'upd',
    available: true,
    reason: null,
    model: 'google/gemini-3-flash-preview',
    pageCount: 2,
    maxPages: 5,
  },
  extractions: [],
  ocrReady: false,
};

let app: FastifyInstance;

beforeEach(async () => {
  app = Fastify({ logger: false });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorate('authenticate', (async () => {}) as never);
  app.decorate('authorize', (() => async () => {}) as never);
  await app.register(rdExtractionRoutes);
  // Тестовый маршрут с настоящей схемой ответа детали: проверка, что сериализатор не режет статус RD.
  asZod(app).get(
    '/__detail',
    { schema: { response: { 200: RdRunDetailSchema } } },
    async () => DETAIL,
  );
  asZod(app).get(
    '/__cancel-deleted',
    { schema: { response: { 200: RdCancelResponseSchema } } },
    async () => ({ deleted: true as const }),
  );
  asZod(app).get(
    '/__cancel-detail',
    { schema: { response: { 200: RdCancelResponseSchema } } },
    async () => DETAIL,
  );
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

describe('схемы ответа RD', () => {
  it('сырой статус файла RD доходит до ответа без потерь', async () => {
    const res = await app.inject({ method: 'GET', url: '/__detail' });
    expect(res.statusCode).toBe(200);
    expect(res.json().ocrRequests[0].lastStatus).toEqual(DETAIL.ocrRequests[0]!.lastStatus);
  });

  it('деталь OCR v1: вердикт извлечения, попытки и ocrReady доходят до ответа; полей v2 нет', async () => {
    const res = await app.inject({ method: 'GET', url: '/__detail' });
    const body = res.json();
    expect(body.extraction).toEqual(DETAIL.extraction);
    expect(body.extractions).toEqual([]);
    expect(body.ocrReady).toBe(false);
    for (const f of [
      'promptHint',
      'promptHintChanged',
      'requestBody',
      'rdRequestId',
      'lastStatus',
      'lastXRequestId',
    ]) {
      expect(body, f).not.toHaveProperty(f);
    }
  });

  it('деталь: заявки, вердикт, попытки и ocrReady обязательны', () => {
    expect(RdRunDetailSchema.safeParse(DETAIL).success).toBe(true);
    for (const f of ['ocrRequests', 'extraction', 'extractions', 'ocrReady']) {
      const { [f as keyof RdRunDetail]: _dropped, ...rest } = DETAIL;
      expect(RdRunDetailSchema.safeParse(rest).success, f).toBe(false);
    }
  });

  it('ответ /result: файлы по fileIndex и сырые ответы OpenRouter обязательны; resultRaw прогона нет', () => {
    const ok = RdRunResultResponseSchema.safeParse({
      files: [
        { fileIndex: 0, resultRaw: '{"a":1}\n', resultEtag: 'e' },
        { fileIndex: 1, resultRaw: null },
      ],
      extractionRaws: [{ attemptNo: 1, responseRaw: null }],
    });
    expect(ok.success).toBe(true);
    expect(
      RdRunResultResponseSchema.safeParse({
        files: [{ fileIndex: -1, resultRaw: null }],
        extractionRaws: [],
      }).success,
    ).toBe(false);
    expect(
      RdRunResultResponseSchema.safeParse({ files: [{ fileIndex: 0, resultRaw: null }] }).success,
    ).toBe(false);
    expect(RdRunResultResponseSchema.safeParse({ extractionRaws: [] }).success).toBe(false);
    // Устаревший resultRaw прогона схема не знает: сериализатор его выбросит.
    expect(
      RdRunResultResponseSchema.parse({ files: [], extractionRaws: [], resultRaw: 'x' }),
    ).not.toHaveProperty('resultRaw');
  });

  it('отмена: оба вида тела проходят union ответа', async () => {
    const deleted = await app.inject({ method: 'GET', url: '/__cancel-deleted' });
    expect(deleted.json()).toEqual({ deleted: true });
    const detail = await app.inject({ method: 'GET', url: '/__cancel-detail' });
    expect(detail.json()).toMatchObject({ id: ID, phase: 'submitted' });
    expect(detail.json().ocrRequests[0].lastStatus).toEqual(DETAIL.ocrRequests[0]!.lastStatus);
  });
});

describe('схемы запросов маршрутов', () => {
  it('идентификатор не uuid — 400 (схема отсекает запрос до обработчика)', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/admin/rd/runs/not-a-uuid' });
    expect(res.statusCode).toBe(400);
  });

  it('ответ /result: блок сортировки classification схема сохраняет (сериализатор его не срежет)', () => {
    const step = (code: string, name: string) => ({
      status: 'classified',
      choice: { code, name },
      confidence: 0.9,
      candidate: null,
      alternatives: [{ code: 'other', confidence: 0.05 }],
      noneConfidence: 0.05,
      reason: null,
    });
    const classification = {
      status: 'ok',
      classifier: {
        service: 'openrouter_decisions',
        decisionModel: 'perplexity/pplx-decider-v1.2',
        directoryVersion: 'sha256:x',
        categories: 31,
        subcategories: 80,
        thresholds: {
          category: { floor: 0.02, lowConfidence: 0.6 },
          subcategory: { floor: 0.02, lowConfidence: 0.6 },
        },
      },
      summary: { total: 1, classified: 1, lowConfidence: 0, unclassified: 0, errors: 0 },
      items: [
        {
          rowKey: 'rd:1:0',
          n: 1,
          text: 'Кабель ВВГнг 3х2,5',
          unit: 'м',
          status: 'classified',
          reason: null,
          group: { code: 'elektro', name: 'ЭЛЕКТРОМАТЕРИАЛЫ' },
          subgroup: { code: 'kabel', name: 'КАБЕЛЬ, ПРОВОД' },
          category: step('elektro', 'ЭЛЕКТРОМАТЕРИАЛЫ'),
          subcategory: step('kabel', 'КАБЕЛЬ, ПРОВОД'),
          subcategorySkipped: null,
        },
      ],
      usage: {
        calls: 2,
        inputTokens: 100,
        costUsd: 0,
        callsByPass: { category: 1, subcategory: 1 },
      },
      durationMs: 0,
      error: null,
    };
    const parsed = RdRunResultResponseSchema.parse({
      files: [],
      extractionRaws: [],
      classification,
    });
    expect(parsed.classification).toEqual(classification);
    expect(RdRunResultResponseSchema.parse({ files: [], extractionRaws: [] })).not.toHaveProperty(
      'classification',
    );
  });
});

describe('схемы справочника категорий', () => {
  it('создание: формат кода схема не проверяет (422 даст обработчик)', () => {
    expect(SortCategoryCreateSchema.safeParse({ code: 'Bad-Code!', name: 'x' }).success).toBe(true);
    expect(SortCategoryCreateSchema.safeParse({ code: 'ok', name: '' }).success).toBe(false);
    expect(SortCategoryCreateSchema.safeParse({ code: 'ok', name: 'x'.repeat(201) }).success).toBe(
      false,
    );
  });

  it('правка: code доходит до обработчика, чужие поля — 400', () => {
    const withCode = SortCategoryPatchSchema.safeParse({ code: 'new_code', name: 'Имя' });
    expect(withCode.success && withCode.data.code).toBe('new_code');
    expect(SortCategoryPatchSchema.safeParse({ parentId: null }).success).toBe(true);
    expect(SortCategoryPatchSchema.safeParse({ isActive: false, extra: 1 }).success).toBe(false);
  });
});
