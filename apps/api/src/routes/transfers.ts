// Заявки на перемещение между объектами (0172) — портал. Логика и транзакции — в
// domain/transfers/service.ts; здесь права, схемы и события для вкладок и планшетов.
//
// Подрядчик (этап 1d) сюда пока не допускается: его скоуп и исключение из запрета
// записи появятся отдельно, после кабинета подрядчика.

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sql } from 'drizzle-orm';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  ErrorResponseSchema,
  TransferArriveSchema,
  TransferLinkCandidatesQuerySchema,
  TransferLinkCandidatesResponseSchema,
  TransferLinkSchema,
  TransferMakePrimarySchema,
  TransferItemsImportResponseSchema,
  TRANSFER_ATTACHMENT_MAX_BYTES,
  TransferReceiveSchema,
  TransferShipSchema,
  TransferApproveSchema,
  TransferCancelSchema,
  TransferCardPreviewSchema,
  TransferConfirmSchema,
  TransferCorrectSchema,
  TransferCreateSchema,
  TransferListQuerySchema,
  TransferListResponseSchema,
  TransferPreviewResponseSchema,
  TransferPreviewSchema,
  TransferRejectSchema,
  TransferRevokeSchema,
  TransferSchema,
  TransferUpdateSchema,
} from '@matcheck/contracts';
import { createBoundedLimiter, LimiterBusyError } from '../lib/bounded-limiter.js';
import { PdfRenderError } from '../lib/pdf.js';
import { assertAnyPermission, assertPermission, grantedActions } from '../lib/permissions/assert.js';
import type { AuthUser } from '../plugins/auth.js';
import { publishEvent } from './events.js';
import {
  TransferError,
  approveTransfer,
  cancelTransfer,
  createTransfer,
  listTransfers,
  loadTransferCard,
  rejectTransfer,
  transferSites,
  transferVisible,
  updateTransfer,
  type CommandResult,
  type TransferActor,
} from '../domain/transfers/service.js';
import {
  arriveTransfer,
  confirmTransfer,
  linkCandidates,
  linkTransfer,
  receiveTransfer,
  shipTransfer,
} from '../domain/transfers/facts.js';
import { makePrimary, type CascadeTouched } from '../domain/transfers/cascade.js';
import {
  addAttachment,
  readAttachment,
  removeAttachment,
} from '../domain/transfers/attachments.js';
import { itemsTemplate, parseItemsXlsx } from '../domain/transfers/items-import.js';
import { assertMemberTransferBody } from '../domain/transfers/member.js';
import { correctTransfer, revokeTransfer } from '../domain/transfers/corrections.js';
import { previewTransfer, previewTransferCard } from '../domain/transfers/preview.js';
import { isPrintable, renderWaybillPdf, waybillFileName } from '../domain/transfers/print/waybill.js';

type MultipartFile = { filename: string; toBuffer: () => Promise<Buffer> };
type MultipartRequest = {
  file: (opts?: { limits?: { fileSize?: number; files?: number } }) => Promise<MultipartFile | undefined>;
};

/** Файл из multipart-запроса; превышение лимита — TransferError 413-подобный (400). */
async function readUpload(req: unknown, maxBytes: number): Promise<MultipartFile & { buffer: Buffer }> {
  let file: MultipartFile | undefined;
  let buffer: Buffer;
  try {
    file = await (req as MultipartRequest).file({ limits: { fileSize: maxBytes, files: 1 } });
    if (!file) throw new TransferError(400, 'no_file', 'Файл не приложен');
    buffer = await file.toBuffer();
  } catch (err) {
    const code = (err as { code?: string } | null)?.code ?? '';
    if (code === 'FST_REQ_FILE_TOO_LARGE') {
      throw new TransferError(400, 'file_too_large', 'Файл больше 20 МБ');
    }
    if (code === 'FST_INVALID_MULTIPART_CONTENT_TYPE') {
      throw new TransferError(400, 'no_file', 'Файл не приложен');
    }
    throw err;
  }
  return { ...file, buffer };
}

