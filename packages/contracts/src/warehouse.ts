import { z } from 'zod';
import { UserRoleSchema } from './auth.js';
import { DeliveryPurposeSchema, ItemKindSchema } from './deliveries.js';
import { decimalString } from './decimal-string.js';

/**
 * Склады (план temp/warehouse/plan-2026-12-17.md): остатки держателей на дату.
 *
 * Держатель — МОЛ (`mol:<id responsible_persons>`), подрядчик справочника заказчика
 * (`contractor:<id customer_counterparties>`) или операционный подрядчик без однозначного
 * сопоставления по ИНН (`contractor_op:<id counterparties>`, только для просмотра).
 *
 * Даты — календарные дни по Москве (YYYY-MM-DD). Остаток «на дату» — на конец этого дня.
 */

export const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const Day = z.string().regex(DAY_RE, 'Дата в формате ГГГГ-ММ-ДД');

export const WarehouseHolderKindSchema = z.enum(['mol', 'contractor', 'contractor_op']);
export type WarehouseHolderKind = z.infer<typeof WarehouseHolderKindSchema>;

export const HOLDER_RE =
  /^(mol|contractor|contractor_op):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const WarehouseHolderRefSchema = z.string().regex(HOLDER_RE, 'Неверный держатель');

/** Пометка держателя-подрядчика, сопоставленного по ИНН неоднозначно или никак. */
export const WarehouseHolderFlagSchema = z.enum(['ambiguous_inn', 'not_in_directory']);

const SiteRef = z.object({ id: z.string().uuid(), code: z.string(), name: z.string() });

export const WarehouseHolderSchema = z.object({
  holder: z.string(),
  kind: WarehouseHolderKindSchema,
  id: z.string().uuid(),
  name: z.string(),
  flag: WarehouseHolderFlagSchema.nullable(),
});
export type WarehouseHolder = z.infer<typeof WarehouseHolderSchema>;

// ─── Настройки ──────────────────────────────────────────────────────────────

export const WarehouseSettingsSchema = z.object({
  /** День начала учёта (МСК); null — учёт не начат. */
  startDate: Day.nullable(),
});
export type WarehouseSettings = z.infer<typeof WarehouseSettingsSchema>;

export const WarehouseSettingsUpdateSchema = z.object({ startDate: Day.nullable() });
export type WarehouseSettingsUpdate = z.infer<typeof WarehouseSettingsUpdateSchema>;

// ─── Список держателей ──────────────────────────────────────────────────────

export const WarehouseHoldersQuerySchema = z.object({
  kind: z.enum(['mol', 'contractor']).default('mol'),
  date: Day.optional(),
  siteId: z.string().optional(),
  q: z.string().trim().max(200).optional(),
  /** Показывать и держателей без остатка (у которых что-то в пути или в заявках — всегда). */
  includeEmpty: z.coerce.boolean().optional(),
  limit: z.coerce.number().int().positive().max(500).default(200),
  offset: z.coerce.number().int().nonnegative().default(0),
});
export type WarehouseHoldersQuery = z.infer<typeof WarehouseHoldersQuerySchema>;

/**
 * Перемещение в пути в списке держателей: отгружено, приёмка ещё не подтверждена (груз
 * числится за отправителем). Поля кроме transferId/displayId добавлены 18.12 — для
 * всплывающего списка «Отправлено / Ожидается (в пути)».
 */
export const WarehouseHolderTransitSchema = z.object({
  transferId: z.string().uuid(),
  displayId: z.number().int(),
  fromSite: SiteRef,
  toSite: SiteRef,
  /** Вторая сторона: получатель у «Отправлено», отправитель у «Ожидается». */
  counterHolder: WarehouseHolderSchema.nullable(),
  shippedAt: z.string().nullable(),
  /** Машина прибыла, приёмка ещё не подтверждена. */
  arrived: z.boolean(),
  /** Разных позиций в отгрузке. */
  positions: z.number().int(),
});
export type WarehouseHolderTransit = z.infer<typeof WarehouseHolderTransitSchema>;

/** Вид записи книги (без пометки «отгружено»): загрузка, приёмка, получено, передано. */
export const WarehouseMoveKindSchema = z.enum(['upload', 'receipt', 'transfer_in', 'transfer_out']);
export type WarehouseMoveKind = z.infer<typeof WarehouseMoveKindSchema>;

