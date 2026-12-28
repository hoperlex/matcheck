/**
 * Машинный канал 1С: проведённые перемещения, /api/v1/integration/1c/transfers/*.
 *
 * Протокол тот же, что у приёмок (integration-onec.ts): очередь → пачка → запись в 1С →
 * подтверждение. Очередь, данные и права — свои, приёмки этот канал не трогает.
 * Описание — docs/ONEC_API.md, раздел 13.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  ErrorResponseSchema,
  OnecAckRequestSchema,
  OnecQueueResponseSchema,
  OnecTransferAckResponseSchema,
  OnecTransferBatchResponseSchema,
  OnecTransferQueueQuerySchema,
  OnecTransferSchema,
  SCOPE_ONEC_TRANSFERS_ACK,
  SCOPE_ONEC_TRANSFERS_READ,
} from '@matcheck/contracts';
import { applyAcks, type AckTarget } from '../domain/onec/ack.js';
import { QueueCursorError } from '../domain/onec/queue.js';
import { runTransferDetection } from '../domain/onec/transfers/detection.js';
import { parseFromNumber, parseSkipSites } from '../domain/onec/transfers/eligible.js';
import { TRANSFER_HASH_VERSIONS } from '../domain/onec/transfers/hash.js';
import { listTransferQueue } from '../domain/onec/transfers/queue.js';
import { readTransfers, transferIdByDisplayId } from '../domain/onec/transfers/read.js';
import { clientIpOf } from '../lib/client-ip.js';
import { loadEnv } from '../lib/env.js';
import { asZod } from '../lib/fastify.js';

export type OnecTransferRoutesOptions = {
  /** Сырые значения ONEC_TRANSFERS_*; параметры для тестов (loadEnv кэширует). */
  fromNumber?: () => string | undefined;
  skipSites?: () => string | undefined;
};

const BATCH_MAX = 50;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const TRANSFER_ACKS: AckTarget<'unknown_transfer'> = {
  table: 'transfer_onec_exports',
  idColumn: 'transfer_id',
  hashVersions: TRANSFER_HASH_VERSIONS,
  unknown: 'unknown_transfer',
  lookup: (id) => sql`
    select (select display_id::text from transfers where id = ${id}::uuid) as display_id,
           exists (select 1 from transfers where id = ${id}::uuid)
           or exists (select 1 from transfer_onec_exports where transfer_id = ${id}::uuid) as known`,
  tracksServed: true,
};

const principalKey = (req: FastifyRequest): string => req.serviceAccount?.id ?? clientIpOf(req);

export async function integrationOnecTransferRoutes(
  rawApp: FastifyInstance,
  opts: OnecTransferRoutesOptions = {},
): Promise<void> {
  const app = asZod(rawApp);
  const fromNumber = opts.fromNumber ?? (() => loadEnv().ONEC_TRANSFERS_FROM_NUMBER);
  const skipSites = opts.skipSites ?? (() => loadEnv().ONEC_TRANSFERS_SKIP_SITES);
  const read = app.requireScope(SCOPE_ONEC_TRANSFERS_READ);
  const ack = app.requireScope(SCOPE_ONEC_TRANSFERS_ACK);
  const dataLimit = { rateLimit: { max: 120, timeWindow: '1 minute', keyGenerator: principalKey } };

  app.get(
    '/api/v1/integration/1c/transfers/queue',
    {
      preHandler: [read],
      config: { rateLimit: { max: 30, timeWindow: '1 minute', keyGenerator: principalKey } },
      schema: {
        querystring: OnecTransferQueueQuerySchema,
        response: { 200: OnecQueueResponseSchema, 400: ErrorResponseSchema, 503: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const from = parseFromNumber(fromNumber());
      if (from === null) {
        return reply.code(503).send({
          error: 'not_configured',
          message: 'Начальный номер перемещения (ONEC_TRANSFERS_FROM_NUMBER) не задан или не разбирается',
        });
      }
      // Поиск изменений — только на первой странице, как у приёмок.
      if (!req.query.cursor) {
        const pass = await runTransferDetection(app.db);
        req.log.info(
          { onecTransferDetection: pass, clientId: req.serviceAccount?.clientId },
          'onec transfer detection pass',
        );
      }
      try {
        const page = await listTransferQueue(app.db, {
          scope: { fromNumber: from, skipSites: parseSkipSites(skipSites()) },
          limit: req.query.limit,
          cursor: req.query.cursor,
        });
        return { ...page, generatedAt: new Date().toISOString() };
      } catch (err) {
        if (err instanceof QueueCursorError) return reply.code(400).send({ error: 'invalid_cursor' });
        throw err;
      }
    },
  );

  app.get(
    '/api/v1/integration/1c/transfers',
    {
      preHandler: [read],
      config: dataLimit,
      schema: {
        querystring: z.object({ ids: z.string().min(1).max(BATCH_MAX * 37) }),
        response: { 200: OnecTransferBatchResponseSchema, 400: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const ids = req.query.ids
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (ids.length === 0 || ids.length > BATCH_MAX || !ids.every((id) => UUID_RE.test(id))) {
        return reply.code(400).send({
          error: 'invalid_ids',
          message: `ids — от 1 до ${BATCH_MAX} uuid через запятую`,
        });
      }
      return readTransfers(app.db, ids);
    },
  );

  const readOne = async (id: string) => {
    const result = await readTransfers(app.db, [id]);
    return { item: result.items[0] ?? null, state: result.missing[0]?.state ?? 'not_found' };
  };

  app.get(
    '/api/v1/integration/1c/transfers/:id',
    {
      preHandler: [read],
      config: dataLimit,
      schema: {
        params: z.object({ id: z.string().uuid() }),
        response: { 200: OnecTransferSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const { item, state } = await readOne(req.params.id);
      if (!item) return reply.code(404).send({ error: state });
      return item;
    },
  );

  app.get(
    '/api/v1/integration/1c/transfers/by-number/:displayId',
    {
      preHandler: [read],
      config: dataLimit,
      schema: {
        params: z.object({ displayId: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER) }),
        response: { 200: OnecTransferSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const id = await transferIdByDisplayId(app.db, req.params.displayId);
      if (!id) return reply.code(404).send({ error: 'not_found' });
      const { item, state } = await readOne(id);
      if (!item) return reply.code(404).send({ error: state });
      return item;
    },
  );

  app.post(
    '/api/v1/integration/1c/transfers/ack',
    {
      preHandler: [ack],
      config: dataLimit,
      schema: { body: OnecAckRequestSchema, response: { 200: OnecTransferAckResponseSchema } },
    },
    async (req) => ({
      results: await applyAcks(app.db, req.body.items, req.serviceAccount?.id ?? null, TRANSFER_ACKS),
    }),
  );
}
