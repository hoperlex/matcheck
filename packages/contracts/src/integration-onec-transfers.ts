/**
 * Перемещения для 1С: /api/v1/integration/1c/transfers/* (docs/ONEC_API.md, раздел 13).
 *
 * Здесь только форма данных. Количества — строками (numeric как есть, без float).
 * Очередь и подтверждение — те же, что у приёмок (integration-onec.ts).
 */
import { z } from 'zod';
import { OnecExportStateSchema, OnecAckResultSchema } from './integration-onec.js';

/** Сторона движения: объект и держатель — МОЛ или подрядчик. */
export const OnecTransferEndSchema = z.object({
  site: z.object({ code: z.string(), name: z.string(), fotSiteId: z.number().int().nullable() }),
  holder: z.object({
    kind: z.enum(['mol', 'contractor']),
    /** Постоянный id МОЛ или подрядчика в портале. */
    id: z.string(),
    name: z.string(),
    /** ИНН подрядчика; у МОЛ и у подрядчика без ИНН — null. */
    inn: z.string().nullable(),
  }),
});
export type OnecTransferEnd = z.infer<typeof OnecTransferEndSchema>;

export const OnecTransferLineSchema = z.object({
  /** Постоянный id строки заявки. */
  id: z.string(),
  lineNo: z.number().int(),
  itemKind: z.enum(['material', 'asset']),
  name: z.string(),
  /** Как позиция называлась в выгрузке остатков 1С; пусто — в ней такой нет. */
  onecNames: z.array(z.string()),
  unit: z.string(),
  okei: z.string().nullable(),
  /** Принято — его и проводить. */
  qty: z.string(),
  qtyRequested: z.string(),
  qtyShipped: z.string().nullable(),
  inventoryNumber: z.string().nullable(),
  serialNumber: z.string().nullable(),
  purpose: z.string().nullable(),
});
export type OnecTransferLine = z.infer<typeof OnecTransferLineSchema>;

/** Одно движение = один документ 1С; ключ документа — id перемещения + key. */
export const OnecTransferMovementSchema = z.object({
  key: z.string(),
  from: OnecTransferEndSchema,
  to: OnecTransferEndSchema,
  lines: z.array(OnecTransferLineSchema),
});
export type OnecTransferMovement = z.infer<typeof OnecTransferMovementSchema>;

/**
 * Строка приёмки, которую «Склады» не провели, — только для сведения, проводить нельзя:
 * not_in_request — приняли то, чего в заявке нет; contractor_materials — «Материалы
 * подрядчика» в 1С не уходят; no_qty — количество не указано; no_movement — держатель и
 * объект не изменились.
 */
export const OnecTransferSkippedLineSchema = z.object({
  name: z.string(),
  unit: z.string(),
  qty: z.string().nullable(),
  reason: z.enum(['not_in_request', 'contractor_materials', 'no_qty', 'no_movement']),
});
export type OnecTransferSkippedLine = z.infer<typeof OnecTransferSkippedLineSchema>;

/** Тело без состояния выгрузки — то, из чего считается contentHash. */
export const OnecTransferBodySchema = z.object({
  id: z.string(),
  displayId: z.number().int(),
  /** Когда принято (подтверждение приёмки), UTC. */
  receivedAt: z.string(),
  /** День приёмки по Москве — дата документа 1С. */
  documentDate: z.string(),
  sameSite: z.boolean(),
  viaCentral: z.boolean(),
  /** false — принято без согласования или после отмены. */
  approved: z.boolean(),
  /** Принято не столько, сколько в заявке, или не то. */
  discrepancy: z.boolean(),
  shippedAt: z.string().nullable(),
  vehiclePlate: z.string().nullable(),
  shipmentDisplayId: z.number().int().nullable(),
  deliveryDisplayId: z.number().int(),
  movements: z.array(OnecTransferMovementSchema),
  skippedLines: z.array(OnecTransferSkippedLineSchema),
});
export type OnecTransferBody = z.infer<typeof OnecTransferBodySchema>;

export const OnecTransferSchema = OnecTransferBodySchema.extend({
  contentHash: z.string(),
  hashVersion: z.literal(1),
  export: OnecExportStateSchema,
});
export type OnecTransfer = z.infer<typeof OnecTransferSchema>;

/**
 * deleted — 1С его уже получала, теперь оно отменено; not_received — ещё не принято;
 * nothing_to_post — принято, но проводить в 1С нечего; not_found — такого нет.
 */
export const OnecTransferMissingStateSchema = z.enum([
  'deleted',
  'not_received',
  'nothing_to_post',
  'not_found',
]);
export type OnecTransferMissingState = z.infer<typeof OnecTransferMissingStateSchema>;

export const OnecTransferBatchResponseSchema = z.object({
  snapshotAt: z.string(),
  items: z.array(OnecTransferSchema),
  missing: z.array(z.object({ id: z.string(), state: OnecTransferMissingStateSchema })),
});
export type OnecTransferBatchResponse = z.infer<typeof OnecTransferBatchResponseSchema>;

export const OnecTransferQueueQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
  cursor: z.string().max(200).optional(),
});

export const OnecTransferAckResultSchema = OnecAckResultSchema.extend({
  result: z.enum(['ok', 'unknown_transfer', 'invalid_hash', 'unsupported_hash_version']),
});
export type OnecTransferAckResult = z.infer<typeof OnecTransferAckResultSchema>;

export const OnecTransferAckResponseSchema = z.object({
  results: z.array(OnecTransferAckResultSchema),
});
