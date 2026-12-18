import { z } from 'zod';
import { decimalString } from './decimal-string.js';
import { DeliveryPurposeSchema, ItemKindSchema } from './deliveries.js';

// Перемещения между объектами (0172): заявка → согласование → отгрузка → приёмка.
// Заявка — отдельный документ; отгрузка и приёмка — обычные операции со ссылкой на
// неё. Веб-контракт: в openapi (мобильный API) не регистрируется до выпуска
// планшета.

/**
 * Состояние — функция фактов (apps/api/src/domain/transfers/state.ts):
 *   requested — ждёт согласования; approved — согласовано, фактов нет;
 *   shipped — в пути (есть отгрузка, нет приёмки); arrived — на сверке (приёмка на
 *   1 этапе); received — принято; rejected / cancelled — решение без фактов.
 * Факт важнее решения: поздняя приёмка по отменённой заявке даёт received.
 */
export const TransferStateSchema = z.enum([
  'requested',
  'approved',
  'shipped',
  'arrived',
  'received',
  'rejected',
  'cancelled',
]);
export type TransferState = z.infer<typeof TransferStateSchema>;

/** Состояния «в работе» — подвкладка по умолчанию. */
export const TRANSFER_ACTIVE_STATES: readonly TransferState[] = [
  'requested',
  'approved',
  'shipped',
  'arrived',
];

/** mol — материалы на МОЛ компании; contractor — материалы подрядчика. */
export const TransferOwnerKindSchema = z.enum(['mol', 'contractor']);
export type TransferOwnerKind = z.infer<typeof TransferOwnerKindSchema>;

export const TransferEventSourceSchema = z.enum(['portal', 'tablet', 'system']);
export type TransferEventSource = z.infer<typeof TransferEventSourceSchema>;

const positiveQty = decimalString({ precision: 18, scale: 4 }).refine(
  (v) => v != null && Number(v) > 0,
  { message: 'Количество должно быть больше нуля' },
);

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .optional()
    .transform((v) => (v ? v : null));

export const TransferItemInputSchema = z.object({
  /**
   * Устойчивый id строки. Новая строка — без id (его назначит сервер) или с id,
   * созданным клиентом; при правке заявки строка с тем же id остаётся той же
   * строкой — на неё потом сошлются отгрузка и приёмка.
   */
  id: z.string().uuid().optional(),
  itemKind: ItemKindSchema.default('material'),
  materialId: z.string().uuid().nullable().optional(),
  assetId: z.string().uuid().nullable().optional(),
  inventoryNumber: optionalText(200),
  serialNumber: optionalText(200),
  nameRaw: z.string().trim().min(1).max(500),
  /** Код из справочника единиц (как в строках приёмок). */
  unit: z.string().trim().min(1).max(16),
  /** ОС — строка на экземпляр, количество 1. */
  qty: positiveQty,
  comment: optionalText(1000),
  /**
   * Ключ складской позиции отправителя, из которой строка выбрана («Переместить
   * выбранное», склады 0173). Обе стороны перемещения считаются по нему. Не передан —
   * строка введена вручную или из Excel.
   */
  sourceKey: z.string().trim().min(1).max(2000).nullable().optional(),
  /** Признак позиции (давальческий, реализация…), переносится получателю. */
  purpose: DeliveryPurposeSchema.nullable().optional(),
});
export type TransferItemInput = z.infer<typeof TransferItemInputSchema>;

const TransferBodyShape = {
  ownerKind: TransferOwnerKindSchema.default('mol'),
  fromSiteId: z.string().uuid(),
  toSiteId: z.string().uuid(),
  fromMolId: z.string().uuid().nullable().optional(),
  toMolId: z.string().uuid().nullable().optional(),
  contractorCustomerId: z.string().uuid().nullable().optional(),
  comment: optionalText(2000),
  items: z.array(TransferItemInputSchema).min(1).max(500),
};

/**
 * Создание заявки. id обязателен и создаётся клиентом при открытии формы: повтор
 * того же запроса (двойное нажатие, обрыв связи) возвращает уже созданную заявку,
 * а не вторую.
 */
export const TransferCreateSchema = z.object({ id: z.string().uuid(), ...TransferBodyShape });
export type TransferCreate = z.infer<typeof TransferCreateSchema>;

/** Правка заявки — только пока нет фактов; после согласования снимает его. */
export const TransferUpdateSchema = z.object({
  ...TransferBodyShape,
  baseVersion: z.number().int().positive(),
});
export type TransferUpdate = z.infer<typeof TransferUpdateSchema>;

