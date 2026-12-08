/**
 * Извлечение полей документа вызовом OpenRouter по тексту OCR из RD (служебное окно
 * «Распознать в RD», admin и manager): `POST /api/v1/admin/rd/runs/:id/extract`.
 *
 * Запрос синхронный: держится до ответа модели (бюджет ядра 240 с, веб ждёт до 300 с). Своих
 * таймаутов у маршрута нет; сервер даёт 660 с (`requestTimeout` в server.ts), прокси — 600 с
 * (nginx `/api/v1/`, Caddy `read_timeout 10m`). Обрыв соединения клиентом вызов не прерывает:
 * попытка всё равно закрывается результатом, окно найдёт его в детали прогона.
 *
 * Ответы:
 *  - 200 `{ extraction }` — закрытая попытка; ошибка извлечения (`source_changed`, `render_failed`,
 *    `output_truncated`, `invalid_json`, `openrouter_*`…) лежит в самой попытке (`errorCode`);
 *  - ворота без попытки — `{ error, message, details? }`: 404 `run_not_found`; 409 `ocr_not_ready`;
 *    422 `no_prompt_for_kind` / `too_many_pages`; 503 `creds_missing` / `limiter_busy`;
 *  - 409 `extraction_in_progress` — по прогону уже идёт живая попытка (две вкладки, гонка);
 *  - 409 `extraction_already_attempted` — тело `{ auto: true }` (авто-запуск окна) и у прогона уже
 *    есть любая попытка: без новой попытки и без вызова модели. Без тела или `auto: false` — как
 *    «Извлечь заново»: новая попытка.
 * Код ответа НЕ `conflict` и без `serverVersion`: иначе веб превратит 409 в «Concurrent update
 * detected» (как у остальных маршрутов окна).
 *
 * Права: вне матрицы (`always` в lib/permissions/route-map.ts) и под authorize('admin', 'manager').
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  ErrorResponseSchema,
  RdExtractRequestSchema,
  RdExtractResponseSchema,
} from '@matcheck/contracts';
import { LimiterBusyError, RdExtractError, runRdExtraction } from '../../domain/rd/or-run.js';
import { describeUnexpected, isReported, reportUnexpected } from '../../domain/rd/runs-util.js';
import { asZod } from '../../lib/fastify.js';

const IdParams = z.object({ id: z.string().uuid() });

export async function rdExtractRoutes(rawApp: FastifyInstance): Promise<void> {
  const app = asZod(rawApp);
  const guard = [app.authenticate, app.authorize('admin', 'manager')];

  app.post(
    '/api/v1/admin/rd/runs/:id/extract',
    {
      preHandler: guard,
      schema: {
        params: IdParams,
        // Тело необязательно (кнопка шлёт без него: Fastify отдаёт `null`, не `undefined`);
        // незнакомые поля — 400 (`strict`).
        body: RdExtractRequestSchema.nullish(),
        response: {
          200: RdExtractResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
          422: ErrorResponseSchema,
          500: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      try {
        const extraction = await runRdExtraction(app.db, req.params.id, {
          userId: req.user?.id ?? null,
          auto: req.body?.auto === true,
          log: req.log,
        });
        return { extraction };
      } catch (err) {
        if (err instanceof RdExtractError) {
          return reply.code(err.status).send({
            error: err.code,
            message: err.message,
            ...(err.details !== undefined ? { details: err.details } : {}),
          });
        }
        if (err instanceof LimiterBusyError) {
          reply.header('retry-after', '30');
          return reply.code(503).send({
            error: 'limiter_busy',
            message: 'Сервер занят другим извлечением — повторите через минуту',
          });
        }
        // Чужое исключение наверх не отдаём: у ошибок драйвера БД в тексте бывают значения
        // запроса (текст OCR, ответ модели). В журнал и Sentry — безопасный описатель.
        const info = describeUnexpected(err);
        req.log.error({ ...info }, 'rd: необработанная ошибка маршрута извлечения');
        // Сбой после захвата попытки уже отправлен в Sentry (одно событие на попытку).
        if (!isReported(err)) reportUnexpected('route', info);
        return reply.code(500).send({
          error: 'rd_internal_error',
          message: 'Внутренняя ошибка извлечения — подробности в журнале сервера',
        });
      }
    },
  );
}
