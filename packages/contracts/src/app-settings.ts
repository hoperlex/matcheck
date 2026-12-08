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
 * Сортировка строк по «Категориям материалов» (бета, план `temp/material-groups/plan.md`,
 * ред. 7, раздел 8). Замер моделей отменён владельцем 08.12.2026: работают значения по
 * умолчанию, их меняют здесь без выката. `sortingEnabled: false` — кнопки сортировки
 * не показываются, `POST /sorting/run` отвечает 409, флаг `classify` не действует.
 * Модели — id OpenRouter (`RD_OR_MODEL_PATTERN`), проверяет обработчик PUT
 * (400 `sorting_model_invalid`).
 */
export const SORTING_SETTINGS_DEFAULTS = {
  sortingEnabled: true,
  sortingDecisionModel: 'perplexity/pplx-decider-v1.2',
  sortingEmbeddingModel: 'google/gemini-embedding-001',
  sortingShortlistK: 8,
  sortingThreshold: 0.6,
  sortingConcurrency: 2,
} as const;
/** Вариантов в вопросе: шорт-лист длиннее 50 теряет смысл (весь справочник — 91). */
export const SORTING_MAX_SHORTLIST_K = 50;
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
  sortingEmbeddingModel: z.string(),
  sortingShortlistK: z.number().int().min(1).max(SORTING_MAX_SHORTLIST_K),
  sortingThreshold: z.number().min(0).max(1),
  sortingConcurrency: z.number().int().min(1).max(SORTING_MAX_CONCURRENCY),
});
export type AppSettings = z.infer<typeof AppSettingsSchema>;

// Тело PUT — частичное: каждое поле обрабатывается независимо от остальных.
// `rdOrModelDefault` — только для чтения, в теле его нет.
export const AppSettingsUpdateSchema = AppSettingsSchema.omit({ rdOrModelDefault: true }).partial();
export type AppSettingsUpdate = z.infer<typeof AppSettingsUpdateSchema>;