export const TransferApproveSchema = z.object({
  /** Согласующий может уточнить МОЛ-получателя (видно в истории). */
  toMolId: z.string().uuid().nullable().optional(),
});
export type TransferApprove = z.infer<typeof TransferApproveSchema>;

export const TransferRejectSchema = z.object({
  reason: z.string().trim().min(1).max(1000),
});
export type TransferReject = z.infer<typeof TransferRejectSchema>;

export const TransferCancelSchema = z.object({
  reason: optionalText(1000),
});
export type TransferCancel = z.infer<typeof TransferCancelSchema>;

const RefSchema = z.object({ id: z.string().uuid(), name: z.string() });
const SiteRefSchema = z.object({ id: z.string().uuid(), code: z.string(), name: z.string() });

export const TransferItemSchema = z.object({
  id: z.string().uuid(),
  lineNo: z.number().int(),
  itemKind: ItemKindSchema,
  materialId: z.string().uuid().nullable(),
  assetId: z.string().uuid().nullable(),
  inventoryNumber: z.string().nullable(),
  serialNumber: z.string().nullable(),
  nameRaw: z.string(),
  unit: z.string(),
  /** Заявлено. */
  qty: z.string(),
  comment: z.string().nullable(),
  /** Отгружено по основной действующей отгрузке; null — отгрузки нет или строки нет. */
  shippedQty: z.string().nullable(),
  /** Принято по основной действующей приёмке; null — приёмки нет или не сверено. */
  receivedQty: z.string().nullable(),
  /** Строка выбрана со склада отправителя (ключ позиции); null — введена вручную. */
  sourceKey: z.string().nullable(),
  purpose: DeliveryPurposeSchema.nullable(),
});
export type TransferItem = z.infer<typeof TransferItemSchema>;

export const TransferEventSchema = z.object({
  id: z.number().int(),
  event: z.string(),
  source: TransferEventSourceSchema,
  actor: RefSchema.nullable(),
  /** МОЛ по заявке — отдельно от пользователя, нажавшего кнопку. */
  mol: RefSchema.nullable(),
  shipmentId: z.string().uuid().nullable(),
  deliveryId: z.string().uuid().nullable(),
  details: z.record(z.unknown()),
  occurredAt: z.string(),
  recordedAt: z.string(),
});
export type TransferEvent = z.infer<typeof TransferEventSchema>;

export const TransferFlagsSchema = z.object({
  withoutPriorApproval: z.boolean(),
  /** Факт (отгрузка/приёмка) появился после отмены или отклонения. */
  factAfterClose: z.boolean(),
  /** Принято не равно заявленному хотя бы по одной строке. */
  discrepancy: z.boolean(),
  /** Отгрузку оформила система по факту приёмки. */
  autoShipment: z.boolean(),
  /** Есть повторное оформление с планшета (для сверки). */
  hasDuplicate: z.boolean(),
});
export type TransferFlags = z.infer<typeof TransferFlagsSchema>;

const OperationRefSchema = z.object({
  id: z.string().uuid(),
  displayId: z.number().int(),
  statusCode: z.string(),
});

export const TransferAllowedActionsSchema = z.object({
  edit: z.boolean(),
  approve: z.boolean(),
  reject: z.boolean(),
  cancel: z.boolean(),
});
export type TransferAllowedActions = z.infer<typeof TransferAllowedActionsSchema>;

const TransferHeaderShape = {
  id: z.string().uuid(),
  displayId: z.number().int(),
  ownerKind: TransferOwnerKindSchema,
  state: TransferStateSchema,
  flags: TransferFlagsSchema,
  fromSite: SiteRefSchema,
  toSite: SiteRefSchema,
  fromMol: RefSchema.nullable(),
  toMol: RefSchema.nullable(),
  contractor: RefSchema.nullable(),
  comment: z.string().nullable(),
  createdBy: RefSchema.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  version: z.number().int(),
};

// ─── Вложения (этап 1c) ─────────────────────────────────────────────────────

/** Не больше 20 МБ на файл (nginx пропускает 25 МБ) и 20 действующих файлов на заявку. */
export const TRANSFER_ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;
export const TRANSFER_ATTACHMENT_MAX_COUNT = 20;
/** PDF, фото (JPG/PNG/HEIC) и Excel — накладная, ОС-2, ведомость. */
export const TRANSFER_ATTACHMENT_EXTENSIONS = ['pdf', 'jpg', 'jpeg', 'png', 'heic', 'heif', 'xlsx', 'xls'] as const;

