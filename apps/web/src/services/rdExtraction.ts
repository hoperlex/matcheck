import type {
  RdCancelResponse,
  RdExtractRequest,
  RdExtractResponse,
  RdRunDetail,
  RdRunResultResponse,
  RdRunSummary,
  RdRunsResponse,
} from '@matcheck/contracts';
import { ApiError, api } from './api';

/** Как часто окно спрашивает ход заявки, пока прогон не завершён (план, п. 1.6). */
export const RD_POLL_MS = 5000;

/**
 * Сборка превью читает вложения и режет PDF, отправка — загружает файлы в RD.
 * Дефолтные 20 с (`api.ts`) для них мало: сервер ограничивает отправку 5 минутами,
 * поэтому у клиента бюджет чуть больше — иначе браузер оборвал бы то, что сервер
 * ещё доделывает.
 */
const DRAFT_TIMEOUT_MS = 120_000;
const SEND_TIMEOUT_MS = 330_000;
/**
 * Опрос и отмена тоже ходят в RD синхронно: сервер при подошедшем сроке спрашивает
 * статус и сразу забирает результат (худший случай клиента RD — около 194 с), отмена
 * отправленного — до ~67 с. Дефолтные 20 с оборвали бы штатный долгий ответ.
 * Повторные запросы опроса react-query склеивает в один летящий, лишних не будет.
 */
const POLL_TIMEOUT_MS = 210_000;
const CANCEL_TIMEOUT_MS = 80_000;
/**
 * Извлечение OpenRouter: сервер держит запрос до ответа модели (бюджет 240 с — один вызов до
 * 180 с и один повтор), поэтому у клиента 300 с. Оборванный запрос попытку не отменяет:
 * сервер закроет её сам, результат будет в детали прогона.
 */
export const RD_EXTRACT_TIMEOUT_MS = 300_000;

const BASE = '/admin/rd';

export const rdRunsKey = (documentId: string) => ['admin', 'rd', 'runs-of', documentId] as const;
export const rdRunKey = (runId: string) => ['admin', 'rd', 'run', runId] as const;
export const rdResultKey = (runId: string) => ['admin', 'rd', 'result', runId] as const;

export const fetchRdRuns = (documentId: string) =>
  api.get<RdRunsResponse>(`${BASE}/source-documents/${documentId}/runs`);

/** Собрать превью (черновик) — действие, не автоматическое: ходит в RD за capabilities и читает файлы. */
export const createRdDraft = (documentId: string) =>
  api.post<RdRunDetail>(`${BASE}/source-documents/${documentId}/draft`, undefined, {
    timeoutMs: DRAFT_TIMEOUT_MS,
  });

export const fetchRdRun = (runId: string) =>
  api.get<RdRunDetail>(`${BASE}/runs/${runId}`, { timeoutMs: POLL_TIMEOUT_MS });

export const fetchRdResult = (runId: string) =>
  api.get<RdRunResultResponse>(`${BASE}/runs/${runId}/result`, { timeoutMs: 60_000 });

export const sendRdRun = (runId: string) =>
  api.post<RdRunDetail>(`${BASE}/runs/${runId}/send`, undefined, { timeoutMs: SEND_TIMEOUT_MS });

/**
 * Извлечь поля документа вызовом OpenRouter по тексту OCR. Новая попытка при каждом вызове:
 * прежние сохраняются. 409 `extraction_in_progress` — попытка уже идёт (две вкладки):
 * ждём и смотрим деталь прогона, не считаем ошибкой.
 *
 * `auto: true` — авто-запуск окна: тело `{ auto: true }`, и если у прогона уже есть любая
 * попытка, сервер отвечает 409 `extraction_already_attempted` без новой попытки и без вызова
 * модели («ровно один раз на прогон» держит сервер, а не только кэш этой вкладки). Кнопка
 * «Извлечь заново» шлёт без тела.
 */
export const extractRdRun = (runId: string, opts: { auto?: boolean } = {}) =>
  api.post<RdExtractResponse>(
    `${BASE}/runs/${runId}/extract`,
    opts.auto ? ({ auto: true } satisfies RdExtractRequest) : undefined,
    { timeoutMs: RD_EXTRACT_TIMEOUT_MS },
  );

export const cancelRdRun = (runId: string) =>
  api.post<RdCancelResponse>(`${BASE}/runs/${runId}/cancel`, undefined, {
    timeoutMs: CANCEL_TIMEOUT_MS,
  });

/** Строка списка прогонов по полному описанию — чтобы свежесобранный прогон сразу попал в выбор. */
export function rdRunSummary(run: RdRunDetail): RdRunSummary {
  return {
    id: run.id,
    phase: run.phase,
    rdState: run.rdState,
    externalRequestId: run.externalRequestId,
    createdAt: run.createdAt,
    submittedAt: run.submittedAt,
    finishedAt: run.finishedAt,
    errorCode: run.errorCode,
    hasResult: run.hasResult,
  };
}

/** Ответ на отмену: черновик удалён, либо прогон как есть. */
export function isRdDeleted(res: RdCancelResponse): res is { deleted: true } {
  return 'deleted' in res && res.deleted === true;
}

