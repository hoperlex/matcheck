import { z } from 'zod';
import { decimalString } from './decimal-string.js';
import { DeliveryPurposeSchema, ItemKindSchema } from './deliveries.js';
import { MaterialTypeSchema, WarehouseTypeFilterSchema } from './material-types.js';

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

/**
 * Сторона перемещения (0177): central — Центральный склад объекта (материалы его МОЛ и
 * подрядчиков), mol — МОЛ, contractor — подрядчик из справочника заказчика. Стороны — в
 * любом сочетании, в том числе на одном объекте (переход по документам, без вывоза).
 */
export const TransferSideKindSchema = z.enum(['central', 'mol', 'contractor']);
export type TransferSideKind = z.infer<typeof TransferSideKindSchema>;

/**
 * Материал подрядчика, сданный на Центральный склад: owner — остаётся за подрядчиком
 * (хранение), su10 — передаётся СУ-10 (числится на МОЛ склада).
 */
export const TransferCustodySchema = z.enum(['owner', 'su10']);
export type TransferCustody = z.infer<typeof TransferCustodySchema>;

export const TransferSideInputSchema = z.object({
  kind: TransferSideKindSchema,
  siteId: z.string().uuid(),
  /** kind='mol' — обязателен; «Куда: склад» — принимающий МОЛ. */
  molId: z.string().uuid().nullable().optional(),
  /** kind='contractor' — обязателен (customer_counterparties). */
  contractorId: z.string().uuid().nullable().optional(),
});
export type TransferSideInput = z.infer<typeof TransferSideInputSchema>;

/** Чья позиция, когда отправитель — Центральный склад: МОЛ или подрядчик, ровно один. */
export const TransferLineHolderSchema = z
  .object({
    molId: z.string().uuid().nullable().optional(),
    contractorId: z.string().uuid().nullable().optional(),
  })
  .refine((h) => !!h.molId !== !!h.contractorId, {
    message: 'Укажите, чья позиция: МОЛ или подрядчик',
  });
export type TransferLineHolder = z.infer<typeof TransferLineHolderSchema>;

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
  /** Отправитель — Центральный склад: чья это позиция (обязательно). */
  holder: TransferLineHolderSchema.nullable().optional(),
  /** Со склада, позиция подрядчика: взять из части «на хранении». */
  fromStorage: z.boolean().optional(),
});
export type TransferItemInput = z.infer<typeof TransferItemInputSchema>;

/**
 * Стороны — from/to (0177). Прежние поля (ownerKind, fromSiteId, toSiteId, МОЛ,
 * contractorCustomerId) принимаются от портала прежней сборки и переводятся в стороны;
 * если переданы from/to, прежние не читаются.
 */
const TransferBodyShape = {
  from: TransferSideInputSchema.optional(),
  to: TransferSideInputSchema.optional(),
  /** Передача через Центральный склад (стороны — не склад). */
  viaCentral: z.boolean().optional(),
  /** Склад какого объекта: отправителя или получателя. */
  viaSiteId: z.string().uuid().nullable().optional(),
  /** Не используется: «через склад» — пометка. Присылает портал прежней сборки. */
  viaMolId: z.string().uuid().nullable().optional(),
  centralCustody: TransferCustodySchema.nullable().optional(),
  ownerKind: TransferOwnerKindSchema.default('mol'),
  fromSiteId: z.string().uuid().optional(),
  toSiteId: z.string().uuid().optional(),
  fromMolId: z.string().uuid().nullable().optional(),
  toMolId: z.string().uuid().nullable().optional(),
  contractorCustomerId: z.string().uuid().nullable().optional(),
  comment: optionalText(2000),
  items: z.array(TransferItemInputSchema).min(1).max(500),
};

type SidesInput = { from?: unknown; to?: unknown; fromSiteId?: string; toSiteId?: string };