/** Content-Disposition с именем в UTF-8 (RFC 5987). */
function disposition(kind: 'inline' | 'attachment', fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(fileName).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

const IdParams = z.object({ id: z.string().uuid() });

const errorResponses = {
  400: ErrorResponseSchema,
  403: ErrorResponseSchema,
  404: ErrorResponseSchema,
  409: ErrorResponseSchema,
};

/**
 * После сохранения операции по заявке (upsert приёмки/отгрузки): событие заявки
 * обоим объектам и, если система оформила автоотгрузку, — событие о ней объекту
 * отправителя. Операция не по заявке — ничего.
 */
export async function notifyTransferOfOperation(
  app: FastifyInstance,
  kind: 'delivery' | 'shipment',
  operationId: string,
): Promise<void> {
  const rows = await app.db.execute<{
    transfer_id: string;
    from_site_id: string;
    to_site_id: string;
    auto_id: string | null;
  }>(sql`
    SELECT t.id AS transfer_id, t.from_site_id, t.to_site_id,
           (SELECT s.id FROM shipments s
             WHERE s.transfer_id = t.id AND s.auto_from_delivery_id IS NOT NULL
               AND s.pending_deletion_at IS NULL LIMIT 1) AS auto_id
    FROM ${kind === 'delivery' ? sql`deliveries` : sql`shipments`} o
    JOIN transfers t ON t.id = o.transfer_id
    WHERE o.id = ${operationId}`);
  const r = [...rows][0];
  if (!r) return;
  const ts = new Date().toISOString();
  for (const siteId of new Set([r.from_site_id, r.to_site_id])) {
    publishEvent(app, { type: 'transfer_updated', entityId: r.transfer_id, siteId, ts });
  }
  if (r.auto_id) {
    publishEvent(app, { type: 'shipment_updated', entityId: r.auto_id, siteId: r.from_site_id, ts });
  }
}

/**
 * После удаления или восстановления операции по заявке (одиночного или массового):
 * событие заявки обоим объектам и события о затронутых каскадом операциях —
 * автоотгрузке, помеченной, восстановленной или удалённой вместе с приёмкой.
 */
export function notifyTransferCascade(
  app: FastifyInstance,
  transfer: { id: string; fromSiteId: string; toSiteId: string } | null,
  touched: CascadeTouched,
): void {
  if (!transfer) return;
  const ts = new Date().toISOString();
  for (const siteId of new Set([transfer.fromSiteId, transfer.toSiteId])) {
    publishEvent(app, { type: 'transfer_updated', entityId: transfer.id, siteId, ts });
  }
  for (const op of touched.updated) {
    publishEvent(app, {
      type: op.kind === 'delivery' ? 'delivery_updated' : 'shipment_updated',
      entityId: op.id,
      siteId: op.siteId,
      ts,
    });
  }
  for (const op of touched.deleted) {
    publishEvent(app, {
      type: op.kind === 'delivery' ? 'delivery_deleted' : 'shipment_deleted',
      entityId: op.id,
      siteId: op.siteId,
      ts,
    });
  }
}

/**
 * Отказ перемещения (TransferError) из маршрутов приёмок и отгрузок — ответ с кодом и
 * текстом; остальные ошибки идут прежним путём. Действует только на маршруты этого
 * плагина (Fastify наследует обработчик по контексту).
 */
export function handleTransferErrors(app: FastifyInstance): void {
  app.setErrorHandler((err, _req, reply) => {
    if (!(err instanceof TransferError)) throw err;
    return reply.code(err.status).send({
      error: err.code,
      message: err.message,
      ...(err.extra ? { details: err.extra } : {}),
    });
  });
}

export async function transferRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();

  const actorOf = (req: { user?: TransferActor }): TransferActor => {
    if (!req.user) throw new TransferError(403, 'forbidden', 'Нет доступа');
    return req.user;
  };

  /** Кто смотрит: с правами из матрицы — по ним считаются кнопки карточки и счётчик. */
  const viewerOf = async (req: FastifyRequest, actor: TransferActor = actorOf(req)): Promise<TransferActor> => ({
    ...actor,
    granted: await grantedActions(req, 'operations.transfers', ['edit', 'delete', 'review']),
  });

  /** Предпросмотр, шаблон и разбор Excel ничего не пишут: нужны и новой заявке, и правке своей. */
  const assertMayFill = (req: FastifyRequest) =>
    assertAnyPermission(req, [
      { page: 'operations.transfers', action: 'create' },
      { page: 'operations.transfers', action: 'edit' },
    ]);

  const sendError = (reply: FastifyReply, err: unknown) => {
    if (err instanceof TransferError) {
      return reply.code(err.status).send({
        error: err.code,
        message: err.message,
        ...(err.extra ? { details: err.extra } : {}),
      });
    }
    throw err;
  };

  /** После изменения — событие обоим объектам: отправителю и получателю. */
  const notify = async (result: CommandResult) => {
    if (!result.changed) return;
    const sitesOf = await transferSites(app.db, result.id);
    if (!sitesOf) return;
    const ts = new Date().toISOString();
    for (const siteId of new Set([sitesOf.fromSiteId, sitesOf.toSiteId])) {
      publishEvent(app, { type: 'transfer_updated', entityId: result.id, siteId, ts });
    }
    for (const op of result.touched ?? []) {
      publishEvent(app, {
        type: op.kind === 'delivery' ? 'delivery_updated' : 'shipment_updated',
        entityId: op.id,
        siteId: op.siteId,
        ts,
      });
    }
  };

  const cardOrNotFound = async (reply: FastifyReply, id: string, actor: TransferActor) => {
    const card = await loadTransferCard(app.db, id, await viewerOf(reply.request, actor));
    if (!card) return reply.code(404).send({ error: 'not_found', message: 'Перемещение не найдено' });
    return card;
  };

  r.get(
    '/api/v1/transfers',
    {
      preHandler: [
        app.authenticate,
        // Наблюдателю — только если администратор включит ему «Перемещения» в матрице
        // (тогда плагин прав снимает этот список); скоуп — его объекты. Пользователю
        // (member) — только заявки его держателя (скоуп в domain/transfers/service.ts).
        app.authorize('admin', 'manager', 'inspector_kpp', 'monitor', 'member'),
      ],
      schema: { querystring: TransferListQuerySchema, response: { 200: TransferListResponseSchema } },
    },
    async (req) => {
      await assertPermission(req, 'operations.transfers', 'view');
      return listTransfers(app.db, req.query, await viewerOf(req));
    },
  );

  r.get(
    '/api/v1/transfers/:id',
    {
      preHandler: [
        app.authenticate,
        // Наблюдателю — только если администратор включит ему «Перемещения» в матрице
        // (тогда плагин прав снимает этот список); скоуп — его объекты. Пользователю
        // (member) — только заявки его держателя (скоуп в domain/transfers/service.ts).
        app.authorize('admin', 'manager', 'inspector_kpp', 'monitor', 'member'),
      ],
      schema: { params: IdParams, response: { 200: TransferSchema, 404: ErrorResponseSchema } },
    },
    async (req, reply) => {
      await assertPermission(req, 'operations.transfers', 'view');
      return cardOrNotFound(reply, req.params.id, actorOf(req));
    },
  );

  r.post(
    '/api/v1/transfers',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager', 'member')],
      schema: { body: TransferCreateSchema, response: { 200: TransferSchema, ...errorResponses } },
    },
    async (req, reply) => {
      await assertPermission(req, 'operations.transfers', 'create');
      const actor = actorOf(req);
      try {
        // Пользователь — только свои материалы: держатель, «откуда» и «куда» сверяет сервер.
        await assertMemberTransferBody(app, req.body, req.user!);
        const result = await createTransfer(app.db, req.body, actor);
        await notify(result);
        return cardOrNotFound(reply, result.id, actor);
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  // «Что изменится»: проверка и остатки «было → станет», ничего не пишет.
  r.post(
    '/api/v1/transfers/preview',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager', 'member')],
      schema: {
        body: TransferPreviewSchema,
        response: { 200: TransferPreviewResponseSchema, ...errorResponses },
      },
    },
    async (req, reply) => {
      await assertMayFill(req);
      try {
        await assertMemberTransferBody(app, req.body, req.user!);
        return await previewTransfer(app.db, req.body, actorOf(req));
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  r.post(
    '/api/v1/transfers/:id/preview',
    {
      preHandler: [
        app.authenticate,
        app.authorize('admin', 'manager', 'inspector_kpp', 'monitor', 'member'),
      ],
      schema: {
        params: IdParams,
        body: TransferCardPreviewSchema,
        response: { 200: TransferPreviewResponseSchema, ...errorResponses },
      },
    },
    async (req, reply) => {
      // Чужой остаток тому, кому он не положен, скрывает сам предпросмотр.
      await assertAnyPermission(req, [
        { page: 'operations.transfers', action: 'review' },
        { page: 'operations.deliveries', action: 'create' },
      ]);
      try {
        return await previewTransferCard(app.db, req.params.id, req.body, actorOf(req));
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  r.patch(
    '/api/v1/transfers/:id',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager', 'member')],
      schema: {
        params: IdParams,
        body: TransferUpdateSchema,
        response: { 200: TransferSchema, ...errorResponses },
      },
    },
    async (req, reply) => {
      await assertPermission(req, 'operations.transfers', 'edit');
      const actor = actorOf(req);
      try {
        await assertMemberTransferBody(app, req.body, req.user!);
        const result = await updateTransfer(app.db, req.params.id, req.body, actor);
        await notify(result);
        return cardOrNotFound(reply, result.id, actor);
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  const decision = <T extends z.ZodTypeAny>(
    path: string,
    body: T,
    action: 'review' | 'edit' | 'delete',
    run: (id: string, input: z.infer<T>, actor: TransferActor) => Promise<CommandResult>,
    roles: AuthUser['role'][] = ['admin', 'manager'],
  ) =>
    r.post(
      path,
      {
        preHandler: [app.authenticate, app.authorize(...roles)],
        schema: { params: IdParams, body, response: { 200: TransferSchema, ...errorResponses } },
      },
      async (req, reply) => {
        await assertPermission(req, 'operations.transfers', action);
        const actor = actorOf(req);
        const { id } = req.params as z.infer<typeof IdParams>;
        try {
          const result = await run(id, req.body as z.infer<T>, actor);
          await notify(result);
          return cardOrNotFound(reply, id, actor);
        } catch (err) {
          return sendError(reply, err);
        }
      },
    );

  // Подтверждают и отклоняют также «Мониторинг» и получатель-«Пользователь»; чью именно
  // заявку — решает сервис (decisionRefusal).
  const deciders: AuthUser['role'][] = ['admin', 'manager', 'monitor', 'member'];
  decision(
    '/api/v1/transfers/:id/approve',
    TransferApproveSchema,
    'review',
    (id, input, actor) => approveTransfer(app.db, id, input, actor),
    deciders,
  );
  decision(
    '/api/v1/transfers/:id/confirm',
    TransferConfirmSchema,
    'review',
    (id, input, actor) => confirmTransfer(app.db, id, input, actor),
    deciders,
  );
  decision(
    '/api/v1/transfers/:id/reject',
    TransferRejectSchema,
    'review',
    (id, input, actor) => rejectTransfer(app.db, id, input, actor),
    deciders,
  );
  // Подтверждённая передача на одном объекте (corrections.ts). «Мониторингу» — по выданным
  // «Редактировать» и «Удалять»: в списке ролей его нет, «Проверять» этого не открывает.
  decision('/api/v1/transfers/:id/correct', TransferCorrectSchema, 'edit', (id, input, actor) =>
    correctTransfer(app.db, id, input, actor),
  );
  decision('/api/v1/transfers/:id/revoke', TransferRevokeSchema, 'delete', (id, input, actor) =>
    revokeTransfer(app.db, id, input, actor),
  );
  // Отмена — и Пользователю: своя заявка, пока не согласована (service.ts).
  decision(
    '/api/v1/transfers/:id/cancel',
    TransferCancelSchema,
    'delete',
    (id, input, actor) => cancelTransfer(app.db, id, input, actor),
    ['admin', 'manager', 'member'],
  );

  // ─── Факты с портала (1a-II) ─────────────────────────────────────────────
  // Права — как у самих операций: отгрузку отмечает тот, кто может оформить
  // отгрузку на объекте-отправителе, приёмку — на объекте-получателе (инспектор —
  // только своего объекта, это сверяет сервис).

  const fact = <T extends z.ZodTypeAny>(
    path: string,
    body: T,
    cell: { page: 'operations.shipments' | 'operations.deliveries'; action: 'create' | 'edit' } | null,
    run: (id: string, input: z.infer<T>, actor: TransferActor) => Promise<CommandResult>,
  ) =>
    r.post(
      path,
      {
        preHandler: [app.authenticate, app.authorize('admin', 'manager', 'inspector_kpp')],
        schema: { params: IdParams, body, response: { 200: TransferSchema, ...errorResponses } },
      },
      async (req, reply) => {
        const input = req.body as z.infer<T>;
        if (cell) {
          await assertPermission(req, cell.page, cell.action);
        } else {
          // Привязка: страница зависит от стороны в теле.
          const side = (input as { side: 'shipment' | 'delivery' }).side;
          await assertPermission(
            req,
            side === 'shipment' ? 'operations.shipments' : 'operations.deliveries',
            'edit',
          );
        }
        const actor = actorOf(req);
        const { id } = req.params as z.infer<typeof IdParams>;
        try {
          const result = await run(id, input, actor);
          await notify(result);
          return cardOrNotFound(reply, id, actor);
        } catch (err) {
          return sendError(reply, err);
        }
      },
    );

  fact(
    '/api/v1/transfers/:id/ship',
    TransferShipSchema,
    { page: 'operations.shipments', action: 'create' },
    (id, input, actor) => shipTransfer(app.db, id, input, actor),
  );
  fact(
    '/api/v1/transfers/:id/arrive',
    TransferArriveSchema,
    { page: 'operations.deliveries', action: 'create' },
    (id, input, actor) => arriveTransfer(app.db, id, input, actor),
  );
  fact(
    '/api/v1/transfers/:id/receive',
    TransferReceiveSchema,
    { page: 'operations.deliveries', action: 'create' },
    (id, input, actor) => receiveTransfer(app.db, id, input, actor),
  );
  fact('/api/v1/transfers/:id/link', TransferLinkSchema, null, (id, input, actor) =>
    linkTransfer(app.db, id, input, actor),
  );
  // ─── Вложения и позиции из Excel (1c) ───────────────────────────────────

  r.post(
    '/api/v1/transfers/:id/attachments',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager', 'member')],
      schema: { params: IdParams, response: { 200: TransferSchema, ...errorResponses } },
    },
    async (req, reply) => {
      await assertPermission(req, 'operations.transfers', 'edit');
      const actor = actorOf(req);
      try {
        const file = await readUpload(req, TRANSFER_ATTACHMENT_MAX_BYTES);
        const result = await addAttachment(
          app.db,
          req.params.id,
          { fileName: file.filename, buffer: file.buffer },
          actor,
        );
        await notify(result);
        return cardOrNotFound(reply, req.params.id, actor);
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  r.delete(
    '/api/v1/transfers/:id/attachments/:attachmentId',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager', 'member')],
      schema: {
        params: z.object({ id: z.string().uuid(), attachmentId: z.string().uuid() }),
        response: { 200: TransferSchema, ...errorResponses },
      },
    },
    async (req, reply) => {
      await assertPermission(req, 'operations.transfers', 'edit');
      const actor = actorOf(req);
      try {
        const result = await removeAttachment(app.db, req.params.id, req.params.attachmentId, actor);
        await notify(result);
        return cardOrNotFound(reply, req.params.id, actor);
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  r.get(
    '/api/v1/transfers/:id/attachments/:attachmentId/file',
    {
      preHandler: [
        app.authenticate,
        app.authorize('admin', 'manager', 'inspector_kpp', 'monitor', 'member'),
      ],
      schema: { params: z.object({ id: z.string().uuid(), attachmentId: z.string().uuid() }) },
    },
    async (req, reply) => {
      await assertPermission(req, 'operations.transfers', 'view');
      const actor = actorOf(req);
      if (!(await transferVisible(app.db, req.params.id, actor))) {
        return reply.code(404).send({ error: 'not_found', message: 'Перемещение не найдено' });
      }
      const file = await readAttachment(app.db, req.params.id, req.params.attachmentId);
      if (!file) return reply.code(404).send({ error: 'attachment_not_found', message: 'Файл не найден' });
      const inline = file.mime === 'application/pdf' || file.mime.startsWith('image/');
      return reply
        .header('content-type', file.mime)
        .header('content-disposition', disposition(inline ? 'inline' : 'attachment', file.fileName))
        .header('cache-control', 'private, max-age=300')
        .send(file.body);
    },
  );

  // Рендер PDF держит память и процессор API: сверх очереди — сразу 503, а не копить запросы.
  const pdfSlot = createBoundedLimiter({ concurrency: 2, maxQueue: 8 });

  // Накладная MatCheck: печатается то же, что в карточке. Видна тем, кому заявка видна
  // целиком: держатель отдельной строки склада чужие строки не напечатает.
  r.get(
    '/api/v1/transfers/:id/print/waybill.pdf',
    {
      preHandler: [
        app.authenticate,
        app.authorize('admin', 'manager', 'inspector_kpp', 'monitor', 'member'),
      ],
      schema: { params: IdParams },
    },
    async (req, reply) => {
      await assertPermission(req, 'operations.transfers', 'view');
      const actor = actorOf(req);
      const card = (await transferVisible(app.db, req.params.id, actor))
        ? await loadTransferCard(app.db, req.params.id, actor)
        : null;
      if (!card) return reply.code(404).send({ error: 'not_found', message: 'Перемещение не найдено' });
      if (!isPrintable(card)) {
        return reply
          .code(409)
          .send({ error: 'transfer_closed', message: 'Заявка отклонена или отменена — печатать нечего' });
      }
      try {
        const pdf = await pdfSlot(() => renderWaybillPdf(card));
        return reply
          .header('content-type', 'application/pdf')
          .header('content-disposition', disposition('inline', waybillFileName(card)))
          // Количество могут исправить — прежний файл показывать нельзя.
          .header('cache-control', 'private, no-store')
          .header('x-content-type-options', 'nosniff')
          .send(pdf);
      } catch (err) {
        if (err instanceof LimiterBusyError) {
          req.log.warn({ transferId: card.id, ...pdfSlot.stats() }, 'transfer waybill: queue full');
          return reply
            .code(503)
            .header('retry-after', '5')
            .send({ error: 'busy', message: 'Сервер занят построением других PDF — повторите через несколько секунд' });
        }
        if (!(err instanceof PdfRenderError)) throw err;
        req.log.error({ err, transferId: card.id }, 'transfer waybill: render failed');
        return reply.code(502).send({ error: 'render_failed', message: 'Не удалось построить накладную — попробуйте ещё раз' });
      }
    },
  );

  r.get(
    '/api/v1/transfers/items-template.xlsx',
    { preHandler: [app.authenticate, app.authorize('admin', 'manager', 'member')] },
    async (req, reply) => {
      await assertMayFill(req);
      return reply
        .header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        .header('content-disposition', disposition('attachment', 'Шаблон позиций перемещения.xlsx'))
        .send(await itemsTemplate(app.db));
    },
  );

  r.post(
    '/api/v1/transfers/items-import',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager', 'member')],
      schema: { response: { 200: TransferItemsImportResponseSchema, ...errorResponses } },
    },
    async (req, reply) => {
      await assertMayFill(req);
      try {
        const file = await readUpload(req, 5 * 1024 * 1024);
        return await parseItemsXlsx(app.db, file.buffer);
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  // «Сделать основной» (1b-III): право — правка операций своей стороны, как у привязки.
  fact('/api/v1/transfers/:id/make-primary', TransferMakePrimarySchema, null, (id, input, actor) =>
    makePrimary(app.db, id, input, actor),
  );

  r.get(
    '/api/v1/transfers/:id/link-candidates',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager', 'inspector_kpp')],
      schema: {
        params: IdParams,
        querystring: TransferLinkCandidatesQuerySchema,
        response: { 200: TransferLinkCandidatesResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const side = req.query.side;
      await assertPermission(
        req,
        side === 'shipment' ? 'operations.shipments' : 'operations.deliveries',
        'view',
      );
      try {
        return { items: await linkCandidates(app.db, req.params.id, side, actorOf(req)) };
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );
}
