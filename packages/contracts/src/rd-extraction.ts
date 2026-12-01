/**
 * Служебное окно «Распознать в RD» (только admin): прогоны документа, превью
 * запроса, ход заявки, результат.
 *
 * Все даты — ISO-строки (как в соседних контрактах). Сырые тела RD
 * (`lastStatus`, результат) описывать `z.object` НЕЛЬЗЯ: fastify-type-provider-zod
 * отдаёт `result.data`, и незнакомые поля RD (`execution`, `pages.items`, …)
 * были бы молча выброшены. Поэтому статус — `z.unknown()`, результат — строка
 * `resultRaw`, которую браузер разбирает сам, терпимо к незнакомым полям.
 */
import { z } from 'zod';

/** Жизненный цикл прогона: черновик (превью) → отправлен → завершён (результат или ошибка). */
export const RdRunPhaseSchema = z.enum(['draft', 'submitted', 'finished']);
export type RdRunPhase = z.infer<typeof RdRunPhaseSchema>;

/** Как собран файл заявки: байты вложения как есть или вырезка листов PDF. */
export const RdFileMethodSchema = z.enum(['as_is', 'cut']);
export type RdFileMethod = z.infer<typeof RdFileMethodSchema>;

/**
 * Файл в составе заявки. S3-ключ вложения в браузер не отдаётся — только его id.
 * `fileIndex` — номер файла в заявке (так же, как `file_index` у RD).
 */
export const RdFileSchema = z.object({
  fileIndex: z.number().int().min(0),
  name: z.string(),
  mime: z.string(),
  size: z.number().int().min(0),
  sha256: z.string(),
  /** Листы исходного вложения, с 1. */
  pages: z.array(z.number().int().min(1)),
  attachmentId: z.string().uuid(),
  method: RdFileMethodSchema,
});
export type RdFile = z.infer<typeof RdFileSchema>;

/** Одна проверка превью (по `GET /capabilities` и составу файлов). */
export const RdCheckSchema = z.object({
  code: z.string(),
  ok: z.boolean(),
  /**
   * `block` — не пройдена, «Отправить» недоступна; `warn` — предупреждение, отправке не мешает
   * (например, `result_schema_version` не v2).
   */
  severity: z.enum(['block', 'warn']),
  message: z.string(),
});
export type RdCheck = z.infer<typeof RdCheckSchema>;

/** Строка списка прогонов — без результата и без сырых тел. */
export const RdRunSummarySchema = z.object({
  id: z.string().uuid(),
  phase: RdRunPhaseSchema,
  /** Состояние RD строкой как пришло (незнакомое значение не прячем). */
  rdState: z.string().nullable(),
  externalRequestId: z.string(),
  createdAt: z.string(),
  submittedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  errorCode: z.string().nullable(),
  /** Результат сохранён — его можно забрать через `GET /runs/:id/result`; в списке — для подписи прогона. */
  hasResult: z.boolean(),
});
export type RdRunSummary = z.infer<typeof RdRunSummarySchema>;

/** `GET …/source-documents/:id/runs`: настроен ли RD и прогоны документа, новые сверху. */
export const RdRunsResponseSchema = z.object({
  configured: z.boolean(),
  /** Причина «RD не настроен» — текст без адресов и токена; при `configured: true` — null. */
  configError: z.string().nullable(),
  runs: z.array(RdRunSummarySchema),
});
export type RdRunsResponse = z.infer<typeof RdRunsResponseSchema>;

/** Прогон целиком: превью запроса, ход заявки. Результата здесь нет — он отдельным запросом. */
export const RdRunDetailSchema = RdRunSummarySchema.extend({
  sourceDocumentId: z.string().uuid(),
  /** Тело `POST /requests` готовой строкой — уйдёт в RD байт в байт. */
  requestBody: z.string(),
  promptHint: z.string().nullable(),
  files: z.array(RdFileSchema),
  checks: z.array(RdCheckSchema),
  /** Можно ли сейчас нажать «Отправить» (черновик, проверки пройдены, аренда свободна). */
  canSend: z.boolean(),
  /** Почему нельзя — текст для окна; при `canSend: true` — null. */
  sendBlockedReason: z.string().nullable(),
  /** Идёт отправка (аренда жива) — «уже отправляется». */
  sendInProgress: z.boolean(),
  /** Подсказка в «Настройках» уже другая, чем у черновика. */
  promptHintChanged: z.boolean(),
  /** Черновику больше 24 часов — пересобрать превью. */
  draftExpired: z.boolean(),
  rdRequestId: z.string().nullable(),
  /** Сырое тело последнего статуса RD: структуру не описываем, см. шапку файла. */
  lastStatus: z.unknown().nullable(),
  nextPollAt: z.string().nullable(),
  cancelRequestedAt: z.string().nullable(),
  errorMessage: z.string().nullable(),
  lastXRequestId: z.string().nullable(),
  /** Хост RD для строки «Куда» в превью (без схемы-пути, без токена); не настроен — null. */
  rdHost: z.string().nullable(),
});
export type RdRunDetail = z.infer<typeof RdRunDetailSchema>;

/** Тело результата RD текстом как пришло и его ETag. */
export const RdRunResultResponseSchema = z.object({
  resultRaw: z.string(),
  resultEtag: z.string().nullable(),
});
export type RdRunResultResponse = z.infer<typeof RdRunResultResponseSchema>;

/**
 * Отмена: черновик удаляется (`{ deleted: true }`), отправленный прогон
 * возвращается как есть — состояние дальше ведёт опрос.
 */
export const RdCancelResponseSchema = z.union([
  z.object({ deleted: z.literal(true) }),
  RdRunDetailSchema,
]);
export type RdCancelResponse = z.infer<typeof RdCancelResponseSchema>;
