/**
 * Заготовка «На сортировку»: сортировщик строк таблиц, распознанных RD, не
 * подключён. Маршрут разбирает тело общей схемой `SortingRequestSchema`
 * (невалидное — 400) и пока отвечает 501. Права: вне матрицы (`always`) и под
 * authorize('admin').
 */
import type { FastifyInstance } from 'fastify';
import {
  ErrorResponseSchema,
  SortingRequestSchema,
  SortingResponseSchema,
} from '@matcheck/contracts';
import { asZod } from '../../lib/fastify.js';

export async function sortingRoutes(rawApp: FastifyInstance): Promise<void> {
  const app = asZod(rawApp);
  const guard = [app.authenticate, app.authorize('admin')];

  app.post(
    '/api/v1/admin/sorting/run',
    {
      preHandler: guard,
      config: { expectedNotImplemented: true },
      schema: {
        body: SortingRequestSchema,
        response: {
          200: SortingResponseSchema,
          400: ErrorResponseSchema,
          501: ErrorResponseSchema,
        },
      },
    },
    async (_req, reply) => reply.code(501).send({ error: 'sorting_not_implemented' }),
  );
}
