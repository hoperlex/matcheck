/**
 * Машинный канал выгрузки приёмок в 1С: /api/v1/integration/1c/*.
 *
 * Протокол обмена описан в docs/ONEC_API.md. Здесь только форма данных.
 * Деньги и количества — строками (numeric как есть, без float).
 * В мобильный OpenAPI-реестр эти схемы НЕ входят: это отдельный потребитель.
 */
import { z } from 'zod';

// ─────────────────────────── Выдача токена ───────────────────────────────

export const IntegrationTokenRequestSchema = z.object({
  grant_type: z.literal('client_credentials'),
  client_id: z.string().min(1).max(64),
  client_secret: z.string().min(1).max(256),
});
export type IntegrationTokenRequest = z.infer<typeof IntegrationTokenRequestSchema>;

export const IntegrationTokenResponseSchema = z.object({
  access_token: z.string(),
  token_type: z.literal('Bearer'),
  expires_in: z.number().int(),
  scope: z.string(),
});
export type IntegrationTokenResponse = z.infer<typeof IntegrationTokenResponseSchema>;

// ─────────────────────────── Данные приёмки ──────────────────────────────

const MoneyString = z.string();

export const OnecContractSchema = z.object({
  onecId: z.string(),
  counterpartyOnecId: z.string().nullable(),
  number: z.string().nullable(),
  date: z.string().nullable(),
  name: z.string(),
});
export type OnecContract = z.infer<typeof OnecContractSchema>;

export const OnecRecipientSchema = z.object({
  kind: z.enum(['contractor', 'mol', 'none']),
  inn: z.string().nullable(),
  kpp: z.string().nullable(),
  name: z.string().nullable(),
  /** id МОЛ (responsible_persons) при kind = 'mol'. */
  molId: z.string().nullable(),
});
export type OnecRecipient = z.infer<typeof OnecRecipientSchema>;

export const OnecPartySchema = z.object({
  inn: z.string().nullable(),
  kpp: z.string().nullable(),
  name: z.string().nullable(),
});
export type OnecParty = z.infer<typeof OnecPartySchema>;

export const OnecEdoSchema = z.object({
  matchId: z.string(),
  /** Строка реестра ЭДО (Диадок/СБИС) — основной путь. */
  exportDocumentId: z.string().nullable(),
  /** Импортированная карточка Диадока — старый путь. */
  sourceDocumentId: z.string().nullable(),
  operator: z.string(),
  number: z.string().nullable(),
  date: z.string().nullable(),
  correctionNumber: z.string().nullable(),
  supplierInn: z.string().nullable(),
  totalSum: MoneyString.nullable(),
  vatSum: MoneyString.nullable(),
  sha256: z.string().nullable(),
  sizeBytes: z.number().int().nullable(),
  xmlAvailable: z.boolean(),
  /** Путь для GET с тем же Bearer-токеном; null — XML недоступен. */
  xmlPath: z.string().nullable(),
});
export type OnecEdo = z.infer<typeof OnecEdoSchema>;

/**
 * УПД из ЭДО, привязанная к приёмке целиком (без блока документа). В режиме
 * «Разные получатели по документам» у неё свои получатель, признак и договор —
 * как у документа: собственные значения, иначе общие приёмки.
 */
export const OnecDeliveryEdoSchema = OnecEdoSchema.extend({
  recipient: OnecRecipientSchema,
  purpose: z.string().nullable(),
  contract: OnecContractSchema.nullable(),
});
export type OnecDeliveryEdo = z.infer<typeof OnecDeliveryEdoSchema>;

