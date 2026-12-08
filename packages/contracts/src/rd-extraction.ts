/**
 * Служебное окно «Распознать в RD» (только admin): прогоны документа, превью
 * запросов, ход заявок по файлам, результат OCR и извлечение через OpenRouter.
 *
 * RD OCR v1: заявка RD — на КАЖДЫЙ файл прогона (`ocrRequests`); прогон — сводная запись
 * (состав, проверки, фаза, итог). Состояние RD, паузы отправки и результат живут у файла.
 *
 * Все даты — ISO-строки (как в соседних контрактах). Сырые тела RD
 * (`lastStatus`, результат) описывать `z.object` НЕЛЬЗЯ: fastify-type-provider-zod
 * отдаёт `result.data`, и незнакомые поля RD (`layout`, `executors`, …) были бы молча
 * выброшены. Поэтому статус — `z.unknown()`, результат — строка `resultRaw` у файла,
 * которую браузер разбирает сам, терпимо к незнакомым полям.
 */
import { z } from 'zod';
import { ClassificationSchema } from './sorting-classification.js';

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
   * `block` — не пройдена, «Отправить» недоступна; `warn` — предупреждение, отправке не мешает.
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

/**
 * Коды ошибок извлечения OpenRouter (`error_code` попытки `rd_or_extractions` и ответов
 * `POST /runs/:id/extract`). Список закрытый для кода, но в DTO поле `errorCode` — строка:
 * браузер показывает незнакомый код как есть, не прячет.
 */
export const RD_OR_ERROR_CODES = [
  /** OCR по файлам ещё не готов (нет результата у всех файлов). */
  'ocr_not_ready',
  /** Для вида документа нет промта (не УПД и не М-15). */
  'no_prompt_for_kind',
  /** Листов больше `MAX_PAGES_FOR_OPENROUTER`. */
  'too_many_pages',
  /** Вложение в S3 изменилось с момента сборки состава (sha256 не сошёлся). */
  'source_changed',
  /** Нет ключа OpenRouter в `llm_provider_credentials`. */
  'creds_missing',
  /** Тело запроса не влезло в 8 МБ даже на последней ступени сжатия. */
  'payload_too_large',
  /** OpenRouter ответил HTTP-ошибкой. */
  'openrouter_http',
  /** Вызов не уложился в срок. */
  'openrouter_timeout',
  /** `finish_reason = length`: ответ обрезан, повтора нет. */
  'output_truncated',
  /** Ответ модели — не JSON. */
  'invalid_json',
  /** JSON не прошёл `UpdPdfParsedSchema`. */
  'schema_mismatch',
  /** Исчерпан общий бюджет времени (240 с). */
  'budget_exceeded',
  /** Попытка по прогону уже идёт (аренда жива) — 409. */
  'extraction_in_progress',
  /** Ограничитель процесса: активная задача и очередь заняты — 503. */
  'limiter_busy',
  /** Листы не отрисовались или картинку не удалось подготовить к отправке — вызова нет. */
  'render_failed',
  /** Попытка брошена (рестарт API посреди вызова): аренда истекла, её закрыла следующая. */
  'lease_expired',
  /** Хранилище (S3) не отдало байты файла состава — повтор позже. */
  'storage_failed',
  /** Неожиданный сбой после захвата попытки — подробности только в журнале сервера. */
  'internal_error',
  /**
   * Авто-запуск окна (`auto: true`), а у прогона уже есть попытка — 409 без новой попытки.
   * Защита «ровно один раз на прогон» на сервере: две вкладки, повторное открытие окна.
   */
  'extraction_already_attempted',
] as const;
export type RdOrErrorCode = (typeof RD_OR_ERROR_CODES)[number];
export const RdOrErrorCodeSchema = z.enum(RD_OR_ERROR_CODES);

/** Фаза заявки OCR на файл: не отправлена → отправлена → завершена (результат или ошибка). */
export const RdOcrPhaseSchema = z.enum(['pending', 'submitted', 'finished']);
export type RdOcrPhase = z.infer<typeof RdOcrPhaseSchema>;

/**
 * Заявка OCR на один файл прогона (`rd_ocr_requests`). Результат OCR в деталь прогона не
 * входит — только `hasResult`; текст — отдельным запросом `GET /runs/:id/result`.
 * Ссылки загрузки и токена здесь нет.
 */
