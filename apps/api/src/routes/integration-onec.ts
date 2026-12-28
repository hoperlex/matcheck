/**
 * Машинный канал выгрузки приёмок в 1С: /api/v1/integration/1c/*.
 *
 * Авторизация — machine-токен сервисной учётки (plugins/auth.ts, ветка
 * INTEGRATION_ROUTE_PREFIX); req.user здесь не бывает, права — scope учётки.
 * Протокол обмена (очередь → пачка → загрузка → подтверждение) — в
 * docs/ONEC_API.md.
 */
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  ErrorResponseSchema,
  OnecAckRequestSchema,
  OnecAckResponseSchema,
  OnecDeliveryBatchResponseSchema,
  OnecDeliverySchema,
  OnecQueueQuerySchema,
  OnecQueueResponseSchema,
  OnecDeliveryV3BatchResponseSchema,
  OnecDeliveryV3Schema,
} from '@matcheck/contracts';
import { SCOPE_ONEC_ACK, SCOPE_ONEC_READ } from '../domain/auth/service-accounts.js';
import { applyAcks, DELIVERY_ACKS } from '../domain/onec/ack.js';
import { runDetectionPass } from '../domain/onec/detection.js';
import { readEdoXml } from '../domain/onec/edo-xml.js';
import { deliveryIdByDisplayId, readDeliveries } from '../domain/onec/export-read.js';
import { listQueue, parseExportSince, QueueCursorError } from '../domain/onec/queue.js';
import { listQueueV3, onecVisibilityV3, readDeliveriesV3 } from '../domain/onec/v3.js';
import { sql as drSql } from 'drizzle-orm';
import { resolveEdoMatchFile } from '../domain/edo/edo-match-file.js';
import { getObject } from '../domain/storage/s3.signer.js';
import { clientIpOf } from '../lib/client-ip.js';
import { loadEnv } from '../lib/env.js';
import { asZod } from '../lib/fastify.js';

export type OnecRoutesOptions = {
  /** Сырое значение ONEC_EXPORT_SINCE; параметр для тестов (loadEnv кэширует). */
  exportSince?: () => string | undefined;
  windowDays?: () => number;
  /** Чтение объекта S3 — для тестов отказа хранилища. */
  readObject?: (key: string, signal: AbortSignal) => Promise<Buffer>;
  /** Версия тела (ONEC_PAYLOAD_VERSION); параметр для тестов. */
  payloadVersion?: () => 2 | 3;
};

const BATCH_MAX = 50;
/** Файл ручной УПД: загрузка ограничена 10 МБ (server.ts), с запасом. */
const LEGAL_FILE_MAX_BYTES = 20 * 1024 * 1024;
const LEGAL_FILE_READ_DEADLINE_MS = 15_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const principalKey = (req: FastifyRequest): string => req.serviceAccount?.id ?? clientIpOf(req);

