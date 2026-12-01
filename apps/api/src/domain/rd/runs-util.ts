// Общие мелочи прогонов: журнал по белому списку, отказ в доступе, тихая отмена.

import * as Sentry from '@sentry/node';
import type { FastifyBaseLogger } from 'fastify';
import type { RdClient } from './client.js';
import { RdError, sanitizeRdText } from './errors.js';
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
