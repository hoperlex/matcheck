/**
 * Справочник категорий сортировки (Администрирование → Категории сортировки).
 * Два уровня: категория → подкатегория. Удаления нет.
 *
 * Только admin: страница в NEVER_GRANTABLE, маршруты ещё и под authorize('admin').
 * Логика и правила уровней — в domain/sort-categories: пишущая транзакция берёт
 * advisory-замок справочника первой командой. Ответы с кодом ошибки: 404 — записи
 * нет, 409 — занятый код, 422 — нарушено правило справочника (код — в `error`).
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  ErrorResponseSchema,
  SortCategoriesResponseSchema,
  SortCategoryCreateSchema,
  SortCategoryPatchSchema,
  SortCategorySchema,
} from '@matcheck/contracts';
import {
  createSortCategory,
  listSortCategories,
  patchSortCategory,
  SORT_CATEGORY_ERROR_STATUS,
  SortCategoryError,
} from '../../domain/sort-categories/service.js';
import { asZod } from '../../lib/fastify.js';

const IdParams = z.object({ id: z.string().uuid() });

function sendDomainError(reply: FastifyReply, err: unknown) {
  if (err instanceof SortCategoryError) {
    return reply
      .code(SORT_CATEGORY_ERROR_STATUS[err.code])
      .send({ error: err.code, message: err.message });
  }
  throw err;
}

export async function sortCategoryRoutes(rawApp: FastifyInstance): Promise<void> {
  const app = asZod(rawApp);
  const guard = [app.authenticate, app.authorize('admin')];

  app.get(
    '/api/v1/admin/sort-categories',
    { preHandler: guard, schema: { response: { 200: SortCategoriesResponseSchema } } },
    async () => ({ items: await listSortCategories(app.db) }),
  );

  app.post(
    '/api/v1/admin/sort-categories',
    {
      preHandler: guard,
      schema: {
        body: SortCategoryCreateSchema,
        response: {
          201: SortCategorySchema,
          400: ErrorResponseSchema,
          409: ErrorResponseSchema,
          422: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      try {
        const created = await createSortCategory(app.db, req.user!.id, req.body);
        return reply.code(201).send(created);
      } catch (err) {
        return sendDomainError(reply, err);
      }
    },
  );

  app.patch(
    '/api/v1/admin/sort-categories/:id',
    {
      preHandler: guard,
      schema: {
        params: IdParams,
        body: SortCategoryPatchSchema,
        response: {
          200: SortCategorySchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          422: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      try {
        return await patchSortCategory(app.db, req.user!.id, req.params.id, req.body);
      } catch (err) {
        return sendDomainError(reply, err);
      }
    },
  );
}
