import type { FastifyInstance } from 'fastify';
import { siteScopeCondition, siteScopeOf } from '../lib/site-scope.js';
import { and, desc, eq, ilike, or, sql as drSql } from 'drizzle-orm';
import { dateRangeConditions } from '../lib/date-range.js';
import { z } from 'zod';
import { asZod } from '../lib/fastify.js';
import { escapeLike } from '../lib/like.js';
import { publishEvent } from './events.js';
import {
  MaterialJournalResponseSchema,
  MaterialListResponseSchema,
  MaterialSchema,
  MaterialUpsertSchema,
  ErrorResponseSchema,
} from '@matcheck/contracts';
import {
  counterparties,
  deliveries,
  deliveryItems,
  deliverySources,
  materials,
  sourceDocuments,
  suppliers,
} from '../db/schema.js';
import { resolveStatusId } from '../domain/statuses/lookup.js';

const ListQuerySchema = z.object({
  q: z.string().optional(),
  limit: z.coerce.number().int().positive().max(200).default(50),
  offset: z.coerce.number().int().nonnegative().default(0),
});

const JournalQuerySchema = z.object({
  q: z.string().trim().min(1).max(200).optional(),
  supplierId: z.string().uuid().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  limit: z.coerce.number().int().positive().max(200).default(50),
  offset: z.coerce.number().int().nonnegative().default(0),
});

function row(m: typeof materials.$inferSelect) {
  return {
    id: m.id,
    code: m.code,
    name: m.name,
    unit: m.unit,
    createdAt: m.createdAt.toISOString(),
    updatedAt: m.updatedAt.toISOString(),
  };
}

