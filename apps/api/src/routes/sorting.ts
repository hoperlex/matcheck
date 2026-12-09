/**
 * Сортировка строк по справочнику «Категории материалов» (бета, план
 * `temp/material-groups/plan.md`, ред. 7, разделы 6–8): `POST /api/v1/sorting/run`.
 *
 * Строки: `target` (позиции документа или извлечения в окне RD — берёт сервер) или `rows`
 * (выбранные позиции окна RD). Справочник — только с сервера: категории от клиента не
 * принимаются. Ответ — `{ classification }`, ничего не сохраняется.
 *
 * Права: только admin (решение владельца В4 от 08.12.2026: «Группы (бета)» остаются пробным
 * прогоном для администратора; ранее было открыто и manager). `always` в
 * lib/permissions/route-map.ts, matrixOnly: NO — галочкой не выдаётся: строки уходят во
 * внешний сервис. `?debug=1` — сырые вызовы OpenRouter, тоже только admin.
 *
 * Ответы об ошибках — `{ error, message }`: 409 `sorting_disabled` (выключено в
 * «Настройках»), 404 `not_found`, 422 `sorting_no_rows` / `sorting_no_result` /
 * `sorting_too_many_rows`. Нет ключа OpenRouter или сбой вызова — 200 с блоком
 * `status: 'error' | 'partial'` и `error.message`.
 */
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import {
  ErrorResponseSchema,
  SORTING_MAX_ROWS,
  SortingRunQuerySchema,
  SortingRunRequestSchema,
  SortingRunResponseSchema,
} from '@matcheck/contracts';
import { rdExtractionRequests, sourceDocuments } from '../db/schema.js';
import { loadRdRunRows, loadSourceDocumentRows } from '../domain/sorting/rows.js';
import { isSortingEnabled, runSorting, type SortingSource } from '../domain/sorting/service.js';
import type { SortRowInput } from '../domain/sorting/sorter.js';
import { sourceDocumentVisible } from '../lib/contractor-scope.js';
import { asZod } from '../lib/fastify.js';

export const SORTING_DISABLED_MESSAGE = 'Сортировка строк выключена в «Настройках»';

export async function sortingRoutes(rawApp: FastifyInstance): Promise<void> {
  const app = asZod(rawApp);

  app.post(
    '/api/v1/sorting/run',
    {
      preHandler: [app.authenticate, app.authorize('admin')],
      schema: {
        querystring: SortingRunQuerySchema,
        body: SortingRunRequestSchema,
        response: {
          200: SortingRunResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
          422: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      if (!(await isSortingEnabled())) {
        return reply
          .code(409)
          .send({ error: 'sorting_disabled', message: SORTING_DISABLED_MESSAGE });
      }
      const body = req.body;
      let rows: SortRowInput[];
      let source: SortingSource;

      if ('rows' in body) {
        rows = body.rows;
        source = 'rows';
      } else if (body.target.kind === 'source_document') {
        const [sd] = await app.db
          .select({
            siteId: sourceDocuments.siteId,
            contractorId: sourceDocuments.contractorId,
            recipientSource: sourceDocuments.recipientSource,
            isTechnical: sourceDocuments.isTechnical,
          })
          .from(sourceDocuments)
          .where(eq(sourceDocuments.id, body.target.id))
          .limit(1);
        if (!sd || !(await sourceDocumentVisible(app, req.user, sd))) {
          return reply.code(404).send({ error: 'not_found', message: 'Документ не найден' });
        }
        rows = await loadSourceDocumentRows(app.db, body.target.id);
        source = 'source_document';
      } else {
        const [run] = await app.db
          .select({ id: rdExtractionRequests.id })
          .from(rdExtractionRequests)
          .where(eq(rdExtractionRequests.id, body.target.id))
          .limit(1);
        if (!run) {
          return reply.code(404).send({ error: 'not_found', message: 'Прогон RD не найден' });
        }
        const attempt = await loadRdRunRows(app.db, run.id, body.target.attemptNo);
        if (!attempt) {
          return reply.code(422).send({
            error: 'sorting_no_result',
            message:
              body.target.attemptNo === undefined
                ? 'У прогона нет завершённого извлечения с результатом'
                : `У попытки ${body.target.attemptNo} нет результата извлечения`,
          });
        }
        rows = attempt.rows;
        source = 'rd_run';
      }

      if (rows.length === 0) {
        return reply
          .code(422)
          .send({ error: 'sorting_no_rows', message: 'Нет позиций для сортировки' });
      }
      if (rows.length > SORTING_MAX_ROWS) {
        return reply.code(422).send({
          error: 'sorting_too_many_rows',
          message: `Позиций ${rows.length} — больше ${SORTING_MAX_ROWS} за один запрос`,
        });
      }

      const classification = await runSorting({
        db: app.db,
        rows,
        debug: req.query.debug === '1' && req.user?.role === 'admin',
        source,
        log: req.log,
      });
      return { classification };
    },
  );
}
