/**
 * Блок `classification` — результат сортировки строк документа по справочнику
 * «Категории материалов» (план `temp/material-groups/plan-two-pass.md`, ред. 3, раздел 6;
 * основа — `plan.md`, ред. 7, раздел 7).
 *
 * Сортировщик — модели решений OpenRouter (Decisions API), два захода на часть строк:
 *  1) категория — среди всех действующих категорий и «нет подходящего»;
 *  2) подкатегория — среди включённых подкатегорий назначенной категории и «нет
 *     подходящего»; только для строк, чья категория назначена и имеет подкатегории.
 * Ничего не сохраняется: блок собирается на сервере и отдаётся в ответе.
 *
 * Правила блока (проверяет сервер, а не модель):
 *  - каждая строка входа — ровно один элемент `items`, в порядке входа;
 *  - коды — только действующих категорий и подкатегорий своей категории;
 *  - на каждом заходе своя отсечка (решает, назначать ли) и свой порог уверенности
 *    (только метка «низкая уверенность»); сравнение — до округления;
 *  - категория назначается почти всегда: лучшая категория с вероятностью не ниже
 *    отсечки, даже если модель выбрала «нет подходящего» (`none_preferred`);
 *  - подкатегория — выбор модели; «нет подходящего», отказ или ниже отсечки — остаётся
 *    только категория (`subgroup: null`);
 *  - у категории без подкатегорий `subgroup` — null, заход 2 не идёт.
 *
 * Поле `debug` (сырые вызовы OpenRouter) приходит только admin и только по флагу:
 * решает маршрут, схема его лишь описывает.
 *
 * Блок входит в ответ `POST /api/v1/sorting/run` и (по `?classify=1`) в ответы
 * `GET /api/v1/source-documents/:id` и `GET /api/v1/admin/rd/runs/:id/result`.
 * Блок — бета: его читает только наш веб, поля меняются без слоя совместимости.
 */
import { z } from 'zod';

/** Ключ варианта «нет подходящего» в вопросе Decisions. Дефис не проходит формат кода справочника — с кодом не совпадёт. */
export const CLASSIFICATION_NONE_KEY = 'none-of-these';

export const ClassificationItemStatusSchema = z.enum([
  /** Назначено, уверенность не ниже порога. */
  'classified',
  /** Назначено, но уверенность ниже порога, модель её не дала или склонялась к «нет подходящего». */
  'low_confidence',
  /** Не назначено: «нет подходящего», отказ, ниже отсечки или пустая строка. */
  'unclassified',
  /** Ответа нет: вызов не удался или ответ не прошёл проверку. */
  'error',
]);
export type ClassificationItemStatus = z.infer<typeof ClassificationItemStatusSchema>;

export const ClassificationReasonSchema = z.enum([
  /** `low_confidence`: уверенность ниже порога. */
  'below_threshold',
  /** `low_confidence`: модель не вернула вероятность выбора. */
  'no_confidence',
  /** `low_confidence`: категория назначена, хотя модель выбрала «нет подходящего». */
  'none_preferred',
  /** `unclassified`: модель выбрала «нет подходящего». */
  'none',
  /** `unclassified`: модель отказалась отвечать (`refusal`). */
  'refusal',
  /** `unclassified`: вероятность лучшего варианта ниже отсечки (или известна и равна 0). */
  'below_floor',
  /** `unclassified`: у строки пустое наименование — в модель не отправлялась. */
  'empty_name',
  /** `error`: в ответе нет вопроса этой строки. */
  'missing_answer',
  /** `error`: модель вернула вариант, которого не было в вопросе. */
  'invalid_choice',
  /** `error`: ответ незнакомого типа. */
  'unexpected_answer',
  /** `error`: вызов Decisions не удался (или строки не отправлялись: нет ключа, слишком много строк). */
  'call_failed',
  /** `error`: в справочнике нет действующих категорий. */
  'directory_empty',
]);
export type ClassificationReason = z.infer<typeof ClassificationReasonSchema>;