/** Что делал запрос: от этого зависит, что говорить при таймауте (дошёл ли запрос до RD). */
export type RdRequestKind = 'poll' | 'draft' | 'send' | 'cancel' | 'extract' | 'other';

/**
 * Отправка оборвалась без внятного ответа (таймаут, обрыв сети, 5xx без тела — рестарт API,
 * 502 прокси): сервер мог успеть отправить заявку, а черновик до шести минут числится
 * «отправляется». Результат покажет перечитанное состояние, а не повтор нажатия.
 */
const SEND_UNCERTAIN_TEXT = 'Отправка могла дойти до RD — обновите окно через минуту.';

const TIMEOUT_TEXT: Record<RdRequestKind, string> = {
  poll: 'RD долго отвечает — продолжаем ждать.',
  draft: 'Сборка превью заняла слишком много времени. Повторите попытку.',
  send: SEND_UNCERTAIN_TEXT,
  cancel: 'Сервер не ответил на отмену вовремя. Обновите окно и проверьте состояние прогона.',
  extract:
    'Ответ на извлечение не дождались: попытка могла завершиться на сервере — состояние обновится при следующем опросе.',
  other: 'Сервер не ответил вовремя. Повторите попытку.',
};

/**
 * 409 `extraction_in_progress`: по прогону уже идёт живая попытка (две вкладки, гонка). Не
 * ошибка: окно ждёт и опрашивает деталь прогона.
 */
export function isRdExtractionInProgress(err: unknown): boolean {
  return err instanceof ApiError && err.status === 409 && err.code === 'extraction_in_progress';
}

/**
 * 409 `extraction_already_attempted`: авто-запуск (`auto: true`) отклонён, потому что у прогона
 * уже есть попытка (другая вкладка, прошлое открытие окна). Не ошибка: деталь перечитывается.
 */
export function isRdExtractionAlreadyAttempted(err: unknown): boolean {
  return (
    err instanceof ApiError && err.status === 409 && err.code === 'extraction_already_attempted'
  );
}

/** Сбой, который пройдёт сам: таймаут, обрыв сети, 5xx. Опрос в таких случаях не останавливаем. */
export function isRdTransientError(err: unknown): boolean {
  if (err instanceof ApiError) return err.status === 0 || err.status >= 500;
  // Сеть: fetch бросает TypeError; отмену (AbortError) тоже не считаем окончательной.
  return err instanceof TypeError || (err instanceof DOMException && err.name === 'AbortError');
}

/**
 * Через сколько секунд сервер просит повторить: `details.retryAfterSec` в теле 409
 * (RD сказал подождать). Нет или не число — `null`.
 */
function retryAfterSec(err: ApiError): number | null {
  const payload = err.payload;
  if (typeof payload !== 'object' || payload === null) return null;
  const details = (payload as { details?: unknown }).details;
  if (typeof details !== 'object' || details === null) return null;
  const sec = (details as { retryAfterSec?: unknown }).retryAfterSec;
  return typeof sec === 'number' && Number.isFinite(sec) && sec > 0 ? Math.ceil(sec) : null;
}

/** К тексту добавляем «Повторите через N с», только если сервер этого в тексте ещё не сказал. */
function withRetry(text: string, err: ApiError): string {
  const sec = retryAfterSec(err);
  if (sec === null || /через\s+\d+\s*с/i.test(text)) return text;
  return `${text.replace(/[.\s]+$/, '')}. Повторите через ${sec} с.`;
}

/**
 * Понятный текст ошибки запроса окна. Если сервер дал текст (`message`: «RD занят,
 * повторите через 12 с», «уже отправляется», «файл изменился, пересоберите превью»),
 * показываем его как есть; свой общий текст — только когда текста от сервера нет
 * (таймаут, сеть, `HTTP 5xx` без тела) или это отказ по правам нашего API.
 */
export function rdErrorText(err: unknown, kind: RdRequestKind = 'other'): string {
  if (err instanceof ApiError) {
    if (err.code === 'timeout') return TIMEOUT_TEXT[kind];
    // Отказ по правам нашего API (не ошибка доступа к RD — у той свой код).
    if (err.code === 'forbidden' || err.code === 'permission_denied') {
      return 'Недостаточно прав: окно доступно только администратору.';
    }
    // api.ts подставляет «Conflict» / «HTTP 4xx» там, где сервер текста не прислал.
    const serverText = err.message && err.message !== 'Conflict' && !/^HTTP \d+$/.test(err.message);
    if (serverText) return withRetry(err.message, err);
    if (kind === 'send' && (err.status === 0 || err.status >= 500)) return SEND_UNCERTAIN_TEXT;
    if (err.status === 0) return 'Нет соединения с сервером. Повторите попытку.';
    if (err.status === 503) return 'Сервер сейчас занят. Повторите через минуту.';
    if (err.status === 403) return 'Недостаточно прав: окно доступно только администратору.';
    return withRetry(`Сервер отказал (${err.status}${err.code ? `, ${err.code}` : ''}).`, err);
  }
  if (err instanceof TypeError) {
    return kind === 'send' ? SEND_UNCERTAIN_TEXT : 'Нет соединения с сервером. Повторите попытку.';
  }
  if (err instanceof Error && err.message) return err.message;
  return 'Не удалось выполнить запрос. Повторите попытку.';
}