export const RdOcrRequestSchema = z.object({
  fileIndex: z.number().int().min(0),
  phase: RdOcrPhaseSchema,
  externalRequestId: z.string(),
  /** Тело `POST` файла готовой строкой — уйдёт в RD байт в байт. */
  requestBody: z.string(),
  rdRequestId: z.string().nullable(),
  /** Состояние RD строкой как пришло (незнакомое значение не прячем). */
  rdState: z.string().nullable(),
  /** Сырое тело последнего статуса RD: структуру не описываем, см. шапку файла. */
  lastStatus: z.unknown().nullable(),
  /** Пауза отправки после 429 (`Retry-After`): раньше этого времени файл не досылается. */
  nextSendAt: z.string().nullable(),
  nextPollAt: z.string().nullable(),
  lastXRequestId: z.string().nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  /** Результат OCR файла сохранён. */
  hasResult: z.boolean(),
  submittedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  cancelRequestedAt: z.string().nullable(),
});
export type RdOcrRequest = z.infer<typeof RdOcrRequestSchema>;

/**
 * Вердикт «можно ли извлекать»: превью до отправки и ворота `POST /extract`. Вид документа →
 * промт (`upd` / `m15`), модель из настройки, листов не больше `maxPages`. Не прошёл —
 * `reason` (`no_prompt_for_kind` / `too_many_pages`); отправить OCR при этом можно.
 */
export const RdExtractionVerdictSchema = z.object({
  /**
   * Вид документа как в БД (`upd`, `m15`, `transport_waybill`, `request`, `os2_transfer`…) — для
   * текста «для вида X промта нет»; документа нет — null.
   */
  docKind: z.string().nullable(),
  /** Какой промт из `prompts` возьмётся; у вида без промта — null. */
  promptDocKind: z.enum(['upd', 'm15']).nullable(),
  available: z.boolean(),
  /** Код причины (`RdOrErrorCode`) или null, если извлечение доступно. */
  reason: z.string().nullable(),
  /** Модель OpenRouter: настройка `rd.or_model` или значение по умолчанию. */
  model: z.string(),
  /** Листов в составе прогона (сумма по файлам). */
  pageCount: z.number().int().min(0),
  /** Предел листов для одного вызова (`MAX_PAGES_FOR_OPENROUTER`). */
  maxPages: z.number().int().min(0),
});
export type RdExtractionVerdict = z.infer<typeof RdExtractionVerdictSchema>;

/**
 * Попытка извлечения (`rd_or_extractions`). `result` — ответ модели КАК ЕСТЬ (форма
 * `UpdPdfParsed`): описывать его `UpdPdfParsedSchema` нельзя — схема ответа обрежет
 * незнакомые поля, а показывать надо всё, что вернула модель. Браузер разбирает терпимо.
 * `pages` — метка листов (размеры, ступень сжатия), без картинок; форма не фиксируется.
 */