export async function integrationOnecRoutes(
  rawApp: FastifyInstance,
  opts: OnecRoutesOptions = {},
): Promise<void> {
  const app = asZod(rawApp);
  const exportSince = opts.exportSince ?? (() => loadEnv().ONEC_EXPORT_SINCE);
  const windowDays = opts.windowDays ?? (() => loadEnv().ONEC_CHANGE_WINDOW_DAYS);
  const payloadVersion = opts.payloadVersion ?? (() => loadEnv().ONEC_PAYLOAD_VERSION);
  const read = app.requireScope(SCOPE_ONEC_READ);
  const ack = app.requireScope(SCOPE_ONEC_ACK);

  // ── Очередь ──
  app.get(
    '/api/v1/integration/1c/deliveries/queue',
    {
      preHandler: [read],
      config: { rateLimit: { max: 30, timeWindow: '1 minute', keyGenerator: principalKey } },
      schema: {
        querystring: OnecQueueQuerySchema,
        response: {
          200: OnecQueueResponseSchema,
          400: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const since = parseExportSince(exportSince());
      if (!since) {
        return reply.code(503).send({
          error: 'not_configured',
          message: 'Дата начала выгрузки (ONEC_EXPORT_SINCE) не задана или не разбирается',
        });
      }
      // Проход поиска изменений — только на первой странице: следующие страницы
      // читают сохранённое состояние, иначе порядок плыл бы прямо под обходом.
      const version = payloadVersion();
      if (!req.query.cursor) {
        const pass = await runDetectionPass(app.db, { windowDays: windowDays(), payloadVersion: version });
        req.log.info({ onecDetection: pass, clientId: req.serviceAccount?.clientId }, 'onec detection pass');
      }
      try {
        // Версия 3 — только приёмки с ② «Проверено» диспетчером (domain/onec/v3.ts).
        const page = await (version === 3 ? listQueueV3 : listQueue)(app.db, {
          since,
          limit: req.query.limit,
          cursor: req.query.cursor,
          confirmedBefore: req.query.confirmedBefore,
        });
        return { ...page, generatedAt: new Date().toISOString() };
      } catch (err) {
        if (err instanceof QueueCursorError) {
          return reply.code(400).send({ error: 'invalid_cursor' });
        }
        throw err;
      }
    },
  );

  // ── Пачка ──
  app.get(
    '/api/v1/integration/1c/deliveries',
    {
      preHandler: [read],
      config: { rateLimit: { max: 120, timeWindow: '1 minute', keyGenerator: principalKey } },
      schema: {
        querystring: z.object({ ids: z.string().min(1).max(BATCH_MAX * 37) }),
        response: {
          200: z.union([OnecDeliveryBatchResponseSchema, OnecDeliveryV3BatchResponseSchema]),
          400: ErrorResponseSchema,
        },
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
      return payloadVersion() === 3 ? readDeliveriesV3(app.db, ids) : readDeliveries(app.db, ids);
    },
  );

  // ── Одна приёмка ──
  const readOne = async (id: string) => {
    const result =
      payloadVersion() === 3 ? await readDeliveriesV3(app.db, [id]) : await readDeliveries(app.db, [id]);
    return { item: result.items[0] ?? null, state: result.missing[0]?.state ?? 'not_found' };
  };

  /** Версия 3: файлы УПД — только у приёмок, видных 1С (② или ack; onecVisibilityV3). */
  const hiddenV3 = async (id: string): Promise<boolean> =>
    payloadVersion() === 3 && (await onecVisibilityV3(app.db, [id])).get(id) === false;

  app.get(
    '/api/v1/integration/1c/deliveries/:id',
    {
      preHandler: [read],
      config: { rateLimit: { max: 120, timeWindow: '1 minute', keyGenerator: principalKey } },
      schema: {
        params: z.object({ id: z.string().uuid() }),
        response: { 200: z.union([OnecDeliverySchema, OnecDeliveryV3Schema]), 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const { item, state } = await readOne(req.params.id);
      if (!item) return reply.code(404).send({ error: state });
      return item;
    },
  );

  app.get(
    '/api/v1/integration/1c/deliveries/by-number/:displayId',
    {
      preHandler: [read],
      config: { rateLimit: { max: 120, timeWindow: '1 minute', keyGenerator: principalKey } },
      schema: {
        params: z.object({ displayId: z.coerce.number().int().positive() }),
        response: { 200: z.union([OnecDeliverySchema, OnecDeliveryV3Schema]), 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const id = await deliveryIdByDisplayId(app.db, req.params.displayId);
      if (!id) return reply.code(404).send({ error: 'not_found' });
      const { item, state } = await readOne(id);
      if (!item) return reply.code(404).send({ error: state });
      return item;
    },
  );

  // ── Файл УПД, загруженной вручную вместо ЭДО (версия 3) ──
  // Оригинал как загрузили: PDF, скан, фото, Excel или XML. Только юридические
  // УПД, загруженные вручную (0165); УПД ЭДО — маршрутом XML ниже.
  app.get(
    '/api/v1/integration/1c/deliveries/:id/legal-upd/:matchId/file',
    {
      preHandler: [read],
      config: { rateLimit: { max: 120, timeWindow: '1 minute', keyGenerator: principalKey } },
      schema: {
        params: z.object({ id: z.string().uuid(), matchId: z.string().uuid() }),
        response: {
          200: z.custom<Buffer>((value) => Buffer.isBuffer(value)),
          404: ErrorResponseSchema,
          413: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      if (await hiddenV3(req.params.id)) return reply.code(404).send({ error: 'not_verified' });
      const [legal] = [
        ...(await app.db.execute(drSql`
          select 1 as ok from delivery_edo_matches m
            join source_documents sd on sd.id = m.source_document_id
           where m.id = ${req.params.matchId} and m.delivery_id = ${req.params.id}
             and sd.legal_upload_delivery_id is not null`)),
      ];
      if (!legal) return reply.code(404).send({ error: 'not_found' });
      const resolved = await resolveEdoMatchFile(app.db, req.params.id, req.params.matchId);
      if (resolved.kind !== 'ok') return reply.code(404).send({ error: resolved.kind });
      const { file } = resolved;
      // Файл держится в памяти целиком — размер до чтения; загрузка ограничена 10 МБ.
      if (file.sizeBytes !== null && file.sizeBytes > LEGAL_FILE_MAX_BYTES) {
        return reply.code(413).send({ error: 'too_large' });
      }
      let buffer: Buffer;
      try {
        const readFile = opts.readObject ?? ((key, signal) => getObject(key, { signal }));
        buffer = await readFile(file.s3Key, AbortSignal.timeout(LEGAL_FILE_READ_DEADLINE_MS));
      } catch {
        reply.header('retry-after', '30');
        return reply.code(503).send({ error: 'storage_failed', message: 'Хранилище недоступно, повторите позже' });
      }
      reply
        .code(200)
        .header('content-type', file.mimeType || 'application/octet-stream')
        .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.filename)}`)
        .header('x-content-sha256', createHash('sha256').update(buffer).digest('hex'))
        .header('x-content-type-options', 'nosniff');
      return reply.send(buffer);
    },
  );

  // ── XML УПД из ЭДО ──
  app.get(
    '/api/v1/integration/1c/deliveries/:id/edo/:matchId/xml',
    {
      preHandler: [read],
      config: { rateLimit: { max: 120, timeWindow: '1 minute', keyGenerator: principalKey } },
      schema: {
        params: z.object({ id: z.string().uuid(), matchId: z.string().uuid() }),
        response: {
          // Только для типов: Buffer Fastify отдаёт как есть, мимо сериализатора.
          200: z.custom<Buffer>((value) => Buffer.isBuffer(value)),
          404: ErrorResponseSchema,
          413: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      if (await hiddenV3(req.params.id)) return reply.code(404).send({ error: 'not_verified' });
      const result = await readEdoXml(app.db, req.params.id, req.params.matchId, {
        read: opts.readObject,
      });
      switch (result.kind) {
        case 'not_found':
        case 'file_not_found':
          return reply.code(404).send({ error: result.kind });
        case 'too_large':
          return reply.code(413).send({ error: 'too_large' });
        case 'storage_failed':
          reply.header('retry-after', '30');
          return reply.code(503).send({ error: 'storage_failed', message: 'Хранилище недоступно, повторите позже' });
        case 'ok':
          reply
            .code(200)
            .header('content-type', `application/xml; charset=${result.charset}`)
            .header(
              'content-disposition',
              `attachment; filename*=UTF-8''${encodeURIComponent(result.filename)}`,
            )
            .header('x-content-sha256', createHash('sha256').update(result.buffer).digest('hex'))
            .header('x-content-type-options', 'nosniff');
          return reply.send(result.buffer);
      }
    },
  );

  // ── Подтверждение ──
  app.post(
    '/api/v1/integration/1c/deliveries/ack',
    {
      preHandler: [ack],
      config: { rateLimit: { max: 120, timeWindow: '1 minute', keyGenerator: principalKey } },
      schema: {
        body: OnecAckRequestSchema,
        response: { 200: OnecAckResponseSchema },
      },
    },
    async (req) => {
      const results = await applyAcks(app.db, req.body.items, req.serviceAccount?.id ?? null, DELIVERY_ACKS);
      return { results };
    },
  );
}
