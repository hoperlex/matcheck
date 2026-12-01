import type { FastifyInstance } from 'fastify';
import { asZod } from '../../lib/fastify.js';
import {
  AppSettingsSchema,
  AppSettingsUpdateSchema,
  ErrorResponseSchema,
  RD_PROMPT_HINT_MAX_CHARS,
} from '@matcheck/contracts';
import type { AppSettings } from '@matcheck/contracts';
import {
  getExternalService,
  getRdPromptHint,
  getUpdParseMode,
  setExternalService,
  setRdPromptHint,
  setUpdParseMode,
} from '../../domain/settings/app-settings.js';

async function readSettings(): Promise<AppSettings> {
  return {
    updParseMode: await getUpdParseMode(),
    externalService: await getExternalService(),
    rdPromptHint: await getRdPromptHint(),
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
        response: { 200: AppSettingsSchema, 422: ErrorResponseSchema },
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
      if (
        body.rdPromptHint !== undefined &&
        body.rdPromptHint !== null &&
        body.rdPromptHint.length > RD_PROMPT_HINT_MAX_CHARS
      ) {
        return reply.code(422).send({
          error: 'prompt_hint_too_long',
          message: `Подсказка для RD длиннее ${RD_PROMPT_HINT_MAX_CHARS} символов`,
        });
      }

      // Поля независимы: записывается только то, что пришло в теле.
      if (body.updParseMode !== undefined) {
        await setUpdParseMode(body.updParseMode);
      }
      if (body.externalService !== undefined) {
        await setExternalService(body.externalService);
      }
      if (body.rdPromptHint !== undefined) {
        await setRdPromptHint(body.rdPromptHint);
      }
      return readSettings();
    },
  );
}