/**
 * Учётки, которым открыты «Мои материалы» этого держателя (склады Э5c): у МОЛ — учётка
 * «Пользователь» или «Менеджер» с привязанной записью (одна), у подрядчика —
 * «Пользователи» с его привязкой. Учётки кабинета подрядчика не считаются.
 */
export const WarehouseHolderAccountsSchema = z.object({
  active: z.number().int(),
  /** Учётка есть, но не включена администратором. */
  inactive: z.number().int(),
  /** Роль активной учётки, если она одна. */
  role: UserRoleSchema.nullable(),
});
export type WarehouseHolderAccounts = z.infer<typeof WarehouseHolderAccountsSchema>;

export const WarehouseHolderRowSchema = WarehouseHolderSchema.extend({
  /** Объекты, где у держателя есть остаток, со счётом позиций. */
  sites: z.array(SiteRef.extend({ positions: z.number().int() })),
  positions: z.number().int(),
  /** Перемещения, по которым от держателя груз в пути на конец дня. */
  inTransitOut: z.array(WarehouseHolderTransitSchema),
  /** Перемещения, по которым к держателю груз в пути на конец дня. */
  inTransitIn: z.array(WarehouseHolderTransitSchema),
  /** Последняя запись книги держателя не позже конца дня. */
  lastMovementAt: z.string().nullable(),
  lastMovementKind: WarehouseMoveKindSchema.nullable(),
  accounts: WarehouseHolderAccountsSchema,
});
export type WarehouseHolderRow = z.infer<typeof WarehouseHolderRowSchema>;

const StartInfo = {
  /** Учёт начат (задана дата начала). Иначе списки пустые. */
  started: z.boolean(),
  startDate: Day.nullable(),
};

export const WarehouseHoldersResponseSchema = z.object({
  ...StartInfo,
  date: Day,
  items: z.array(WarehouseHolderRowSchema),
  total: z.number().int(),
});
export type WarehouseHoldersResponse = z.infer<typeof WarehouseHoldersResponseSchema>;

// ─── Тип материала ──────────────────────────────────────────────────────────
//
// Тип позиции — от строк действующей загрузки остатков из 1С (счёт 1С → тип считает
// сервер, сам счёт наружу не отдаётся). У приёмок и ручных загрузок типа нет: «—».
// Одна позиция может числиться на двух счетах — тогда типов два, количество общее.

export const MATERIAL_TYPES = [
  'construction_equipment',
  'office_equipment',
  'construction_materials',
  'office_materials',
  'low_value',
  'workwear',
] as const;
export const MaterialTypeSchema = z.enum(MATERIAL_TYPES);
export type MaterialType = z.infer<typeof MaterialTypeSchema>;

export const MATERIAL_TYPE_LABELS: Record<MaterialType, string> = {
  construction_equipment: 'Строительное оборудование',
  office_equipment: 'Офисное оборудование',
  construction_materials: 'Строительные материалы',
  office_materials: 'Офисные материалы',
  low_value: 'МБП',
  workwear: 'Спецодежда',
};

/**
 * Значения фильтра «Тип»: `asset` и `material` — по виду позиции (все ОС / все материалы,
 * в том числе без типа), коды типов — по типам позиции, `none` — тип неизвестен.
 */
export const WAREHOUSE_TYPE_FILTERS = ['asset', 'material', ...MATERIAL_TYPES, 'none'] as const;
export const WarehouseTypeFilterSchema = z.enum(WAREHOUSE_TYPE_FILTERS);
export type WarehouseTypeFilter = z.infer<typeof WarehouseTypeFilterSchema>;

// ─── Позиции ────────────────────────────────────────────────────────────────

export const WarehouseTransitSchema = z.object({
  transferId: z.string().uuid(),
  displayId: z.number().int(),
  /** Объект второй стороны (куда — у отправителя, откуда — у получателя). */
  counterSite: SiteRef,
  qty: z.string(),
  /** Машина прибыла, приёмка ещё не подтверждена. */
  arrived: z.boolean(),
  shippedAt: z.string().nullable(),
});
export type WarehouseTransit = z.infer<typeof WarehouseTransitSchema>;

