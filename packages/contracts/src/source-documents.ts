import { z } from 'zod';
import { ClassificationSchema } from './sorting-classification.js';

// Виды source_documents:
//  - 'upd'                — УПД (PDF/XML), pdf-parse → текстовый LLM.
//  - 'request'            — заявка/письмо.
//  - 'transport_waybill'  — печатная транспортная накладная (форма РФ 2116).
//  - 'os2_transfer'       — накладная на внутреннее перемещение ОС (форма ОС-2).
//
// Накладные обоих видов (ТН и ОС-2) распознаются единым vision-LLM пайплайном
// (см. waybill-batch.parser.ts): пакет фото загружается одним POST,
// LLM классифицирует каждый файл и возвращает массив документов разных форм.
// Один пакет может породить N source_documents (см. source_bundles).
/**
 * Как сторона документа сопоставлена со справочником «Контрагенты заказчика»
 * (domain/directories/party-canonical.ts):
 *   by_inn            — по ИНН, название подтверждает;
 *   by_name           — ИНН не прочитан, название совпало с одной записью;
 *   name_inn_conflict — ИНН из справочника, а название чужое: не подменено;
 *   inn_suggestion    — ИНН невалиден и на одну цифру от записи с тем же названием;
 *   manual            — выбрано вручную в карточке;
 *   none              — не сопоставлено.
 */
export const PartyMatchSchema = z.object({
  mode: z.enum(['by_inn', 'by_name', 'name_inn_conflict', 'inn_suggestion', 'manual', 'none']),
  /** Для inn_suggestion: ИНН записи и её название. */
  suggestedInn: z.string().nullable().optional(),
  suggestedName: z.string().nullable().optional(),
  /** Для name_inn_conflict: чьё название у этого ИНН в справочнике. */
  innOwnerName: z.string().nullable().optional(),
});
export type PartyMatch = z.infer<typeof PartyMatchSchema>;

export const SourceKindSchema = z.enum(['upd', 'request', 'transport_waybill', 'os2_transfer']);
export const SourceOriginSchema = z.enum(['edo_diadoc', 'manual_xml', 'manual_pdf', 'mail']);
export const SourceStatusSchema = z.enum([
  'parsed',
  'parse_failed',
  'archived',
  'queued',
  'processing',
  'needs_resolution',
]);
export type SourceStatus = z.infer<typeof SourceStatusSchema>;

/**
 * Отображаемый статус документа = реальный статус из БД ИЛИ «draft»,
 * если документ распарсен, но в нём не заполнены ключевые поля для
 * привязки к приёмке/отгрузке. Это derived-статус в UI, в БД его нет.
 *
 * Условия «Черновика» (когда status='parsed'):
 *  - не указан получатель (Подрядчик ИЛИ МОЛ), ИЛИ
 *  - не указан Объект, ИЛИ
 *  - не указана Дата поставки.
 *
 * Когда пользователь дозаполнит и сохранит — derived-статус
 * автоматически переключится на «parsed» (= «Обработано»).
 */
export type DocumentDisplayStatus = SourceStatus | 'draft';

export function getDocumentDisplayStatus(sd: {
  status: SourceStatus;
  direction?: SourceDirection;
  contractorId?: string | null;
  // recipientId — внешний контрагент-получатель, нужен для outbound. На
  // inbound поле обычно null и не учитывается (там роль «получателя»
  // играет наш contractorId).
  recipientId?: string | null;
  recipientMolId?: string | null;
  expectedDate?: string | null;
  siteId?: string | null;
}): DocumentDisplayStatus {
  if (sd.status !== 'parsed') return sd.status;
  // Получатель обязателен только у ОТГРУЗКИ: там мы отдаём материалы наружу, и
  // без внешнего контрагента либо нашего МОЛ непонятно кому.
  //
  // У приёмки подрядчик перестал быть обязательным. Инспектору он не нужен:
  // на площадке важно, ОТ КОГО груз и КОМУ он адресован, а это поставщик и
  // грузополучатель — оба распознаются из самого документа. Подрядчик — это
  // внутренняя привязка затрат, её проставляет менеджер, и ждать её значило бы
  // держать поставку на портале, пока машина стоит под разгрузкой.
  //
  // Приёмка без подрядчика допустима и в базе: CHECK deliveries_recipient_chk
  // запрещает только оба поля сразу, а «оба NULL» — обычная приёмка от
  // внешнего поставщика.
  const hasRecipient = sd.direction === 'outbound' ? !!(sd.recipientId || sd.recipientMolId) : true;
  const hasExpectedDate = !!sd.expectedDate;
  const hasSite = !!sd.siteId;
  if (!hasRecipient || !hasExpectedDate || !hasSite) return 'draft';
  return 'parsed';
}

/** Русский лейбл и цвет antd-тега для каждого отображаемого статуса. */
export function getDocumentDisplayStatusLabel(s: DocumentDisplayStatus): {
  label: string;
  color: string;
} {
  switch (s) {
    case 'draft':
      return { label: 'Черновик', color: 'gold' };
    case 'parsed':
      return { label: 'обработано', color: 'green' };
    case 'queued':
      return { label: 'в очереди', color: 'default' };
    case 'processing':
      return { label: 'распознаётся', color: 'blue' };
    case 'needs_resolution':
      return { label: 'требует решения', color: 'orange' };
    case 'parse_failed':
      return { label: 'ошибка', color: 'red' };
    case 'archived':
      return { label: 'архив', color: 'default' };
  }
}

// Машинно-читаемый код ошибки/состояния, по которому UI решает, какой
// диалог показывать (skip/replace при дубле, alert при mismatch и т.д.).
export const SourceParseErrorCodeSchema = z.enum([
  'duplicate_upd',
  'validation_mismatch',
  'pdf_no_text',
  'parse_failed',
  'internal_error',
  // Шапка УПД распознана, но позиции/итого не извлечены — типично для
  // excel-парсера до Шага 2b. Документ записан со status='needs_resolution',
  // пользователь добавит позиции через UI.
  'partial_parse',
  // ТН-pipeline (legacy): ни один файл из пакета не классифицирован как печатная ТН.
  'no_transport_waybill_found',
  // Waybill-batch pipeline: в пакете не найдено ни одного распознаваемого
  // документа (ни ТН-2116, ни ОС-2). Только рукописное / паспорта качества / прочее.
  'no_waybill_found',
  // Файл из обязательной зоны формы, тип которого не подтвердили ни текстовый
  // классификатор, ни vision. Документ заведён пустым (status='needs_resolution')
  // ТОЛЬКО чтобы файл не исчез из виду: распознавать больше нечем, разбирает
  // человек и закрывает вопрос кнопкой «Разобрано вручную».
  'unrecognized_type',
  // Сопроводительный документ: сертификат, паспорт качества, декларация,
  // проформа — либо файл из зоны «Дополнительные документы». Реквизиты из него
  // не нужны, разбирать нечего, поэтому документ заводится сразу archived. Он
  // существует только затем, чтобы файл был виден и открывался.
  'supplementary',
  // Файл принят, но документа из него не вышло по технической причине: не
  // скачался из S3, упал разбор, не дошёл до классификации. Отдельный код, а не
  // internal_error: последний носят и обычные документы со сломавшимся
  // разбором, а их прятать из «Ожидаемых» и /sync нельзя.
  'not_processed',
  // Распознавание зависало и исчерпало отведённые поколения. Отдельный код, а
  // не not_processed: там разбор упал и сказал почему, здесь работа просто не
  // доехала — диагноз и для менеджера, и для метрик разный.
  'recovery_exhausted',
]);
export type SourceParseErrorCode = z.infer<typeof SourceParseErrorCodeSchema>;

/**
 * Документ-заглушка: запись, заведённая ради того, чтобы принятый файл был
 * виден и открывался, а не ради его содержимого. Реквизитов у неё нет.
 *
 * Отбор ВСЕГДА по паре (статус, код), а не по одному коду: `not_processed`
 * рядом с `parse_failed` — это обычный документ, у которого сорвался разбор, и
 * из выдач он исчезать не должен.
 */
export const STUB_ERROR_CODES = [
  'unrecognized_type',
  'no_waybill_found',
  'not_processed',
  'supplementary',
  // Документ, у которого распознавание так и не доехало. Реквизитов у него нет
  // по той же причине, что у not_processed. Без этой строки он не считался бы
  // заглушкой: портал опрашивал бы его как «ещё в работе» бесконечно, кнопки
  // «разобрано» у него не было бы, а /sync отдал бы его инспектору пустым.
  'recovery_exhausted',
] as const satisfies readonly SourceParseErrorCode[];

/**
 * Заглушки, которые ЖДУТ человека: он открывает файл, вводит реквизиты или
 * закрывает вопрос кнопкой «Разобрано вручную».
 *
 * `supplementary` сюда не входит: он заводится сразу archived, разбирать в нём
 * нечего.
 */
export const ACTIONABLE_STUB_CODES = [
  'unrecognized_type',
  'no_waybill_found',
  'not_processed',
  'recovery_exhausted',
] as const satisfies readonly SourceParseErrorCode[];

/** Заглушка ли это — см. STUB_ERROR_CODES про пару (статус, код). */
export function isStubDocument(row: {
  status: string | null;
  parseErrorCode: string | null;
}): boolean {
  if (row.status !== 'needs_resolution' && row.status !== 'archived') return false;
  return (STUB_ERROR_CODES as readonly string[]).includes(row.parseErrorCode ?? '');
}

/** Заглушка, ожидающая ручного разбора. Archived сюда не попадает по статусу. */
export function isActionableStub(row: {
  status: string | null;
  parseErrorCode: string | null;
}): boolean {
  if (row.status !== 'needs_resolution') return false;
  return (ACTIONABLE_STUB_CODES as readonly string[]).includes(row.parseErrorCode ?? '');
}
export const SourceDirectionSchema = z.enum(['inbound', 'outbound']);
export type SourceDirection = z.infer<typeof SourceDirectionSchema>;

export const VolumeConfidenceSchema = z.enum(['low', 'medium', 'high']);
export type VolumeConfidence = z.infer<typeof VolumeConfidenceSchema>;

export const SourceItemSchema = z.object({
  id: z.string().uuid(),
  materialId: z.string().uuid().nullable(),
  nameRaw: z.string(),
  qty: z.string(),
  unit: z.string(),
  price: z.string().nullable(),
  sum: z.string().nullable(),
  vatRate: z.string().nullable(),
  vatSum: z.string().nullable(),
  expectedDate: z.string().nullable(),
  lineNo: z.number(),
  volumeM3: z.string().nullable(),
  massKg: z.string().nullable(),
  volumeConfidence: VolumeConfidenceSchema.nullable(),
  groupName: z.string().nullable(),
  // Инвентарный номер ОС из строки накладной ОС-2 (например «119866»).
  // Заполняется только для документов kind='os2_transfer'; у ТН и УПД — null.
  // На фронте видимость столбца «Инв.№» в карточке отгрузки/приёмки
  // переключается по kind документа-источника.
  inventoryNumber: z.string().nullable(),
});
export type SourceItem = z.infer<typeof SourceItemSchema>;

export const SourceAttachmentSchema = z.object({
  id: z.string().uuid(),
  s3Key: z.string(),
  filename: z.string(),
  mimeType: z.string().nullable(),
  sizeBytes: z.number().nullable(),
  role: z.enum(['original', 'extracted_text']),
});
export type SourceAttachment = z.infer<typeof SourceAttachmentSchema>;

// ──────────── Авто-сверка арифметики (см. apps/api/src/domain/edo/upd-validation.ts) ───────

