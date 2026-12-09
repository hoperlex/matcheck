/**
 * Служебное окно «Распознать в RD» (карточка документа, admin и manager — решение владельца
 * 03.12.2026, план сортировки строк ред. 7):
 * прогоны документа, черновик с превью, ход заявок по файлам (RD OCR v1: заявка на
 * каждый файл), результаты OCR, отправка и отмена. Извлечение полей через OpenRouter —
 * `rd-extract.ts`. RD в боевом конвейере не участвует, документ и его позиции прогон не
 * меняет. Логика — domain/rd/runs*.ts.
 *
 * Права: маршруты вне матрицы (`always` в lib/permissions/route-map.ts) и под
 * authorize('admin', 'manager').
 *
 * Ответы об ошибках — `{ error: '<наш код>', message: '<русский текст>' }`:
 * окно показывает `message` как есть. Код НЕ `conflict` и без `serverVersion`
 * (иначе веб превратит 409 в «Concurrent update detected»). Отказ RD по доступу
 * (401/403) — тоже 409 `rd_access_denied`: наш 401 заставил бы веб обновить
 * токен и повторить `POST /send`, наш 403 — показать «нет прав».
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  ErrorResponseSchema,
  RdCancelResponseSchema,
  RdRunDetailSchema,
  RdRunResultResponseSchema,
  RdRunsResponseSchema,
  SortingReadQuerySchema,
} from '@matcheck/contracts';
import { LimiterBusyError } from '../../domain/rd/limiter.js';
import {
  cancelRun,
  createDraft,
  getRunDetail,
  getRunResult,
  listRuns,
} from '../../domain/rd/runs.js';
import { RdRunError } from '../../domain/rd/runs-errors.js';
import { pollRunIfDue } from '../../domain/rd/runs-poll.js';
import { sendRun } from '../../domain/rd/runs-send.js';
import { describeUnexpected, reportUnexpected } from '../../domain/rd/runs-util.js';
import { loadRdRunRows } from '../../domain/sorting/rows.js';
import { classificationForRead } from '../../domain/sorting/service.js';
import { asZod } from '../../lib/fastify.js';

const IdParams = z.object({ id: z.string().uuid() });

/**
 * Доменный отказ → ответ окна. Чужое исключение наверх НЕ отдаём: общий
 * обработчик пишет в журнал и Sentry исключение целиком, а у ошибки драйвера БД
 * в тексте бывают значения запроса — байты вырезки, тело результата RD с
 * данными документа. Поэтому в журнал идёт безопасный описатель (имя, SQLSTATE,
 * кадры стека — без текста сообщения), а в Sentry сервера — очищенная ошибка с тем
 * же описателем (`reportUnexpected`).
 */
function sendRdError(req: FastifyRequest, reply: FastifyReply, err: unknown) {
  if (err instanceof RdRunError) {
    return reply.code(err.status).send({
      error: err.code,
      message: err.message,
      ...(err.retryAfterSec !== null ? { details: { retryAfterSec: err.retryAfterSec } } : {}),
    });
  }
  if (err instanceof LimiterBusyError) {
    reply.header('retry-after', '5');
    return reply.code(503).send({
      error: 'rd_busy',
      message: 'Сервер занят сборкой или отправкой другого прогона — повторите через минуту',
    });
  }
  const info = describeUnexpected(err);
  req.log.error({ ...info }, 'rd: необработанная ошибка маршрута');
  reportUnexpected('route', info);
  return reply.code(500).send({
    error: 'rd_internal_error',
    message: 'Внутренняя ошибка прогона RD — подробности в журнале сервера',
  });
}

export async function rdExtractionRoutes(rawApp: FastifyInstance): Promise<void> {
  const app = asZod(rawApp);
  const guard = [app.authenticate, app.authorize('admin', 'manager')];

  // Настроен ли RD и прогоны документа (без результатов), новые сверху.
  app.get(
    '/api/v1/admin/rd/source-documents/:id/runs',
    {
      preHandler: guard,
      schema: {
        params: IdParams,
        response: {
          200: RdRunsResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      try {
        return await listRuns(app.db, req.params.id);
      } catch (err) {
        return sendRdError(req, reply, err);
      }
    },
  );

  // Собрать черновик: состав файлов, тело запроса, проверки по capabilities RD.
  app.post(
    '/api/v1/admin/rd/source-documents/:id/draft',
    {
      preHandler: guard,
      schema: {
        params: IdParams,
        response: {
          201: RdRunDetailSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      try {
        const run = await createDraft(app.db, {
          documentId: req.params.id,
          userId: req.user?.id ?? null,
          log: req.log,
        });
        return reply.code(201).send(run);
      } catch (err) {
        return sendRdError(req, reply, err);
      }
    },
  );

  // Прогон и ход заявок по файлам; при сроке опроса сервер спрашивает RD по каждому файлу и
  // досылает неотправленные (результатов в ответе нет). Черновик — только БД: окно опрашивает
  // его раз в 5 с, в RD он не ходит.
  app.get(
    '/api/v1/admin/rd/runs/:id',
    {
      preHandler: guard,
      schema: {
        params: IdParams,
        response: {
          200: RdRunDetailSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      try {
        await pollRunIfDue(app.db, req.params.id, req.log);
        return await getRunDetail(app.db, req.params.id);
      } catch (err) {
        return sendRdError(req, reply, err);
      }
    },
  );

  // Результаты OCR по файлам (`result_raw` как пришло от RD) и сырые ответы OpenRouter.
  // `?classify=1` — сортировка позиций последней попытки извлечения с результатом (бета, только
  // admin: окно открыто и manager, но блока `classification` он не получает — решение владельца В4).
  app.get(
    '/api/v1/admin/rd/runs/:id/result',
    {
      preHandler: guard,
      schema: {
        params: IdParams,
        querystring: SortingReadQuerySchema,
        response: {
          200: RdRunResultResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      try {
        const result = await getRunResult(app.db, req.params.id);
        const classification = await classificationForRead({
          db: app.db,
          query: req.query,
          role: req.user?.role,
          source: 'rd_run',
          log: req.log,
          loadRows: async () => (await loadRdRunRows(app.db, req.params.id))?.rows ?? [],
        });
        return classification ? { ...result, classification } : result;
      } catch (err) {
        return sendRdError(req, reply, err);
      }
    },
  );

  // Отправить черновик в RD: заявка на каждый файл (замороженное тело файла, аренда файла).
  app.post(
    '/api/v1/admin/rd/runs/:id/send',
    {
      preHandler: guard,
      schema: {
        params: IdParams,
        response: {
          200: RdRunDetailSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
          422: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      try {
        return await sendRun(app.db, req.params.id, req.log);
      } catch (err) {
        return sendRdError(req, reply, err);
      }
    },
  );

  // Отменить: черновик удаляется; отправленные файлы — запрос отмены в RD, неотправленные — локально.
  app.post(
    '/api/v1/admin/rd/runs/:id/cancel',
    {
      preHandler: guard,
      schema: {
        params: IdParams,
        response: {
          200: RdCancelResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      try {
        return await cancelRun(app.db, req.params.id, req.log);
      } catch (err) {
        return sendRdError(req, reply, err);
      }
    },
  );
}