export const WarehousePositionSchema = z.object({
  /** Ключ складской позиции — его форма кладёт в строку заявки (sourceKey). */
  key: z.string(),
  holder: WarehouseHolderSchema,
  site: SiteRef,
  name: z.string(),
  unit: z.string(),
  itemKind: ItemKindSchema,
  /** Типы материала (обычно один, в порядке MATERIAL_TYPES); пусто — неизвестен. */
  types: z.array(MaterialTypeSchema),
  inventoryNumber: z.string().nullable(),
  purpose: DeliveryPurposeSchema.nullable(),
  /** Числится на конец дня (или периода). */
  qty: z.string(),
  /** Только в режиме периода: на начало, обороты, поправка загрузкой. */
  opening: z.string().nullable(),
  received: z.string().nullable(),
  transferIn: z.string().nullable(),
  transferOut: z.string().nullable(),
  correction: z.string().nullable(),
  /** Груз этой позиции в пути от держателя (на конец дня). */
  inTransit: z.array(WarehouseTransitSchema),
  /** Принято меньше отгруженного: разница осталась у отправителя. */
  shortages: z.array(z.object({ transferId: z.string().uuid(), displayId: z.number().int(), qty: z.string() })),
  /** Только на сегодня: в неотгруженных заявках и доступно для новой заявки. */
  reserved: z.string().nullable(),
  available: z.string().nullable(),
});
export type WarehousePosition = z.infer<typeof WarehousePositionSchema>;

const PositionsQueryShape = {
  /** Остаток на конец дня. Не задан — сегодня. Взаимоисключается с from/to. */
  date: Day.optional(),
  /** Период: на начало from, обороты, на конец to. */
  from: Day.optional(),
  to: Day.optional(),
  siteId: z.string().optional(),
  q: z.string().trim().max(200).optional(),
  purpose: DeliveryPurposeSchema.optional(),
  /** Прежний переключатель «только ОС»: то же, что type=asset. */
  assetsOnly: z.coerce.boolean().optional(),
  type: WarehouseTypeFilterSchema.optional(),
  /** Показывать позиции с нулём на конец (в режиме периода — с оборотами). */
  includeZero: z.coerce.boolean().optional(),
  limit: z.coerce.number().int().positive().max(500).default(200),
  offset: z.coerce.number().int().nonnegative().default(0),
};

export const WarehouseItemsQuerySchema = z.object({
  ...PositionsQueryShape,
  holderKind: z.enum(['mol', 'contractor']).optional(),
});
export type WarehouseItemsQuery = z.infer<typeof WarehouseItemsQuerySchema>;

export const WarehouseHolderQuerySchema = z.object(PositionsQueryShape);
export type WarehouseHolderQuery = z.infer<typeof WarehouseHolderQuerySchema>;

export const WarehouseUnmatchedSchema = z.object({
  transferId: z.string().uuid(),
  displayId: z.number().int(),
  lines: z.number().int(),
});

export const WarehousePositionsResponseSchema = z.object({
  ...StartInfo,
  /** Режим «на дату» — date; режим периода — from/to. */
  date: Day.nullable(),
  from: Day.nullable(),
  to: Day.nullable(),
  /** Карточки объектов: позиций с остатком по каждому объекту (без учёта поиска и страницы). */
  sites: z.array(SiteRef.extend({ positions: z.number().int() })),
  items: z.array(WarehousePositionSchema),
  total: z.number().int(),
  /**
   * Сколько позиций у каждого значения фильтра «Тип» при остальных фильтрах запроса
   * (объект, поиск, признак). Позиция с двумя типами считается в обоих.
   */
  typeCounts: z.array(z.object({ type: WarehouseTypeFilterSchema, positions: z.number().int() })),
  /**
   * Подтверждённые приёмки перемещений, где строки не сопоставлены с заявкой: эти
   * строки ни с одной стороны не переносятся, пока их не сопоставят.
   */
  unmatched: z.array(WarehouseUnmatchedSchema),
});
export type WarehousePositionsResponse = z.infer<typeof WarehousePositionsResponseSchema>;

export const WarehouseHolderResponseSchema = WarehousePositionsResponseSchema.extend({
  holder: WarehouseHolderSchema,
  /** Действующая загрузка на конец дня (периода); null — ноль на начало учёта. */
  anchor: z.object({ uploadId: z.string().uuid(), asOfDate: Day }).nullable(),
});
export type WarehouseHolderResponse = z.infer<typeof WarehouseHolderResponseSchema>;

// ─── История и путь ─────────────────────────────────────────────────────────

export const WarehouseEntryKindSchema = z.enum([
  'upload',
  'receipt',
  'transfer_in',
  'transfer_out',
  /** Не движение: отгрузка по заявке (груз в пути у отправителя). */
  'shipped',
]);
export type WarehouseEntryKind = z.infer<typeof WarehouseEntryKindSchema>;

