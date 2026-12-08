// Ошибки прогонов RD, которые маршрут превращает в HTTP-ответ, и сроки.
//
// Тело ответа окна — `{ error: '<наш код>', message: '<русский текст>' }`. Код
// НЕ `conflict`, а тела без `serverVersion`: `apps/web/src/services/api.ts`
// превращает `error: 'conflict'` и тела с `serverVersion` в «Concurrent update
// detected» и теряет наш текст. Отказ RD по доступу (401/403) — тоже 409 с кодом
// `rd_access_denied`, а не наш 401/403: на 401 веб обновит токен и повторит
// `POST /send`, а при мёртвой сессии разлогинит администратора.

export type RdRunErrorCode =
  | 'document_not_found'
  | 'run_not_found'
  | 'result_not_found'
  | 'rd_not_configured'
  | 'rd_unavailable'
  | 'open_run_exists'
  | 'draft_race'
  | 'draft_timeout'
  | 'send_in_progress'
  | 'send_timeout'
  | 'already_sent'
  | 'run_finished'
  | 'draft_expired'
  | 'send_blocked'
  | 'file_changed'
  | 'storage_failed'
  | 'draft_bytes_missing'
  | 'rd_access_denied'
  | 'rd_cancel_failed';

export type RdRunHttpStatus = 404 | 409 | 422;

export class RdRunError extends Error {
  constructor(
    readonly code: RdRunErrorCode,
    readonly status: RdRunHttpStatus,
    message: string,
    /** Через сколько секунд повторить (RD просил подождать) — уходит в `details`. */
    readonly retryAfterSec: number | null = null,
  ) {
    super(message);
    this.name = 'RdRunError';
  }
}

/**
 * Сроки и пороги. Объект изменяемый ТОЛЬКО ради тестов (сжать бюджет до сотен
 * миллисекунд); в коде приложения значения не меняются.
 */
export const rdRunTuning = {
  /**
   * Аренда отправки ФАЙЛА: БОЛЬШЕ бюджета отправки (5 мин) и МЕНЬШЕ жизни ссылки загрузки
   * (900 с): к концу бюджета аренда ещё наша, а истёкшую после рестарта API
   * следующая отправка берёт сама — позже ссылок RD, которые всё равно выдаются заново.
   */
  leaseMs: 6 * 60_000,
  /** Вся отправка вместе с ожиданием в очереди ограничителя; у веба таймаут 330 с. */
  sendBudgetMs: 5 * 60_000,
  /**
   * Сколько опрос (`GET /runs/:id`) тратит на досылку неотправленных файлов: новые файлы
   * после этого срока не начинаются, остальное доделает следующий опрос (окно спрашивает
   * раз в 5 с, у веба таймаут чтения короткий).
   */
  pollSendBudgetMs: 25_000,
  /** Сколько файлов опрашиваются у RD одновременно за один опрос. */
  pollConcurrency: 4,
  /** Сборка черновика вместе с ожиданием в очереди; у веба таймаут 120 с. */
  draftBudgetMs: 100_000,
  /** Отмена «на всякий случай» заявки удалённого черновика. */
  bestEffortCancelMs: 10_000,
};
// В боевом процессе сроки не меняются: объект изменяют только тесты.
if (process.env.NODE_ENV === 'production') Object.freeze(rdRunTuning);

/** Черновик старше этого считается просроченным и заменяется. */
export const RD_DRAFT_MAX_AGE_HOURS = 24;

/** Подряд неудачных попыток забрать готовый результат до `result_fetch_failed`. */
export const RD_RESULT_FETCH_MAX_ATTEMPTS = 5;

/**
 * Предел ожидания ЗАЯВКИ ФАЙЛА от её отправки (`submitted_at`): у RD OCR v1 срока
 * обработки нет, порог наш — 6 ч (значение в `errors.ts`). Позже заявку файла можно
 * закрыть локально, если RD не принимает отмену.
 */
export { RD_OCR_ABANDON_AFTER_MINUTES } from './errors.js';

/** Пауза досылки после временного сбоя RD (сеть, 5xx, приём выключен), если RD не назвал свою, с. */
export const RD_SEND_RETRY_PAUSE_SEC = 30;

/** Пауза опроса после отказа в доступе (401/403), с. */
export const RD_ACCESS_DENIED_PAUSE_SEC = 60;
