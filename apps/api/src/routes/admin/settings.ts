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
  getUpdParseMode,
  setExternalService,
  setRdOrModel,
  setUpdParseMode,
} from '../../domain/settings/app-settings.js';

async function readSettings(): Promise<AppSettings> {
  return {
    updParseMode: await getUpdParseMode(),
    externalService: await getExternalService(),
    rdOrModel: await getRdOrModelStored(),
    rdOrModelDefault: RD_OR_DEFAULT_MODEL,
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
      return readSettings();
    },
  );
}