export const UpdCheckNameSchema = z.enum([
  'sum_total',
  'vat_total',
  'items_count',
  // Непрерывность напечатанных номеров позиций (графа 1). Ловит то, чего не
  // видит арифметика: строку, потерянную при переносе многострочного
  // наименования, и позицию, задвоенную моделью.
  'items_sequence',
  'row_qty_price',
  'row_vat_rate',
]);
export type UpdCheckName = z.infer<typeof UpdCheckNameSchema>;

export const UpdCheckScopeSchema = z.union([
  z.literal('document'),
  z.object({ row: z.number().int().positive() }),
]);
export type UpdCheckScope = z.infer<typeof UpdCheckScopeSchema>;

export const UpdCheckSchema = z.object({
  name: UpdCheckNameSchema,
  scope: UpdCheckScopeSchema,
  expected: z.number().nullable(),
  actual: z.number().nullable(),
  diff: z.number().nullable(),
  tolerance: z.number(),
  ok: z.boolean(),
  skipReason: z.enum(['no_expected', 'no_actual']).optional(),
});
export type UpdCheck = z.infer<typeof UpdCheckSchema>;

/**
 * Подозрения, которые арифметика доказать не может.
 *
 * Отдельно от `checks`, потому что это не проверка, а догадка по виду чисел:
 * она не входит в `hasMismatch`, не попадает в `failedChecks` и не запускает
 * второй проход — только подсвечивает строку оператору.
 */
export const UpdWarningNameSchema = z.enum([
  'qty_price_swap',
  // Сумма строки в точности равна её количеству при пустой или единичной цене.
  // Так выглядит перенос графы «Количество» в графу стоимости: 72 м³ приезжают
  // суммой 72 ₽, а итог документа собирается из этой же подложной суммы.
  // Арифметика при цене 1 сходится сама с собой, поэтому checks молчат.
  'sum_equals_qty',
  // Цена ровно 1 при ненулевой сумме. Отдельно от предыдущего: единичная цена
  // встречается и там, где сумма количеству не равна, и почти всегда означает,
  // что графа 4 пуста, а модель подставила единицу, чтобы «сошлось».
  'unit_price_one',
  // Количество, умноженное на цену, даёт стоимость С НАЛОГОМ вместо стоимости
  // без него: модель прочитала колонку правее графы 4, и строка завышена ровно
  // на ставку. Арифметика документа при этом сходится сама с собой — итог
  // собран из тех же завышенных строк, поэтому денежные проверки молчат.
  'price_includes_vat',
  // В количестве стоит код единицы измерения из графы 2 бланка: «шт» с 796,
  // «упак» с 778, «м2» с 055. Настоящее количество при этом уезжает в цену,
  // а арифметика остаётся согласованной, поэтому денежные проверки молчат.
  'unit_code_as_qty',
  // Цена упаковки при штучном количестве: модель перебросила множитель между
  // количеством и ценой. На приёмке 13094 «2000 шт × 1,00 ₽» приехало как
  // «2 шт × 1000,00 ₽» — произведение то же, итог документа сходится, и все
  // шесть проверок молчат. Ловится только по виду чисел: цена ровно из одной
  // значащей цифры (так выглядит перенос множителя 10^k), штучная единица и
  // объявленная в наименовании фасовка, которой количество меньше.
  'price_is_pack_price',
  // Реквизиты грузополучателя совпали с покупателем, а сырой текст графы 4
  // этого не подтверждает: там нет ни «он же», ни совпадающего наименования.
  // Именно так выглядит молчаливое копирование покупателя (УПД 9792: в бланке
  // СУ-90, в ответе — СУ-10 с реквизитами покупателя).
  //
  // ВАЖНО: отсутствие consigneeRaw (ответы промптов до v14) предупреждения НЕ
  // порождает — нечем проверять, а заполнять очередь всем подряд нельзя.
  'consignee_copy_unverified',
  // Реквизиты совпали с уже загруженным документом, но СОДЕРЖИМОЕ этого не
  // подтверждает: разошлись итоги, число позиций или их состав. Дубликатом
  // такой документ не помечается и с планшета не убирается — совпадение
  // «поставщик + номер + дата» бывает и у разных отгрузок, а цена ошибки
  // несимметрична: скрытый документ означает недостачу материалов в приёмке.
  'duplicate_unconfirmed',
  // Итог документа (и его НДС) побайтно равен сумме ПОСЛЕДНЕЙ строки, хотя
  // строк больше одной и их сумма с итогом не сходится. Так выглядит документ,
  // у которого строка «Всего к оплате» не видна (второй лист не сфотографирован)
  // или прочитана не та строка: модель берёт итогом сумму последней позиции. За
  // 30 дней до 24.11.2026 — 44 документа, все из сборки. Данные не меняются:
  // исправить итог суммой строк значило бы спрятать недостающий лист.
  'total_equals_last_row',
  // ── Пакетные предупреждения ────────────────────────────────────────────────
  // Три следующих имени относятся не к числам документа, а к его пакету: они
  // говорят, что при нарезке многостраничного файла что-то могло потеряться.
  // Поэтому они УСТОЙЧИВЫЕ: арифметику валидатор пересчитывает при каждом
  // сохранении, а эти вычислить заново нечем — их переносят из прошлого
  // снимка (см. mergePersistentUpdWarnings).
  //
  // Ни одно из них не меняет статус документа и не мешает приёмке: документ с
  // материалами обязан доехать до планшета, даже если к пакету есть вопросы.
  //
  // Страницы, уверенно опознанные как накладная или сертификат, в сегменты
  // УПД не идут — и до сих пор исчезали без всякого следа. Предупреждение
  // говорит: в файле были страницы, которые никто не разобрал.
  'dropped_pages_not_parsed',
  // Номера документов пакета образуют ряд с дыркой (4304…4309 без 4308).
  // Эвристика: непоследовательная нумерация законна, поэтому это повод
  // посмотреть файл, а не признак ошибки.
  'sibling_number_gap',
  // На страницах файла виден номер документа, которому не нашлось ни одного
  // распознанного документа в комплекте. В отличие от предыдущего — прямой
  // признак потери, а не догадка по ряду номеров.
  'page_doc_number_unaccounted',
  // В одном пакете два документа с одним номером, но разными поставщиком или
  // датой. Склейка экземпляров их не трогает — и правильно: один номер у
  // разных поставщиков встречается постоянно. Но так же выглядит и разрез не
  // по границе документа, поэтому пакет стоит посмотреть глазами.
  'sibling_number_duplicate',
  // ИНН поставщика из ответа модели не прошёл проверку (длина, контрольная
  // сумма, ИНН своей организации) и не исправился ни по реестру ЭДО, ни по
  // справочнику. Поставщик выбран по имени — его надо подтвердить. Ставит
  // воркер при SUPPLIER_INN_CHECK=on; снимает повторный разбор с верным ИНН
  // или ручной выбор поставщика. Устойчивое: валидатор вычислить его не может.
  'supplier_inn_unverified',
  // Покупатель и поставщик документа — одна организация, и по спискам и
  // истории ролей нельзя сказать, какая сторона ошибочна (подрядчик, своя
  // организация, двойная роль). Данные не меняются — сторону правит человек.
  // Ставит воркер при PARTY_ROLES_CHECK=on (domain/sourceDocuments/
  // party-roles.ts); снимает повторный разбор без совпадения, ручная правка
  // поставщика или покупателя и любой разбор при выключенном флаге.
  // Устойчивое: валидатор вычислить его не может.
  'buyer_same_as_supplier',
]);
export type UpdWarningName = z.infer<typeof UpdWarningNameSchema>;

/**
 * Имена, которые валидатор вычислить не может: они появляются при сборке
 * пакета и обязаны пережить пересчёт validation (повторный разбор, склейку
 * сегментов, ручную правку документа).
 */
export const PERSISTENT_UPD_WARNING_NAMES = [
  'dropped_pages_not_parsed',
  'sibling_number_gap',
  'page_doc_number_unaccounted',
  'sibling_number_duplicate',
  'supplier_inn_unverified',
  'buyer_same_as_supplier',
] as const satisfies readonly UpdWarningName[];

export function isPersistentUpdWarning(name: UpdWarningName): boolean {
  return (PERSISTENT_UPD_WARNING_NAMES as readonly UpdWarningName[]).includes(name);
}

export const UpdWarningSchema = z.object({
  name: UpdWarningNameSchema,
  scope: UpdCheckScopeSchema,
  // Подробности пакетных предупреждений: какие страницы выброшены, какого они
  // вида, какого номера не хватает. У арифметических подозрений деталей нет —
  // поле опционально и у прежних записей отсутствует.
  details: z
    .object({
      pages: z.array(z.number().int().positive()).optional(),
      pageKinds: z.array(z.string()).optional(),
      docNumbers: z.array(z.string()).optional(),
    })
    .optional(),
});
export type UpdWarning = z.infer<typeof UpdWarningSchema>;

export const UpdValidationSchema = z.object({
  hasMismatch: z.boolean(),
  checkedAt: z.string(),
  checks: z.array(UpdCheckSchema),
  // Опционально: у записей, сделанных до появления поля, его просто нет.
  warnings: z.array(UpdWarningSchema).optional(),
});
export type UpdValidation = z.infer<typeof UpdValidationSchema>;

/**
 * Похоже ли, что количество и цена в строке поменялись местами.
 *
 * Зачем эвристика вообще. Перестановку нельзя поймать арифметикой: проверка
 * `qty × price ≈ sum` от перемены множителей не меняется, и строка проходит как
 * корректная. На бою так прошёл УПД № 848 — «66,294 м² × 8 114,75 ₽» приехало
 * как `qty 8114.75 / price 66.294`.
 *
 * Почему именно эти три условия. Цена хранится как numeric(18,4), и 65.4918 —
 * законное значение, поэтому сама по себе дробная цена поводом не считается.
 * Сигналом становится только совпадение всего сразу: у цены необычная для денег
 * точность, у количества — ровно денежная (два знака), и количество крупнее
 * цены. На корректных строках того же дня (200 × 451.68, 84 × 148.32,
 * 66.294 × 8114.75) не срабатывает.
 *
 * Правило про штучные единицы намеренно не добавлено: `unit` схлопывается в
 * «шт» когда единицу не распознали, и «шт + дробное qty» давало бы ложные
 * предупреждения на ровном месте.
 */
export function suspectQtyPriceSwap(item: { qty?: number | null; price?: number | null }): boolean {
  const { qty, price } = item;
  if (qty == null || price == null) return false;
  if (!Number.isFinite(qty) || !Number.isFinite(price)) return false;
  if (qty <= price) return false;
  return decimalsOf(price) >= 3 && decimalsOf(qty) === 2;
}

/**
 * Сумма строки подозрительно повторяет её количество.
 *
 * Так выглядит перенос графы «Количество» в графу стоимости, когда цен в
 * бланке нет вовсе: керамзит «72 м³» приехал суммой 72 ₽ и стал итогом
 * документа. Арифметическая проверка это пропускает: при пустой цене строка
 * не сверяется, а при подставленной единице `qty × 1 = sum` сходится сама с
 * собой.
 *
 * Цена участвует в условии намеренно: при настоящей цене равенство суммы и
 * количества — совпадение (2 шт по 1 ₽), а не перенос графы.
 */
export function suspectSumEqualsQty(item: {
  qty?: number | null;
  price?: number | null;
  sum?: number | null;
}): boolean {
  const { qty, price, sum } = item;
  if (qty == null || sum == null) return false;
  if (!Number.isFinite(qty) || !Number.isFinite(sum)) return false;
  if (qty === 0 || sum === 0) return false;
  if (Math.abs(qty - sum) > 1e-9) return false;
  return price == null || price === 1;
}