/** «Откуда» и «Куда» обязательны — новым или прежним видом. */
const sidesPresent = (v: SidesInput, ctx: z.RefinementCtx) => {
  for (const [side, legacy, label] of [
    ['from', 'fromSiteId', 'Откуда'],
    ['to', 'toSiteId', 'Куда'],
  ] as const) {
    const present = v.from || v.to ? v[side] : v[legacy];
    if (!present) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [side], message: `Укажите «${label}»` });
    }
  }
};

/**
 * Создание заявки. id обязателен и создаётся клиентом при открытии формы: повтор
 * того же запроса (двойное нажатие, обрыв связи) возвращает уже созданную заявку,
 * а не вторую.
 */
export const TransferCreateSchema = z
  .object({ id: z.string().uuid(), ...TransferBodyShape })
  .superRefine(sidesPresent);
export type TransferCreate = z.infer<typeof TransferCreateSchema>;

/** Правка заявки — только пока нет фактов; после согласования снимает его. */
export const TransferUpdateSchema = z
  .object({
    ...TransferBodyShape,
    baseVersion: z.number().int().positive(),
  })
  .superRefine(sidesPresent);
export type TransferUpdate = z.infer<typeof TransferUpdateSchema>;

export const TransferApproveSchema = z.object({
  /** Согласующий может уточнить МОЛ-получателя (видно в истории). */
  toMolId: z.string().uuid().nullable().optional(),
  /** Не используется, принимается от портала прежней сборки. */
  viaMolId: z.string().uuid().nullable().optional(),
  centralCustody: TransferCustodySchema.nullable().optional(),
  /** Версия открытой карточки: на одном объекте обязательна. */
  version: z.number().int().positive().optional(),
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

/** Держатель: МОЛ или подрядчик. */
const HolderRefSchema = z.object({
  kind: z.enum(['mol', 'contractor']),
  id: z.string().uuid(),
  name: z.string(),
});
export type TransferHolder = z.infer<typeof HolderRefSchema>;

/** Сторона в карточке и списке. */
export const TransferSideSchema = z.object({
  kind: TransferSideKindSchema,
  site: SiteRefSchema,
  /** МОЛ стороны; у склада-получателя — принимающий МОЛ (null — ещё не указан). */
  mol: RefSchema.nullable(),
  contractor: RefSchema.extend({ inn: z.string().nullable() }).nullable(),
});
export type TransferSide = z.infer<typeof TransferSideSchema>;

/**
 * Движение материала: из него складываются остатки в «Складах», бланки и обмен с 1С.
 * move — меняется держатель или объект; storage — держатель тот же, меняется часть
 * («свободно» ↔ «на хранении»). holder null — МОЛ склада ещё не выбран.
 */
const MovementEndSchema = z.object({
  holder: HolderRefSchema.nullable(),
  siteId: z.string().uuid(),
  storage: z.boolean(),
});
export const TransferMovementSchema = z.object({
  seq: z.number().int(),
  kind: z.enum(['move', 'storage']),
  transferItemId: z.string().uuid(),
  lineNo: z.number().int(),
  from: MovementEndSchema,
  to: MovementEndSchema,
});
export type TransferMovement = z.infer<typeof TransferMovementSchema>;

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
  /** Отправитель — склад: чья позиция; иначе null. */
  holder: HolderRefSchema.nullable(),
  /** Берётся из части «на хранении». */
  fromStorage: z.boolean(),
  /** Типы материала у отправителя; пусто — неизвестен. */
  types: z.array(MaterialTypeSchema),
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
  /** Принятое на планшете уменьшили, а материал уже передан дальше — нужно исправить. */
  stockWarning: z.boolean(),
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
  /** На одном объекте: согласование и передача одной кнопкой (POST …/confirm). */
  confirm: z.boolean(),
  reject: z.boolean(),
  cancel: z.boolean(),
  /** «Исправить количество» и «Отменить передачу» — подтверждённая на одном объекте. */
  correct: z.boolean(),
  revoke: z.boolean(),
});
export type TransferAllowedActions = z.infer<typeof TransferAllowedActionsSchema>;