export const ClassificationRefSchema = z.object({
  code: z.string(),
  name: z.string(),
});
export type ClassificationRef = z.infer<typeof ClassificationRefSchema>;

export const ClassificationAlternativeSchema = z.object({
  /** Код категории (заход 1) или подкатегории (заход 2). */
  code: z.string(),
  confidence: z.number().min(0).max(1),
});
export type ClassificationAlternative = z.infer<typeof ClassificationAlternativeSchema>;

/** Лучший вариант, не прошедший отсечку (`below_floor`), с его вероятностью. */
export const ClassificationCandidateSchema = z.object({
  code: z.string(),
  name: z.string(),
  confidence: z.number().min(0).max(1),
});
export type ClassificationCandidate = z.infer<typeof ClassificationCandidateSchema>;

/** Ответ одного захода по строке: заход 1 — категория, заход 2 — подкатегория. */
export const ClassificationStepSchema = z.object({
  status: ClassificationItemStatusSchema,
  /** Назначенная категория / подкатегория; null — не назначена. */
  choice: ClassificationRefSchema.nullable(),
  /** Вероятность назначенного варианта, 0..1 (округлена); не назначено или неизвестна — null. */
  confidence: z.number().min(0).max(1).nullable(),
  /**
   * Только при `below_floor`: на заходе 1 — лучшая категория (если у всех известных
   * вероятностей нули — выбранная моделью), на заходе 2 — выбор модели, с вероятностью.
   * Иначе null.
   */
  candidate: ClassificationCandidateSchema.nullable(),
  /** До трёх следующих по вероятности вариантов, без назначенного (или кандидата) и «нет подходящего». */
  alternatives: z.array(ClassificationAlternativeSchema),
  /** Вероятность «нет подходящего», если модель её дала. */
  noneConfidence: z.number().min(0).max(1).nullable(),
  reason: ClassificationReasonSchema.nullable(),
});
export type ClassificationStep = z.infer<typeof ClassificationStepSchema>;

export const ClassificationSubcategorySkippedSchema = z.enum([
  /** У назначенной категории нет включённых подкатегорий. */
  'no_subcategories',
  /** Категория не назначена (не определена или ошибка захода 1). */
  'category_not_assigned',
]);
export type ClassificationSubcategorySkipped = z.infer<
  typeof ClassificationSubcategorySkippedSchema
>;

export const ClassificationItemSchema = z.object({
  /** Ключ строки у сервера (`sdi:<id>` для строки документа и т. п.). */
  rowKey: z.string(),
  /** Номер строки в запросе к модели, с 1, в порядке входа. */
  n: z.number().int().min(1),
  /** Наименование, как ушло в модель. */
  text: z.string(),
  unit: z.string().nullable(),
  /** Итог строки по двум заходам. */
  status: ClassificationItemStatusSchema,
  /** Причина итога: одна, по правилам плана (раздел 4). У «уверенно» — null. */
  reason: ClassificationReasonSchema.nullable(),
  /** Назначенная категория (= `category.choice`). */
  group: ClassificationRefSchema.nullable(),
  /** Назначенная подкатегория (= `subcategory.choice`); у категории без подкатегорий — null. */
  subgroup: ClassificationRefSchema.nullable(),
  /** Заход 1; null — строка в модель не уходила (пустое имя, не отправлена, справочник пуст). */
  category: ClassificationStepSchema.nullable(),
  /** Заход 2; null — не запускался. */
  subcategory: ClassificationStepSchema.nullable(),
  /** Почему заход 2 не запускался; null — запускался или строка в модель не уходила. */
  subcategorySkipped: ClassificationSubcategorySkippedSchema.nullable(),
});
export type ClassificationItem = z.infer<typeof ClassificationItemSchema>;

