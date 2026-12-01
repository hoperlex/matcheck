/**
 * Каркас «RD Web» (фундамент): общий договор схем ответа и запросов.
 * Права проверяет sort-categories-permissions.test.ts, реестр прав —
 * permissions-registry.test.ts; здесь — только то, что ломается молча:
 *  - сериализатор ответа выбрасывает незнакомые поля, поэтому сырой статус RD
 *    обязан идти через z.unknown();
 *  - union ответа отмены отдаёт оба вида тела;
 *  - PATCH категории принимает `code` (ответит 422 обработчик), но не чужие поля;
 *  - формат `code` при создании схема НЕ проверяет (это 422 обработчика);
 *  - схема запроса отсекает его до обработчика (не uuid — 400; пустые строки сортировки — 400).
 * Поведение маршрутов прогонов RD — в test/integration/rd-extraction-*.int.test.ts.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  RdCancelResponseSchema,
  RdRunDetailSchema,
  SortCategoryCreateSchema,
  SortCategoryPatchSchema,
  SortingRequestSchema,
  type RdRunDetail,
} from '@matcheck/contracts';
import { asZod } from '../src/lib/fastify.js';
import { rdExtractionRoutes } from '../src/routes/admin/rd-extraction.js';
import { sortingRoutes } from '../src/routes/admin/sorting.js';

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
  requestBody: '{"document_type":"tabular"}',
  promptHint: null,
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
  promptHintChanged: false,
  draftExpired: false,
  rdRequestId: 'rd-1',
  // Поля, которых нет ни в одной нашей схеме: RD добавит их сам.
  lastStatus: { state: 'running', execution: { total_seconds: 1.5, stages: [{ name: 'ocr' }] } },
  nextPollAt: null,
  cancelRequestedAt: null,
  errorMessage: null,
  lastXRequestId: null,
  hasResult: false,
  rdHost: 'rd.example',
};

let app: FastifyInstance;

beforeEach(async () => {
  app = Fastify({ logger: false });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorate('authenticate', (async () => {}) as never);
  app.decorate('authorize', (() => async () => {}) as never);
  await app.register(rdExtractionRoutes);
  await app.register(sortingRoutes);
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
  it('сырой статус RD доходит до ответа без потерь', async () => {
    const res = await app.inject({ method: 'GET', url: '/__detail' });
    expect(res.statusCode).toBe(200);
    expect(res.json().lastStatus).toEqual(DETAIL.lastStatus);
  });

  it('отмена: оба вида тела проходят union ответа', async () => {
    const deleted = await app.inject({ method: 'GET', url: '/__cancel-deleted' });
    expect(deleted.json()).toEqual({ deleted: true });
    const detail = await app.inject({ method: 'GET', url: '/__cancel-detail' });
    expect(detail.json()).toMatchObject({ id: ID, phase: 'submitted' });
    expect(detail.json().lastStatus).toEqual(DETAIL.lastStatus);
  });
});

describe('схемы запросов маршрутов', () => {
  it('идентификатор не uuid — 400 (схема отсекает запрос до обработчика)', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/admin/rd/runs/not-a-uuid' });
    expect(res.statusCode).toBe(400);
  });

  it('сортировка (заготовка, 501): корректное тело доходит до обработчика, пустые строки — 400', async () => {
    const body = {
      service: 'openrouter',
      categories: [{ code: 'steel', name: 'Сталь', description: null, parent: null }],
      rows: [
        {
          rowKey: '0:0',
          table: { name: null, pageIndex: 0 },
          cells: [{ index: 0, column: null, value: 'Арматура' }],
        },
      ],
    };
    expect(SortingRequestSchema.safeParse(body).success).toBe(true);
    const ok = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/sorting/run',
      payload: body,
    });
    expect(ok.statusCode).toBe(501);
    const empty = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/sorting/run',
      payload: { ...body, rows: [] },
    });
    expect(empty.statusCode).toBe(400);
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
