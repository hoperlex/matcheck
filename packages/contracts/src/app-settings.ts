import { z } from 'zod';

export const UpdParseModeSchema = z.enum(['llm', 'local']);
export type UpdParseMode = z.infer<typeof UpdParseModeSchema>;

/**
 * Внешний сервис распознавания. ЗАГОТОВКА: пока в конвейере работает только
 * OpenRouter; 'rd' обработчик PUT отклоняет (422 external_service_unavailable) —
 * схема допускает значение, чтобы отказ был осмысленным 422, а не безликим 400.
 */
export const ExternalServiceSchema = z.enum(['openrouter', 'rd']);
export type ExternalService = z.infer<typeof ExternalServiceSchema>;

/**
 * Модель OpenRouter для извлечения полей в окне RD (`rd.or_model`). Пустая настройка —
 * модель по умолчанию (`rdOrModelDefault` в ответе). Это не боевая настройка: на
 * распознавание документов в конвейере она не влияет.
 *
 * Шаблон — id OpenRouter: `vendor/model`, в имени модели допустимы `.`, `-`, `_`, `:`
 * (например `google/gemini-3-flash-preview`, `meta-llama/llama-3.3-70b-instruct:free`).
 * Проверяет обработчик PUT (400 `rd_or_model_invalid`), не схема: схема пропускает
 * любую строку, чтобы отказ был понятным, а не безликим 400 валидатора.
 */
export const RD_OR_MODEL_MAX_CHARS = 200;
export const RD_OR_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/**
 * Сортировка строк по «Категориям материалов» (бета, план `temp/material-groups/plan-two-pass.md`,
 * ред. 3, раздел 5): два захода — категория, затем подкатегория. Работают значения по
 * умолчанию, их меняют здесь без выката. `sortingEnabled: false` — кнопки сортировки
 * не показываются, `POST /sorting/run` отвечает 409, флаг `classify` не действует.
 * Модель — id OpenRouter (`RD_OR_MODEL_PATTERN`), проверяет обработчик PUT
 * (400 `sorting_model_invalid`).
 *
 * На каждом заходе своя пара: отсечка (`…Floor`: вероятность ниже — вариант не
 * назначается) и порог уверенности (`…Threshold`: ниже — «низкая уверенность»).
 * 0 ≤ отсечка ≤ порог ≤ 1 — проверяет обработчик PUT по действующим значениям
 * (400 `sorting_threshold_invalid`).
 */
export const SORTING_SETTINGS_DEFAULTS = {
  sortingEnabled: true,
  sortingDecisionModel: 'perplexity/pplx-decider-v1.2',
  sortingCategoryFloor: 0.02,
  sortingCategoryThreshold: 0.6,
  sortingSubcategoryFloor: 0.02,
  sortingSubcategoryThreshold: 0.6,
  sortingConcurrency: 2,
} as const;
/** Одновременных частей документа: больше — упираемся в 429 и очередь прокси. */
export const SORTING_MAX_CONCURRENCY = 4;

export const AppSettingsSchema = z.object({
  updParseMode: UpdParseModeSchema,
  externalService: ExternalServiceSchema,
  // null — модель не задана, работает rdOrModelDefault.
  rdOrModel: z.string().nullable(),
  // Модель по умолчанию — константа кода (RD_OR_DEFAULT_MODEL), только для подсказки в поле.
  rdOrModelDefault: z.string(),
  // Сортировка строк — действующие значения (сохранённое или SORTING_SETTINGS_DEFAULTS).
  sortingEnabled: z.boolean(),
  sortingDecisionModel: z.string(),
  sortingCategoryFloor: z.number().min(0).max(1),
  sortingCategoryThreshold: z.number().min(0).max(1),
  sortingSubcategoryFloor: z.number().min(0).max(1),
  sortingSubcategoryThreshold: z.number().min(0).max(1),
  sortingConcurrency: z.number().int().min(1).max(SORTING_MAX_CONCURRENCY),
  // Автокатегоризация строк УПД новых приёмок (план «Автокатегоризация УПД», раздел 3.4):
  // включена ли функция и момент первого включения (ISO, UTC). Новые документы — полученные
  // или загруженные не раньше этого момента; он ставится один раз и не сдвигается ни при
  // выключении, ни при повторном включении. null — функцию ещё ни разу не включали.
  autoUpdEnabled: z.boolean(),
  autoUpdSince: z.string().nullable(),
});
export type AppSettings = z.infer<typeof AppSettingsSchema>;

// Тело PUT — частичное: каждое поле обрабатывается независимо от остальных, кроме пар
// сортировки «отсечка + порог» одного захода: есть в теле хоть одно поле пары — пара
// проверяется по действующим значениям и записывается целиком.
// `rdOrModelDefault` и `autoUpdSince` — только для чтения, в теле их нет (`autoUpdSince` ставит
// сервер по своим часам при первом включении `autoUpdEnabled`; лишнее поле в теле схема отбрасывает).
export const AppSettingsUpdateSchema = AppSettingsSchema.omit({
  rdOrModelDefault: true,
  autoUpdSince: true,
}).partial();
export type AppSettingsUpdate = z.infer<typeof AppSettingsUpdateSchema>;
