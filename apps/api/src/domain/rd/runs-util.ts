// Общие мелочи прогонов: журнал по белому списку, отказ в доступе, тихая отмена.

import * as Sentry from '@sentry/node';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../../db/client.js';
import { rdExtractionRequests as t, rdOcrRequests as o } from '../../db/schema.js';
import type { RdClient } from './client.js';
import { RdError, sanitizeRdText } from './errors.js';
import { isOcrFileUsable, ocrFileNotReadyReason } from './ocr-ready.js';
import { rdRunTuning } from './runs-errors.js';

export type RdLog = Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>;

/**
 * Что можно писать в журнал (план, п. 5): id прогона и документа, `request_id`
 * RD, `external_request_id`, `rd_state`, `error.code`, `X-Request-ID`. Не
 * пишем токен, ссылку загрузки, тело результата, тексты ответов RD.
 */
export type RdLogFields = {
  run_id?: string;
  document_id?: string;
  request_id?: string | null;
  external_request_id?: string;
  rd_state?: string | null;
  error_code?: string | null;
  x_request_id?: string | null;
  file_index?: number | null;
};

/** Код, под которым в строке прогона хранится отказ RD в доступе (401/403). */
export const RD_ACCESS_DENIED_CODE = 'rd_access_denied';

/** 401/403 от RD: настройка доступа на стороне RD, повтор не поможет. */
export function isRdAccessDenied(err: unknown): boolean {
  return err instanceof RdError && (err.httpStatus === 401 || err.httpStatus === 403);
}

/** Код прогона, закрытого при частичном результате: часть файлов без результата OCR. */
export const RD_OCR_INCOMPLETE_CODE = 'ocr_incomplete';
/**
 * Код прогона, у которого нет ни одной заявки по файлам: отправленный (`submitted`) прогон
 * без строк `rd_ocr_requests` ни опрос, ни «Отменить» не закрыли бы никогда, а документ
 * остался бы занят (`open_run_exists`). Достижимо только при сборке превью прежней версией.
 */
export const RD_NO_FILES_CODE = 'no_files';
/**
 * Код файла, которому RD вернул терминальное `canceled` без своего кода, когда у файла стоит
 * НАША отметка отмены (`cancel_requested_at`): это отмена из окна, а не «оператор RD отменил».
 * У прогона такая отмена — не ошибка (`error_code` прогона пуст).
 */
export const RD_CANCELED_BY_USER_CODE = 'canceled_by_user';

/**
 * Закрыть прогон, когда все файлы завершены (`phase = 'finished'`): `phase='finished'`,
 * `finished_at`, итог по файлам виден в `ocrRequests`. Условно (`phase = 'submitted'`):
 * завершённый прогон не перезаписывается, повторный вызов безвреден. Код и текст прогона:
 *  - у всех файлов годный результат (`isOcrFileUsable`) — пусто;
 *  - годный не у всех — `ocr_incomplete` со списком файлов без годного результата;
 *  - ни у одного — код и текст первого файла (у прогона из одного файла — его собственные);
 *    отмена из окна (`canceled_by_user`) — не ошибка: код пуст; но если первый файл у RD
 *    `completed*`, а результат сохранён и НЕ разобран (`parse_failed`) — тоже `ocr_incomplete`
 *    (файл не годен, а «состояния RD» у прогона нет);
 *  - заявок по файлам нет вовсе — `no_files` (иначе прогон не закрылся бы никогда).
 * Возвращает true, если ЭТОТ вызов закрыл прогон.
 */
