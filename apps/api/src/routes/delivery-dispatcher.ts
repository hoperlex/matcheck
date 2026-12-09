/**
 * Два этапа диспетчера: состояние для карточки и ② «Проверено»
 * (domain/dispatcher/stages.ts). ① «УПД есть» — PATCH …/dispatcher-check в
 * deliveries.ts. Права — как у ①: действие «Проверка» по приёмкам.
 */
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  DispatcherStateSchema,
  DispatcherVerifyRequestSchema,
  ErrorResponseSchema,
} from '@matcheck/contracts';
import { asZod } from '../lib/fastify.js';
import { edoExportDocuments } from '../db/schema.js';
import { readExportItems } from '../domain/edo/linked-edo-items.js';
import { indexExportLinesQuietly } from '../domain/edo/export-line-index.js';
import {
  dispatcherState,
  DispatcherVerifyError,
  revokeVerification,
  verifyDelivery,
} from '../domain/dispatcher/stages.js';
import type { ReadExportLines } from '../domain/dispatcher/verified-body.js';
import { publishEvent } from './events.js';

export function registerDeliveryDispatcherRoutes(rawApp: FastifyInstance): void {
  const app = asZod(rawApp);

  app.get(
    '/api/v1/deliveries/:id/dispatcher',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager', 'monitor')],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        response: { 200: DispatcherStateSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const state = await dispatcherState(app.db, req.params.id);
      if (!state) return reply.code(404).send({ error: 'not_found' });
      return state;
    },
  );

  app.post(
    '/api/v1/deliveries/:id/dispatcher-verify',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager', 'monitor')],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        body: DispatcherVerifyRequestSchema,
        response: {
          200: DispatcherStateSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
          422: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      // Строки УПД реестра — тем же чтением, что таблица в карточке (S3, срок 15 с).
      const readExport: ReadExportLines = async (edo) => {
        const [doc] = await app.db
          .select({
            id: edoExportDocuments.id,
            status: edoExportDocuments.status,
            s3Key: edoExportDocuments.s3Key,
            sizeBytes: edoExportDocuments.sizeBytes,
            linesIndexedAt: edoExportDocuments.linesIndexedAt,
          })
          .from(edoExportDocuments)
          .where(eq(edoExportDocuments.id, edo.exportDocumentId!))
          .limit(1);
        if (!doc) return { state: 'storage_failed', totals: null, reasons: [], items: [] };
        const result = await readExportItems(doc, { log: req.log });
        // Индекс строк — лениво, раз на документ; сбой только в лог.
        await indexExportLinesQuietly(app.db, doc, result, req.log);
        return result;
      };
      try {
        const result = await verifyDelivery(app.db, {
          deliveryId: req.params.id,
          expectedFingerprint: req.body.expectedFingerprint,
          actorUserId: req.user?.id ?? null,
          readExport,
        });
        if (result.changed) {
          publishEvent(app, {
            type: 'delivery_updated',
            entityId: req.params.id,
            siteId: result.siteId,
            ts: new Date().toISOString(),
          });
        }
      } catch (err) {
        if (err instanceof DispatcherVerifyError) {
          if (err.status === 503) reply.header('retry-after', '30');
          return reply.code(err.status).send({ error: err.code, message: err.message });
        }
        throw err;
      }
      const state = await dispatcherState(app.db, req.params.id);
      if (!state) return reply.code(404).send({ error: 'not_found' });
      return state;
    },
  );

  app.delete(
    '/api/v1/deliveries/:id/dispatcher-verify',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager', 'monitor')],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        response: { 200: DispatcherStateSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const result = await revokeVerification(app.db, {
        deliveryId: req.params.id,
        actorUserId: req.user?.id ?? null,
      });
      if (!result) return reply.code(404).send({ error: 'not_found' });
      if (result.changed) {
        publishEvent(app, {
          type: 'delivery_updated',
          entityId: req.params.id,
          siteId: result.siteId,
          ts: new Date().toISOString(),
        });
      }
      const state = await dispatcherState(app.db, req.params.id);
      if (!state) return reply.code(404).send({ error: 'not_found' });
      return state;
    },
  );
}