export const OnecLineSchema = z.object({
  lineNo: z.number().int(),
  name: z.string(),
  material: z
    .object({ id: z.string(), code: z.string().nullable(), name: z.string() })
    .nullable(),
  unit: z.string().nullable(),
  okei: z.string().nullable(),
  /** qtyActual ?? qtyPlanned — количество, от которого считаются суммы. */
  qty: z.string().nullable(),
  qtyPlanned: z.string().nullable(),
  qtyActual: z.string().nullable(),
  /** Цена без НДС, как хранится (до 4 знаков). Справочно: опора — суммы. */
  price: MoneyString.nullable(),
  /** Только при ставке в строке; 4 знака. */
  priceWithVat: MoneyString.nullable(),
  vatRate: z.string().nullable(),
  /**
   * percent — ставка известна; zero_or_exempt — ставка 0 («0 %» или «Без НДС»,
   * если источник их не различает); exempt — «Без НДС» прямо в XML ЭДО (только
   * версия 3); unknown — ставки нет.
   */
  vatRateKind: z.enum(['percent', 'zero_or_exempt', 'exempt', 'unknown']),
  sumExVat: MoneyString.nullable(),
  vatSum: MoneyString.nullable(),
  sumWithVat: MoneyString.nullable(),
  itemKind: z.string(),
  inventoryNumber: z.string().nullable(),
  serialNumber: z.string().nullable(),
  warnings: z.array(z.enum(['no_qty', 'no_price', 'no_vat_rate', 'no_vat_sum', 'vat_mismatch'])),
});
export type OnecLine = z.infer<typeof OnecLineSchema>;
export type OnecLineWarning = OnecLine['warnings'][number];

export const OnecTotalsSchema = z.object({
  linesTotal: z.number().int(),
  /** Строк с суммой без НДС (есть количество и цена). */
  linesWithSum: z.number().int(),
  /** Строк с НДС. */
  linesWithVat: z.number().int(),
  /** Строк, где известна сумма с НДС. complete = linesComplete = linesTotal > 0. */
  linesComplete: z.number().int(),
  /** Σ по строкам с суммой; null — ни у одной строки суммы нет. */
  sumExVat: MoneyString.nullable(),
  vatSum: MoneyString.nullable(),
  sumWithVat: MoneyString.nullable(),
  complete: z.boolean(),
});
export type OnecTotals = z.infer<typeof OnecTotalsSchema>;

export const OnecDocumentSchema = z.object({
  id: z.string(),
  kind: z.string(),
  number: z.string().nullable(),
  date: z.string().nullable(),
  /** Привязан к приёмке сейчас; false — остался только в происхождении строк. */
  linked: z.boolean(),
  /** Ключ, по которому портал ищет дубли УПД: поставщик + номер + дата. */
  dedupKey: z.object({
    supplierInn: z.string().nullable(),
    number: z.string().nullable(),
    date: z.string().nullable(),
  }),
  /** Другие карточки портала с тем же dedupKey — возможные дубли, не склеены. */
  portalDuplicates: z.array(z.string()),
  supplier: OnecPartySchema,
  buyer: OnecPartySchema,
  consignee: OnecPartySchema,
  recipient: OnecRecipientSchema,
  purpose: z.string().nullable(),
  contract: OnecContractSchema.nullable(),
  /** Итоги из шапки УПД — всей УПД, а не части этой приёмки. */
  printedTotals: z.object({ totalSum: MoneyString.nullable(), vatSum: MoneyString.nullable() }),
  /** Другие приёмки с этой же УПД (общая УПД на несколько рейсов). */
  sharedWith: z.array(z.object({ id: z.string(), displayId: z.number().int() })),
  edo: z.array(OnecEdoSchema),
});
export type OnecDocument = z.infer<typeof OnecDocumentSchema>;

export const OnecGroupSchema = z.object({
  /** doc:<sourceDocumentId> | nodoc — вместе с id приёмки ключ документа 1С. */
  groupKey: z.string(),
  document: OnecDocumentSchema.nullable(),
  lines: z.array(OnecLineSchema),
  totals: OnecTotalsSchema,
});
export type OnecGroup = z.infer<typeof OnecGroupSchema>;

export const OnecExportStateSchema = z.object({
  /**
   * not_exported — 1С ещё не подтверждала; exported — у 1С текущая версия;
   * changed — у 1С другая версия; deleted — 1С применила удаление.
   */
  state: z.enum(['not_exported', 'exported', 'changed', 'deleted']),
  exportedAt: z.string().nullable(),
  exportedHash: z.string().nullable(),
  queueReason: z.enum(['changed', 'deleted', 'restored']).nullable(),
  lastError: z.string().nullable(),
  lastErrorAt: z.string().nullable(),
});
export type OnecExportState = z.infer<typeof OnecExportStateSchema>;