export const WarehouseEntrySchema = z.object({
  at: z.string(),
  kind: WarehouseEntryKindSchema,
  holder: WarehouseHolderSchema,
  site: SiteRef,
  key: z.string(),
  name: z.string(),
  unit: z.string(),
  purpose: DeliveryPurposeSchema.nullable(),
  /** Со знаком: +приход, −передано; у 'shipped' — отгруженное количество (без знака). */
  qty: z.string(),
  deliveryId: z.string().uuid().nullable(),
  deliveryDisplayId: z.number().int().nullable(),
  shipmentId: z.string().uuid().nullable(),
  shipmentDisplayId: z.number().int().nullable(),
  transferId: z.string().uuid().nullable(),
  transferDisplayId: z.number().int().nullable(),
  uploadId: z.string().uuid().nullable(),
  /** Вторая сторона перемещения. */
  counterHolder: WarehouseHolderSchema.nullable(),
  counterSite: SiteRef.nullable(),
  vehiclePlate: z.string().nullable(),
});
export type WarehouseEntry = z.infer<typeof WarehouseEntrySchema>;

export const WarehouseHistoryQuerySchema = z.object({
  from: Day.optional(),
  to: Day.optional(),
  siteId: z.string().optional(),
  q: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().positive().max(500).default(200),
  offset: z.coerce.number().int().nonnegative().default(0),
});
export type WarehouseHistoryQuery = z.infer<typeof WarehouseHistoryQuerySchema>;

export const WarehouseHistoryResponseSchema = z.object({
  ...StartInfo,
  holder: WarehouseHolderSchema,
  items: z.array(WarehouseEntrySchema),
  total: z.number().int(),
});
export type WarehouseHistoryResponse = z.infer<typeof WarehouseHistoryResponseSchema>;

export const WarehouseTrailQuerySchema = z.object({
  holder: WarehouseHolderRefSchema,
  key: z.string().min(1).max(2000),
});
export type WarehouseTrailQuery = z.infer<typeof WarehouseTrailQuerySchema>;

export const WarehouseTrailResponseSchema = z.object({
  ...StartInfo,
  key: z.string(),
  name: z.string(),
  unit: z.string(),
  purpose: DeliveryPurposeSchema.nullable(),
  /** Где позиция числится сейчас (держатели, связанные перемещениями). */
  now: z.array(z.object({ holder: WarehouseHolderSchema, site: SiteRef, qty: z.string() })),
  /** По времени; у движений — остаток держателя на объекте после записи. */
  entries: z.array(WarehouseEntrySchema.extend({ balanceAfter: z.string().nullable() })),
});
export type WarehouseTrailResponse = z.infer<typeof WarehouseTrailResponseSchema>;

// ─── «Мои материалы» (этап Э4b): держатель — из учётки, а не из адреса ──────────
//
// GET /warehouses/me, /me/history, /me/trail отвечают теми же схемами, что материалы,
// история и путь держателя: портал рисует их одной страницей. Держатель берётся из
// привязки учётки (запись МОЛ, иначе подрядчик у роли member); привязки нет — 404
// `not_bound`. Для роли member в ответах нет ссылок на операции (id приёмок и
// отгрузок — null, номера остаются), а путь материала — только по его держателю.

export const WarehouseMeTrailQuerySchema = z.object({ key: z.string().min(1).max(2000) });
export type WarehouseMeTrailQuery = z.infer<typeof WarehouseMeTrailQuerySchema>;

/**
 * GET /warehouses/me/transfer-options — всё, что нужно форме перемещения Пользователя.
 * Общие справочники (/sites, /responsible-persons, /units) ему закрыты.
 */
export const WarehouseTransferOptionsSchema = z.object({
  holder: WarehouseHolderSchema,
  /** Откуда: объекты, где у держателя сегодня что-то числится. */
  fromSites: z.array(SiteRef),
  /**
   * Куда: у МОЛ — активные объекты; у подрядчика — его объекты из «Контрагенты →
   * Объекты и вид» (действующий вид не «нет»), только активные.
   */
  toSites: z.array(SiteRef),
  /** МОЛ-получатели (только у держателя-МОЛ; у подрядчика пусто). */
  recipients: z.array(z.object({ id: z.string().uuid(), name: z.string() })),
  units: z.array(z.object({ code: z.string(), name: z.string() })),
});
export type WarehouseTransferOptions = z.infer<typeof WarehouseTransferOptionsSchema>;