export async function materialRoutes(rawApp: FastifyInstance): Promise<void> {
  const app = asZod(rawApp);

  app.get(
    '/api/v1/materials/journal',
    {
      // Журнал всех выданных материалов по всем приёмкам, без скоупа. Раздел
      // «История» подрядчику недоступен — закрываем (403).
      preHandler: [app.authenticate, app.authorize('admin', 'manager', 'inspector_kpp', 'monitor')],
      schema: {
        querystring: JournalQuerySchema,
        response: { 200: MaterialJournalResponseSchema },
      },
    },
    async (req) => {
      const { q, supplierId, from, to, limit, offset } = req.query;
      const filledStatusId = await resolveStatusId(app, 'delivery', 'filled');
      // Повторное оформление перемещения (0172) — только для сверки, в журнал не идёт.
      const conditions = [eq(deliveries.statusId, filledStatusId), eq(deliveries.transferDuplicate, false)];
      if (q) {
        const like = escapeLike(q);
        conditions.push(
          or(
            ilike(deliveryItems.nameRaw, `%${like}%`),
            ilike(materials.name, `%${like}%`),
          )!,
        );
      }
      if (supplierId) {
        // Фильтр по поставщику работает и для исторических УПД (FK на
        // counterparties через supplier_id), и для новых распознанных
        // (FK на suppliers через supplier_directory_id) — см. миграцию 0064.
        conditions.push(
          or(
            eq(sourceDocuments.supplierId, supplierId),
            eq(sourceDocuments.supplierDirectoryId, supplierId),
          )!,
        );
      }
      // Границы включительные с обеих сторон — журнал принимает from/to как
      // дни (YYYY-MM-DD), клиент не досылает начало следующего дня.
      conditions.push(
        ...dateRangeConditions(deliveries.arrivedAt, from, to, { toInclusive: true }),
      );
      // Наблюдатель — только приёмки своих объектов. Остальные роли — как было
      // (журнал без скоупа, см. комментарий у preHandler).
      const siteScope = siteScopeOf(req.user);
      if (siteScope) conditions.push(siteScopeCondition(siteScope, deliveries.siteId));

      const where = and(...conditions);

      const rows = await app.db
        .select({
          itemId: deliveryItems.id,
          deliveryId: deliveries.id,
          materialId: deliveryItems.materialId,
          materialName: materials.name,
          nameRaw: deliveryItems.nameRaw,
          unit: deliveryItems.unit,
          qtyPlanned: deliveryItems.qtyPlanned,
          qtyActual: deliveryItems.qtyActual,
          arrivedAt: deliveries.arrivedAt,
          // Поставщик может приходить либо из counterparties (исторические УПД),
          // либо из suppliers (новые распознанные после миграции 0064).
          // COALESCE собирает имя из обоих источников. supplierId — это id
          // соответствующей записи в той таблице, откуда взято имя.
          supplierId: drSql<string | null>`COALESCE(${suppliers.id}, ${counterparties.id})`,
          supplierName: drSql<string | null>`COALESCE(${suppliers.name}, ${counterparties.name})`,
          sourceDocumentId: sourceDocuments.id,
          docNumber: sourceDocuments.docNumber,
          docDate: sourceDocuments.docDate,
        })
        .from(deliveryItems)
        .innerJoin(deliveries, eq(deliveries.id, deliveryItems.deliveryId))
        .leftJoin(materials, eq(materials.id, deliveryItems.materialId))
        .leftJoin(deliverySources, eq(deliverySources.deliveryId, deliveries.id))
        .leftJoin(sourceDocuments, eq(sourceDocuments.id, deliverySources.sourceDocumentId))
        .leftJoin(counterparties, eq(counterparties.id, sourceDocuments.supplierId))
        .leftJoin(suppliers, eq(suppliers.id, sourceDocuments.supplierDirectoryId))
        .where(where)
        .orderBy(desc(deliveries.arrivedAt))
        .limit(limit)
        .offset(offset);

      const [{ count } = { count: 0 }] = await app.db
        .select({ count: drSql<number>`count(*)::int` })
        .from(deliveryItems)
        .innerJoin(deliveries, eq(deliveries.id, deliveryItems.deliveryId))
        .leftJoin(materials, eq(materials.id, deliveryItems.materialId))
        .leftJoin(deliverySources, eq(deliverySources.deliveryId, deliveries.id))
        .leftJoin(sourceDocuments, eq(sourceDocuments.id, deliverySources.sourceDocumentId))
        .leftJoin(counterparties, eq(counterparties.id, sourceDocuments.supplierId))
        .leftJoin(suppliers, eq(suppliers.id, sourceDocuments.supplierDirectoryId))
        .where(where);

      return {
        items: rows.map((r) => ({
          id: `${r.itemId}:${r.sourceDocumentId ?? 'none'}`,
          deliveryId: r.deliveryId,
          materialId: r.materialId,
          materialName: r.materialName ?? r.nameRaw,
          unit: r.unit,
          qty: r.qtyActual ?? r.qtyPlanned ?? '0',
          supplierId: r.supplierId,
          supplierName: r.supplierName,
          sourceDocumentId: r.sourceDocumentId,
          docNumber: r.docNumber,
          docDate: r.docDate ? r.docDate.toISOString().slice(0, 10) : null,
          arrivedAt: r.arrivedAt ? r.arrivedAt.toISOString() : null,
        })),
        total: count,
      };
    },
  );

  app.get(
    '/api/v1/materials',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager', 'inspector_kpp', 'monitor')],
      schema: { querystring: ListQuerySchema, response: { 200: MaterialListResponseSchema } },
    },
    async (req) => {
      const { q, limit, offset } = req.query;
      const like = q ? escapeLike(q) : '';
      const where = q
        ? or(ilike(materials.name, `%${like}%`), ilike(materials.code, `${like}%`))
        : undefined;
      const rows = await app.db
        .select()
        .from(materials)
        .where(where)
        .orderBy(materials.name)
        .limit(limit)
        .offset(offset);
      const [{ count } = { count: 0 }] = await app.db
        .select({ count: drSql<number>`count(*)::int` })
        .from(materials)
        .where(where);
      return { items: rows.map(row), total: count };
    },
  );

  app.post(
    '/api/v1/materials',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: { body: MaterialUpsertSchema, response: { 201: MaterialSchema } },
    },
    async (req, reply) => {
      const [created] = await app.db.insert(materials).values(req.body).returning();
      if (!created) throw new Error('insert failed');
      reply.code(201);
      return row(created);
    },
  );

  app.patch(
    '/api/v1/materials/:id',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        body: MaterialUpsertSchema.partial(),
        response: { 200: MaterialSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const [updated] = await app.db
        .update(materials)
        .set({ ...req.body, updatedAt: new Date() })
        .where(eq(materials.id, req.params.id))
        .returning();
      if (!updated) return reply.code(404).send({ error: 'not_found' });
      // SSE: мобила слушает material_updated и дёргает /sync — иначе
      // переименование/правки материала долетают только через periodic
      // Worker.
      publishEvent(app, {
        type: 'material_updated',
        entityId: updated.id,
        ts: new Date().toISOString(),
      });
      return row(updated);
    },
  );

  app.delete(
    '/api/v1/materials/:id',
    {
      preHandler: [app.authenticate, app.authorize('admin')],
      schema: { params: z.object({ id: z.string().uuid() }) },
    },
    async (req, reply) => {
      const deleted = await app.db
        .delete(materials)
        .where(eq(materials.id, req.params.id))
        .returning({ id: materials.id });
      if (deleted.length === 0) return reply.code(404).send({ error: 'not_found' });
      return { ok: true };
    },
  );
}