/**
 * Цена ровно 1 при ненулевой сумме.
 *
 * Отдельно от предыдущей эвристики: единица встречается и там, где сумма
 * количеству не равна. Почти всегда означает, что графа 4 пуста, а модель
 * подставила единицу, чтобы арифметика сошлась.
 */
export function suspectUnitPriceOne(item: { price?: number | null; sum?: number | null }): boolean {
  const { price, sum } = item;
  if (price !== 1) return false;
  if (sum == null || !Number.isFinite(sum) || sum === 0) return false;
  return true;
}

/**
 * Цена в строке указана С НДС, хотя графа 4 бланка — без налога.
 *
 * Признак арифметический и потому однозначный: количество, умноженное на цену,
 * даёт стоимость С НАЛОГОМ (графа 9) вместо стоимости без него (графа 5).
 * Модель прочитала колонку правее нужной, и вся строка завышена ровно на
 * ставку. За 30 дней таких строк 155 в 36 документах; пример — УПД № 223379,
 * где расхождение ровно 20 % во всех девяти строках.
 *
 * Почему это не ловится обычной сверкой сумм: числа самосогласованы. Итог
 * документа собирается из тех же завышенных строк, поэтому «Всего к оплате»
 * сходится сам с собой, и денежные проверки молчат.
 *
 * Три оговорки, без которых признак давал бы ложные срабатывания:
 *   * налог должен быть выделен ВЕРНО (vatSum отвечает ставке от базы). Иначе
 *     это другой дефект — модель посчитала НДС процентом от суммы с налогом, —
 *     и лечится он не тем же способом;
 *   * если произведение сходится и с базой тоже (мелкие суммы, где допуск
 *     перекрывает разницу), признак не предъявляется: доказательства нет;
 *   * нулевая ставка исключена: там графы 5 и 9 совпадают законно.
 */
export function suspectPriceIncludesVat(item: {
  qty?: number | null;
  price?: number | null;
  sum?: number | null;
  vatSum?: number | null;
  vatRate?: number | null;
}): boolean {
  const { qty, price, sum, vatSum, vatRate } = item;
  if (qty == null || price == null || sum == null || vatSum == null) return false;
  if (![qty, price, sum, vatSum].every((v) => Number.isFinite(v))) return false;
  if (qty <= 0 || price <= 0 || sum <= 0 || vatSum <= 0) return false;

  const base = sum - vatSum;
  if (base <= 0) return false;

  // Налог выделен верно — значит документ обычный, а перепутана колонка цены.
  if (vatRate != null && Number.isFinite(vatRate) && vatRate > 0) {
    const actualRate = (vatSum / base) * 100;
    if (Math.abs(actualRate - vatRate) > 0.6) return false;
  }

  const product = qty * price;
  const tolerance = Math.max(1, sum * 0.005);
  const matchesWithVat = Math.abs(product - sum) <= tolerance;
  const matchesBase = Math.abs(product - base) <= Math.max(1, base * 0.005);

  // Сошлось с суммой С налогом и НЕ сошлось с базой — только тогда это улика.
  return matchesWithVat && !matchesBase;
}

/**
 * Код ОКЕИ по названию единицы измерения.
 *
 * В бланке УПД единица занимает ДВЕ графы: код (графа 2) и условное
 * обозначение (графа 2а). Модель регулярно принимает код за количество —
 * тогда «шт» приезжает в паре с qty = 796, «упак» с 778, «м2» с 055.
 * Настоящее количество при этом уезжает в цену.
 *
 * Написание единицы приходит как попало («шт» и «шт.», «м2» и «м²», «пог. м»),
 * поэтому сравнение идёт по нормализованной форме.
 */
const OKEI_BY_UNIT: Readonly<Record<string, number>> = {
  шт: 796,
  м: 6,
  м2: 55,
  м3: 113,
  кг: 166,
  т: 168,
  г: 163,
  л: 112,
  упак: 778,
  пар: 715,
  пара: 715,
  рул: 736,
  рулон: 736,
  компл: 839,
  комплект: 839,
  набор: 704,
  изд: 657,
};

/** «шт.» → «шт», «м²» → «м2», «пог. м» → «погм». */
function normalizeUnit(unit: string | null | undefined): string {
  if (!unit) return '';
  return unit.toLowerCase().replace(/²/g, '2').replace(/³/g, '3').replace(/[.\s]/g, '').trim();
}

/**
 * В количестве стоит код единицы измерения, а не количество.
 *
 * Самый частый почерк «съехавших колонок» на бою: УПД-5 (ГРИФФ) — `qty = 796`
 * при единице «шт», настоящие 200 штук уехали в цену; № 2595 — `qty = 778` при
 * «упак», количество 20 стало ценой. Арифметика после такой подмены остаётся
 * внутренне согласованной, поэтому денежные проверки молчат.
 *
 * Код обязан совпасть с СОБСТВЕННОЙ единицей строки — иначе это просто число.
 * Совпадение вида «796 штук» теоретически возможно, но в паре с той же
 * единицей маловероятно, а цена ошибки высока: инспектор примет 796 штук
 * вместо 200.
 */
export function suspectUnitCodeAsQty(item: { qty?: number | null; unit?: string | null }): boolean {
  const { qty, unit } = item;
  if (qty == null || !Number.isFinite(qty) || !Number.isInteger(qty)) return false;
  const code = OKEI_BY_UNIT[normalizeUnit(unit)];
  return code != null && qty === code;
}

/**
 * Код ОКЕИ, соответствующий написанию единицы, или null.
 *
 * Та же таблица, что у `suspectUnitCodeAsQty`, но отданная наружу: разбору
 * дефектов количества нужен не булев признак, а сам код — чтобы отличить
 * «шт с 796» от «м с 6». Вторая копия таблицы в api разошлась бы с этой.
 */
export function okeiCodeForUnit(unit: string | null | undefined): number | null {
  return OKEI_BY_UNIT[normalizeUnit(unit)] ?? null;
}

/**
 * Похоже ли, что в цену попала стоимость упаковки, а в количество — число упаковок.
 *
 * Зачем эвристика. Класс не ловится ничем: произведение не меняется от переноса
 * множителя, поэтому `row_qty_price` сходится, итог документа собран из тех же
 * чисел, и `sum_total` тоже молчит. Существующие подозрения мимо: у
 * `qty_price_swap` требуется qty > price (2 < 1000), у `unit_price_one` — цена
 * ровно 1.
 *
 * Условия намеренно узкие, и каждое отсекает свой источник ложных срабатываний:
 *
 *  - цена из ОДНОЙ значащей цифры (1000, 5000, 400000, но не 1830 и не 526).
 *    Перенос множителя 10^k делает цену «слишком круглой»; настоящая цена так
 *    выглядит редко. Без этого условия признак давал 112 срабатываний за 90
 *    дней вместо шести;
 *  - штучная единица: у метров и килограммов дробное количество нормально;
 *  - фасовка объявлена в самом наименовании («200 шт/уп», «упак. 1000 шт.») и
 *    не меньше десяти — иначе под признак попадают обычные мелкие партии;
 *  - количество меньше фасовки: 6,15 упаковки мешков — это и есть след
 *    переноса, целые 10 упаковок подозрений не вызывают.
 *
 * Проверено на всей истории документов (11 734 строки): шесть срабатываний за
 * 90 дней, ложных среди них нет. Два настоящих дефекта — дюбель из приёмки
 * 13094 и «Мешки полипропиленовые (упак. 1000 шт.) — 6,15 шт × 5000 ₽».
 *
 * Предъявлять ТОЛЬКО там, где арифметика строки сошлась: если строка уже
 * красная, у проверяющего есть сигнал получше, а второй ярлык только запутает.
 */
export function suspectPackPriceScale(item: {
  qty: number | null;
  unit: string | null;
  price: number | null;
  nameRaw: string | null;
}): boolean {
  const { qty, price } = item;
  if (qty == null || price == null) return false;
  if (!Number.isFinite(qty) || !Number.isFinite(price)) return false;
  if (qty <= 0 || price < 100) return false;

  // Цена состоит из одной значащей цифры: c × 10^k, где c — 1..9, k ≥ 2.
  if (!Number.isInteger(price)) return false;
  const magnitude = Math.pow(10, Math.floor(Math.log10(price)));
  if (magnitude < 100) return false;
  if (price % magnitude !== 0) return false;

  if (!PACK_UNITS.has(normalizeUnit(item.unit ?? ''))) return false;

  const pack = packSizeFromName(item.nameRaw);
  if (pack == null || pack < 10) return false;
  return qty < pack;
}

/** Единицы, при которых фасовка вообще имеет смысл. */
const PACK_UNITS = new Set(['шт', 'штук', 'штука']);

/**
 * Фасовка, объявленная в наименовании: «200 шт/уп», «(упак. 1000 шт.)», «100 шт.».
 *
 * Берётся первое число перед «шт» — именно так поставщики и пишут размер
 * упаковки. Если чисел несколько (размеры «10x300»), они стоят до слова и в
 * шаблон не попадают.
 */