export const TransferAttachmentSchema = z.object({
  id: z.string().uuid(),
  fileName: z.string(),
  mime: z.string(),
  sizeBytes: z.number().int(),
  uploadedBy: RefSchema.nullable(),
  uploadedAt: z.string(),
});
export type TransferAttachment = z.infer<typeof TransferAttachmentSchema>;

export const TransferSchema = z.object({
  ...TransferHeaderShape,
  approvedBy: RefSchema.nullable(),
  approvedAt: z.string().nullable(),
  rejectedBy: RefSchema.nullable(),
  rejectedAt: z.string().nullable(),
  rejectedReason: z.string().nullable(),
  cancelledBy: RefSchema.nullable(),
  cancelledAt: z.string().nullable(),
  cancelledReason: z.string().nullable(),
  /**
   * vehiclePlate и shippedAt — госномер и время рейса для объекта-получателя: чужие
   * отгрузки ему в /sync не приходят, а планшету нужно показать «В пути» с номером
   * машины. optional — аддитивно (этап 2b-0).
   */
  shipment: OperationRefSchema.extend({
    auto: z.boolean(),
    vehiclePlate: z.string().nullable().optional(),
    shippedAt: z.string().nullable().optional(),
  }).nullable(),
  delivery: OperationRefSchema.nullable(),
  /**
   * Повторные оформления (не помеченные на удаление) — для сверки и «Сделать
   * основной»; qty — фактическое количество по строкам заявки (id строки → кол-во).
   */
  duplicates: z.array(
    OperationRefSchema.extend({
      side: z.enum(['shipment', 'delivery']),
      qty: z.record(z.string(), z.string().nullable()),
    }),
  ),
  items: z.array(TransferItemSchema),
  attachments: z.array(TransferAttachmentSchema),
  events: z.array(TransferEventSchema),
  allowedActions: TransferAllowedActionsSchema,
});
export type Transfer = z.infer<typeof TransferSchema>;

export const TransferListItemSchema = z.object({
  ...TransferHeaderShape,
  itemsCount: z.number().int(),
  assetsCount: z.number().int(),
  lastEvent: z
    .object({ event: z.string(), at: z.string(), actor: RefSchema.nullable() })
    .nullable(),
});
export type TransferListItem = z.infer<typeof TransferListItemSchema>;

export const TransferListQuerySchema = z.object({
  /** Объект: заявки, где он отправитель или получатель (с direction — одна сторона). */
  siteId: z.string().uuid().optional(),
  direction: z.enum(['incoming', 'outgoing', 'any']).default('any'),
  /** active — «В работе», closed — «Завершённые», all — все. */
  bucket: z.enum(['active', 'closed', 'all']).default('active'),
  state: TransferStateSchema.optional(),
  /** Номер (П-12 или 12), название объекта, ФИО МОЛ. */
  q: z.string().trim().min(1).max(200).optional(),
  limit: z.coerce.number().int().positive().max(200).default(50),
  offset: z.coerce.number().int().nonnegative().default(0),
});
export type TransferListQuery = z.infer<typeof TransferListQuerySchema>;

export const TransferListResponseSchema = z.object({
  items: z.array(TransferListItemSchema),
  total: z.number().int(),
  /** Заявки, которые текущий пользователь вправе согласовать (не свои). */
  awaitingMyApproval: z.number().int(),
});
export type TransferListResponse = z.infer<typeof TransferListResponseSchema>;

// ─── Факты с портала (этап 1a-II) ───────────────────────────────────────────

const isoDateTime = z.string().datetime({ offset: true }).nullable().optional();

/**
 * Количество по строке заявки. Пусто (null) — «не сверено», 0 — «позиции нет».
 * Сверка идёт по id строки заявки, а не по номеру строки.
 */
export const TransferFactLineSchema = z.object({
  transferItemId: z.string().uuid(),
  qty: decimalString({ precision: 18, scale: 4 }),
});
export type TransferFactLine = z.infer<typeof TransferFactLineSchema>;

const FactHeaderShape = {
  vehiclePlate: optionalText(16),
  driverName: optionalText(200),
  comment: optionalText(1000),
};

/**
 * «Отметить отгрузку» на портале. shipmentId создаёт клиент при открытии окна:
 * повтор того же запроса не заводит вторую отгрузку. Если отгрузку уже оформила
 * система по факту приёмки — уточняется она.
 */