export const OnecDeliverySchema = z.object({
  id: z.string(),
  /** № приёмки в портале. */
  displayId: z.number().int(),
  status: z.string(),
  confirmedAt: z.string().nullable(),
  arrivedAt: z.string().nullable(),
  /** Только для справки: порядок версий держится последовательной обработкой. */
  snapshotAt: z.string(),
  /** Приёмка помечена на удаление (лежит в корзине портала). */
  deletion: z.object({ pendingSince: z.string() }).nullable(),
  operation: z.enum(['supply', 'transfer']),
  sourceShipmentDisplayId: z.number().int().nullable(),
  site: z.object({ code: z.string(), name: z.string(), fotSiteId: z.number().int().nullable() }),
  purpose: z.string().nullable(),
  supplier: OnecPartySchema.nullable(),
  recipient: OnecRecipientSchema,
  contract: OnecContractSchema.nullable(),
  /** УПД из ЭДО, привязанные к приёмке целиком (не к блоку документа). */
  edo: z.array(OnecDeliveryEdoSchema),
  groups: z.array(OnecGroupSchema),
  totals: OnecTotalsSchema,
  contentHash: z.string(),
  hashVersion: z.number().int(),
  export: OnecExportStateSchema,
});
export type OnecDelivery = z.infer<typeof OnecDeliverySchema>;

/**
 * Версия 3 тела приёмки (ONEC_PAYLOAD_VERSION=3): в 1С уходит только то, что
 * диспетчер отметил «② Проверено», и ровно в том виде, в каком отметил (снимок).
 * Строки — из юридической УПД приёмки: УПД из ЭДО (Диадок/СБИС) или УПД,
 * загруженной вручную вместо ЭДО. Факт со сканов из «Документов» не уходит.
 */
/**
 * Реквизиты счёта-фактуры в самой УПД (тело v3, с 09.12.2026). УПД со статусом 1
 * (функция СЧФДОП) — счёт-фактура и передаточный документ; статус 2 (ДОП) —
 * только передаточный, счёта-фактуры нет; СЧФ — только счёт-фактура.
 * `isInvoice`/`status` null — не определён (ручная PDF/фото без распознанного
 * статуса). Нет блока — снимок ② до 09.12.2026.
 */
export const OnecInvoiceSchema = z.object({
  isInvoice: z.boolean().nullable(),
  status: z.union([z.literal(1), z.literal(2)]).nullable(),
  /** `@Функция` УПД как в XML: СЧФДОП | ДОП | СЧФ. */
  function: z.string().nullable(),
  number: z.string().nullable(),
  date: z.string().nullable(),
  correction: z.object({ number: z.string().nullable(), date: z.string().nullable() }).nullable(),
  seller: z.object({ inn: z.string().nullable(), kpp: z.string().nullable() }),
  totalSum: MoneyString.nullable(),
  vatSum: MoneyString.nullable(),
});
export type OnecInvoice = z.infer<typeof OnecInvoiceSchema>;

/**
 * Категория или подкатегория строки УПД (справочник «Категории материалов»). Название — как в
 * справочнике на момент «② Проверено»; сопоставлять по `code`.
 */
export const OnecCategoryRefSchema = z.object({ code: z.string(), name: z.string() });
export type OnecCategoryRef = z.infer<typeof OnecCategoryRefSchema>;

/**
 * Итог категоризации строки УПД (черновик, согласуется с 1С): classified — категория назначена
 * уверенно; low_confidence — назначена, но с низкой уверенностью; unclassified — подходящей нет;
 * service — строка-услуга или работа (категория не определяется); failed — сбой после всех попыток;
 * pending — ещё определяется; not_categorized — УПД получена до включения автокатегоризации.
 */
export const OnecCategoryStatusSchema = z.enum([
  'classified',
  'low_confidence',
  'unclassified',
  'service',
  'failed',
  'pending',
  'not_categorized',
]);
export type OnecCategoryStatus = z.infer<typeof OnecCategoryStatusSchema>;

