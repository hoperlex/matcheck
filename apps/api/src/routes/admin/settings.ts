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
import type { Db } from '../../db/client.js';
import {
  RD_OR_DEFAULT_MODEL,
  getAutoUpdSettings,
  getExternalService,
  getRdOrModelStored,
  getSortingSettings,
  getUpdParseMode,
  isSortingModelId,
  SORTING_THRESHOLD_PAIRS,
  type SortingSettings,
  setAutoUpdEnabled,
  setExternalService,
  setRdOrModel,
  setSortingSettings,
  setUpdParseMode,
} from '../../domain/settings/app-settings.js';

/** `db` — подключение приложения (`app.db`): настройки автокатегоризации читаются им же, как и пишутся. */
async function readSettings(db: Db): Promise<AppSettings> {
  const sorting = await getSortingSettings();
  const autoUpd = await getAutoUpdSettings(db);
  return {
    updParseMode: await getUpdParseMode(),
    externalService: await getExternalService(),
    rdOrModel: await getRdOrModelStored(),
    rdOrModelDefault: RD_OR_DEFAULT_MODEL,
    sortingEnabled: sorting.enabled,
    sortingDecisionModel: sorting.decisionModel,
    sortingCategoryFloor: sorting.categoryFloor,
    sortingCategoryThreshold: sorting.categoryThreshold,
    sortingSubcategoryFloor: sorting.subcategoryFloor,
    sortingSubcategoryThreshold: sorting.subcategoryThreshold,
    sortingConcurrency: sorting.concurrency,
    autoUpdEnabled: autoUpd.enabled,
    autoUpdSince: autoUpd.since,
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
    async () => readSettings(app.db),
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

      // Модель сортировки строк: id OpenRouter `vendor/model` (пробелы по краям срезаются).
      // Числа (пороги, параллельность) по одному проверила схема.
      let sortingDecisionModel: string | undefined;
      if (body.sortingDecisionModel !== undefined) {
        sortingDecisionModel = body.sortingDecisionModel.trim();
        if (!isSortingModelId(sortingDecisionModel)) {
          return reply.code(400).send({
            error: 'sorting_model_invalid',
            message:
              'Id модели OpenRouter должен быть вида vendor/model, например perplexity/pplx-decider-v1.2',
          });
        }
      }

      // Пары «отсечка + порог» заходов сортировки (план two-pass, ред. 3, раздел 5). Тело
      // частичное, поэтому пара проверяется, только если в теле есть хоть одно её поле;
      // недостающее — действующее значение (как отдаёт GET). Проходит — пишутся оба значения,
      // и БД становится согласованной. Тело без полей пары её не проверяет: несогласованная
      // пара в БД не блокирует остальные настройки.
      const sortingPairs: Partial<SortingSettings> = {};
      const touchesPair = SORTING_THRESHOLD_PAIRS.some(
        (p) => body[p.floorField] !== undefined || body[p.thresholdField] !== undefined,
      );
      if (touchesPair) {
        const current = await getSortingSettings();
        for (const pair of SORTING_THRESHOLD_PAIRS) {
          const floorIn = body[pair.floorField];
          const thresholdIn = body[pair.thresholdField];
          if (floorIn === undefined && thresholdIn === undefined) continue;
          const floor = floorIn ?? current[pair.floor];
          const threshold = thresholdIn ?? current[pair.threshold];
          if (!(floor >= 0 && floor <= threshold && threshold <= 1)) {
            return reply.code(400).send({
              error: 'sorting_threshold_invalid',
              message: `Отсечка (${floor}) должна быть не выше порога уверенности (${threshold}), оба — от 0 до 1`,
            });
          }
          sortingPairs[pair.floor] = floor;
          sortingPairs[pair.threshold] = threshold;
        }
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
        decisionModel: sortingDecisionModel,
        ...sortingPairs,
        concurrency: body.sortingConcurrency,
      });
      // Автокатегоризация УПД: первое включение ставит `since` по часам сервера БД, повторное
      // включение и выключение его не двигают (`setAutoUpdEnabled`). `autoUpdSince` в теле схема
      // не принимает — момент ставит только сервер.
      if (body.autoUpdEnabled !== undefined) {
        await setAutoUpdEnabled(body.autoUpdEnabled, app.db);
      }
      return readSettings(app.db);
    },
  );
}
