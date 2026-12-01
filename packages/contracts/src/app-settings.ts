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
 * Потолок подсказки RD (`max_prompt_hint_chars` из capabilities RD, «до 2000
 * символов»). Длину считаем по `.length` строки JS — как нативный `maxLength`
 * поля: это число не меньше числа кодовых точек, так что запас в сторону RD.
 * Как именно RD считает символы, в его документах не сказано; отказ по длине,
 * если он случится, поймает отправка.
 */
export const RD_PROMPT_HINT_MAX_CHARS = 2000;

export const AppSettingsSchema = z.object({
  updParseMode: UpdParseModeSchema,
  externalService: ExternalServiceSchema,
  // null — подсказка не задана. Длину проверяет обработчик PUT (422), не схема.
  rdPromptHint: z.string().nullable(),
});
export type AppSettings = z.infer<typeof AppSettingsSchema>;

// Тело PUT — частичное: каждое поле обрабатывается независимо от остальных.
export const AppSettingsUpdateSchema = AppSettingsSchema.partial();
export type AppSettingsUpdate = z.infer<typeof AppSettingsUpdateSchema>;