function packSizeFromName(nameRaw: string | null): number | null {
  if (!nameRaw) return null;
  const m = /(\d+)\s*шт/i.exec(nameRaw);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Сколько знаков после запятой у числа (без хвостовых нулей). */
function decimalsOf(n: number): number {
  // toFixed(6) вместо String(n): у 0.1 + 0.2 строковое представление даёт 17
  // знаков, и любое число после арифметики выглядело бы «необычно точным».
  const fixed = n.toFixed(6).replace(/0+$/, '');
  const dot = fixed.indexOf('.');
  if (dot < 0) return 0;
  return fixed.length - dot - 1;
}

/**
 * Происхождение получателя inbound-документа (contractor_id либо МОЛ).
 *
 *  null        — получателя не задавали ни человек, ни автоматика;
 *  'manual'    — задал человек: подрядчик, МОЛ или явная очистка поля;
 *  'auto_buyer'— подставлен резолвером из покупателя (графа 6) распознанного УПД.
 *
 * Только для direction='inbound': у outbound получатель — recipient_id, а
 * contractor_id там наш отправитель и «Черновиком» документ из-за него не станет.
 *
 * Значение 'auto_buyer' НЕ даёт прав роли contractor: содержимое файла с
 * публичной страницы недоверенное, см. lib/contractor-scope.ts.
 */
export const RecipientSourceSchema = z.enum(['manual', 'auto_buyer']);
export type RecipientSource = z.infer<typeof RecipientSourceSchema>;

export const SourceWorkHealthSchema = z.enum([
  'alive',
  'missing',
  'terminal',
  'overdue',
  'unknown',
]);
export type SourceWorkHealth = z.infer<typeof SourceWorkHealthSchema>;

/**
 * След проверки ИНН поставщика (apps/api/src/domain/sourceDocuments/
 * supplier-inn-check.ts). `raw` — как прочитала модель, `inn` — итоговый;
 * `linkInn` — запись справочника, к которой документ привязан по имени, когда
 * ИНН исправить не удалось.
 */
export const SupplierInnCheckSchema = z.object({
  mode: z.enum(['shadow', 'on']),
  decision: z.enum(['valid', 'normalized', 'corrected', 'unverified', 'absent']),
  raw: z.string().nullable(),
  inn: z.string().nullable(),
  source: z.enum(['edo', 'directory', 'directory_name']).optional(),
  linkInn: z.string().optional(),
  reason: z.enum(['checksum', 'length', 'own_inn']).optional(),
  candidates: z.array(z.string()).optional(),
});
export type SupplierInnCheckTraceDto = z.infer<typeof SupplierInnCheckSchema>;

export const SourceDocumentSchema = z.object({
  id: z.string().uuid(),
  kind: SourceKindSchema,
  direction: SourceDirectionSchema,
  status: SourceStatusSchema,
  supplierId: z.string().uuid().nullable(),
  recipientId: z.string().uuid().nullable(),
  contractorId: z.string().uuid().nullable(),
  recipientMolId: z.string().uuid().nullable(),
  // Optional по той же причине, что fromSupplierPortal ниже: схема общая с
  // /sync и PATCH-ответами.
  recipientSource: RecipientSourceSchema.nullable().optional(),
  siteId: z.string().uuid().nullable(),
  supplierName: z.string().nullable().optional(),
  contractorName: z.string().nullable().optional(),
  // recipientName актуально для outbound, когда поле «Получатель» —
  // внешний контрагент, выбранный из справочника. Для inbound поле
  // обычно null. Используется фронтом для отображения выбранного
  // контрагента в CustomerCounterpartySelect.
  recipientName: z.string().nullable().optional(),
  recipientMolName: z.string().nullable().optional(),
  siteName: z.string().nullable().optional(),
  // Стороны САМОГО документа: покупатель (графа 6) и грузополучатель (графа 4).
  // Не путать с contractorId/recipientId — те выбирает человек, эти извлекает
  // распознавание. Имена приходят из *_name_raw, поэтому buyerName может быть
  // заполнен при пустом buyerId: графу 4 часто печатают без ИНН, а связать
  // сторону с контрагентом без ИНН нельзя.
  //
  // Все четыре optional: схема общая с /sync и PATCH-ответами, и producers,
  // которые эти поля не собирают, не должны падать на валидации.
  buyerId: z.string().uuid().nullable().optional(),
  buyerName: z.string().nullable().optional(),
  consigneeId: z.string().uuid().nullable().optional(),
  consigneeName: z.string().nullable().optional(),
  // ИНН сторон для второй строки ячейки в списке. Сервер собирает их как
  // COALESCE(*_inn_raw, ИНН справочной записи по FK): распознанный ИНН
  // приоритетнее, справочник закрывает документы до миграции 0095.
  //
  // Optional по той же причине, что и имена: схема общая с /sync и
  // PATCH-ответами, а /sync ИНН не собирает — мобильному клиенту он не нужен.
  supplierInn: z.string().nullable().optional(),
  buyerInn: z.string().nullable().optional(),
  consigneeInn: z.string().nullable().optional(),
  // Единое название сторон (миграция 0158): buyerName/consigneeName при
  // включённом показе — название из «Контрагентов заказчика», а здесь —
  // прочитанное в документе (для подсказки «в документе: …») и как сторона
  // сопоставлена со справочником. Только для портала; /sync их не отдаёт.
  buyerNameRead: z.string().nullable().optional(),
  consigneeNameRead: z.string().nullable().optional(),
  buyerPartyMatch: PartyMatchSchema.nullable().optional(),
  consigneePartyMatch: PartyMatchSchema.nullable().optional(),
  // Проверка ИНН поставщика при распознавании (миграция 0138): исправлен ли
  // он и откуда. Только для карточки портала; /sync поле не отдаёт.
  supplierInnCheck: SupplierInnCheckSchema.nullable().optional(),
  // Пользователь, загрузивший УПД через /upload-upd или /upload-upd-pdf.
  // Для EDO/mail-полученных — NULL (нет конкретного юзера). Мобильный
  // клиент использует createdByUserPhone для кнопки звонка из шапки
  // списка материалов на 1 Этапе приёмки; при отсутствии кнопка не
  // рисуется.
  createdByUserId: z.string().uuid().nullable().optional(),
  createdByUserEmail: z.string().nullable().optional(),
  createdByUserPhone: z.string().nullable().optional(),
  docNumber: z.string().nullable(),
  docDate: z.string().nullable(),
  totalSum: z.string().nullable(),
  vatSum: z.string().nullable(),
  expectedDate: z.string().nullable(),
  origin: SourceOriginSchema,
  llmProviderId: z.string().uuid().nullable(),
  llmConfidence: z.string().nullable(),
  parsedAt: z.string(),
  queuedAt: z.string().nullable(),
  processedAt: z.string().nullable(),
  parseErrorCode: SourceParseErrorCodeSchema.nullable(),
  parseErrorDetails: z.record(z.unknown()).nullable(),
  workHealth: SourceWorkHealthSchema.optional(),
  originalFilename: z.string().nullable(),
  contentHash: z.string().nullable(),
  jobAttempts: z.number(),
  version: z.number(),
  createdAt: z.string(),
  updatedAt: z.string(),
  validation: UpdValidationSchema.nullable(),
  // Документ пришёл с публичной страницы /uploads (от поставщика).
  // Признак — наличие ingest_event с channel='public' у КОРНЕВОГО пакета:
  // накладные router разворачивает в дочерний пакет, и по прямому bundle_id
  // событие не найдётся. Поле optional: схема используется не только в
  // detail-роуте, но и в /sync и в PATCH-ответах, а producers, которые его не
  // считают, не должны падать на валидации ответа.
  fromSupplierPortal: z.boolean().optional(),
  // Идентификатор «машины» — КОРНЕВОЙ пакет загрузки, COALESCE(parent_bundle_id, id).
  // Одна карточка «Машина N» на /uploads = один POST = один корневой пакет, из
  // которого может выйти несколько документов (УПД + УПД + транспортная
  // накладная). Планшет склеивает их в одну карточку и одну приёмку, иначе
  // инспектор оформляет одну и ту же машину несколько раз.
  //
  // Корень, а не bundle_id документа: накладные и сборку УПД router
  // разворачивает в дочерний пакет — та же причина, что у fromSupplierPortal.
  //
  // Непустой ТОЛЬКО для assembly_version='logical_v1', где граница документа —
  // логическая УПД. Для legacy («файл = документ») и для документов без пакета
  // приходит null: там группа = сам документ, склеивать страницы одной УПД в
  // общий список позиций нельзя.
  groupId: z.string().uuid().nullable().optional(),
  // source_bundles.group_revision корневого пакета: растёт и при изменении
  // состава группы, и при изменении реквизитов/позиций любого её документа.
  // Планшет запоминает значение на момент загрузки формы и сверяет перед
  // финализацией — «состав тот же, но суммы другие» сравнением множества id
  // не ловится. Непустой при тех же условиях, что groupId.
  groupRevision: z.number().int().nullable().optional(),
  // «Машина» глазами МЕНЕДЖЕРА: тот же корневой пакет, но без ожидания сборки
  // и публикации. Нужен там, где groupId ещё (или уже) пуст: пока пачка
  // разбирается и после отката сборки на «файл = документ». Менеджер обязан
  // видеть, что строки приехали одним рейсом, раньше инспектора.
  //
  // Непустой только для загрузок с публичного портала: у почты и внутренних
  // загрузок пачка файлов не означает один рейс. Планшет это поле не
  // использует — на нём машина по-прежнему определяется groupId.
  portalGroupId: z.string().uuid().nullable().optional(),
  // Сколько нетехнических документов в этой машине. Нужно карточке: смена
  // объекта переносит поставку ЦЕЛИКОМ, и менеджер должен видеть, скольких
  // строк это коснётся, до сохранения. Непустое там же, где portalGroupId.
  portalGroupSize: z.number().int().nullable().optional(),
  // УПД, загруженная диспетчером вместо ЭДО («Загрузить УПД» в окне «+ ЭДО»,
  // 0165): номер приёмки, где она стоит юридической УПД. Только портал (список и
  // карточка документа); /sync такие документы не отдаёт.
  legalUploadDeliveryDisplayId: z.number().int().nullable().optional(),
  // Сводка машины для строки группы в списке «Документы» (скобка «−/+»).
  // Только портал и только список: /sync её не отдаёт. Считается по ВСЕЙ
  // машине, а не по строкам страницы, — «найдено M из N» при фильтре честное.
  machine: z
    .object({
      /** Голова машины (= portalGroupId). */
      id: z.string().uuid(),
      /** Нетехнических документов в машине. */
      documentCount: z.number().int(),
      /** Отправок с /uploads в машине; больше одной — объединена вручную. */
      uploadCount: z.number().int(),
      /** Номера приёмок (display_id), в которые попали документы машины. */
      deliveryNumbers: z.array(z.number().int()),
    })
    .nullable()
    .optional(),
  // Карточка документа: сколько отправок в машине, если она объединена
  // вручную (> 1), и её полный состав — его «Разъединить» шлёт как
  // expectedDocumentIds. Только detail портала.
  machineMergedUploads: z.number().int().nullable().optional(),
  machineDocumentIds: z.array(z.string().uuid()).optional(),
});
export type SourceDocument = z.infer<typeof SourceDocumentSchema>;

/** Публичная отправка: комментарий поставщика и время. Недоверенный текст. */
export const SourceSubmissionSchema = z.object({
  comment: z.string().nullable(),
  submittedAt: z.string(),
});
export type SourceSubmission = z.infer<typeof SourceSubmissionSchema>;

// Файл поставки, сохранённый БЕЗ распознавания: либо человек положил его в
// зону «Дополнительные документы», либо тип определить не удалось. s3Key
// намеренно не отдаём — ссылка выдаётся отдельным маршрутом с проверкой прав.
export const ExtraFileSchema = z.object({
  id: z.string().uuid(),
  /** Пакет, которому принадлежит файл: корневой пакет поставки. */
  bundleId: z.string().uuid(),
  filename: z.string(),
  mimeType: z.string().nullable(),
  sizeBytes: z.number().nullable(),
  /** null — файл из второй зоны формы, классификация не запускалась. */
  detectedKind: z.string().nullable(),
  reason: z.string().nullable(),
});
export type ExtraFile = z.infer<typeof ExtraFileSchema>;

/**
 * Состояние ручного повторного распознавания (кнопка «Распознать повторно»).
 *
 * Отдаётся только в карточке документа: списку хватает статуса строки — повтор
 * возвращает документ в `queued`, и таблица сама показывает «в очереди».
 * А вот ОТКАЗ повтора статусом не виден вовсе: неудачная попытка восстанавливает
 * прежнее состояние документа целиком, и без этого поля кнопка выглядела бы как
 * «нажал — ничего не произошло».
 */
export const SourceReparseStateSchema = z.object({
  state: z.enum(['queued', 'processing', 'succeeded', 'failed']),
  /** Поколение диспетчеризации, к которому относится попытка. */
  generation: z.number(),
  at: z.string(),
  /** Почему повтор не удался. Заполняется только у state='failed'. */
  reason: z.string().nullable().optional(),
});
export type SourceReparseState = z.infer<typeof SourceReparseStateSchema>;

/**
 * Операция (приёмка или отгрузка), в которой участвует документ. Для окна
 * дубликата и следа решения: «принят в №24827 · подтверждена МОЛ».
 */
export const SourceDuplicateOperationSchema = z.object({
  kind: z.enum(['delivery', 'shipment']),
  id: z.string().uuid(),
  displayId: z.number().int(),
  statusLabel: z.string().nullable(),
  /** Приёмка — время въезда, отгрузка — время выезда. */
  at: z.string().nullable(),
  /** В корзине: планшет такую операцию не учитывает. */
  pendingDeletion: z.boolean(),
});
export type SourceDuplicateOperation = z.infer<typeof SourceDuplicateOperationSchema>;

/**
 * След решения «копия оставлена как новая поставка» (миграция 0148). Снимок на
 * момент решения: какой документ был найден и в каких операциях он был.
 */
export const SourceDuplicateResolutionSchema = z.object({
  action: z.literal('kept'),
  existingId: z.string().uuid().nullable(),
  existingDocNumber: z.string().nullable(),
  operations: z.array(SourceDuplicateOperationSchema),
  comment: z.string().nullable(),
  userName: z.string().nullable(),
  at: z.string(),
});
export type SourceDuplicateResolution = z.infer<typeof SourceDuplicateResolutionSchema>;

/** Копия этого же документа, оставленная как новая поставка. */
export const SourceKeptCopySchema = z.object({
  id: z.string().uuid(),
  docNumber: z.string().nullable(),
  expectedDate: z.string().nullable(),
  siteName: z.string().nullable(),
  at: z.string(),
  userName: z.string().nullable(),
});
export type SourceKeptCopy = z.infer<typeof SourceKeptCopySchema>;

/**
 * Всё про дубликаты в карточке документа: решение по нему самому и копии,
 * оставленные от такого же документа. `selfAccepted` — принят ли сам документ
 * так, как это понимает планшет (живая приёмка/отгрузка): если нет, а копия
 * оставлена, на планшете могут быть две карточки.
 */
export const SourceDuplicateTrailSchema = z.object({
  resolution: SourceDuplicateResolutionSchema.nullable(),
  keptCopies: z.array(SourceKeptCopySchema),
  selfAccepted: z.boolean(),
});
export type SourceDuplicateTrail = z.infer<typeof SourceDuplicateTrailSchema>;

/** Документ с тем же ключом дедупликации, что и копия. */
export const SourceDuplicateSiblingSchema = z.object({
  id: z.string().uuid(),
  status: SourceStatusSchema,
  parseErrorCode: z.string().nullable(),
  docNumber: z.string().nullable(),
  expectedDate: z.string().nullable(),
  siteName: z.string().nullable(),
  /** На него указывает пометка дубликата. */
  isExisting: z.boolean(),
  /** Принят так, как это понимает планшет. */
  accepted: z.boolean(),
  operations: z.array(SourceDuplicateOperationSchema),
  /** Связи ЭДО: от удаления защищают, на планшете документ не прячут. */
  edoLinks: z.number().int(),
});
export type SourceDuplicateSibling = z.infer<typeof SourceDuplicateSiblingSchema>;

export const SourceDuplicateKeepReasonSchema = z.enum([
  'legacy',
  'incomplete',
  'sibling_not_accepted',
  'same_machine',
]);
export type SourceDuplicateKeepReason = z.infer<typeof SourceDuplicateKeepReasonSchema>;

/**
 * Ответ GET /source-documents/:id/duplicate-info — всё, что нужно окну
 * разрешения дубликата. Кнопки рисуются по `keep.allowed`/`replace.allowed`,
 * а сервер при нажатии считает то же самое теми же функциями.
 */
export const SourceDuplicateInfoSchema = z.object({
  id: z.string().uuid(),
  supplierName: z.string().nullable(),
  docNumber: z.string().nullable(),
  docDate: z.string().nullable(),
  expectedDate: z.string().nullable(),
  siteName: z.string().nullable(),
  duplicateCheck: z
    .object({ verdict: z.string(), detail: z.string().nullable() })
    .nullable(),
  existingId: z.string().uuid().nullable(),
  /** Найденный документ уже удалён. */
  existingMissing: z.boolean(),
  siblings: z.array(SourceDuplicateSiblingSchema),
  keep: z.object({
    allowed: z.boolean(),
    reason: SourceDuplicateKeepReasonSchema.nullable(),
    message: z.string().nullable(),
    /** Чего не хватает копии (reason='incomplete'): docNumber, items, itemsIncomplete. */
    missing: z.array(z.string()),
    /** Какие документы мешают (sibling_not_accepted, same_machine). */
    blockingIds: z.array(z.string().uuid()),
  }),
  replace: z.object({
    allowed: z.boolean(),
    reason: z.enum(['original_used', 'no_existing_ref']).nullable(),
  }),
});
export type SourceDuplicateInfo = z.infer<typeof SourceDuplicateInfoSchema>;

export const SourceDocumentDetailSchema = SourceDocumentSchema.extend({
  items: z.array(SourceItemSchema),
  attachments: z.array(SourceAttachmentSchema),
  // null — повтор ни разу не запускался. Optional по той же причине, что и
  // submission: схема переиспользуется ответами PATCH/POST и /sync.
  reparse: SourceReparseStateSchema.nullable().optional(),
  // Файлы поставки, которые не распознавались. Показываются у любого документа
  // комплекта: карточка одна на все типы, а сертификат относится к поставке
  // целиком. `.default([])` без внешнего `.optional()` — входное поле остаётся
  // необязательным (схема переиспользуется ответами PATCH/POST, где его нет), а
  // на выходе массив обязателен и фронту не нужен `?? []`.
  extraFiles: z.array(ExtraFileSchema).default([]),
  // Последняя публичная отправка этого комплекта: комментарий поставщика и
  // время. Персональных данных здесь нет, поэтому доступно всем, кто видит
  // документ. Optional по той же причине, что и fromSupplierPortal: схема
  // используется ещё и в /sync, и в PATCH-ответах, где поле не считается.
  submission: SourceSubmissionSchema.nullable().optional(),
  // Дубликаты: решение «оставлена как новая поставка» и оставленные копии
  // такого же документа. Только карточка портала; /sync и мобильный клиент
  // поле не получают (null — дубликатов нет или ключа документа нет).
  duplicateTrail: SourceDuplicateTrailSchema.nullable().optional(),
  // Сортировка строк по «Категориям материалов» (бета): только с `?classify=1`, только
  // admin и manager и только при включённой сортировке. Без флага поля нет вовсе — ответ
  // не меняется ни на байт (его читает планшет).
  classification: ClassificationSchema.optional(),
});
export type SourceDocumentDetail = z.infer<typeof SourceDocumentDetailSchema>;

/**
 * Принятый файл, по которому документа ещё нет.
 *
 * Раньше такой файл не был виден в «Документах» вообще: он появлялся там
 * только по итогам разбора — настоящим документом или заглушкой. Между приёмом
 * и разбором (а при зависшей очереди это часы) менеджер видел пустоту и не мог
 * отличить «поставщик ничего не присылал» от «прислал, но мы ещё не разобрали».
 *
 * Это НЕ документ: у него нет ни реквизитов, ни статуса разбора, и принять его
 * нельзя. Поэтому отдельный тип и отдельное поле ответа, а не элемент items.
 */
export const PendingFileSchema = z.object({
  /**
   * Стабильный ключ строки для UI — `registry:<itemId>`.
   *
   * С префиксом намеренно: список рисует ожидающие файлы вместе с документами,
   * и без него React мог бы переиспользовать DOM-строку файла для появившегося
   * по нему документа — с чужим состоянием раскрытия и выделения.
   */
  key: z.string(),
  itemId: z.string().uuid(),
  bundleId: z.string().uuid(),
  /** Машина, в которую входит файл (для той же цветовой метки, что у документов). */
  portalGroupId: z.string().uuid().nullable(),
  filename: z.string(),
  mimeType: z.string().nullable(),
  sizeBytes: z.number().int().nullable(),
  siteName: z.string().nullable(),
  expectedDate: z.string().nullable(),
  /** Когда файл приняли. */
  createdAt: z.string(),
  /**
   * `awaiting_processing` — файл в хранилище, ждёт разбора.
   * `not_stored` — форма приняла, хранилище не взяло: нужна повторная отправка.
   *   Ссылки на такой файл нет и быть не может — объекта не существует.
   */
  state: z.enum(['awaiting_processing', 'not_stored']),
});
export type PendingFile = z.infer<typeof PendingFileSchema>;

export const SourceDocumentListResponseSchema = z.object({
  items: z.array(SourceDocumentSchema),
  total: z.number(),
  /**
   * Принятые файлы без документа. Отдаются только на ПЕРВОЙ странице (offset=0)
   * со своим счётчиком: items листаются и сортируются по реквизитам документа,
   * которых у файла нет, и подмешивание сломало бы и пагинацию, и total.
   */
  pendingFiles: z.array(PendingFileSchema).optional(),
  pendingTotal: z.number().optional(),
  /**
   * Сколько страниц получилось при нарезке списка.
   *
   * Страница режется по ПОСТАВКАМ — документы одной загрузки не разъезжаются
   * по разным страницам, — поэтому строк на ней около `limit`, а не ровно
   * столько. Вывести число страниц из `total / limit` из-за этого нельзя, и
   * пагинатор берёт его отсюда. `total` при этом остаётся числом документов:
   * надпись «Всего» на экране считает документы, а не машины.
   *
   * Необязательное: старые клиенты (планшет) поля не ждут и продолжают
   * считать страницы по-своему.
   */
  pageCount: z.number().optional(),
  /**
   * Сколько строк (документов и принятых файлов) легло на предыдущие страницы
   * при той же нарезке по поставкам. С него портал начинает «№» страницы:
   * `(page - 1) * limit` при плавающих страницах давал пропуски номеров.
   * Необязательное: старые клиенты поля не ждут.
   */
  rowOffset: z.number().optional(),
});

// Компактный снимок «основного» документа-источника операции — первого
// элемента sourceDocumentIds (по возрастанию sourceDocumentId, тот же порядок,
// что и в массиве). Нужен спискам «Операции», чтобы показать номер/контрагента/
// поставщика/сумму привязанного документа БЕЗ отдельной выгрузки всего
// справочника документов (раньше фронт тянул source-documents?limit=1000).
// supplierName/contractorName сервер резолвит тем же COALESCE, что и в
// GET /source-documents: supplierName = COALESCE(suppliers.name,
// counterparties.name); contractorName = counterparties.name по contractor_id.
//
// buyerName/consigneeName — стороны из шапки УПД, теми же выражениями, что в
// основном DTO: COALESCE(*_name_raw, counterparties.name). Именно COALESCE, а не
// голый JOIN: графу 4 печатают без ИНН, связать такую сторону не с чем, и без
// *_name_raw грузополучатель исчезал бы ровно в историях операций.
export const PrimarySourceDocumentSchema = z.object({
  id: z.string().uuid(),
  kind: SourceKindSchema,
  docNumber: z.string().nullable(),
  totalSum: z.string().nullable(),
  contractorId: z.string().uuid().nullable(),
  supplierName: z.string().nullable(),
  contractorName: z.string().nullable(),
  buyerName: z.string().nullable(),
  consigneeName: z.string().nullable(),
  // ИНН тех же сторон — второй строкой в ячейке истории операций. Здесь без
  // optional: оба продюсера (deliveries.ts, shipments.ts) считают их одним
  // выражением с основным DTO, и пропуск поля был бы дефектом, а не вариантом.
  supplierInn: z.string().nullable(),
  buyerInn: z.string().nullable(),
  consigneeInn: z.string().nullable(),
});
export type PrimarySourceDocument = z.infer<typeof PrimarySourceDocumentSchema>;

// Все документы операции: и связанные (delivery_sources / shipment_sources), и
// те, что остались только в происхождении позиций после отвязки. Нужен карточке
// операции: шапка перечисляет номера СВЯЗАННЫХ документов и складывает их
// суммы, а материалы разложены по блокам — по одному на каждый упомянутый
// документ, чтобы было видно, чьи это строки.
//
// Отдельная схема, а не расширение PrimarySourceDocumentSchema: там снимок
// «основного» документа с контрагентами для колонок списка, здесь — реквизиты
// самой бумаги. supplierId сюда намеренно не входит: поставщик операции — её
// собственное поле (его правит /supplier-from-directory), и переписывать его
// «первым документом» нельзя.
/**
 * Сводка сверки документа ДЛЯ КАРТОЧКИ ОПЕРАЦИИ — узкая проекция UpdValidation.
 *
 * Зачем не сам `validation`. Полный снимок весит в среднем 1,7 КБ, а на
 * патологическом документе — 64 КБ; список приёмок отдаёт десятки документов за
 * раз. Здесь остаются только провалившиеся проверки и подозрения — в среднем
 * 138 байт, то есть в двенадцать раз меньше.
 *
 * Почему `failedChecks` — объекты `UpdCheck`, а не имена. Готовый
 * `UpdValidationSummary` (карточка документа, фото-документ) принимает ровно
 * `UpdCheck[]` и `UpdWarning[]`, и карточка приёмки должна показывать те же
 * слова и те же числа. Имена потребовали бы второго словаря объяснений — ровно
 * той расходящейся копии, из-за которой у фото когда-то завёлся свой промпт.
 *
 * Числа тут обязаны быть: `documents.list:view` есть только у manager и
 * contractor, а замечания оставляет monitor — уйти за подробностями в раздел
 * «Документы» он не может, сводка для него единственный источник.
 */
export const OperationDocumentValidationSchema = z.object({
  hasMismatch: z.boolean(),
  // Только `ok: false` и без `skipReason`: пропущенная проверка — не проблема.
  failedChecks: z.array(UpdCheckSchema),
  warnings: z.array(UpdWarningSchema),
  /**
   * Позиции документа, к которым относятся проблемные строки, — по id, а НЕ по
   * номеру строки.
   *
   * `scope.row` — порядковый номер позиции внутри документа, и на боевых данных
   * он сегодня совпадает с `source_document_items.line_no` (11 724 строки, ноль
   * расхождений). А вот `delivery_items.line_no` совпадает с ним лишь у 77%
   * строк: приёмка нумерует свои позиции сама. Поэтому подсветка в карточке
   * операции идёт строго через `sourceDocumentItemId`.
   *
   * Пустой массив — законное состояние: снимок мог устареть (см. guard в
   * summarizeForOperation) или у строк нет связи с документом. Тогда текст
   * сводки остаётся, а подсветки нет.
   */
  problemItemIds: z.array(z.string().uuid()),
});
export type OperationDocumentValidation = z.infer<typeof OperationDocumentValidationSchema>;

export const OperationSourceDocumentSchema = z.object({
  id: z.string().uuid(),
  kind: SourceKindSchema,
  status: SourceStatusSchema,
  docNumber: z.string().nullable(),
  // YYYY-MM-DD, как в GET /source-documents: карточка печатает значение как есть.
  docDate: z.string().nullable(),
  expectedDate: z.string().nullable(),
  totalSum: z.string().nullable(),
  vatSum: z.string().nullable(),
  // true — документ привязан к операции сейчас; false — связь снята, а позиции с
  // этим происхождением остались (unlink-source без deleteItems их не трогает).
  linked: z.boolean(),
  /**
   * Сверка документа — только когда есть что показать.
   *
   * Строго `.optional()`, а не `.nullable()`: у здорового документа ключа нет
   * вовсе, и ответ остаётся байт-в-байт прежним. Это же позволяет ручной сборке
   * литерала `OperationSourceDocument` на фронте компилироваться без правок, а
   * мобильному клиенту — не заметить изменения (он `sourceDocuments` вообще не
   * объявляет, а `/sync` их не шлёт).
   */
  validation: OperationDocumentValidationSchema.optional(),
  /**
   * Сколько позиций в самом документе и сколько из них доехало до операции.
   *
   * Зачем. Приёмка 13157: в УПД три позиции, в приёмке две, и увидеть это было
   * негде — заголовок блока показывал «(2)», как будто столько и было. За
   * месяц таких приёмок 90–117, и ещё у 58–69 не связано ни одной позиции.
   * Проверено, что это не разделение документа между операциями: документ
   * привязан ровно к одной, а «лишние» позиции не использованы нигде.
   *
   * Оба поля опциональны: продюсер, который их не считает (черновик «из УПД» на
   * фронте, офлайн-снимок), просто не заполняет — заголовок тогда прежний.
   */
  itemsCount: z.number().int().nonnegative().optional(),
  /** Уникальные позиции документа, попавшие в операцию (COUNT DISTINCT). */
  coveredItemsCount: z.number().int().nonnegative().optional(),
});
export type OperationSourceDocument = z.infer<typeof OperationSourceDocumentSchema>;

/**
 * Тело `POST /deliveries/:id/unlink-source` и `/shipments/:id/unlink-source`.
 *
 * `deleteItems` — удалить вместе со связью все строки блока документа (и
 * добавленные в него вручную). По умолчанию выключен: так работает старый
 * бандл портала, который держит строки в форме и вернул бы удалённые сервером
 * следующим «Сохранить».
 *
 * `baseVersion` — версия операции, с которой форма взяла строки. Для удаления
 * обязательна: сервер сверяет её под блокировкой и отвечает 409, если с тех
 * пор операцию меняли, — иначе удалились бы и строки, которых человек не видел.
 */
export const UnlinkSourceBodySchema = z
  .object({
    sourceDocumentId: z.string().uuid(),
    deleteItems: z.boolean().optional(),
    baseVersion: z.number().int().nonnegative().optional(),
  })
  .refine((b) => !b.deleteItems || b.baseVersion !== undefined, {
    message: 'baseVersion обязателен при deleteItems',
    path: ['baseVersion'],
  });
export type UnlinkSourceBody = z.infer<typeof UnlinkSourceBodySchema>;

export const ManualUpdUploadRequestSchema = z.object({
  xml: z.string().min(1).max(10_000_000),
  direction: SourceDirectionSchema,
  contractorId: z.string().uuid(),
  siteId: z.string().uuid(),
  // Опциональная дата фактической поставки товара. Сохраняется в
  // source_documents.expected_date — поле уже существует в схеме
  // (используется для заявок-request). Формат: YYYY-MM-DD.
  expectedDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .optional(),
  // Если указан — подтверждение «Заменить» существующий УПД с этим id.
  // Сервер удалит старый и создаст новый.
  replaceExistingId: z.string().uuid().optional(),
});
export type ManualUpdUploadRequest = z.infer<typeof ManualUpdUploadRequestSchema>;

export const ManualUpdUploadResponseSchema = z.object({
  id: z.string().uuid(),
  itemsCount: z.number(),
});

// ──────────── Конфликт дубликата УПД (общий для PDF и XML) ────────────
// Возвращается с кодом 409, когда при загрузке найден УПД с тем же
// supplier_id + doc_number + doc_date. Клиент показывает диалог
// «Заменить / Пропустить» и при «Заменить» повторяет запрос с
// replaceExistingId = existing.id.

export const UpdDuplicateExistingSchema = z.object({
  id: z.string().uuid(),
  docNumber: z.string().nullable(),
  docDate: z.string().nullable(),
  supplierId: z.string().uuid().nullable(),
  totalSum: z.string().nullable(),
  createdAt: z.string(),
});
export type UpdDuplicateExisting = z.infer<typeof UpdDuplicateExistingSchema>;

export const UpdDuplicateConflictSchema = z.object({
  error: z.literal('duplicate_upd'),
  existing: UpdDuplicateExistingSchema,
});
export type UpdDuplicateConflict = z.infer<typeof UpdDuplicateConflictSchema>;

export const SourceDocumentDirectionUpdateSchema = z.object({
  direction: SourceDirectionSchema,
});
export type SourceDocumentDirectionUpdate = z.infer<typeof SourceDocumentDirectionUpdateSchema>;

// ──────────── PDF УПД (двухшаговый flow: parse → confirm) ────────────

export const UpdPdfPartySchema = z.object({
  inn: z.string().nullable().optional(),
  kpp: z.string().nullable().optional(),
  name: z.string().nullable().optional(),
});

// Позиция УПД, возвращённая LLM.
//
// vatRate/vatSum — налоговая ставка (%) и сумма НДС по строке. Извлекаются
// промптом v5+: они нужны веб-портал для колонки «Сумма НДС» в таблице
// материалов приёмки. До v5 эти поля игнорировались (см. комментарий
// миграции 0019); старые позиции в БД остаются с NULL.
//
// z.preprocess мэппит snake_case → camelCase: если LLM (несмотря на
// промпт v5 и JSON Schema в camelCase) вернёт volume_m3/mass_kg/
// volume_confidence/group_name/name_raw/vat_rate/vat_sum — значения
// подхватятся в соответствующие camelCase-поля. Иначе Zod с .optional()
// молча отбрасывал бы snake_case ключи, и в БД попадал NULL.
const SNAKE_TO_CAMEL_ITEM: Record<string, string> = {
  volume_m3: 'volumeM3',
  mass_kg: 'massKg',
  volume_confidence: 'volumeConfidence',
  group_name: 'groupName',
  name_raw: 'nameRaw',
  vat_rate: 'vatRate',
  vat_sum: 'vatSum',
};
/**
 * Числовое поле ответа модели, которое НЕ ИМЕЕТ ПРАВА уронить разбор.
 *
 * 19.08 промпт v13 попросил номер позиции, модель вернула `"rowNo": "1"`
 * строкой, и `z.number()` отверг ВЕСЬ ответ: корректно распознанная ТТН
 * (номер, дата, стороны, позиция с суммами) превратилась в «не распознано».
 * Отсюда правило: необязательное поле, добавленное ради диагностики, при любом
 * непонятном значении становится null, а документ живёт дальше.
 *
 * `positiveInt` — для номеров строк: дробное, ноль и отрицательное значат, что
 * прочитано не то, и тоже дают null.
 *
 * `nonNegativeInt` — для счётчиков: то же самое, но ноль допустим. Отдельно от
 * `positiveInt` намеренно: у `itemsCount` прежний контракт разрешал ноль, и
 * менять это заодно с ослаблением типа нельзя — правка обязана быть
 * поведенчески нейтральной для всех значений, которые проходили раньше.
 */
function lenientNumber(opts: { positiveInt?: boolean; nonNegativeInt?: boolean } = {}) {
  return z.preprocess((raw) => {
    // Поля вовсе нет — так и оставляем: `optional` означает «старый промпт про
    // это не спрашивал», и подменять отсутствие на null значило бы менять
    // поведение там, где ничего не менялось.
    if (raw === undefined) return undefined;
    let n: number | null = null;
    if (typeof raw === 'number') {
      n = Number.isFinite(raw) ? raw : null;
    } else if (typeof raw === 'string') {
      const trimmed = raw.trim().replace(',', '.');
      if (trimmed === '') return null;
      // Только строка, которая ЦЕЛИКОМ число. «1а» — законный номер подпозиции
      // в бланке, но не число: parseFloat дал бы 1 и создал дубль с настоящей
      // первой строкой, то есть ложное расхождение на ровном месте.
      if (!/^-?\d+(\.\d*)?$/.test(trimmed)) return null;
      const parsed = Number.parseFloat(trimmed);
      n = Number.isFinite(parsed) ? parsed : null;
    } else {
      return null;
    }
    if (n == null) return null;
    if (opts.nonNegativeInt) {
      if (!Number.isInteger(n) || n < 0) return null;
      return n;
    }
    if (!opts.positiveInt) return n;
    // «3.» и «3» — номер строки; «2.7» — прочитано не то поле.
    if (!Number.isInteger(n) || n <= 0) return null;
    return n;
  }, z.number().nullable().optional());
}

/**
 * Текстовое поле ответа модели, которое НЕ ИМЕЕТ ПРАВА уронить разбор.
 *
 * Тот же принцип, что у `lenientNumber`: поле добавлено ради диагностики, и
 * любое непонятное значение (число, объект, пустая строка) становится `null`,
 * а документ живёт дальше. Обрезка по длине — от ответов, где модель вместо
 * одной графы вываливает половину документа.
 */
function lenientString(maxLength = 500) {
  return z.preprocess((raw) => {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.replace(/\s+/g, ' ').trim();
    if (trimmed === '') return null;
    return trimmed.slice(0, maxLength);
  }, z.string().nullable().optional());
}

export const UpdPdfItemSchema = z.preprocess(
  (raw) => {
    if (!raw || typeof raw !== 'object') return raw;
    const r = raw as Record<string, unknown>;
    const out: Record<string, unknown> = { ...r };
    for (const [snake, camel] of Object.entries(SNAKE_TO_CAMEL_ITEM)) {
      if (out[camel] == null && out[snake] != null) out[camel] = out[snake];
    }
    return out;
  },
  z.object({
    nameRaw: z.string().min(1),
    // rowNo — порядковый номер позиции из графы 1 бланка, как он НАПЕЧАТАН.
    // Нужен не для отображения, а для проверки целостности списка: числа и
    // наименования съезжают на соседнюю строку, когда наименование занимает
    // две-три печатных строки, и суммы при этом иногда продолжают сходиться.
    // Последовательность 1..N без пропусков и дублей — единственный признак,
    // не зависящий от бланка и от того, напечатано ли «Всего наименований».
    // Опционально: старые версии промпта поле не возвращают, и проверка тогда
    // просто пропускается.
    rowNo: lenientNumber({ positiveInt: true }),
    // qty допускает null: строки-услуги УПД (доставка, погрузка) идут без
    // количества (в графе 3 формы прочерк «--»), и модель честно возвращает
    // null. ВАЖНО оставить именно null (не коерсить в 0): построчная сверка
    // qty × price в validateUpdTotals пропускает строку только при qty==null;
    // если подставить 0, а модель вернёт price — получаем ложный mismatch
    // «0 ≠ base». Дефолт для вставки в БД ('0') ставит воркер (как waybill-путь).
    qty: z.number().nullable().optional(),
    // unit нормализуем в 'шт': на суммы не влияет, а `.default('шт')` не ловил
    // null (только undefined) — отсюда часть исходного бага.
    unit: z
      .string()
      .nullable()
      .optional()
      .transform((v) => (v && v.trim() ? v : 'шт')),
    // price — цена за единицу БЕЗ НДС (графа 4 формы УПД «Цена/тариф
    // за единицу»). Берётся как есть, не как sum/qty. См. промпт v7
    // (миграция 0061).
    price: z.number().nullable().optional(),
    // sum — стоимость С НАЛОГОМ — всего по строке (графа 9 формы УПД).
    // НЕ «Стоимость без налога» (графа 5). Веб-портал отображает это
    // значение в колонке «Сумма» позиций УПД. Внимание: price (без НДС)
    // и sum (с НДС) на разных налоговых базах — построчная проверка
    // qty × price ≈ sum / (1 + vatRate/100), см. upd-validation.ts.
    sum: z.number().nullable().optional(),
    // Налоговая ставка в процентах (например, 22, 20, 10, 0). null допустим,
    // если строка «Без НДС» — тогда vatSum обычно тоже null/0.
    vatRate: z.number().nullable().optional(),
    // Сумма налога по строке в рублях (отдельная колонка «Сумма налога»
    // формы УПД, не путать с `sum`).
    vatSum: z.number().nullable().optional(),
    // Графы товарной накладной ТОРГ-12, по которым количество считается
    // кодом (domain/edo/torg12-qty). В бланке без цен количество товара
    // напрямую не напечатано: есть «Количество в одном месте» (графа 7) и
    // «Количество мест, штук» (графа 8), а в графе 10 «Количество (масса
    // нетто)» стоит масса в килограммах — её модель и отдаёт как qty.
    //
    // Умножение делает код, а не промпт: арифметика в промпте уже проверена
    // и ухудшает чтение колонок (v15/v16 против v13). Поля возвращает только
    // новая версия УПД-промпта; на прежних приходит undefined, и правило
    // молчит.
    qtyPerPlace: lenientNumber(),
    places: lenientNumber(),
    massNetKg: lenientNumber(),
    // Те же необязательные поля-довески: их формат тоже не должен решать
    // судьбу документа.
    volumeM3: lenientNumber(),
    massKg: lenientNumber(),
    volumeConfidence: VolumeConfidenceSchema.nullable().optional(),
    groupName: z.string().nullable().optional(),
  }),
);
export type UpdPdfItem = z.infer<typeof UpdPdfItemSchema>;

export const UpdPricingSchema = z.preprocess(
  (value) => {
    if (value == null) return value;
    return value === 'printed' || value === 'absent' || value === 'unclear' ? value : null;
  },
  z.enum(['printed', 'absent', 'unclear']).nullable().optional(),
);
export type UpdPricing = z.infer<typeof UpdPricingSchema>;

export const UpdPdfParsedSchema = z.object({
  docNumber: z.string().nullable().optional(),
  docDate: z.string().nullable().optional(),
  totalSum: z.number().nullable().optional(),
  vatSum: z.number().nullable().optional(),
  // Явный ответ модели: стоимость напечатана, структурно отсутствует либо
  // качество изображения не позволяет решить. optional сохраняет ответы всех
  // старых промптов; мусор приводится к null и не влияет на готовность.
  pricing: UpdPricingSchema,
  // Значение из строки УПД «Всего наименований N»; null/undefined, если парсер
  // не смог его извлечь — тогда сверка по кол-ву позиций пропускается.
  //
  // Мягкий тип, как у rowNo: строгий `z.number().int().nonnegative()` отверг бы
  // ВЕСЬ ответ модели из-за одного диагностического поля — корректно
  // распознанный документ стал бы `parse_failed`. Ровно так уже случилось с
  // rowNo на промпте v13, когда модель вернула его строкой. Просить счётчик в
  // промпте (v14) до этой правки было нельзя: чем настойчивее просишь, тем
  // выше шанс получить «12 наименований» вместо 12.
  itemsCount: lenientNumber({ nonNegativeInt: true }),
  supplier: UpdPdfPartySchema.nullable().optional(),
  recipient: UpdPdfPartySchema.nullable().optional(),
  // Грузополучатель (графа 4). Появился в промпте v9; на v8 и старше приходит
  // undefined, поэтому optional — иначе воркер помечал бы parse_failed всё,
  // что разобрано прежним промптом. ИНН в графе 4 печатают редко: сторона
  // сохраняется как текст (consignee_name_raw), а FK — только когда ИНН есть.
  consignee: UpdPdfPartySchema.nullable().optional(),
  // Сырой текст графы 4 — «Грузополучатель и его адрес», как он НАПЕЧАТАН.
  //
  // Нужен потому, что структурированный `consignee` — это суждение модели, а
  // не свидетельство: промпт v13 прямо запрещает переносить реквизиты
  // покупателя, и модель всё равно их подставляет (УПД 9792 — СУ-90 в бланке,
  // СУ-10 в ответе, confidence 1,0). По сырой строке уже НАША сторона
  // различает буквальное «он же», напечатанное полностью наименование и
  // ничем не подтверждённое копирование.
  //
  // Доказательством сам по себе тоже не является — модель способна выдумать и
  // его. Поэтому используется только для предупреждения оператору, но НЕ для
  // автоматической замены стороны. Появляется с промпта v14; на v13 и старше
  // приходит undefined, и предупреждение не выставляется.
  consigneeRaw: lenientString(),
  items: z.array(UpdPdfItemSchema),
  // confidence — обязательное. Без default: если LLM не вернёт поле,
  // Zod бросит ошибку парсинга, воркер пометит документ parse_failed.
  // Раньше default(0.5) тихо подменял отсутствующее значение, и в UI у
  // всех документов была уверенность 50% (см. лог УПД 201/21125720).
  confidence: z.number().min(0).max(1),
});
export type UpdPdfParsed = z.infer<typeof UpdPdfParsedSchema>;

// ──────────── Накладные (ТН-2116 и ОС-2) — мульти-документный batch ────────
// Vision-LLM получает пакет изображений одним вызовом и возвращает массив
// найденных документов. Каждый документ классифицирован по форме
// (`tn_2116` или `os2`) и несёт свой набор полей. Один пакет → N
// source_documents в БД. Если массив пустой — worker помечает bundle как
// parse_failed с кодом 'no_waybill_found'.
//
// Партии файлов (например лицевая + оборотная одной ТН) LLM склеивает по
// совпадению docNumber и возвращает одним элементом массива.

export const WaybillPartySchema = z.object({
  inn: z.string().nullable().optional(),
  name: z.string().nullable().optional(),
});
export type WaybillParty = z.infer<typeof WaybillPartySchema>;

// «Сдатчик»/«Получатель» в ОС-2 — внутренние подразделения, не контрагенты.
// `name` — ФИО МОЛ + текст (например «Медников Р.С. Основной склад IT»).
// `department` — отдельный текст подразделения, если LLM смогла выделить.
export const WaybillInternalPartySchema = z.object({
  name: z.string().nullable().optional(),
  department: z.string().nullable().optional(),
});
export type WaybillInternalParty = z.infer<typeof WaybillInternalPartySchema>;

export const WaybillItemSchema = z.object({
  nameRaw: z.string().min(1),
  qty: z.number().nullable().optional(),
  unit: z.string().nullable().optional(),
  // Инвентарный номер — заполняется только в ОС-2.
  invNumber: z.string().nullable().optional(),
  // Цены — заполняются только в ОС-2.
  price: z.number().nullable().optional(),
  sum: z.number().nullable().optional(),
});
export type WaybillItem = z.infer<typeof WaybillItemSchema>;

// tn_1t — товарно-транспортная накладная формы № 1-Т (Госкомстат №78, ОКУД
// 0345009). Отдельное значение, а не 'tn_2116': формы разные, и по ним
// по-разному читаются стороны — в 1-Т грузоотправитель и грузополучатель
// печатаются в шапке товарного раздела, а не в нумерованных разделах 2116.
// В kind документа обе дают 'transport_waybill', то есть тег «Накладная» на
// портале и планшете одинаков.
//
// forwarding_receipt — экспедиторская расписка транспортной компании. Её разбирает
// код по текстовому слою PDF (domain/edo/forwarding-receipt.ts), а не модель:
// в схему ответа LLM это значение намеренно не входит. Стороны те же, что у ТН,
// — отправитель и получатель с ИНН, — поэтому и kind тот же: «Накладная».
export const WaybillFormSchema = z.enum(['tn_2116', 'tn_1t', 'os2', 'forwarding_receipt']);
export type WaybillForm = z.infer<typeof WaybillFormSchema>;

export const WaybillDocumentSchema = z.object({
  form: WaybillFormSchema,
  docNumber: z.string().nullable().optional(),
  docDate: z.string().nullable().optional(), // YYYY-MM-DD
  // Только для tn_2116: грузоотправитель (поставщик).
  shipper: WaybillPartySchema.nullable().optional(),
  // Только для tn_2116: грузополучатель (подрядчик).
  consignee: WaybillPartySchema.nullable().optional(),
  // Только для os2: внутренний отправитель.
  sender: WaybillInternalPartySchema.nullable().optional(),
  // Только для os2: внутренний получатель.
  recipient: WaybillInternalPartySchema.nullable().optional(),
  // Только для os2: «Итого по документу» из шапки таблицы.
  totalSum: z.number().nullable().optional(),
  items: z.array(WaybillItemSchema),
  confidence: z.number().min(0).max(1),
});
export type WaybillDocument = z.infer<typeof WaybillDocumentSchema>;

export const WaybillBatchParsedSchema = z.object({
  // Пустой массив = LLM не нашла ни одного распознаваемого документа в пакете.
  // Worker пометит bundle как parse_failed с кодом 'no_waybill_found' и ни
  // одного source_document не создаёт.
  documents: z.array(WaybillDocumentSchema),
});
export type WaybillBatchParsed = z.infer<typeof WaybillBatchParsedSchema>;

export const SourceDocumentFileResponseSchema = z.object({
  url: z.string().url(),
  filename: z.string(),
  mimeType: z.string().nullable(),
});
export type SourceDocumentFileResponse = z.infer<typeof SourceDocumentFileResponseSchema>;

/**
 * Какие страницы исходного файла принадлежат документу.
 *
 * Один PDF-пакет режется на несколько УПД, но вложением к каждой карточке
 * остаётся файл целиком — страницы не вырезаются. Портальный вьюер по этим
 * данным открывает нужную страницу и подписывает диапазон; планшету они не
 * нужны, поэтому в SourceDocumentDetailSchema (её отдаёт и /sync) не входят.
 *
 * Страницы 1-based и относятся к КОНКРЕТНОМУ вложению: документ может быть
 * собран из нескольких файлов, и сквозной нумерации у него нет.
 */
export const SourceDocumentPagesResponseSchema = z.object({
  attachments: z.array(
    z.object({
      attachmentId: z.string().uuid(),
      pages: z.array(z.number().int().positive()),
    }),
  ),
});
export type SourceDocumentPagesResponse = z.infer<typeof SourceDocumentPagesResponseSchema>;

// ──────────── Асинхронная загрузка PDF УПД в очередь ────────────
// Запрос — multipart/form-data, поэтому Zod-схема описывает только
// нефайловые поля. Ответ — созданный документ в статусе 'queued'.

export const UpdPdfQueueRequestSchema = z.object({
  direction: SourceDirectionSchema,
  // Получатель — либо контрагент-подрядчик, либо МОЛ, либо ничего.
  // Multipart всегда приходит строкой, поэтому пустую строку приводим к null.
  contractorId: z
    .union([z.literal(''), z.string().uuid()])
    .transform((v) => (v === '' ? null : v))
    .nullable()
    .optional(),
  recipientMolId: z
    .union([z.literal(''), z.string().uuid()])
    .transform((v) => (v === '' ? null : v))
    .nullable()
    .optional(),
  siteId: z.string().uuid(),
  // Опциональная дата фактической поставки. Multipart всегда приходит
  // строкой, поэтому пустую строку приводим к null.
  expectedDate: z
    .union([z.literal(''), z.string().regex(/^\d{4}-\d{2}-\d{2}$/)])
    .transform((v) => (v === '' ? null : v))
    .nullable()
    .optional(),
});
export type UpdPdfQueueRequest = z.infer<typeof UpdPdfQueueRequestSchema>;

export const UpdPdfQueueResponseSchema = z.object({
  created: SourceDocumentSchema,
  // true, если файл с таким contentHash уже был загружен у этого подрядчика
  // — возвращён существующий документ, новый джоб не поставлен.
  alreadyExists: z.boolean(),
});
export type UpdPdfQueueResponse = z.infer<typeof UpdPdfQueueResponseSchema>;

// ──────────── Единый вход «Загрузить документы» (router) ────────────
// Экспериментальный общий вход: одна кнопка принимает любые поддерживаемые
// файлы (PDF/Excel/изображения), система сама классифицирует и роутит в
// существующие парсеры, записывая решение по каждому файлу (журнал
// bundle_import_items). Старые точечные эндпоинты остаются.

// Запрос — те же поля метаданных, что у УПД/накладных (multipart).
export const UploadDocumentsRequestSchema = UpdPdfQueueRequestSchema;
export type UploadDocumentsRequest = z.infer<typeof UploadDocumentsRequestSchema>;

export const UploadDocumentsResponseSchema = z.object({
  bundleId: z.string().uuid(),
  // queued | processing | parsed | parse_failed
  status: z.string(),
  // true — этот же набор файлов уже загружали (вернули существующий bundle).
  alreadyExists: z.boolean(),
  // Файлы, принятые формой, но не легшие в хранилище: остальные при этом
  // сохранены и разбираются. Пусто в подавляющем большинстве загрузок.
  // Необязательное — старые клиенты поля не ждут.
  notStored: z.array(z.string()).optional(),
});
export type UploadDocumentsResponse = z.infer<typeof UploadDocumentsResponseSchema>;

// Тип, который классификатор присвоил файлу.
export const DocClassSchema = z.enum([
  'upd',
  'transport_waybill',
  'os2_transfer',
  'm15',
  // Документ о качестве или соответствии: сертификат, паспорт качества,
  // декларация, протокол испытаний. Реквизиты из него не берут.
  'supplementary',
  'unknown',
]);
export type DocClass = z.infer<typeof DocClassSchema>;

// Одна строка журнала решений (bundle_import_items): что сделали с файлом.
export const ImportItemSchema = z.object({
  id: z.string().uuid(),
  sourceFilename: z.string(),
  // null у файлов из зоны «Дополнительные документы»: их не классифицируют.
  detectedKind: DocClassSchema.nullable(),
  confidence: z.number().nullable(),
  parserUsed: z.string().nullable(),
  // created | needs_review | skipped | failed
  status: z.string(),
  reason: z.string().nullable(),
  createdDocumentIds: z.array(z.string()),
});
export type ImportItem = z.infer<typeof ImportItemSchema>;

// Результат импорта пачки: сводка + список файлов с решениями.
export const ImportResultSchema = z.object({
  bundleId: z.string().uuid(),
  status: z.string(),
  summary: z.object({
    created: z.number(),
    needsReview: z.number(),
    failed: z.number(),
    // Сохранены без распознавания: вторая зона формы и файлы с неопознанным
    // типом. Без отдельного счётчика менеджер решил бы, что файл потерялся.
    skipped: z.number(),
  }),
  items: z.array(ImportItemSchema),
});
export type ImportResult = z.infer<typeof ImportResultSchema>;

// ──────────── Комплекты без распознанных документов ────────────
// Поставка, в которой ни одного документа не появилось: прислали только
// сертификаты, либо тип ни одного файла определить не удалось. Карточки
// документа у такой поставки нет, и это единственная точка входа к её файлам.

export const ExtraOnlyBundleSchema = z.object({
  bundleId: z.string().uuid(),
  siteName: z.string().nullable(),
  expectedDate: z.string().nullable(),
  createdAt: z.string(),
  /** Комментарий поставщика из публичной отправки; null — внутренняя загрузка. */
  comment: z.string().nullable(),
  files: z.array(ExtraFileSchema),
});
export type ExtraOnlyBundle = z.infer<typeof ExtraOnlyBundleSchema>;

export const ExtraOnlyBundleListResponseSchema = z.object({
  items: z.array(ExtraOnlyBundleSchema),
  total: z.number(),
});
export type ExtraOnlyBundleListResponse = z.infer<typeof ExtraOnlyBundleListResponseSchema>;

// ──────────── Bulk-удаление source_documents ────────────
// Тело — массив id. Ответ — те, кого удалили, и те, кого пропустили
// (с указанием причины). Best-effort: каждая запись — независимая
// транзакция. Записи с привязками к приёмке/отгрузке не удаляются,
// а попадают в skipped с reason='has_references'. Идиоматично для
// bulk-операций: фронт показывает пользователю «удалено X, пропущено Y».

export const SourceDocumentBulkDeleteRequestSchema = z.object({
  ids: z.array(z.string().uuid()).min(1).max(500),
});
export type SourceDocumentBulkDeleteRequest = z.infer<typeof SourceDocumentBulkDeleteRequestSchema>;

export const SourceDocumentBulkDeleteSkipReasonSchema = z.enum([
  'has_references',
  'not_found',
  'internal_error',
]);
export type SourceDocumentBulkDeleteSkipReason = z.infer<
  typeof SourceDocumentBulkDeleteSkipReasonSchema
>;

export const SourceDocumentBulkDeleteResponseSchema = z.object({
  deleted: z.array(z.string().uuid()),
  skipped: z.array(
    z.object({
      id: z.string().uuid(),
      reason: SourceDocumentBulkDeleteSkipReasonSchema,
    }),
  ),
});
export type SourceDocumentBulkDeleteResponse = z.infer<
  typeof SourceDocumentBulkDeleteResponseSchema
>;

// ──────────── Разрешение статуса needs_resolution ────────────

export const UpdResolveDuplicateRequestSchema = z.object({
  // skip — удалить копию; replace — удалить найденный документ и распознать
  // копию заново; keep — оставить копию как новую поставку (уходит на планшет).
  action: z.enum(['skip', 'replace', 'keep']),
  // Только для keep: почему копия — отдельная поставка («вторая машина по той
  // же накладной»). Необязательно: автор и время пишутся всегда.
  comment: z.string().trim().max(500).optional(),
});
export type UpdResolveDuplicateRequest = z.infer<typeof UpdResolveDuplicateRequestSchema>;

export const UpdAcknowledgeMismatchRequestSchema = z.object({
  reason: z.string().max(1000).optional(),
});
export type UpdAcknowledgeMismatchRequest = z.infer<typeof UpdAcknowledgeMismatchRequestSchema>;

/**
 * Ответ POST /source-documents/:id/reparse.
 *
 * `plan` — каким путём документ будет распознан заново: тем же, каким он
 * появился. Возвращается не ради UI (он ждёт смены статуса строки), а ради
 * диагностики: по логу видно, что накладная ушла m15-путём, а УПД из комплекта
 * фото — сегментным, а не «одним файлом целиком».
 */
export const SourceReparseResponseSchema = z.object({
  ok: z.literal(true),
  plan: z.enum(['single', 'm15', 'segment', 'waybill']),
});
export type SourceReparseResponse = z.infer<typeof SourceReparseResponseSchema>;
export const SourceRecoverResponseSchema = z.object({
  ok: z.literal(true),
  outcome: z.enum(['recovered', 'terminalized']),
  generation: z.number().int().nonnegative(),
  jobId: z.string().nullable(),
  reason: z.string().optional(),
});
export type SourceRecoverResponse = z.infer<typeof SourceRecoverResponseSchema>;

// ──────────── Журнал LLM-вызовов (для админского drawer) ────────────

export const LlmCallSchema = z.object({
  id: z.string().uuid(),
  sourceDocumentId: z.string().uuid().nullable(),
  providerId: z.string().uuid().nullable(),
  promptId: z.string().uuid().nullable(),
  docKind: z.string(),
  model: z.string().nullable(),
  requestMessages: z.unknown(),
  requestSchema: z.unknown().nullable(),
  responseRaw: z.string().nullable(),
  responseParsed: z.unknown().nullable(),
  promptTokens: z.number().nullable(),
  completionTokens: z.number().nullable(),
  latencyMs: z.number(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: z.string(),
});
export type LlmCall = z.infer<typeof LlmCallSchema>;

export const LlmCallListResponseSchema = z.object({
  items: z.array(LlmCallSchema),
});