/** Строка УПД версии 3: строка версии 2 плюс категории (в ответе есть всегда; уверенности модели нет). */
export const OnecLineV3Schema = OnecLineSchema.extend({
  category: OnecCategoryRefSchema.nullable(),
  subcategory: OnecCategoryRefSchema.nullable(),
  categoryStatus: OnecCategoryStatusSchema,
});
export type OnecLineV3 = z.infer<typeof OnecLineV3Schema>;

/**
 * Автокатегоризация документа: pending — идёт; done — закрыта; failed — сбой после всех попыток;
 * skipped — пропущена. `revision` растёт при каждом пересчёте (повтор, правка ручной УПД).
 */
export const OnecCategorizationSchema = z.object({
  state: z.enum(['pending', 'done', 'failed', 'skipped']),
  revision: z.number().int(),
});
export type OnecCategorization = z.infer<typeof OnecCategorizationSchema>;

export const OnecUpdDocumentSchema = z.object({
  /** Ключ документа 1С: edo:<строка реестра> | edo-import:<карточка> | manual:<документ>. */
  key: z.string(),
  matchId: z.string(),
  /** diadoc | sbis | manual (загружена вручную вместо ЭДО). */
  operator: z.string(),
  number: z.string().nullable(),
  date: z.string().nullable(),
  correctionNumber: z.string().nullable(),
  supplier: OnecPartySchema,
  printedTotals: z.object({ totalSum: MoneyString.nullable(), vatSum: MoneyString.nullable() }),
  /** Блок материалов приёмки (документ скана); null — УПД ко всей приёмке. */
  sectionDocumentId: z.string().nullable(),
  recipient: OnecRecipientSchema,
  purpose: z.string().nullable(),
  purposeLabel: z.string().nullable(),
  contract: OnecContractSchema.nullable(),
  /** xml — XML ЭДО; original — загруженный файл (PDF, скан, Excel, XML). */
  file: z.object({
    kind: z.enum(['xml', 'original']),
    sha256: z.string().nullable(),
    sizeBytes: z.number().int().nullable(),
    /** GET с тем же Bearer-токеном; заполняется при выдаче, в снимке его нет. */
    path: z.string().nullable().optional(),
  }),
  /**
   * Одна УПД на несколько машин: строки уходят один раз — с приёмкой с
   * наименьшим номером. У остальных `lines: []` и ссылка, где строки.
   */
  linesIn: z.object({ id: z.string(), displayId: z.number().int() }).nullable(),
  lines: z.array(OnecLineV3Schema),
  totals: OnecTotalsSchema,
  /** Реквизиты счёта-фактуры (см. OnecInvoiceSchema); в снимках до 09.12.2026 нет. */
  invoice: OnecInvoiceSchema.optional(),
  /**
   * Автокатегоризация строк (черновик, согласуется с 1С). В ответе поле есть всегда: null — УПД
   * получена до включения автокатегоризации (у её строк `categoryStatus: "not_categorized"`).
   * В сохранённом снимке ② у старых документов поля нет — при выдаче подставляется null.
   */
  categorization: OnecCategorizationSchema.nullable(),
});
export type OnecUpdDocument = z.infer<typeof OnecUpdDocumentSchema>;

/** Тело версии 3 без полей состояния выгрузки — то, что хранит снимок проверки. */
export const OnecVerifiedBodySchema = z.object({
  bodyVersion: z.literal(3),
  id: z.string(),
  displayId: z.number().int(),
  status: z.string(),
  confirmedAt: z.string().nullable(),
  arrivedAt: z.string().nullable(),
  /** Госномер машины из приёмки как ввели (без пробелов по краям); null — не указан. */
  vehiclePlate: z.string().nullable(),
  site: z.object({ code: z.string(), name: z.string(), fotSiteId: z.number().int().nullable() }),
  purpose: z.string().nullable(),
  purposeLabel: z.string().nullable(),
  supplier: OnecPartySchema.nullable(),
  recipient: OnecRecipientSchema,
  contract: OnecContractSchema.nullable(),
  documents: z.array(OnecUpdDocumentSchema),
  /** Итоги по строкам этой приёмки (без документов, чьи строки в другой). */
  totals: OnecTotalsSchema,
});
export type OnecVerifiedBody = z.infer<typeof OnecVerifiedBodySchema>;

