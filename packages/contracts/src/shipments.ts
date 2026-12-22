import { z } from 'zod';
import { decimalString } from './decimal-string.js';
import { ShipmentStatusCodeSchema, StatusSchema } from './statuses.js';
import {
  VolumeConfidenceSchema,
  PrimarySourceDocumentSchema,
  OperationSourceDocumentSchema,
} from './source-documents.js';
import { ItemKindSchema } from './deliveries.js';
import { ReviewFieldsShape } from './review.js';
import { GroupOperationFields } from './group-operations.js';

export const ShipmentKindSchema = z.enum(['contractor', 'return', 'transfer', 'writeoff']);
export type ShipmentKind = z.infer<typeof ShipmentKindSchema>;

export const ShipmentItemSchema = z.object({
  id: z.string().uuid(),
  /** Происхождение позиции — зеркало DeliveryItemSchema, см. миграцию 0103. */
  sourceDocumentId: z.string().uuid().nullable().optional(),
  /** Конкретная строка документа-источника; null после его переразбора. */
  sourceDocumentItemId: z.string().uuid().nullable().optional(),
  /** Строка заявки на перемещение — зеркало DeliveryItemSchema.transferItemId. */
  transferItemId: z.string().uuid().nullable().optional(),
  itemKind: ItemKindSchema,
  materialId: z.string().uuid().nullable(),
  assetId: z.string().uuid().nullable(),
  inventoryNumber: z.string().nullable(),
  serialNumber: z.string().nullable(),
  nameRaw: z.string(),
  qtyPlanned: z.string().nullable(),
  qtyActual: z.string().nullable(),
  unit: z.string(),
  comment: z.string().nullable(),
  lineNo: z.number(),
  volumeM3: z.string().nullable(),
  massKg: z.string().nullable(),
  // Финансовый снимок позиции из УПД — см. DeliveryItemSchema.
  price: z.string().nullable(),
  vatRate: z.string().nullable(),
  vatSum: z.string().nullable(),
  volumeConfidence: VolumeConfidenceSchema.nullable(),
  groupName: z.string().nullable(),
});
export type ShipmentItem = z.infer<typeof ShipmentItemSchema>;

// Этап у фото отгрузки — зеркало DeliveryPhotoStageSchema. 'before' — снято
// на 1-м этапе (mobile «Выезд → 1 Этап»), 'after' — после подтверждения
// МОЛ (Stage2). Default 'before' для совместимости со старыми клиентами,
// не присылающими поле — фото попадает в 1-й этап.
export const ShipmentPhotoStageSchema = z.enum(['before', 'after']);
export type ShipmentPhotoStage = z.infer<typeof ShipmentPhotoStageSchema>;

export const ShipmentPhotoSchema = z.object({
  id: z.string().uuid(),
  kind: z.enum(['document', 'cargo', 'vehicle', 'other']),
  stage: ShipmentPhotoStageSchema.default('before'),
  s3Key: z.string(),
  thumbS3Key: z.string().nullable(),
  contentHash: z.string().nullable(),
  takenAt: z.string(),
  // null = orphan-запись (PUT в S3 не подтверждён); см. DeliveryPhotoSchema.
  uploadedAt: z.string().nullable(),
});
export type ShipmentPhoto = z.infer<typeof ShipmentPhotoSchema>;