export async function closeRunIfDone(db: Db, runId: string): Promise<boolean> {
  const rows = await db
    .select({
      fileIndex: o.fileIndex,
      phase: o.phase,
      rdState: o.rdState,
      errorCode: o.errorCode,
      errorMessage: o.errorMessage,
      hasResult: sql<boolean>`${o.resultRaw} IS NOT NULL`,
    })
    .from(o)
    .where(eq(o.runId, runId))
    .orderBy(asc(o.fileIndex));
  if (rows.some((r) => r.phase !== 'finished')) return false;

  const bad = rows.filter((r) => !isOcrFileUsable(r));
  let errorCode: string | null = null;
  let errorMessage: string | null = null;
  if (rows.length === 0) {
    errorCode = RD_NO_FILES_CODE;
    errorMessage =
      'У прогона нет заявок по файлам (превью собрано прежней версией). Соберите превью заново.';
  } else if (bad.length === rows.length && ocrFileNotReadyReason(bad[0]!) !== 'parse_failed') {
    // Отмена наша (`canceled_by_user` или `canceled` без кода) — не ошибка: код пуст, итог
    // виден по состоянию файла.
    const first = bad[0]!;
    const own =
      first.errorCode === RD_CANCELED_BY_USER_CODE ||
      (first.errorCode === null && first.rdState === 'canceled');
    errorCode = own ? null : (first.errorCode ?? first.rdState ?? 'rd_failed');
    errorMessage = own ? null : first.errorMessage;
  } else if (bad.length > 0) {
    // Годных нет, но первый файл `completed*` с неразобранным результатом — для окна это тоже
    // «файлы без результата OCR» (причина файла — в «Заявках по файлам»).
    errorCode = RD_OCR_INCOMPLETE_CODE;
    errorMessage = `Без результата OCR файлы: ${bad.map((r) => r.fileIndex + 1).join(', ')} из ${rows.length}.`;
  }
  const closed = await db
    .update(t)
    .set({
      phase: 'finished',
      finishedAt: sql`now()`,
      nextPollAt: null,
      sendLeaseUntil: null,
      errorCode,
      errorMessage,
    })
    .where(and(eq(t.id, runId), eq(t.phase, 'submitted')))
    .returning({ id: t.id });
  return closed.length > 0;
}

/** Код ошибки для журнала: у `RdError` — его код, иначе общий. */
export function errorCodeOf(err: unknown): string {
  return err instanceof RdError ? err.code : 'unexpected';
}

/**
 * Отмена заявки RD «на всякий случай» (черновик с `rd_request_id` заменён или
 * удалён): иначе заявка в `uploading` до 20 минут занимает квоту «одна заявка
 * разом». Сбой не мешает основному делу — только журнал.
 */
export async function cancelQuietly(
  client: RdClient,
  rdRequestId: string,
  log: RdLog,
  fields: RdLogFields,
): Promise<void> {
  try {
    await client.cancelRequest(rdRequestId, {
      signal: AbortSignal.timeout(rdRunTuning.bestEffortCancelMs),
    });
    log.info({ ...fields, request_id: rdRequestId }, 'rd: заявка отменена (best effort)');
  } catch (err) {
    log.warn(
      {
        ...fields,
        request_id: rdRequestId,
        error_code: errorCodeOf(err),
        x_request_id: err instanceof RdError ? err.xRequestId : null,
      },
      'rd: отмена заявки не удалась (best effort)',
    );
  }
}

/**
 * Сырое тело статуса для `jsonb`: Postgres не принимает нулевой символ
 * (`\u0000`) в строках jsonb, а текст статуса приходит извне. Нулевые символы
 * вырезаются из всех строк и ключей; остальное остаётся как пришло — в том числе
 * текст, который буквально содержит обратную косую и `u0000` (его ломала замена
 * по тексту JSON).
 */
export function jsonSafe(raw: unknown): unknown {
  if (raw === null || raw === undefined) return null;
  return stripNul(raw);
}

/**
 * Сырое тело статуса RD для `last_status` (и дальше в окно): как пришло, кроме текста
 * `error.message` — он проходит `sanitizeRdText` (ссылки, подписи `X-Amz-*`, `Bearer`,
 * токены вида `rdext_…`). Очищенная копия есть и в разборе статуса, но хранится и отдаётся
 * именно сырое тело, поэтому чистим при записи.
 */
export function storableStatus(raw: unknown): unknown {
  const safe = jsonSafe(raw);
  if (safe && typeof safe === 'object' && !Array.isArray(safe)) {
    const error = (safe as Record<string, unknown>).error;
    if (error && typeof error === 'object' && !Array.isArray(error)) {
      const message = (error as Record<string, unknown>).message;
      if (typeof message === 'string') {
        return {
          ...(safe as Record<string, unknown>),
          error: { ...(error as Record<string, unknown>), message: sanitizeRdText(message) },
        };
      }
    }
  }
  return safe;
}

function stripNul(value: unknown): unknown {
  if (typeof value === 'string')
    return value.includes('\u0000') ? value.replaceAll('\u0000', '') : value;
  if (Array.isArray(value)) return value.map(stripNul);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[stripNul(k) as string] = stripNul(v);
    }
    return out;
  }
  return value;
}

// ─── Неожиданные ошибки ─────────────────────────────────────────────────────

const SAFE_TOKEN = /^[A-Za-z0-9_.:-]{1,64}$/;
const STACK_FRAME = /^\s+at\s/;
const STACK_FRAMES_MAX = 8;

