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

export const AppSettingsSchema = z.object({
  updParseMode: UpdParseModeSchema,
  externalService: ExternalServiceSchema,
  // null — модель не задана, работает rdOrModelDefault.
  rdOrModel: z.string().nullable(),
  // Модель по умолчанию — константа кода (RD_OR_DEFAULT_MODEL), только для подсказки в поле.
  rdOrModelDefault: z.string(),
});
export type AppSettings = z.infer<typeof AppSettingsSchema>;

// Тело PUT — частичное: каждое поле обрабатывается независимо от остальных.
// `rdOrModelDefault` — только для чтения, в теле его нет.
export const AppSettingsUpdateSchema = AppSettingsSchema.omit({ rdOrModelDefault: true }).partial();
export type AppSettingsUpdate = z.infer<typeof AppSettingsUpdateSchema>;
