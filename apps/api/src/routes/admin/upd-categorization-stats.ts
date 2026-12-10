/**
 * Сводка автокатегоризации УПД для тестового запуска: `GET /api/v1/admin/upd-categorization/stats`.
 * Блок admin в «Настройках» → «Сортировка строк (бета)»: счётчики документов и строк, затраты и
 * последние документы очереди со ссылками на их приёмки. Только чтение, живых вызовов модели нет.
 *
 * Права: только admin (authorize в маршруте), как «Повторить» и «Группы (бета)» (решение владельца
 * В4 от 08.12.2026). В матрице — `always`, галочкой не выдаётся.
 */
import type { FastifyInstance } from 'fastify';
import {
  UpdCategorizationStatsQuerySchema,
  UpdCategorizationStatsSchema,
} from '@matcheck/contracts';
import { getCategorizationStats } from '../../domain/upd-categorization/stats.js';
import { asZod } from '../../lib/fastify.js';

export async function updCategorizationStatsRoutes(rawApp: FastifyInstance): Promise<void> {
  const app = asZod(rawApp);

  app.get(
    '/api/v1/admin/upd-categorization/stats',
    {
      preHandler: [app.authenticate, app.authorize('admin')],
      schema: {
        querystring: UpdCategorizationStatsQuerySchema,
        response: { 200: UpdCategorizationStatsSchema },
      },
    },
    async (req) => getCategorizationStats(app.db, req.query),
  );
}