/** Отсечка (ниже — не назначается) и порог уверенности (ниже — «низкая уверенность») одного захода. */
export const ClassificationPassThresholdsSchema = z.object({
  floor: z.number().min(0).max(1),
  lowConfidence: z.number().min(0).max(1),
});
export type ClassificationPassThresholds = z.infer<typeof ClassificationPassThresholdsSchema>;

export const ClassificationThresholdsSchema = z.object({
  category: ClassificationPassThresholdsSchema,
  subcategory: ClassificationPassThresholdsSchema,
});
export type ClassificationThresholds = z.infer<typeof ClassificationThresholdsSchema>;

export const ClassifierInfoSchema = z.object({
  service: z.literal('openrouter_decisions'),
  decisionModel: z.string(),
  directoryVersion: z.string(),
  /** Действующих категорий (варианты захода 1, без «нет подходящего»). */
  categories: z.number().int().min(0),
  /** Включённых подкатегорий у действующих категорий. */
  subcategories: z.number().int().min(0),
  thresholds: ClassificationThresholdsSchema,
});
export type ClassifierInfo = z.infer<typeof ClassifierInfoSchema>;

export const ClassificationSummarySchema = z.object({
  total: z.number().int().min(0),
  classified: z.number().int().min(0),
  lowConfidence: z.number().int().min(0),
  unclassified: z.number().int().min(0),
  errors: z.number().int().min(0),
});
export type ClassificationSummary = z.infer<typeof ClassificationSummarySchema>;

export const ClassificationUsageSchema = z.object({
  /** Вызовов Decisions за запрос, включая неудачные; повторы на 429/5xx не считаются (они — в `debug.calls[].attempts`). */
  calls: z.number().int().min(0),
  inputTokens: z.number().int().min(0),
  costUsd: z.number().min(0),
  /** `calls` по заходам: `category + subcategory = calls`. */
  callsByPass: z.object({
    category: z.number().int().min(0),
    subcategory: z.number().int().min(0),
  }),
});
export type ClassificationUsage = z.infer<typeof ClassificationUsageSchema>;

/** Один вызов Decisions для вкладки «Отладка». Без ключа. */
export const ClassificationDebugCallSchema = z.object({
  /** `category` — заход 1, `subcategory` — заход 2. */
  purpose: z.enum(['category', 'subcategory']),
  /** Номер части строк, с 0. */
  chunk: z.number().int().min(0),
  url: z.string(),
  model: z.string(),
  request: z.unknown(),
  response: z.unknown(),
  httpStatus: z.number().int().nullable(),
  attempts: z.number().int().min(0),
  durationMs: z.number().int().min(0),
  inputTokens: z.number().int().min(0).nullable(),
  costUsd: z.number().min(0).nullable(),
  /** Модель, которую назвал OpenRouter в ответе. */
  servedModel: z.string().nullable(),
  error: z.string().nullable(),
});
export type ClassificationDebugCall = z.infer<typeof ClassificationDebugCallSchema>;

export const ClassificationDebugSchema = z.object({
  calls: z.array(ClassificationDebugCallSchema),
});
export type ClassificationDebug = z.infer<typeof ClassificationDebugSchema>;

export const ClassificationSchema = z.object({
  /**
   * `error` — у каждой отправленной строки сбой вызова на заходе 1; `partial` — сбой вызова
   * хоть у одной строки на любом заходе; иначе `ok`. Неверный ответ модели — не сбой вызова.
   */
  status: z.enum(['ok', 'partial', 'error']),
  classifier: ClassifierInfoSchema,
  /** Считает итог строки (`items[].status`). */
  summary: ClassificationSummarySchema,
  items: z.array(ClassificationItemSchema),
  usage: ClassificationUsageSchema,
  durationMs: z.number().int().min(0),
  /** Причина `partial`/`error` — первая ошибка вызова; при `ok` — null. */
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
  debug: ClassificationDebugSchema.optional(),
});
export type Classification = z.infer<typeof ClassificationSchema>;
