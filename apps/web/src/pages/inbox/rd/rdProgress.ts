/**
 * Ход прогона для окна: строка состояния каждого файла (заявка RD OCR v1) и вывод по
 * попыткам извлечения. Чистые функции от данных детали прогона — без запросов и без React.
 */
import type { RdOcrRequest, RdOrExtraction, RdRunDetail } from '@matcheck/contracts';
import {
  DASH,
  fmtTime,
  rdErrorDetail,
  rdErrorLabel,
  rdErrorName,
  rdStateLabel,
  rdWaitingReasonLabel,
} from './rdLabels';
import { parseRdStatus } from './rdResultParse';

/**
 * Коды, при которых отправка файла стоит в очереди RD: `Retry-After` лёг в `nextSendAt`.
 * С пустым кодом тот же текст у файлов, что ждут за вставшим впереди.
 */
const QUEUE_WAIT_CODES: ReadonlySet<string> = new Set(['client_backlog_full', 'rate_limited']);

/** Состояния заявки RD, после которых результата не ждём. */
const TERMINAL_STATES: ReadonlySet<string> = new Set([
  'completed',
  'completed_with_issues',
  'failed',
  'canceled',
  'expired',
]);

/** Состояния RD, у которых бывает полный результат OCR (правило сервера `isOcrResultState`). */
const RESULT_STATES: ReadonlySet<string> = new Set(['completed', 'completed_with_issues']);

/**
 * Результат OCR файла получен, но не разобран: состояние `completed*`, тело сохранено, а в
 * `errorCode` — код ошибки разбора (`bad_response` / `result_schema_unsupported`). У годного
 * файла `errorCode` пуст.
 */
function isResultUnparsed(req: RdOcrRequest): boolean {
  return (
    req.phase === 'finished' &&
    req.rdState !== null &&
    RESULT_STATES.has(req.rdState) &&
    req.hasResult &&
    req.errorCode !== null
  );
}

/**
 * Файл годен для извлечения — то же правило, что у сервера (`ocrFileNotReadyReason`): заявка
 * закрыта, состояние `completed` / `completed_with_issues`, результат сохранён И разобран.
 */
export function isFileOcrReady(req: RdOcrRequest): boolean {
  return (
    req.phase === 'finished' &&
    req.rdState !== null &&
    RESULT_STATES.has(req.rdState) &&
    req.hasResult &&
    req.errorCode === null
  );
}

/**
 * Коды закрытия файла НАМИ (не отказ RD): отмена из окна и «RD слишком долго недоступен». Файл
 * закрыт, но это не сбой распознавания — тон «warn», а не «error».
 */
const OWN_CLOSE_CODES: ReadonlySet<string> = new Set([
  'canceled_local',
  'abandoned_local',
  'canceled_by_user',
]);

export type RdTone = 'wait' | 'run' | 'ok' | 'warn' | 'error';

export interface RdFileProgress {
  fileIndex: number;
  /** Состояние строкой по-русски (в том числе «ждёт места в очереди RD до 14:05»). */
  state: string;
  tone: RdTone;
  /** Пояснения под состоянием: причина ожидания, причина паузы, ошибка, частичный результат. */
  notes: string[];
  /** «листов готово из всего»: `2 из 5`; блока `pages` у RD ещё нет — «—». */
  pages: string;
}

function pagesText(req: RdOcrRequest): string {
  const p = parseRdStatus(req.lastStatus).pages;
  if (!p || p.total === null) return DASH;
  const done = p.recognized ?? 0;
  const failed = p.failed ?? 0;
  return failed > 0 ? `${done} из ${p.total}, не распознано: ${failed}` : `${done} из ${p.total}`;
}

/** Файл закрыт (`phase = 'finished'`), а терминального состояния RD ни в `rd_state`, ни в статусе нет. */
function isClosedWithoutTerminalState(req: RdOcrRequest, statusState: string | null): boolean {
  if (req.phase !== 'finished') return false;
  const rdState = req.rdState ?? statusState;
  return !rdState || !TERMINAL_STATES.has(rdState);
}

