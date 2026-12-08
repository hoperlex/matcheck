/**
 * Блок `classification` — результат сортировки строк документа по справочнику
 * «Категории материалов» (план `temp/material-groups/plan.md`, ред. 7, раздел 7).
 *
 * Сортировщик — модели решений OpenRouter (Decisions API): на часть строк один
 * вызов эмбеддингов (шорт-лист ближайших вариантов) и один вызов Decisions.
 * Ничего не сохраняется: блок собирается на сервере и отдаётся в ответе.
 *
 * Правила блока (проверяет сервер, а не модель):
 *  - каждая строка входа — ровно один элемент `items`, в порядке входа;
 *  - коды — только действующих вариантов справочника (`activeSortLeaves`);
 *  - категория выводится из подкатегории; у категории без подкатегорий `group`
 *    и `subgroup` — одна и та же запись;
 *  - модель не дала вероятности — `confidence: null` (и статус `low_confidence`:
 *    порог не проверить);
 *  - «нет подходящего» и отказ модели (`refusal`) — `unclassified`.
 *
 * Поле `debug` (сырые вызовы OpenRouter) приходит только admin и только по флагу:
 * решает маршрут, схема его лишь описывает.
 *
 * Блок входит в ответ `POST /api/v1/sorting/run` и (по `?classify=1`) в ответы
 * `GET /api/v1/source-documents/:id` и `GET /api/v1/admin/rd/runs/:id/result`.
 */
import { z } from 'zod';

/** Ключ варианта «нет подходящего» в вопросе Decisions. Дефис не проходит формат кода справочника — с кодом не совпадёт. */
export const CLASSIFICATION_NONE_KEY = 'none-of-these';

export const ClassificationItemStatusSchema = z.enum([
  /** Вариант выбран, уверенность не ниже порога. */
  'classified',
  /** Вариант выбран, но уверенность ниже порога или модель её не дала. */
  'low_confidence',
  /** Модель выбрала «нет подходящего», отказалась отвечать или строка пустая. */
  'unclassified',
  /** Ответа по строке нет: вызов не удался или ответ не прошёл проверку. */
  'error',
]);
export type ClassificationItemStatus = z.infer<typeof ClassificationItemStatusSchema>;

export const ClassificationReasonSchema = z.enum([
  /** `low_confidence`: уверенность ниже порога. */
  'below_threshold',
  /** `low_confidence`: модель не вернула вероятность выбора. */
  'no_confidence',
  /** `unclassified`: модель выбрала «нет подходящего». */
  'none',
  /** `unclassified`: модель отказалась отвечать (`refusal`). */
  'refusal',
  /** `unclassified`: у строки пустое наименование — в модель не отправлялась. */
  'empty_name',
  /** `error`: в ответе нет вопроса этой строки. */
  'missing_answer',
  /** `error`: модель вернула вариант, которого не было в вопросе (или нет среди действующих). */
  'invalid_choice',
  /** `error`: ответ незнакомого типа. */
  'unexpected_answer',
  /** `error`: вызов эмбеддингов или Decisions не удался. */
  'call_failed',
  /** `error`: в справочнике нет действующих вариантов. */
  'directory_empty',
]);
export type ClassificationReason = z.infer<typeof ClassificationReasonSchema>;

export const ClassificationRefSchema = z.object({
  code: z.string(),
  name: z.string(),
});
export type ClassificationRef = z.infer<typeof ClassificationRefSchema>;

export const ClassificationAlternativeSchema = z.object({
  subgroupCode: z.string(),
  confidence: z.number().min(0).max(1),
});
export type ClassificationAlternative = z.infer<typeof ClassificationAlternativeSchema>;

export const ClassificationItemSchema = z.object({
  /** Ключ строки у сервера (`sdi:<id>` для строки документа и т. п.). */
  rowKey: z.string(),
  /** Номер строки в запросе к модели, с 1, в порядке входа. */
  n: z.number().int().min(1),
  /** Наименование, как ушло в модель. */
  text: z.string(),
  unit: z.string().nullable(),
  status: ClassificationItemStatusSchema,
  group: ClassificationRefSchema.nullable(),
  subgroup: ClassificationRefSchema.nullable(),
  confidence: z.number().min(0).max(1).nullable(),
  /** Следующие по вероятности варианты (без выбранного и без «нет подходящего»), до трёх. */
  alternatives: z.array(ClassificationAlternativeSchema),
  reason: ClassificationReasonSchema.nullable(),
});
export type ClassificationItem = z.infer<typeof ClassificationItemSchema>;

export const ClassifierInfoSchema = z.object({
  service: z.literal('openrouter_decisions'),
  decisionModel: z.string(),
  /** null — шорт-лист не строился (весь список вариантов в каждом вопросе). */
  embeddingModel: z.string().nullable(),
  /** Сколько вариантов в вопросе (без «нет подходящего»). */
  shortlistK: z.number().int().min(0),
  directoryVersion: z.string(),
  activeOptions: z.number().int().min(0),
  thresholdLowConfidence: z.number().min(0).max(1),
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
  /** HTTP-вызовов OpenRouter за запрос (без повторов), включая векторизацию справочника, если она была. */
  calls: z.number().int().min(0),
  inputTokens: z.number().int().min(0),
  costUsd: z.number().min(0),
});
export type ClassificationUsage = z.infer<typeof ClassificationUsageSchema>;

/** Один вызов OpenRouter для вкладки «Отладка». Без ключа; у эмбеддингов вместо векторов — модель, размерность и число строк. */
export const ClassificationDebugCallSchema = z.object({
  kind: z.enum(['embeddings', 'decisions']),
  /** `options` — векторизация справочника, `rows` — строки документа. */
  purpose: z.enum(['options', 'rows']),
  /** Номер части строк, с 0; у векторизации справочника — null. */
  chunk: z.number().int().min(0).nullable(),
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

export const ClassificationDebugShortlistSchema = z.object({
  rowKey: z.string(),
  n: z.number().int().min(1),
  /** Ближайшие варианты по косинусу, ближайший первым; `distance` = 1 − косинус. */
  options: z.array(z.object({ code: z.string(), distance: z.number() })),
});
export type ClassificationDebugShortlist = z.infer<typeof ClassificationDebugShortlistSchema>;

export const ClassificationDebugSchema = z.object({
  calls: z.array(ClassificationDebugCallSchema),
  shortlists: z.array(ClassificationDebugShortlistSchema),
});
export type ClassificationDebug = z.infer<typeof ClassificationDebugSchema>;

export const ClassificationSchema = z.object({
  /** `partial` — часть строк без ответа из-за сбоя вызова; `error` — ни одного ответа. */
  status: z.enum(['ok', 'partial', 'error']),
  classifier: ClassifierInfoSchema,
  summary: ClassificationSummarySchema,
  items: z.array(ClassificationItemSchema),
  usage: ClassificationUsageSchema,
  durationMs: z.number().int().min(0),
  /** Причина `partial`/`error` — первая ошибка вызова; при `ok` — null. */
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
  debug: ClassificationDebugSchema.optional(),
});
export type Classification = z.infer<typeof ClassificationSchema>;
