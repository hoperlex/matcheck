import { z } from 'zod';

/**
 * Сводка автокатегоризации УПД приёмок для тестового запуска (блок admin в «Настройках»):
 * `GET /api/v1/admin/upd-categorization/stats`. Только чтение таблиц очереди
 * (`upd_categorizations`, `upd_categorization_lines`), живых вызовов модели нет.
 *
 * `filter`: `all` — все документы очереди; `attention` — требуют внимания: документ в сбое
 * (`failed`) или хотя бы одна строка с низкой уверенностью, без категории или в сбое.
 * `limit` — сколько документов в списке (самые новые по постановке в очередь).
 */
export const UPD_CATEGORIZATION_STATS_DEFAULT_LIMIT = 50;
export const UPD_CATEGORIZATION_STATS_MAX_LIMIT = 200;

export const UpdCategorizationStatsFilterSchema = z.enum(['all', 'attention']);
export type UpdCategorizationStatsFilter = z.infer<typeof UpdCategorizationStatsFilterSchema>;

export const UpdCategorizationStatsQuerySchema = z.object({
  filter: UpdCategorizationStatsFilterSchema.default('all'),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(UPD_CATEGORIZATION_STATS_MAX_LIMIT)
    .default(UPD_CATEGORIZATION_STATS_DEFAULT_LIMIT),
});
export type UpdCategorizationStatsQuery = z.infer<typeof UpdCategorizationStatsQuerySchema>;

/** Документы очереди по состояниям; `notEnrolled` — в охвате, но обход воркера ещё не поставил. */
const DocumentCountsSchema = z.object({
  notEnrolled: z.number().int(),
  pending: z.number().int(),
  running: z.number().int(),
  done: z.number().int(),
  failed: z.number().int(),
  skipped: z.number().int(),
});

/** Итоги строк по статусам (записи `upd_categorization_lines`). */
const LineCountsSchema = z.object({
  classified: z.number().int(),
  lowConfidence: z.number().int(),
  unclassified: z.number().int(),
  service: z.number().int(),
  failed: z.number().int(),
});
export type UpdCategorizationLineCounts = z.infer<typeof LineCountsSchema>;

export const UpdCategorizationStatsDocumentSchema = z.object({
  docKey: z.string(),
  /** `edo` — строка реестра ЭДО; `source` — ручная УПД или импортированная карточка Диадока. */
  kind: z.enum(['edo', 'source']),
  /** У `edo` — провайдер учётки (`diadoc`, `sbis`); у `source` — origin документа (`manual_xml`…). */
  provider: z.string().nullable(),
  documentNumber: z.string().nullable(),
  /** Дата документа, YYYY-MM-DD. */
  documentDate: z.string().nullable(),
  supplierName: z.string().nullable(),
  /** Получена из ЭДО (`edo`) или загружена (`source`), ISO. */
  receivedAt: z.string().nullable(),
  status: z.enum(['pending', 'running', 'done', 'failed', 'skipped']),
  attempts: z.number().int(),
  lastErrorCode: z.string().nullable(),
  enrolledAt: z.string(),
  finishedAt: z.string().nullable(),
  calls: z.number().int(),
  costUsd: z.number(),
  lines: LineCountsSchema,
  /** Приёмки, к которым привязан документ (обычно одна). */
  deliveries: z.array(z.object({ id: z.string().uuid(), displayId: z.number().int() })),
});
export type UpdCategorizationStatsDocument = z.infer<typeof UpdCategorizationStatsDocumentSchema>;

export const UpdCategorizationStatsSchema = z.object({
  enabled: z.boolean(),
  since: z.string().nullable(),
  documents: DocumentCountsSchema,
  lines: LineCountsSchema,
  calls: z.number().int(),
  inputTokens: z.number().int(),
  costUsd: z.number(),
  /** Когда закрылся последний документ (done/failed/skipped), ISO. */
  lastFinishedAt: z.string().nullable(),
  filter: UpdCategorizationStatsFilterSchema,
  /** Сколько документов подходит под `filter` (список ограничен `limit`). */
  total: z.number().int(),
  recent: z.array(UpdCategorizationStatsDocumentSchema),
});
export type UpdCategorizationStats = z.infer<typeof UpdCategorizationStatsSchema>;