/** Строка хода по заявке файла. `now` — момент сверки сроков (миллисекунды). */
export function fileProgress(req: RdOcrRequest, now: number): RdFileProgress {
  const status = parseRdStatus(req.lastStatus);
  const notes: string[] = [];
  const nextSend = req.nextSendAt ? Date.parse(req.nextSendAt) : Number.NaN;
  const future = Number.isFinite(nextSend) && nextSend > now;
  let state: string;
  let tone: RdTone = 'run';

  if (req.phase === 'pending') {
    tone = 'wait';
    const queueCode = req.errorCode === null || QUEUE_WAIT_CODES.has(req.errorCode);
    if (future && queueCode) {
      state = `ждёт места в очереди RD до ${fmtTime(req.nextSendAt)}`;
    } else if (future) {
      state = `отправка отложена, повтор в ${fmtTime(req.nextSendAt)}`;
    } else if (req.errorCode !== null && !queueCode) {
      state = 'отправка отложена, повтор при ближайшем опросе';
    } else {
      state = req.errorCode !== null ? 'ждёт места в очереди RD' : 'ждёт отправки';
    }
    // Причина паузы (кроме «очередь RD»: она и так в состоянии) — кодом и текстом.
    if (req.errorCode !== null && !QUEUE_WAIT_CODES.has(req.errorCode)) {
      notes.push(rdErrorLabel(req.errorCode));
      const detail = rdErrorDetail(req.errorCode, req.errorMessage);
      if (detail) notes.push(detail);
    }
  } else if (isClosedWithoutTerminalState(req, status.state)) {
    // Файл закрыт навсегда, а терминального состояния RD у него нет: отказ при создании
    // заявки (`unsupported_media_type`, `file_too_large`…), `file_changed`, `canceled_local`,
    // `request_not_found` (прежнее `rd_state` — `running`) и т. п. Показывать «идёт» нельзя.
    const code = req.errorCode ?? status.error?.code ?? null;
    const text = rdErrorDetail(code, req.errorMessage ?? status.error?.message ?? null);
    const own = code !== null && OWN_CLOSE_CODES.has(code);
    tone = own ? 'warn' : 'error';
    if (own) state = 'закрыт у нас';
    else state = code ? `закрыт: ${rdErrorName(code)}` : 'закрыт без результата';
    if (own && code) notes.push(rdErrorLabel(code));
    if (text) notes.push(text);
    const lastState = req.rdState ?? status.state;
    if (lastState) notes.push(`последнее состояние у RD: ${rdStateLabel(lastState)}`);
  } else if (isResultUnparsed(req)) {
    // RD завершил файл, результат сохранён, но разобрать его не удалось: для извлечения такой
    // файл не годен (как и у сервера), «Готово» с зелёным тегом писать нельзя.
    const code = req.errorCode!;
    tone = 'warn';
    state = `результат не разобран: ${rdErrorName(code)}`;
    const text = rdErrorDetail(code, req.errorMessage ?? status.error?.message ?? null);
    if (text) notes.push(text);
    notes.push(`состояние у RD: ${rdStateLabel(req.rdState)}`);
  } else {
    const rdState = req.rdState ?? status.state;
    state = rdState ? rdStateLabel(rdState) : 'отправлена, ждём первый ответ RD';
    if (rdState === 'completed') tone = 'ok';
    else if (rdState === 'completed_with_issues') tone = 'warn';
    else if (rdState === 'failed' || rdState === 'expired') tone = 'error';
    else if (rdState === 'canceled') tone = 'warn';
    else tone = 'run';

    if (!rdState || !TERMINAL_STATES.has(rdState)) {
      if (status.waitingReason) {
        notes.push(`ожидание: ${rdWaitingReasonLabel(status.waitingReason)}`);
      }
    }
    if (req.cancelRequestedAt || status.cancelRequested) notes.push('отмена запрошена');
    const code = req.errorCode ?? status.error?.code ?? null;
    const text = rdErrorDetail(code, req.errorMessage ?? status.error?.message ?? null);
    if (code) notes.push(rdErrorLabel(code));
    if (text) notes.push(text);
    if ((rdState === 'failed' || rdState === 'canceled') && req.hasResult) {
      notes.push('частичный результат, только просмотр');
    }
  }
  return { fileIndex: req.fileIndex, state, tone, notes, pages: pagesText(req) };
}

/** Сколько файлов прогона RD уже довёл до конца (терминальное состояние). */
export function finishedFilesCount(run: Pick<RdRunDetail, 'ocrRequests'>): number {
  return run.ocrRequests.filter((r) => r.phase === 'finished').length;
}

// ───────────────────────────── попытки извлечения ─────────────────────────────

/**
 * Попытка ещё идёт: `running` и аренда жива. Живость — решение сервера (`leaseLive`, по часам
 * БД): он продлевает аренду, пока работает попытка. Не жива при `running` — вызов брошен
 * (сбой или рестарт API); «Извлечь заново» такой попытке не мешает, а сервер при следующем
 * запуске закроет её как `lease_expired`. По часам браузера живость не считаем: расхождение
 * часов сдвинуло бы «оборвана» и остановку опроса.
 */
export function isLiveAttempt(a: RdOrExtraction): boolean {
  return a.phase === 'running' && a.leaseLive;
}

export function hasLiveAttempt(list: readonly RdOrExtraction[]): boolean {
  return list.some(isLiveAttempt);
}

/** Закрытая попытка с результатом модели и без ошибки. */
export function isSuccessfulAttempt(a: RdOrExtraction): boolean {
  return (
    a.phase === 'finished' && a.errorCode === null && a.result !== null && a.result !== undefined
  );
}

/** Последняя удачная попытка (по номеру); нет — null. */
export function lastSuccessfulAttempt(list: readonly RdOrExtraction[]): RdOrExtraction | null {
  const ok = list.filter(isSuccessfulAttempt);
  return ok.length === 0 ? null : ok.reduce((a, b) => (b.attemptNo > a.attemptNo ? b : a));
}

/** Последняя попытка (по номеру); нет — null. */
export function lastAttempt(list: readonly RdOrExtraction[]): RdOrExtraction | null {
  return list.length === 0 ? null : list.reduce((a, b) => (b.attemptNo > a.attemptNo ? b : a));
}

/** Как называть попытку в выборе: «Попытка 2 — готово» / «ошибка: …» / «идёт». */
export function attemptStateText(a: RdOrExtraction): string {
  if (a.phase === 'running') return isLiveAttempt(a) ? 'идёт' : 'оборвана';
  if (a.errorCode) return `ошибка: ${a.errorCode}`;
  return isSuccessfulAttempt(a) ? 'готово' : 'без результата';
}

// ───────────────────────────── готовность OCR ─────────────────────────────

/**
 * Почему у файла нет «готового OCR» — для завершённого прогона с `ocrReady = false`.
 * `null` — у файла всё в порядке.
 */
export function fileNotReadyText(
  fileIndex: number,
  requests: readonly RdOcrRequest[],
  now: number,
): string | null {
  const req = requests.find((r) => r.fileIndex === fileIndex);
  if (!req) return 'заявка в RD не создана';
  const p = fileProgress(req, now);
  if (isFileOcrReady(req)) return null;
  const parts = [p.state, ...p.notes];
  if (!req.hasResult) parts.push('результата нет');
  return parts.join('; ');
}
