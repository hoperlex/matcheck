// Опрос отправленного прогона (план, п. 1.6): сервер ходит в RD, только когда
// подошёл `next_poll_at`; окно спрашивает прогон раз в 5 с, поэтому две вкладки —
// один запрос в RD.
//
//  * Захват опроса — условный UPDATE `next_poll_at = now() + (срок вызова + 10 с)`
//    с `RETURNING`: не вернул строку — опрашивает кто-то другой (или рано).
//    Срок вызова — `RD_POLL_WORST_CASE_MS` клиента (статус + результат).
//  * Опрос не держит запрос дольше `RD_POLL_WORST_CASE_MS`: общий `signal`.
//  * Все записи состояния условны: `WHERE phase <> 'finished'`. Завершённый
//    прогон не перезаписывается никогда (медленный ответ `running` после
//    записанного `canceled` не оживит прогон).
//  * `result_available: true` при любом состоянии RD (частичный результат по
//    сроку, отмена после публикации) → `GET /result` → ОДИН UPDATE: `finished`,
//    результат, ETag. Не получилось — ничего не сохраняем, повтор на следующем
//    опросе; после 5 неудач подряд — `result_fetch_failed`.
//  * Ошибки опроса пишутся в строку (`error_code`/`error_message`) и сбрасываются
//    первым же удачным ответом.