/**
 * Приёмка в теле версии 3: снимок ② «Проверено» плюс живое состояние выгрузки.
 * Непроверенная приёмка (по номеру, для отладки) — предпросмотр без строк XML
 * реестра, `contentHash: null`; в очередь такие не попадают.
 */
export const OnecDeliveryV3Schema = OnecVerifiedBodySchema.extend({
  snapshotAt: z.string(),
  deletion: z.object({ pendingSince: z.string() }).nullable(),
  operation: z.enum(['supply', 'transfer']),
  dispatcher: z.object({
    /** ① «УПД есть». */
    updPresentAt: z.string().nullable(),
    /** ② «Проверено»; null — не проверена. */
    verifiedAt: z.string().nullable(),
    verifiedBy: z.string().nullable(),
    /** После ② поменялось то, что уходит в 1С: 1С ждёт повторной ②. */
    stale: z.boolean(),
  }),
  /** Хеш снимка — подтверждать в ack; null — не проверена. */
  contentHash: z.string().nullable(),
  hashVersion: z.literal(3),
  export: OnecExportStateSchema,
});
export type OnecDeliveryV3 = z.infer<typeof OnecDeliveryV3Schema>;

export const OnecDeliveryV3BatchResponseSchema = z.object({
  snapshotAt: z.string(),
  items: z.array(OnecDeliveryV3Schema),
  /** not_verified — приёмка есть, но без «② Проверено» (и 1С её версию не подтверждала). */
  missing: z.array(
    z.object({ id: z.string(), state: z.enum(['deleted', 'not_found', 'not_verified']) }),
  ),
});
export type OnecDeliveryV3BatchResponse = z.infer<typeof OnecDeliveryV3BatchResponseSchema>;

export const OnecDeliveryBatchResponseSchema = z.object({
  snapshotAt: z.string(),
  items: z.array(OnecDeliverySchema),
  missing: z.array(z.object({ id: z.string(), state: z.enum(['deleted', 'not_found']) })),
});
export type OnecDeliveryBatchResponse = z.infer<typeof OnecDeliveryBatchResponseSchema>;

// ─────────────────────────── Очередь и подтверждение ─────────────────────

export const OnecQueueQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
  cursor: z.string().max(200).optional(),
  /** Только для new: подтверждённые МОЛ раньше этого момента (ISO). */
  confirmedBefore: z.string().datetime({ offset: true }).optional(),
});

export const OnecQueueItemSchema = z.object({
  id: z.string(),
  displayId: z.number().int().nullable(),
  reason: z.enum(['new', 'changed', 'deleted', 'restored']),
  sortAt: z.string(),
  exportedHash: z.string().nullable(),
  detectedHash: z.string().nullable(),
  lastError: z.string().nullable(),
});
export type OnecQueueItem = z.infer<typeof OnecQueueItemSchema>;

export const OnecQueueResponseSchema = z.object({
  items: z.array(OnecQueueItemSchema),
  nextCursor: z.string().nullable(),
  truncated: z.boolean(),
  generatedAt: z.string(),
});
export type OnecQueueResponse = z.infer<typeof OnecQueueResponseSchema>;

export const OnecAckItemSchema = z.union([
  z.object({
    id: z.string().uuid(),
    contentHash: z.string(),
    hashVersion: z.number().int(),
  }),
  z.object({ id: z.string().uuid(), deleted: z.literal(true) }),
  z.object({ id: z.string().uuid(), failed: z.object({ message: z.string().min(1).max(2000) }) }),
]);
export type OnecAckItem = z.infer<typeof OnecAckItemSchema>;

export const OnecAckRequestSchema = z.object({
  items: z.array(OnecAckItemSchema).min(1).max(500),
});

export const OnecAckResultSchema = z.object({
  id: z.string(),
  result: z.enum(['ok', 'unknown_delivery', 'invalid_hash', 'unsupported_hash_version']),
});
export type OnecAckResult = z.infer<typeof OnecAckResultSchema>;

export const OnecAckResponseSchema = z.object({ results: z.array(OnecAckResultSchema) });