/**
 * Безопасное описание неожиданного исключения (БД, код): имя, `code`/SQLSTATE и
 * место в коде. Текст сообщения НЕ входит: у ошибок драйвера БД в нём бывают
 * значения запроса (байты вырезки, тело результата RD с данными документа), а у
 * S3 — ключ объекта. Стек берём только как строки кадров («    at …») после
 * отрезанной шапки (`framesOf`): в шапке снова сообщение.
 */
export type UnexpectedErrorInfo = {
  error_name: string;
  sqlstate: string | null;
  stack_frames: string[];
};

export function describeUnexpected(err: unknown): UnexpectedErrorInfo {
  const e = err as {
    name?: unknown;
    message?: unknown;
    code?: unknown;
    stack?: unknown;
    cause?: { code?: unknown } | null;
  } | null;
  const token = (v: unknown): string | null =>
    typeof v === 'string' && SAFE_TOKEN.test(v) ? v : null;
  return {
    error_name: token(e?.name) ?? 'unknown',
    sqlstate: token(e?.cause?.code) ?? token(e?.code),
    stack_frames: framesOf(e?.stack, e?.name, e?.message),
  };
}

/**
 * Кадры стека БЕЗ шапки. Стек V8 — `${name}: ${message}\n    at …`, а сообщение
 * само может содержать переводы строк и строки вида «    at …» (значения
 * запроса). Поэтому шапку отрезаем целиком ДО фильтра: по длине `${name}: ${message}`,
 * а если стек начинается иначе (имя сменили после создания ошибки, свой `stack`) —
 * по числу строк сообщения.
 */
function framesOf(stack: unknown, name: unknown, message: unknown): string[] {
  if (typeof stack !== 'string') return [];
  const msg = typeof message === 'string' ? message : '';
  const nm = typeof name === 'string' ? name : '';
  const head = msg ? `${nm}: ${msg}` : nm;
  const rest =
    head !== '' && stack.startsWith(head)
      ? stack.slice(head.length)
      : stack
          .split('\n')
          .slice(1 + (msg.match(/\n/g)?.length ?? 0))
          .join('\n');
  return rest
    .split('\n')
    .filter((line) => STACK_FRAME.test(line))
    .slice(0, STACK_FRAMES_MAX)
    .map((line) => line.trim().slice(0, 200));
}

/**
 * Пометка «об этой ошибке событие в Sentry уже отправлено»: повторное закрытие попытки
 * извлечения при сбое может упасть снова и уйти в маршрут, а маршрут тоже отчитывается о
 * неожиданных ошибках — событий должно быть одно на попытку. Пометка — невидимое свойство-символ
 * (не попадает ни в журнал, ни в сериализацию); у не-объекта (брошена строка) пометить нечем.
 */
const REPORTED = Symbol.for('matcheck.rd.reported');

export function markReported<T>(err: T): T {
  if (err !== null && typeof err === 'object') {
    Object.defineProperty(err, REPORTED, { value: true, enumerable: false });
  }
  return err;
}

export const isReported = (err: unknown): boolean =>
  err !== null && typeof err === 'object' && (err as Record<symbol, unknown>)[REPORTED] === true;

/**
 * Неожиданное исключение — в Sentry сервера ОЧИЩЕННЫМ: новый `Error` с именем и
 * SQLSTATE из описателя и кадрами стека, без исходного текста и `cause` (в них
 * значения запроса). Общий обработчик Fastify не задействуем — он отдал бы в
 * Sentry исходное исключение целиком.
 */
export function reportUnexpected(scope: string, info: UnexpectedErrorInfo): void {
  const clean = new Error(
    `rd ${scope}: ${info.error_name}${info.sqlstate ? ` ${info.sqlstate}` : ''}`,
  );
  clean.name = 'RdUnexpectedError';
  clean.stack = [
    `${clean.name}: ${clean.message}`,
    ...info.stack_frames.map((f) => `    ${f}`),
  ].join('\n');
  // Событие собирается из области запроса вместе с хлебными крошками, а интеграция fetch пишет
  // на каждый исходящий запрос крошку с `http.query` — у PUT на ссылку загрузки там подпись
  // (`X-Amz-Signature`). Событие уходит ЧИСТЫМ: крошки к нему не прикладываем.
  Sentry.withScope((sentryScope) => {
    sentryScope.addEventProcessor((event) => {
      delete event.breadcrumbs;
      return event;
    });
    Sentry.captureException(clean, { tags: { area: 'rd', scope } });
  });
}