export const TransferShipSchema = z.object({
  shipmentId: z.string().uuid(),
  shippedAt: isoDateTime,
  ...FactHeaderShape,
  items: z.array(TransferFactLineSchema).max(500).default([]),
});
export type TransferShip = z.infer<typeof TransferShipSchema>;

/** «Отметить прибытие» — приёмка на 1 этапе (машина приехала, количество не сверено). */
export const TransferArriveSchema = z.object({
  deliveryId: z.string().uuid(),
  arrivedAt: isoDateTime,
  ...FactHeaderShape,
});
export type TransferArrive = z.infer<typeof TransferArriveSchema>;

/**
 * «Подтвердить приёмку». Если приёмка уже начата (планшетом или «Отметить
 * прибытие»), подтверждается она, а deliveryId запроса не используется. Каждая
 * строка заявки должна быть сверена (0 — позиции нет).
 */
export const TransferReceiveSchema = z.object({
  deliveryId: z.string().uuid(),
  arrivedAt: isoDateTime,
  ...FactHeaderShape,
  items: z.array(TransferFactLineSchema).min(1).max(500),
});
export type TransferReceive = z.infer<typeof TransferReceiveSchema>;

export const TransferLinkSideSchema = z.enum(['shipment', 'delivery']);
export type TransferLinkSide = z.infer<typeof TransferLinkSideSchema>;

export const TransferLinkCandidatesQuerySchema = z.object({ side: TransferLinkSideSchema });

/** Уже оформленная на планшете операция, которую можно привязать к заявке. */
export const TransferLinkCandidateSchema = z.object({
  id: z.string().uuid(),
  displayId: z.number().int(),
  statusCode: z.string(),
  at: z.string(),
  vehiclePlate: z.string().nullable(),
  purpose: z.string().nullable(),
  itemsCount: z.number().int(),
  /** Госномер совпадает с госномером другой стороны перемещения. */
  sameVehicle: z.boolean(),
});
export type TransferLinkCandidate = z.infer<typeof TransferLinkCandidateSchema>;

export const TransferLinkCandidatesResponseSchema = z.object({
  items: z.array(TransferLinkCandidateSchema),
});

export const TransferLinkSchema = z.object({
  side: TransferLinkSideSchema,
  operationId: z.string().uuid(),
});
export type TransferLink = z.infer<typeof TransferLinkSchema>;

/**
 * «Сделать основной»: повторное оформление этой стороны становится основной
 * операцией заявки, прежняя основная — повторным оформлением (автоотгрузка
 * помечается на удаление).
 */
export const TransferMakePrimarySchema = z.object({
  side: TransferLinkSideSchema,
  operationId: z.string().uuid(),
});
export type TransferMakePrimary = z.infer<typeof TransferMakePrimarySchema>;

// ─── Позиции из Excel (этап 1c) ─────────────────────────────────────────────

/**
 * Разобранная строка шаблона. Сервер ничего не сохраняет: форма показывает строки
 * с ошибками, человек их правит, сохраняется заявка целиком. unit — код из
 * справочника единиц (null — не найдена, исходное значение в unitRaw).
 */
export const TransferItemsImportRowSchema = z.object({
  rowNo: z.number().int(),
  nameRaw: z.string(),
  unit: z.string().nullable(),
  unitRaw: z.string(),
  qty: z.string().nullable(),
  itemKind: ItemKindSchema,
  inventoryNumber: z.string().nullable(),
  serialNumber: z.string().nullable(),
  comment: z.string().nullable(),
  errors: z.array(z.string()),
});
export type TransferItemsImportRow = z.infer<typeof TransferItemsImportRowSchema>;

export const TransferItemsImportResponseSchema = z.object({
  rows: z.array(TransferItemsImportRowSchema),
  withErrors: z.number().int(),
});
export type TransferItemsImportResponse = z.infer<typeof TransferItemsImportResponseSchema>;

// ─── Планшет (этап 2a) ──────────────────────────────────────────────────────

/**
 * Заявка в /sync для планшета: карточка без истории и без «доступных действий»
 * (их считает портал по правам пользователя). Объект планшета — отправитель или
 * получатель. Заявки не удаляются — меняется состояние; блок «Ожидаемые
 * перемещения» фильтрует по нему.
 */
export const SyncTransferSchema = TransferSchema.omit({ events: true, allowedActions: true });
export type SyncTransfer = z.infer<typeof SyncTransferSchema>;