export const ShipmentSchema = z.object({
  id: z.string().uuid(),
  // Короткий человекочитаемый id — симметрично с DeliverySchema.displayId.
  displayId: z.number().int().positive(),
  status: StatusSchema,
  kind: ShipmentKindSchema,
  /**
   * «Тип отгрузки» — семантическая категория, отдельная от kind.
   * Заполняется инспектором с мобилы в dropdown'е на форме «Новая
   * отгрузка». 4 значения: «Вывоз материала», «Перемещение на объект»,
   * «Вывоз мусора», «Другое». На веб-портале — чип «Тип отгрузки: …»
   * в шапке карточки. NULL для legacy и для отгрузок с УПД.
   * См. миграцию 0050.
   */
  purpose: z.string().nullable(),
  /**
   * Транзит — отгрузка является частью транзитного рейса (машина
   * отгрузилась и поехала с другим грузом). Чекбокс на 1 этапе мобилы.
   * Default false. См. миграцию 0051.
   */
  inTransit: z.boolean(),
  /**
   * ОС — флаг «основные средства»: отгрузка относится к движению ОС,
   * а не материалов. Чекбокс на 1 этапе мобилы. Default false. Веб-портал
   * показывает бейдж рядом с «Транзит». См. миграцию 0065.
   */
  isAssets: z.boolean(),
  /**
   * «Ручной вынос» — отгрузка без машины одним этапом. Ставится сервером
   * только при создании и потом не меняется; перемещением быть не может.
   * Optional: старые офлайн-снимки портала поля не знают — отсутствие = false.
   * См. миграцию 0153.
   */
  isManual: z.boolean().optional(),
  siteId: z.string().uuid(),
  receiverCounterpartyId: z.string().uuid().nullable(),
  receiverMolId: z.string().uuid().nullable(),
  destSiteId: z.string().uuid().nullable(),
  /**
   * Перемещение (0172): заявка П-N; duplicate — повторное оформление; auto —
   * отгрузку оформила система по приёмке. Read-only; optional.
   */
  transfer: z
    .object({
      id: z.string().uuid(),
      displayId: z.number().int(),
      duplicate: z.boolean(),
      auto: z.boolean(),
    })
    .nullable()
    .optional(),
  /**
   * Поставщик материала, который отгружается. Симметрично
   * deliveries.supplierId — чтобы шапки «Приёмка» и «Отгрузка» в портале
   * совпадали по составу. Менеджер выбирает из Справочника → Поставщики,
   * бэк апсертит counterparty по ИНН и кладёт её id сюда (см. PATCH
   * /api/v1/shipments/:id/supplier-from-directory). Миграция 0056.
   */
  supplierId: z.string().uuid().nullable(),
  // Имена объекта/поставщика/получателя — резолвятся сервером в DTO, чтобы роль
  // contractor не ходила в закрытые для неё справочники. optional — обратная
  // совместимость (мобильный клиент их не шлёт при upsert).
  siteName: z.string().nullable().optional(),
  supplierName: z.string().nullable().optional(),
  receiverName: z.string().nullable().optional(),
  vehiclePlate: z.string().nullable(),
  driverName: z.string().nullable(),
  shippedAt: z.string().nullable(),
  inspectorId: z.string().uuid().nullable(),
  comment: z.string().nullable(),
  confirmedByMolUserId: z.string().uuid().nullable(),
  confirmedByMolUserEmail: z.string().nullable(),
  confirmedByMolAt: z.string().nullable(),
  // Отметка проверки (роль «Мониторинг»). Ортогональна статусу. Видна только
  // admin/manager/monitor — для прочих ролей сервер отдаёт их null (см. buildShipmentDto).
  ...ReviewFieldsShape,
  pendingDeletionAt: z.string().nullable(),
  pendingDeletionByUserId: z.string().uuid().nullable(),
  pendingDeletionByUserEmail: z.string().nullable(),
  pendingDeletionReason: z.string().nullable(),
  version: z.number(),
  sourceDocumentIds: z.array(z.string().uuid()),
  items: z.array(ShipmentItemSchema),
  photos: z.array(ShipmentPhotoSchema),
  // ── Волна 1B: аддитивные предподсчёты для списка «Операции» — зеркало
  // DeliverySchema. Все optional (обратная совместимость), заполняет сервер. ──
  itemCount: z.number().int().nonnegative().optional(),
  photoCount: z.number().int().nonnegative().optional(),
  itemsTotal: z.number().nullable().optional(),
  itemsVatSum: z.number().nullable().optional(),
  primarySourceDocument: PrimarySourceDocumentSchema.nullable().optional(),
  // Все документы отгрузки: связанные плюс те, что остались только в
  // происхождении позиций. Карточка строит по ним шапку (номера и суммы —
  // только по linked) и блоки материалов. Optional по той же причине, что и
  // блок выше: /sync поле не собирает, мобильный клиент его игнорирует.
  sourceDocuments: z.array(OperationSourceDocumentSchema).optional(),
  /** Разбор документа нашёл расхождение или подозрение, операция ещё открыта. */
  docAttention: z.boolean().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Shipment = z.infer<typeof ShipmentSchema>;

export const ShipmentMarkDeletionSchema = z.object({
  reason: z.string().max(500).nullable().optional(),
});
export type ShipmentMarkDeletion = z.infer<typeof ShipmentMarkDeletionSchema>;

export const ShipmentUpsertItemSchema = z.object({
  id: z.string().uuid().optional(),
  /**
   * Происхождение позиции — те же правила, что у приёмки
   * (DeliveryUpsertItemSchema): `sourceDocumentId` существующей строки сервер
   * берёт из БД, а `sourceDocumentItemId` служит ключом восстановления для
   * строки с устаревшим `id` (item-origin.ts, шаг 1.5). Присланный документ,
   * не привязанный к этой отгрузке, отбрасывается в null.
   */
  sourceDocumentId: z.string().uuid().nullable().optional(),
  sourceDocumentItemId: z.string().uuid().nullable().optional(),
  itemKind: ItemKindSchema.default('material'),
  materialId: z.string().uuid().nullable().optional(),
  assetId: z.string().uuid().nullable().optional(),
  inventoryNumber: z.string().max(200).nullable().optional(),
  serialNumber: z.string().max(200).nullable().optional(),
  /**
   * `trim()` не косметика: без него строка из одних пробелов проходит `min(1)`
   * и попадает в БД как «пустое» название. Портал такую строку раньше молча
   * выбрасывал при сохранении — вместе с количеством, ценой и привязкой к
   * документу. Инвариант «у позиции есть непустое имя» должен держать сервер, а
   * не только форма.
   */
  nameRaw: z.string().trim().min(1),
  qtyPlanned: decimalString({ precision: 18, scale: 4 }),
  qtyActual: decimalString({ precision: 18, scale: 4 }),
  unit: z.string().min(1).default('шт'),
  comment: z.string().nullable().optional(),
  lineNo: z.number(),
  volumeM3: decimalString({ precision: 10, scale: 4 }),
  massKg: decimalString({ precision: 10, scale: 3 }),
  price: decimalString({ precision: 18, scale: 4 }),
  vatRate: decimalString({ precision: 5, scale: 2 }),
  vatSum: decimalString({ precision: 18, scale: 2 }),
  volumeConfidence: VolumeConfidenceSchema.nullable().optional(),
  groupName: z.string().nullable().optional(),
  /**
   * Строка заявки на перемещение (0172). Учитывается только при создании операции
   * по заявке; у существующей строки связь берёт сервер из БД. Не прислано — ничего
   * не стирает.
   */
  transferItemId: z.string().uuid().nullable().optional(),
});

export const ShipmentUpsertSchema = z.object({
  id: z.string().uuid().optional(),
  statusCode: ShipmentStatusCodeSchema,
  kind: ShipmentKindSchema,
  siteId: z.string().uuid(),
  receiverCounterpartyId: z.string().uuid().nullable().optional(),
  receiverMolId: z.string().uuid().nullable().optional(),
  /**
   * МОЛ-отправитель срочного рейса с планшета (2a): вид «перемещение», «Куда»,
   * receiverMolId и этот МОЛ без transferId — сервер заводит заявку по самой
   * отгрузке (id тот же). В отгрузке не хранится; старые сборки поле не шлют.
   */
  senderMolId: z.string().uuid().nullable().optional(),
  destSiteId: z.string().uuid().nullable().optional(),
  /** Поставщик материала — см. ShipmentSchema.supplierId. */
  supplierId: z.string().uuid().nullable().optional(),
  vehiclePlate: z.string().max(16).nullable().optional(),
  driverName: z.string().max(200).nullable().optional(),
  shippedAt: z.string().nullable().optional(),
  /**
   * Момент, когда инспектор фактически подтвердил отгрузку на планшете
   * (завершил 2 Этап или ручной вынос). Опционально: сборки до 1.0.33 его не
   * шлют, для них сервер ставит своё время. Длину ограничиваем — строка
   * приходит с устройства. Разбор и клампы — domain/operations/confirmed-at.ts.
   */
  confirmedByMolAt: z.string().max(64).nullable().optional(),
  comment: z.string().nullable().optional(),
  /** «Тип отгрузки» — см. ShipmentSchema.purpose. */
  purpose: z.string().max(200).nullable().optional(),
  /** Транзит — см. ShipmentSchema.inTransit. Default false. */
  inTransit: z.boolean().default(false),
  /** ОС — см. ShipmentSchema.isAssets. Default false. */
  isAssets: z.boolean().default(false),
  /**
   * Явный «Ручной вынос» с портала — только при создании и только для
   * допустимой ручной записи (сразу confirmed_mol, без номера, документов,
   * транзита, не перемещение), иначе 400. При обновлении игнорируется.
   */
  isManual: z.boolean().optional(),
  /**
   * Получателя в форме не правили — сервер оставляет того, что в строке
   * (receiverCounterpartyId/receiverMolId запроса не пишет), а сочетание вида и
   * получателя проверяет по нему под блокировкой. Смысл и совместимость — как у
   * DeliveryUpsertSchema.keepRecipient. Учитывается только при обновлении.
   */
  keepReceiver: z.boolean().optional(),
  sourceDocumentIds: z.array(z.string().uuid()).default([]),
  items: z.array(ShipmentUpsertItemSchema).default([]),
  baseVersion: z.number().int().nonnegative().optional(),
  /**
   * Заявка на перемещение (0172), по которой оформлена операция. Только при
   * создании; у существующей операции связь и поля заявки (вид, «Куда», получатель)
   * сервер не меняет по телу запроса. Не прислано — ничего не стирает.
   */
  transferId: z.string().uuid().nullable().optional(),
  ...GroupOperationFields,
});
export type ShipmentUpsert = z.infer<typeof ShipmentUpsertSchema>;

export const ShipmentListResponseSchema = z.object({
  items: z.array(ShipmentSchema),
  total: z.number(),
});

export const ShipmentConflictResponseSchema = z.object({
  error: z.literal('conflict'),
  serverVersion: z.number(),
  server: ShipmentSchema,
});