// ─── Загрузки остатков держателю (этап Э2) ──────────────────────────────────

export const WAREHOUSE_UPLOAD_MAX_ROWS = 5000;

const uploadQty = decimalString({ precision: 18, scale: 4 }).refine(
  (v) => v != null && Number(v) > 0,
  { message: 'Количество должно быть больше нуля' },
);
const optText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .optional()
    .transform((v) => (v ? v : null));

export const WarehouseUploadRowSchema = z.object({
  siteId: z.string().uuid(),
  itemKind: ItemKindSchema.default('material'),
  nameRaw: z.string().trim().min(1).max(500),
  /** Как в источнике: код справочника или как написано в файле. */
  unit: z.string().trim().min(1).max(16),
  qty: uploadQty,
  inventoryNumber: optText(200),
  serialNumber: optText(200),
  purpose: DeliveryPurposeSchema.nullable().optional(),
});
export type WarehouseUploadRow = z.infer<typeof WarehouseUploadRowSchema>;

/**
 * Сохранить загрузку: остатки держателя «на начало дня» asOfDate. Заменяет держателя
 * целиком; пустой список строк — явный ноль. id создаёт клиент: повтор того же
 * запроса возвращает ту же загрузку.
 */
export const WarehouseUploadCreateSchema = z.object({
  id: z.string().uuid(),
  asOfDate: Day,
  fileName: optText(255),
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable()
    .optional(),
  comment: optText(1000),
  rows: z.array(WarehouseUploadRowSchema).max(WAREHOUSE_UPLOAD_MAX_ROWS),
});
export type WarehouseUploadCreate = z.infer<typeof WarehouseUploadCreateSchema>;
/** Тело запроса до разбора схемой (необязательные поля можно не передавать). */
export type WarehouseUploadCreateInput = z.input<typeof WarehouseUploadCreateSchema>;

const UserRef = z.object({ id: z.string().uuid(), name: z.string() });

export const WarehouseUploadSchema = z.object({
  id: z.string().uuid(),
  holder: WarehouseHolderSchema,
  asOfDate: Day,
  fileName: z.string().nullable(),
  comment: z.string().nullable(),
  rowsCount: z.number().int(),
  /** Объекты загрузки со счётом строк. */
  sites: z.array(SiteRef.extend({ rows: z.number().int() })),
  uploadedBy: UserRef.nullable(),
  createdAt: z.string(),
  cancelledAt: z.string().nullable(),
  cancelledBy: UserRef.nullable(),
  /** Действует сейчас: последняя неотменённая загрузка держателя не позже сегодня. */
  active: z.boolean(),
});
export type WarehouseUpload = z.infer<typeof WarehouseUploadSchema>;

export const WarehouseUploadsResponseSchema = z.object({ items: z.array(WarehouseUploadSchema) });
export type WarehouseUploadsResponse = z.infer<typeof WarehouseUploadsResponseSchema>;

export const WarehouseUploadParseQuerySchema = z.object({ asOfDate: Day.optional() });

export const WarehouseUploadParseRowSchema = z.object({
  rowNo: z.number().int(),
  siteId: z.string().uuid().nullable(),
  siteCode: z.string(),
  nameRaw: z.string(),
  unit: z.string(),
  /** Единица нашлась в справочнике (иначе — как в файле, с предупреждением). */
  unitKnown: z.boolean(),
  qty: z.string().nullable(),
  itemKind: ItemKindSchema,
  inventoryNumber: z.string().nullable(),
  serialNumber: z.string().nullable(),
  purpose: DeliveryPurposeSchema.nullable(),
  errors: z.array(z.string()),
  warnings: z.array(z.string()),
});
export type WarehouseUploadParseRow = z.infer<typeof WarehouseUploadParseRowSchema>;

export const WarehouseUploadParseResponseSchema = z.object({
  rows: z.array(WarehouseUploadParseRowSchema),
  withErrors: z.number().int(),
  /** sha256 файла — вернуть в запросе сохранения. */
  sha256: z.string(),
  /** «Было → станет» по объектам на начало asOfDate (без строк с ошибками). */
  preview: z.array(SiteRef.extend({ before: z.number().int(), after: z.number().int() })),
});
export type WarehouseUploadParseResponse = z.infer<typeof WarehouseUploadParseResponseSchema>;