const TransferHeaderShape = {
  id: z.string().uuid(),
  displayId: z.number().int(),
  /** Стороны (0177); прежние поля ниже остаются для старых клиентов. */
  from: TransferSideSchema,
  to: TransferSideSchema,
  /** Один объект: переход по документам, без вывоза и КПП. */
  sameSite: z.boolean(),
  viaCentral: z.boolean(),
  viaSite: SiteRefSchema.nullable(),
  viaMol: RefSchema.nullable(),
  centralCustody: TransferCustodySchema.nullable(),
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
  /** Движения по строкам — по заявленному; порядок seq. */
  movements: z.array(TransferMovementSchema),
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
    .object({
      event: z.string(),
      at: z.string(),
      actor: RefSchema.nullable(),
      /** Сделала система: согласование перемещения самому себе. */
      auto: z.boolean(),
    })
    .nullable(),
});
export type TransferListItem = z.infer<typeof TransferListItemSchema>;

/** z.coerce.boolean считает 'false' истиной — в запросе только true/false/1/0. */
const queryBool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

export const TransferListQuerySchema = z.object({
  /** Объект: заявки, где он отправитель или получатель (с direction — одна сторона). */
  siteId: z.string().uuid().optional(),
  direction: z.enum(['incoming', 'outgoing', 'any']).default('any'),
  /** Объект отправителя и объект получателя — независимо (воронки столбцов). */
  fromSiteId: z.string().uuid().optional(),
  toSiteId: z.string().uuid().optional(),
  /** Номер заявки точно: q ищет ещё и по объектам, людям и подрядчикам. */
  number: z.coerce.number().int().positive().max(2_147_483_647).optional(),
  /** Только заявки, которые ждут решения этого пользователя (как awaitingMyApproval). */
  awaiting: queryBool.optional(),
  /** active — «В работе», closed — «Завершённые», all — все. */
  bucket: z.enum(['active', 'closed', 'all']).default('active'),
  state: TransferStateSchema.optional(),
  /** Кто: `mol:<id>` или `contractor:<id>` — сторона или держатель строки склада. */
  holder: z
    .string()
    .regex(/^(mol|contractor):[0-9a-f-]{36}$/i, 'Неверный держатель')
    .optional(),
  /** true — одна из сторон «Центральный склад» (с siteId — этого объекта). */
  central: queryBool.optional(),
  /** Только «через Центральный склад». */
  viaCentral: queryBool.optional(),
  /** Наименование позиции (вместе с type и holder — по одной строке). */
  item: z.string().trim().min(1).max(200).optional(),
  /** Тип материала: asset/material — по виду строки, коды типов, none — не указан. */
  type: WarehouseTypeFilterSchema.optional(),
  /** Номер (П-12 или 12), название объекта, ФИО МОЛ, подрядчик. */
  q: z.string().trim().min(1).max(200).optional(),
  limit: z.coerce.number().int().positive().max(200).default(50),
  offset: z.coerce.number().int().nonnegative().default(0),
});
export type TransferListQuery = z.infer<typeof TransferListQuerySchema>;

export const TransferListResponseSchema = z.object({
  items: z.array(TransferListItemSchema),
  total: z.number().int(),
  /** Сколько заявок ждёт решения текущего пользователя — без учёта фильтров списка. */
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
  /** Версия открытой карточки: при передаче на одном объекте обязательна. */
  version: z.number().int().positive().optional(),
  arrivedAt: isoDateTime,
  ...FactHeaderShape,
  items: z.array(TransferFactLineSchema).min(1).max(500),
});
export type TransferReceive = z.infer<typeof TransferReceiveSchema>;

/**
 * «Подтвердить передачу» на одном объекте: согласование и передача одной записью.
 * deliveryId создаёт клиент при открытии окна — повтор запроса не заводит вторую.
 */
export const TransferConfirmSchema = z.object({
  deliveryId: z.string().uuid(),
  version: z.number().int().positive(),
  /** Уточняют админ, менеджер и «Мониторинг»; получатель меняет только количество. */
  toMolId: z.string().uuid().nullable().optional(),
  centralCustody: TransferCustodySchema.nullable().optional(),
  comment: optionalText(1000),
  items: z.array(TransferFactLineSchema).min(1).max(500),
});
export type TransferConfirm = z.infer<typeof TransferConfirmSchema>;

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