import { and, eq, isNull, ne, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { rdExtractionRequests as t } from '../../db/schema.js';
import { createRdClient, RD_POLL_WORST_CASE_MS } from './client.js';
import { getRdConfig } from './config.js';
import { RD_CODE_RESULT_NOT_READY, RD_LOCAL_CODES, RdError } from './errors.js';
import type { RdStatus } from './parse.js';
import { RD_ACCESS_DENIED_PAUSE_SEC, RD_RESULT_FETCH_MAX_ATTEMPTS } from './runs-errors.js';
import {
  describeUnexpected,
  isRdAccessDenied,
  storableStatus,
  RD_ACCESS_DENIED_CODE,
  type RdLog,
  type RdLogFields,
} from './runs-util.js';

/** Запас к сроку вызова при захвате опроса: захват не истекает раньше самого опроса. */
const CLAIM_MARGIN_MS = 10_000;
/** Пауза после временного сбоя опроса, если RD не просил подождать. */
const TRANSIENT_BACKOFF_SEC = 30;
/** Пауза после непонятного отказа без повтора по существу. */
const OTHER_BACKOFF_SEC = 60;
/** Повтор забора результата не позже, чем через столько секунд. */
const RESULT_RETRY_MAX_SEC = 15;

const clamp = (n: number, lo: number, hi: number) => Math.min(Math.max(n, lo), hi);
const secs = (n: number) => sql`now() + ${n}::double precision * interval '1 second'`;

/** `not_ready`-подобные и «нет заявки»: итог, который опрос не исправит. */
const FINAL_RESULT_ERRORS: Record<string, { status: number }> = {
  result_missing: { status: 410 },
  result_unavailable: { status: 409 },
};

type Claimed = {
  rdRequestId: string;
  sourceDocumentId: string;
  externalRequestId: string;
  cancelRequestedAt: Date | null;
};

/**
 * Опросить RD, если подошёл срок. Ничего не возвращает и не бросает по вине RD:
 * итог читается из строки прогона. Не настроен RD или опрос не подошёл — no-op.
 */
export async function pollRunIfDue(db: Db, runId: string, log: RdLog): Promise<void> {
  const config = getRdConfig();
  if (!config.configured) return;

  const [claimed] = await db
    .update(t)
    .set({ nextPollAt: secs((RD_POLL_WORST_CASE_MS + CLAIM_MARGIN_MS) / 1000) })
    .where(
      and(
        eq(t.id, runId),
        eq(t.phase, 'submitted'),
        sql`(${t.nextPollAt} IS NULL OR ${t.nextPollAt} <= now())`,
      ),
    )
    .returning({
      rdRequestId: t.rdRequestId,
      sourceDocumentId: t.sourceDocumentId,
      externalRequestId: t.externalRequestId,
      cancelRequestedAt: t.cancelRequestedAt,
    });
  if (!claimed?.rdRequestId) return;

  const run: Claimed = { ...claimed, rdRequestId: claimed.rdRequestId };
  const fields: RdLogFields = {
    run_id: runId,
    document_id: run.sourceDocumentId,
    external_request_id: run.externalRequestId,
    request_id: run.rdRequestId,
  };
  const client = createRdClient(config);
  const budget = AbortSignal.timeout(RD_POLL_WORST_CASE_MS);

  try {
    let status: RdStatus;
    let xRequestId: string | null;
    try {
      const got = await client.getStatus(run.rdRequestId, { signal: budget });
      status = got.status;
      xRequestId = got.xRequestId;
    } catch (err) {
      if (!(err instanceof RdError)) throw err;
      await onStatusError(db, runId, err, log, fields);
      return;
    }
    await onStatus(db, { runId, run, status, xRequestId, client, budget, log, fields });
  } catch (err) {
    // Не вина RD (БД, неожиданное исключение): опрос не должен ронять чтение прогона.
    log.error(
      { ...fields, error_code: 'poll_internal_error', ...describeUnexpected(err) },
      'rd: сбой опроса',
    );
    await backoff(db, runId, {
      sec: OTHER_BACKOFF_SEC,
      code: 'poll_internal_error',
      message: 'Внутренняя ошибка опроса — повторим позже',
    }).catch(() => undefined);
  }
}

async function onStatus(
  db: Db,
  p: {
    runId: string;
    run: Claimed;
    status: RdStatus;
    xRequestId: string | null;
    client: ReturnType<typeof createRdClient>;
    budget: AbortSignal;
    log: RdLog;
    fields: RdLogFields;
  },
): Promise<void> {
  const { runId, run, status, xRequestId, client, budget, log, fields } = p;
  const nextSec = clamp(status.pollAfterSec ?? 15, 1, 300);
  const statusFields = {
    rdState: status.state,
    lastStatus: storableStatus(status.raw),
    ...(xRequestId ? { lastXRequestId: xRequestId } : {}),
  };
  const logFields = { ...fields, rd_state: status.state, x_request_id: xRequestId };

  // `completed` без флага `result_available` — разрыв между состоянием и флагом у RD (контракт
  // приравнивает их): результат забираем всё равно, один вызов страхует от ложного закрытия.
  if (status.resultAvailable || status.state === 'completed') {
    let result;
    try {
      result = await client.getResult(run.rdRequestId, { signal: budget });
    } catch (err) {
      if (!(err instanceof RdError)) throw err;
      await onResultError(db, {
        runId,
        err,
        status,
        statusFields,
        nextSec,
        log,
        fields: logFields,
      });
      return;
    }
    // Нулевой символ Postgres в text не принимает: такой результат не сохранить, повтор не поможет.
    if (result.raw.includes('\u0000')) {
      await finish(db, runId, {
        code: 'bad_response',
        message: 'Результат RD содержит нулевой символ и не может быть сохранён',
        statusFields,
      });
      log.warn({ ...logFields, error_code: 'bad_response' }, 'rd: результат с нулевым символом');
      return;
    }
    // Один UPDATE: фаза, результат, ETag, состояние. Нет ETag у RD — результат сохраняем, etag = null.
    const done = await db
      .update(t)
      .set({
        phase: 'finished',
        resultRaw: result.raw,
        resultEtag: result.etag,
        finishedAt: sql`now()`,
        nextPollAt: null,
        errorCode: null,
        errorMessage: null,
        ...statusFields,
      })
      .where(and(eq(t.id, runId), isNull(t.resultRaw), ne(t.phase, 'finished')))
      .returning({ id: t.id });
    if (done.length > 0) {
      log.info(
        { ...logFields, etag_verified: result.etagVerified },
        'rd: результат получен, прогон завершён',
      );
    }
    return;
  }

  if (status.terminal) {
    // Терминал без результата: ошибка заявки RD, отмена, срок загрузки. Код — из статуса.
    const canceled = status.state === 'canceled';
    const code =
      status.error?.code ??
      (canceled
        ? run.cancelRequestedAt
          ? null
          : 'job_canceled'
        : status.state === 'expired'
          ? 'upload_expired'
          : status.state === 'failed'
            ? 'rd_failed'
            : 'result_unavailable');
    await finish(db, runId, {
      code,
      message: status.error?.message ?? null,
      statusFields,
    });
    log.info({ ...logFields, error_code: code }, 'rd: прогон завершён без результата');
    return;
  }

  // Идёт: пишем состояние, следующий опрос — по `poll_after_sec`.
  await db
    .update(t)
    .set({ ...statusFields, nextPollAt: secs(nextSec), errorCode: null, errorMessage: null })
    .where(and(eq(t.id, runId), ne(t.phase, 'finished')));
}

/** RD ответил «нет такой заявки»: только этот код (не любой 404 — им отвечают и прокси, и выкат RD). */
const isRequestNotFound = (err: RdError): boolean =>
  err.httpStatus === 404 && err.code === 'request_not_found';

type StatusFields = { rdState: string; lastStatus: unknown; lastXRequestId?: string };

async function onResultError(
  db: Db,
  p: {
    runId: string;
    err: RdError;
    status: RdStatus;
    statusFields: StatusFields;
    nextSec: number;
    log: RdLog;
    fields: RdLogFields;
  },
): Promise<void> {
  const { runId, err, status, statusFields, nextSec, log } = p;
  const logFields = { ...p.fields, error_code: err.code, x_request_id: err.xRequestId };

  // 409 result_not_ready. Заявка ещё идёт — не сбой, продолжаем опрос. Заявка уже ТЕРМИНАЛЬНА
  // (у RD завершена, а результата нет) — считаем как неудачу: иначе опрос шёл бы вечно.
  if (err.httpStatus === 409 && err.code === RD_CODE_RESULT_NOT_READY) {
    if (!status.terminal) {
      await db
        .update(t)
        .set({ ...statusFields, nextPollAt: secs(nextSec), errorCode: null, errorMessage: null })
        .where(and(eq(t.id, runId), ne(t.phase, 'finished')));
      return;
    }
    await countFailedFetch(db, {
      runId,
      err,
      statusFields,
      nextSec,
      log,
      logFields,
      finalCode: 'result_unavailable',
      finalText: (n) => `Заявка завершена у RD, но результат не появился за ${n} проверок подряд.`,
    });
    return;
  }
  // Итог, который повтор не исправит: 410 result_missing, 409 result_unavailable, 404 нет заявки.
  const finalKind = FINAL_RESULT_ERRORS[err.code];
  if (
    (finalKind && err.httpStatus === finalKind.status) ||
    isRequestNotFound(err) ||
    err.code === RD_LOCAL_CODES.badResponse ||
    err.code === RD_LOCAL_CODES.tooLarge
  ) {
    const code = isRequestNotFound(err) ? 'request_not_found' : err.code;
    await finish(db, runId, { code, message: err.message, statusFields });
    log.warn(logFields, 'rd: результат недоступен, прогон завершён');
    return;
  }
  if (isRdAccessDenied(err)) {
    await db
      .update(t)
      .set({
        ...statusFields,
        nextPollAt: secs(RD_ACCESS_DENIED_PAUSE_SEC),
        errorCode: RD_ACCESS_DENIED_CODE,
        errorMessage: `Нет доступа к RD при получении результата. ${err.message}`,
      })
      .where(and(eq(t.id, runId), ne(t.phase, 'finished')));
    log.warn(logFields, 'rd: отказ в доступе при получении результата');
    return;
  }

  // Сеть, таймаут, 5xx, ETag не совпал (и прочий отказ, который опрос не объяснит): результат НЕ
  // сохраняем, считаем попытки подряд.
  await countFailedFetch(db, {
    runId,
    err,
    statusFields,
    nextSec,
    log,
    logFields,
    finalCode: 'result_fetch_failed',
    finalText: (n) =>
      `Не удалось забрать готовый результат за ${n} попыток подряд. Последняя причина: ${err.message}`,
  });
}

/**
 * Неудачная попытка забрать результат: статус сохраняем, счётчик подряд идущих
 * попыток растёт, повтор на следующем опросе; по достижении потолка прогон закрывается.
 */
async function countFailedFetch(
  db: Db,
  p: {
    runId: string;
    err: RdError;
    statusFields: StatusFields;
    nextSec: number;
    log: RdLog;
    logFields: RdLogFields;
    finalCode: string;
    finalText: (attempts: number) => string;
  },
): Promise<void> {
  const [row] = await db
    .update(t)
    .set({
      ...p.statusFields,
      resultFetchAttempts: sql`${t.resultFetchAttempts} + 1`,
      nextPollAt: secs(Math.min(p.nextSec, RESULT_RETRY_MAX_SEC)),
      errorCode: p.err.code,
      errorMessage: p.err.message,
    })
    .where(and(eq(t.id, p.runId), ne(t.phase, 'finished')))
    .returning({ attempts: t.resultFetchAttempts });
  if (row && row.attempts >= RD_RESULT_FETCH_MAX_ATTEMPTS) {
    await finish(db, p.runId, {
      code: p.finalCode,
      message: p.finalText(row.attempts),
      statusFields: p.statusFields,
    });
    p.log.warn(
      { ...p.logFields, attempts: row.attempts, error_code: p.finalCode },
      'rd: результат не забран, прогон завершён',
    );
    return;
  }
  p.log.warn(
    { ...p.logFields, attempts: row?.attempts ?? null },
    'rd: результат не забран, повторим',
  );
}

async function onStatusError(
  db: Db,
  runId: string,
  err: RdError,
  log: RdLog,
  fields: RdLogFields,
): Promise<void> {
  const logFields = { ...fields, error_code: err.code, x_request_id: err.xRequestId };
  // RD не знает такой заявки (именно этот код: прочие 404 — прокси, выкат — опрос переживёт).
  if (isRequestNotFound(err)) {
    await finish(db, runId, { code: 'request_not_found', message: err.message });
    log.warn(logFields, 'rd: заявка не найдена, прогон завершён');
    return;
  }
  // Отказ в доступе: пауза 60 с, прогон остаётся (отмена закроет его локально).
  if (isRdAccessDenied(err)) {
    await backoff(db, runId, {
      sec: RD_ACCESS_DENIED_PAUSE_SEC,
      code: RD_ACCESS_DENIED_CODE,
      message: `Нет доступа к RD — настройка на стороне RD. ${err.message}`,
      xRequestId: err.xRequestId,
    });
    log.warn(logFields, 'rd: отказ в доступе при опросе');
    return;
  }
  // Ответ не разобрать — повтор тем же запросом ничего не изменит.
  if (err.code === RD_LOCAL_CODES.badResponse || err.code === RD_LOCAL_CODES.tooLarge) {
    await finish(db, runId, { code: err.code, message: err.message });
    log.warn(logFields, 'rd: ответ RD не разобран, прогон завершён');
    return;
  }
  await backoff(db, runId, {
    sec:
      err.transient || err.code === RD_LOCAL_CODES.aborted
        ? clamp(err.retryAfterSec ?? TRANSIENT_BACKOFF_SEC, 5, 300)
        : OTHER_BACKOFF_SEC,
    code: err.code,
    message: err.message,
    xRequestId: err.xRequestId,
  });
  log.warn(logFields, 'rd: опрос не удался, повторим');
}

/** Ошибка в строку, следующий опрос позже. Прогон остаётся `submitted`. */
async function backoff(
  db: Db,
  runId: string,
  p: { sec: number; code: string; message: string; xRequestId?: string | null },
): Promise<void> {
  await db
    .update(t)
    .set({
      nextPollAt: secs(p.sec),
      errorCode: p.code,
      errorMessage: p.message,
      ...(p.xRequestId ? { lastXRequestId: p.xRequestId } : {}),
    })
    .where(and(eq(t.id, runId), ne(t.phase, 'finished')));
}

/** Закрыть прогон без результата (условно: уже завершённый не трогаем). */
async function finish(
  db: Db,
  runId: string,
  p: { code: string | null; message: string | null; statusFields?: StatusFields },
): Promise<void> {
  await db
    .update(t)
    .set({
      phase: 'finished',
      finishedAt: sql`now()`,
      nextPollAt: null,
      errorCode: p.code,
      errorMessage: p.message,
      ...(p.statusFields ?? {}),
    })
    .where(and(eq(t.id, runId), ne(t.phase, 'finished')));
}
