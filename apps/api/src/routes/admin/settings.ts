import type { FastifyInstance } from 'fastify';
import { asZod } from '../../lib/fastify.js';
import {
  AppSettingsSchema,
  AppSettingsUpdateSchema,
  ErrorResponseSchema,
  RD_OR_MODEL_MAX_CHARS,
  RD_OR_MODEL_PATTERN,
} from '@matcheck/contracts';
import type { AppSettings } from '@matcheck/contracts';
import {
  RD_OR_DEFAULT_MODEL,
  getExternalService,
  getRdOrModelStored,
  getSortingSettings,
  getUpdParseMode,
  isSortingModelId,
  setExternalService,
  setRdOrModel,
  setSortingSettings,
  setUpdParseMode,
} from '../../domain/settings/app-settings.js';

async function readSettings(): Promise<AppSettings> {
  const sorting = await getSortingSettings();
  return {
    updParseMode: await getUpdParseMode(),
    externalService: await getExternalService(),
    rdOrModel: await getRdOrModelStored(),
    rdOrModelDefault: RD_OR_DEFAULT_MODEL,
    sortingEnabled: sorting.enabled,
    sortingDecisionModel: sorting.decisionModel,
    sortingEmbeddingModel: sorting.embeddingModel,
    sortingShortlistK: sorting.shortlistK,
    sortingThreshold: sorting.threshold,
    sortingConcurrency: sorting.concurrency,
  };
}

export async function appSettingsRoutes(rawApp: FastifyInstance): Promise<void> {
  const app = asZod(rawApp);

  app.get(
    '/api/v1/admin/settings',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: { response: { 200: AppSettingsSchema } },
    },
    async () => readSettings(),
  );

  app.put(
    '/api/v1/admin/settings',
    {
      preHandler: [app.authenticate, app.authorize('admin')],
      schema: {
        body: AppSettingsUpdateSchema,
        response: { 200: AppSettingsSchema, 400: ErrorResponseSchema, 422: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const body = req.body;

      // Сначала все проверки, потом записи: отказ по одному полю не должен
      // оставить применённым соседнее из того же тела.
      //
      // 'rd' схема пропускает (иначе был бы безликий 400) — RD в конвейере ещё
      // нет, выбрать его нельзя. Запрет снимают вместе с веткой RD в конвейере.
      if (body.externalService === 'rd') {
        return reply.code(422).send({
          error: 'external_service_unavailable',
          message: 'RD не подключён к конвейеру распознавания',
        });
      }
      // Модель OpenRouter окна RD: пусто (null, '' или пробелы) — снять настройку; иначе
      // id вида `vendor/model`, ≤ 200 знаков. Проверка до записей, как и остальные.
      let rdOrModel: string | null | undefined;
      if (body.rdOrModel !== undefined) {
        rdOrModel = body.rdOrModel === null ? null : body.rdOrModel.trim();
        if (rdOrModel === '') rdOrModel = null;
        if (rdOrModel !== null) {
          if (rdOrModel.length > RD_OR_MODEL_MAX_CHARS) {
            return reply.code(400).send({
              error: 'rd_or_model_too_long',
              message: `Id модели длиннее ${RD_OR_MODEL_MAX_CHARS} символов`,
            });
          }
          if (!RD_OR_MODEL_PATTERN.test(rdOrModel)) {
            return reply.code(400).send({
              error: 'rd_or_model_invalid',
              message:
                'Id модели OpenRouter должен быть вида vendor/model, например google/gemini-3-flash-preview',
            });
          }
        }
      }

      // Модели сортировки строк: id OpenRouter `vendor/model` (пробелы по краям срезаются).
      // Числа (K, порог, параллельность) проверила схема.
      const sortingModels: { decisionModel?: string; embeddingModel?: string } = {};
      for (const [field, key] of [
        ['sortingDecisionModel', 'decisionModel'],
        ['sortingEmbeddingModel', 'embeddingModel'],
      ] as const) {
        const raw = body[field];
        if (raw === undefined) continue;
        const model = raw.trim();
        if (!isSortingModelId(model)) {
          return reply.code(400).send({
            error: 'sorting_model_invalid',
            message:
              'Id модели OpenRouter должен быть вида vendor/model, например perplexity/pplx-decider-v1.2',
          });
        }
        sortingModels[key] = model;
      }

      // Поля независимы: записывается только то, что пришло в теле.
      if (body.updParseMode !== undefined) {
        await setUpdParseMode(body.updParseMode);
      }
      if (body.externalService !== undefined) {
        await setExternalService(body.externalService);
      }
      if (rdOrModel !== undefined) {
        await setRdOrModel(rdOrModel);
      }
      await setSortingSettings({
        enabled: body.sortingEnabled,
        ...sortingModels,
        shortlistK: body.sortingShortlistK,
        threshold: body.sortingThreshold,
        concurrency: body.sortingConcurrency,
      });
      return readSettings();
    },
  );
}