export const RdOrExtractionSchema = z.object({
  id: z.string().uuid(),
  attemptNo: z.number().int().min(1),
  phase: z.enum(['running', 'finished']),
  /** Аренда попытки; у `running` с истёкшей арендой вызов оборван (рестарт API). */
  leaseUntil: z.string().nullable(),
  /**
   * Попытка жива: `phase = 'running'` и аренда не истекла — по часам БД (сервер продлевает
   * аренду, пока работает). Веб судит о живости только по этому полю, не по часам браузера.
   */
  leaseLive: z.boolean(),
  model: z.string().nullable(),
  promptId: z.string().uuid().nullable(),
  promptDocKind: z.string().nullable(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  latencyMs: z.number().int().nullable(),
  promptTokens: z.number().int().nullable(),
  completionTokens: z.number().int().nullable(),
  reasoningTokens: z.number().int().nullable(),
  /** `usage.cost` OpenRouter, USD. */
  costUsd: z.number().nullable(),
  finishReason: z.string().nullable(),
  llmCallId: z.string().uuid().nullable(),
  /** Ответ модели как есть; у неудачной попытки — null. */
  result: z.unknown().nullable(),
  /** Код ошибки (`RdOrErrorCode`) строкой: незнакомый показываем как есть. */
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  pages: z.unknown(),
  createdBy: z.string().uuid().nullable(),
  createdAt: z.string(),
});
export type RdOrExtraction = z.infer<typeof RdOrExtractionSchema>;

/**
 * Прогон целиком: превью запросов по файлам, ход заявок, извлечение. Результатов OCR здесь нет —
 * они (и сырые ответы модели) отдельным запросом `GET /runs/:id/result`; разобранный ответ
 * модели каждой попытки — в `extractions[].result`.
 */
export const RdRunDetailSchema = RdRunSummarySchema.extend({
  sourceDocumentId: z.string().uuid(),
  files: z.array(RdFileSchema),
  checks: z.array(RdCheckSchema),
  /** Можно ли сейчас нажать «Отправить» (черновик, проверки пройдены, аренда свободна). */
  canSend: z.boolean(),
  /** Почему нельзя — текст для окна; при `canSend: true` — null. */
  sendBlockedReason: z.string().nullable(),
  /** Идёт отправка (аренда прогона или файла жива) — «уже отправляется». */
  sendInProgress: z.boolean(),
  /** Черновику больше 24 часов — пересобрать превью. */
  draftExpired: z.boolean(),
  /** Ближайший срок опроса среди отправленных файлов; нет — null. */
  nextPollAt: z.string().nullable(),
  /** Когда нажали «Отменить» у прогона (отправленные файлы получили `POST /cancel`). */
  cancelRequestedAt: z.string().nullable(),
  errorMessage: z.string().nullable(),
  /** Хост RD для строки «Куда» в превью (без схемы-пути, без токена); не настроен — null. */
  rdHost: z.string().nullable(),
  /**
   * Заявки OCR по файлам прогона, по `fileIndex`. У черновика — `pending`, тело `POST`
   * файла (`requestBody`) уже заморожено: превью показывает его как есть.
   */
  ocrRequests: z.array(RdOcrRequestSchema),
  /** Вердикт извлечения OpenRouter (превью и ход). */
  extraction: RdExtractionVerdictSchema,
  /** Попытки извлечения, по `attemptNo`. */
  extractions: z.array(RdOrExtractionSchema),
  /**
   * OCR готов к извлечению: у КАЖДОГО файла состава заявка завершена, состояние `completed` /
   * `completed_with_issues`, результат сохранён и разобран (`failed`/`canceled` с частичным
   * результатом и неразобранный результат — не готов). Одно правило с воротами
   * `POST /runs/:id/extract` (иначе 409 `ocr_not_ready`) — `isOcrFileUsable` в `ocr-ready.ts`.
   */
  ocrReady: z.boolean(),
});
export type RdRunDetail = z.infer<typeof RdRunDetailSchema>;

/**
 * Результаты прогона: тела OCR по файлам как пришли от RD и сырые ответы OpenRouter. 404
 * `result_not_found`, если результата нет ни у одного файла.
 */
export const RdRunResultResponseSchema = z.object({
  /**
   * Тело результата OCR каждого файла прогона (все файлы состава, по `fileIndex`) как пришло;
   * у файла без результата — null. У `failed`/`canceled` после запуска это частичный результат.
   */
  files: z.array(
    z.object({
      fileIndex: z.number().int().min(0),
      resultRaw: z.string().nullable(),
      resultEtag: z.string().nullable().optional(),
    }),
  ),
  /** Сырой ответ OpenRouter (`llm_calls.response_raw`) каждой попытки; нет вызова — null. */
  extractionRaws: z.array(
    z.object({ attemptNo: z.number().int().min(1), responseRaw: z.string().nullable() }),
  ),
  /**
   * Сортировка позиций извлечения (последняя завершённая попытка с результатом) — только с
   * `?classify=1` и при включённой сортировке; без флага поля нет.
   */
  classification: ClassificationSchema.optional(),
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

/**
 * Тело `POST …/runs/:id/extract`. `auto: true` — авто-запуск окна: сервер откажет 409
 * `extraction_already_attempted`, если у прогона уже есть любая попытка. Кнопка «Извлечь
 * заново» шлёт без `auto` (или `auto: false`) — новая попытка. Тело можно не передавать.
 */
export const RdExtractRequestSchema = z
  .object({
    auto: z.boolean().optional(),
  })
  .strict();
export type RdExtractRequest = z.infer<typeof RdExtractRequestSchema>;

/** `POST …/runs/:id/extract`: итог попытки (синхронно, до ответа модели). */
export const RdExtractResponseSchema = z.object({
  extraction: RdOrExtractionSchema,
});
export type RdExtractResponse = z.infer<typeof RdExtractResponseSchema>;