// ─── Предпросмотр «Что изменится» и исправление переданного (0177) ──────────

/**
 * То же тело, что у создания (id не нужен); transferId — правка открытой заявки: её
 * собственный резерв не считается. Ничего не записывает.
 */
export const TransferPreviewSchema = z
  .object({ ...TransferBodyShape, transferId: z.string().uuid().optional() })
  .superRefine(sidesPresent);
export type TransferPreview = z.infer<typeof TransferPreviewSchema>;

/**
 * «Что изменится» для сохранённой заявки — согласующему и подтверждающему: с тем, что они
 * выбирают в своём окне (МОЛ склада, за кем остаётся материал, принятое количество).
 */
export const TransferCardPreviewSchema = z.object({
  toMolId: z.string().uuid().nullable().optional(),
  /** Не используется, принимается от портала прежней сборки. */
  viaMolId: z.string().uuid().nullable().optional(),
  centralCustody: TransferCustodySchema.nullable().optional(),
  items: z.array(TransferFactLineSchema).max(500).optional(),
});
export type TransferCardPreview = z.infer<typeof TransferCardPreviewSchema>;

/**
 * ok — хватает; not_enough — запрошено больше доступного; unknown — позиции у отправителя
 * нет («приход не заведён»); ambiguous — подходят несколько позиций, выберите.
 */
export const TransferStockStatusSchema = z.enum(['ok', 'not_enough', 'unknown', 'ambiguous']);
export type TransferStockStatus = z.infer<typeof TransferStockStatusSchema>;

/**
 * before/after — null, если остаток держателя этому пользователю не показывается (чужой
 * склад) или держатель ещё не выбран; delta известна всегда.
 */
const BalanceChangeSchema = z.object({
  before: z.string().nullable(),
  after: z.string().nullable(),
  delta: z.string(),
});

export const TransferPreviewResponseSchema = z.object({
  sameSite: z.boolean(),
  lines: z.array(
    z.object({
      lineNo: z.number().int(),
      status: TransferStockStatusSchema,
      /** Доступно в той части, из которой берётся строка; null — позиции нет. */
      available: z.string().nullable(),
      /** Ключ и признак, к которым привязана строка, введённая вручную. */
      sourceKey: z.string().nullable(),
      purpose: DeliveryPurposeSchema.nullable(),
      types: z.array(MaterialTypeSchema),
      /** Позиции на выбор (status = ambiguous). */
      candidates: z.array(
        z.object({
          key: z.string(),
          name: z.string(),
          unit: z.string(),
          purpose: DeliveryPurposeSchema.nullable(),
          inventoryNumber: z.string().nullable(),
          available: z.string(),
        }),
      ),
    }),
  ),
  /** «Было → станет» по держателям; holder null — МОЛ склада выберет согласующий. */
  changes: z.array(
    z.object({
      holder: HolderRefSchema.nullable(),
      site: SiteRefSchema,
      name: z.string(),
      unit: z.string(),
      purpose: DeliveryPurposeSchema.nullable(),
      qty: BalanceChangeSchema,
      /** Из них на хранении на Центральном складе; null — не менялось и нет. */
      stored: BalanceChangeSchema.nullable(),
    }),
  ),
});
export type TransferPreviewResponse = z.infer<typeof TransferPreviewResponseSchema>;

/** «Исправить количество» подтверждённой передачи на одном объекте. */
export const TransferCorrectSchema = z.object({
  version: z.number().int().positive(),
  reason: z.string().trim().min(1).max(1000),
  items: z.array(TransferFactLineSchema).min(1).max(500),
});
export type TransferCorrect = z.infer<typeof TransferCorrectSchema>;

/** «Отменить передачу» подтверждённой передачи на одном объекте. */
export const TransferRevokeSchema = z.object({
  version: z.number().int().positive(),
  reason: z.string().trim().min(1).max(1000),
});
export type TransferRevoke = z.infer<typeof TransferRevokeSchema>;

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
