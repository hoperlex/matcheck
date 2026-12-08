// Опрос отправленного прогона RD OCR v1 (план, §3): сервер ходит в RD, только когда
// подошёл срок; окно спрашивает прогон раз в 5 с, поэтому две вкладки — один запрос в RD.
//
// Опрос идёт по ФАЙЛАМ (`rd_ocr_requests`): у каждой заявки свой `poll_after_sec`.
//
//  * Захват опроса файла — условный UPDATE `next_poll_at = now() + (срок статуса + два чтения
//    результата + 10 с)` с `RETURNING`: не вернул строку — опрашивает кто-то другой (или рано).
//    Два чтения — потому что результат читается под своим сроком, с перечитыванием при `ETag`.
//  * Статус опрашивается параллельно (`pollConcurrency`) под общим `signal` опроса файла
//    (`RD_POLL_WORST_CASE_MS`). Забор результата, разбор и запись — одна задача общей очереди «по
//    одному на ПРОЦЕСС» (`resultQueue`: в памяти не больше одного тела до 16 МиБ, в том числе
//    при двух параллельных опросах) и под СВОИМ сроком `2 × RD_RESULT_WORST_CASE_MS`, который
//    отсчитывается с начала чтения, а не с начала опроса. Выйдя из очереди, задача сразу продлевает
//    захват файла (`phase = 'submitted'`, не короче срока чтения): 0 строк — файл уже закрыт другим
//    опросом, второй `GET /result` не делается.
//  * Все записи условны: `WHERE phase <> 'finished'`. Завершённый файл не перезаписывается
//    никогда (медленный ответ `running` после записанного `canceled` не оживит заявку).
//  * Терминальное состояние:
//      completed / completed_with_issues → `GET /result` (ETag, до 5 неудач подряд),
//        `finished` с результатом; результат сразу разбирается (`parseOcrResult`): не разобрался —
//        сырой сохраняется (вкладка JSON), а в `error_code` файла — код разбора, файл не годен;
//        `429` и `503` с `Retry-After` на `/result` — не неудача: ждём срок RD, счётчик не растёт;
//        `etag_mismatch` — перечитать один раз в том же опросе;
//      failed / canceled → ОДИН раз `GET /result`: 200 — частичный результат по листам, что
//        успели (файл всё равно «без результата» для извлечения: правило `ocr-ready.ts`),
//        409 result_unavailable — закрыть без результата; код ошибки RD — в `error_code`;
//      expired → закрыть с `upload_expired`, результата нет;
//      409 result_not_ready, пока заявка ещё идёт, — не сбой, опрос продолжается.
//  * Ошибки опроса пишутся в строку файла и сбрасываются первым же удачным ответом.
//  * Досылка: неотправленные файлы (`pending`, пауза `next_send_at` вышла) шлёт тот же
//    `sendDueFiles`, что и «Отправить» — через слот ограничителя; слот занят — пропускаем до
//    следующего опроса, не ждём.
//  * Когда все файлы завершены, прогон закрывается (`closeRunIfDone`).

import { and, asc, eq, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { rdOcrRequests as o } from '../../db/schema.js';
import {
  createRdClient,
  RD_JSON_WORST_CASE_MS,
  RD_POLL_WORST_CASE_MS,
  RD_RESULT_WORST_CASE_MS,
  type RdClient,
  type RdResultBody,
} from './client.js';
import { getRdConfig, type RdConfigured } from './config.js';
import {
  classifyRdError,
  classifyRdFailureCode,
  RD_CODE_RESULT_NOT_READY,
  RD_CODE_RESULT_UNAVAILABLE,
  RD_LOCAL_CODES,
  RdError,
} from './errors.js';
import { rdSlot } from './limiter.js';
import { parseOcrResult, RD_OCR_RESULT_STATES, type RdStatus } from './parse.js';
import { loadRun, type RunRow } from './runs-dto.js';
import {
  RD_ACCESS_DENIED_PAUSE_SEC,
  RD_RESULT_FETCH_MAX_ATTEMPTS,
  rdRunTuning,
} from './runs-errors.js';
import { hasDueFiles, sendDueFiles } from './runs-send.js';
import {
  closeRunIfDone,
  describeUnexpected,
  isRdAccessDenied,
  storableStatus,
  RD_ACCESS_DENIED_CODE,
  RD_CANCELED_BY_USER_CODE,
  type RdLog,
  type RdLogFields,
} from './runs-util.js';

/** Запас к сроку вызова при захвате опроса: захват не истекает раньше самого опроса. */
const CLAIM_MARGIN_MS = 10_000;
/**
 * Захват опроса файла: статус (`RD_JSON_WORST_CASE_MS`) + два чтения результата (с перечитыванием
 * `ETag`, каждое под `RD_RESULT_WORST_CASE_MS`) + запас — весь опрос файла укладывается в захват.
 * Ожидание в очереди забора сюда не входит: перед чтением захват продлевается заново.
 */
const POLL_CLAIM_MS = RD_JSON_WORST_CASE_MS + 2 * RD_RESULT_WORST_CASE_MS + CLAIM_MARGIN_MS;
/** Захват на сам забор результата (два чтения + запас), продлевается внутри очереди. */
const RESULT_CLAIM_MS = 2 * RD_RESULT_WORST_CASE_MS + CLAIM_MARGIN_MS;
/** Пауза после временного сбоя опроса, если RD не просил подождать. */
const TRANSIENT_BACKOFF_SEC = 30;
/** Пауза после непонятного отказа без повтора по существу. */
const OTHER_BACKOFF_SEC = 60;
/** Текст файла, отменённого из окна (RD вернул `canceled` без своего кода). */
const RD_CANCELED_BY_USER_MESSAGE = 'Отменено из окна администратором.';
/** Повтор забора результата не позже, чем через столько секунд. */
const RESULT_RETRY_MAX_SEC = 15;
/** Потолок ожидания по `Retry-After` RD (429 / 503) при выдаче результата, с. */
const RESULT_RETRY_AFTER_MAX_SEC = 300;

const clamp = (n: number, lo: number, hi: number) => Math.min(Math.max(n, lo), hi);
const secs = (n: number) => sql`now() + ${n}::double precision * interval '1 second'`;
const isResultState = (state: string): boolean =>
  (RD_OCR_RESULT_STATES as readonly string[]).includes(state);

type Ctx = {
  db: Db;
  config: RdConfigured;
  run: RunRow;
  log: RdLog;
};

/** Очередь из одного: задачи выполняются строго по очереди, сбой одной не ломает следующие. */
function serialQueue(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn);
    tail = run.catch(() => undefined);
    return run;
  };
}

/**
 * Тела результатов файлов забираются ПО ОДНОМУ НА ПРОЦЕСС (до 16 МиБ каждое, файлов до 20):
 * статусы опрашиваются параллельно (`pollConcurrency`), а `GET /result` встают в эту очередь —
 * иначе в памяти API одновременно лежали бы все скачиваемые тела, в том числе двух параллельных
 * опросов (две вкладки, разные прогоны). Очередь на уровне модуля, а не запроса опроса.
 */
const resultQueue = serialQueue();

type Claimed = {
  ocrId: string;
  fileIndex: number;
  rdRequestId: string;
};

type StatusFields = { rdState: string; lastStatus: unknown; lastXRequestId?: string };

/** Выполнить `fn` для всех `items`, не больше `limit` одновременно. */
async function mapPool<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next;
      next += 1;
      if (i >= items.length) return;
      await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(limit, 1), items.length) }, worker));
}

/**
 * Опросить RD по файлам, у которых подошёл срок, и дослать неотправленные. Ничего не
 * возвращает и не бросает по вине RD: итог читается из строк. RD не настроен, прогон не
 * `submitted` или ничего не подошло — no-op.
 */
export async function pollRunIfDue(db: Db, runId: string, log: RdLog): Promise<void> {
  const config = getRdConfig();
  if (!config.configured) return;
  const run = await loadRun(db, runId);
  if (!run || run.phase !== 'submitted') return;
  const ctx: Ctx = { db, config, run, log };

  // 1. Опрос отправленных файлов: каждый — не чаще своего `poll_after_sec`.
  const due = await db
    .select({ id: o.id })
    .from(o)
    .where(
      and(
        eq(o.runId, runId),
        eq(o.phase, 'submitted'),
        sql`(${o.nextPollAt} IS NULL OR ${o.nextPollAt} <= now())`,
      ),
    )
    .orderBy(asc(o.fileIndex));
  await mapPool(due, rdRunTuning.pollConcurrency, (f) => pollFile(ctx, f.id));

  // 2. Досылка: после опроса (завершённые заявки освободили место в очереди RD).
  await resendPending(ctx);

  // 3. Все файлы завершены — прогон закрывается (досылка и опрос закрывают сами, это страховка).
  await closeRunIfDone(db, runId).catch(() => undefined);
}

async function resendPending(ctx: Ctx): Promise<void> {
  const { db, config, log } = ctx;
  const fresh = await loadRun(db, ctx.run.id);
  if (!fresh || fresh.phase !== 'submitted') return;
  if (!(await hasDueFiles(db, fresh.id))) return;
  // Тяжёлая работа (чтение файлов, загрузка в RD) — через слот: занят — до следующего опроса.
  const slot = rdSlot.stats();
  if (slot.active > 0 || slot.queued > 0) return;
  try {
    await rdSlot(() =>
      sendDueFiles(db, {
        config,
        run: fresh,
        log,
        signal: AbortSignal.timeout(rdRunTuning.sendBudgetMs),
        softDeadline: Date.now() + rdRunTuning.pollSendBudgetMs,
      }),
    );
  } catch (err) {
    // Не вина RD (БД, неожиданное исключение): опрос не должен ронять чтение прогона.
    log.error(
      {
        run_id: fresh.id,
        document_id: fresh.sourceDocumentId,
        error_code: 'resend_internal_error',
        ...describeUnexpected(err),
      },
      'rd: сбой досылки',
    );
  }
}

async function pollFile(ctx: Ctx, ocrId: string): Promise<void> {
  const { db, config, run, log } = ctx;
  const [claimed] = await db
    .update(o)
    .set({ nextPollAt: secs(POLL_CLAIM_MS / 1000) })
    .where(
      and(
        eq(o.id, ocrId),
        eq(o.phase, 'submitted'),
        sql`(${o.nextPollAt} IS NULL OR ${o.nextPollAt} <= now())`,
      ),
    )
    .returning({
      ocrId: o.id,
      fileIndex: o.fileIndex,
      rdRequestId: o.rdRequestId,
    });
  if (!claimed?.rdRequestId) return;

  const file: Claimed = { ...claimed, rdRequestId: claimed.rdRequestId };
  const fields: RdLogFields = {
    run_id: run.id,
    document_id: run.sourceDocumentId,
    external_request_id: run.externalRequestId,
    request_id: file.rdRequestId,
    file_index: file.fileIndex,
  };
  const client = createRdClient(config);
  const budget = AbortSignal.timeout(RD_POLL_WORST_CASE_MS);
  const call = { signal: budget, fileIndex: file.fileIndex };

  try {
    let status: RdStatus;
    let xRequestId: string | null;
    try {
      const got = await client.getStatus(file.rdRequestId, call);
      status = got.status;
      xRequestId = got.xRequestId;
    } catch (err) {
      if (!(err instanceof RdError)) throw err;
      await onStatusError(ctx, file, err, fields);
      return;
    }
    await onStatus(ctx, { file, status, xRequestId, client, call, fields });
  } catch (err) {
    // Не вина RD (БД, неожиданное исключение): опрос не должен ронять чтение прогона.
    log.error(
      { ...fields, error_code: 'poll_internal_error', ...describeUnexpected(err) },
      'rd: сбой опроса',
    );
    await backoff(db, file.ocrId, {
      sec: OTHER_BACKOFF_SEC,
      code: 'poll_internal_error',
      message: 'Внутренняя ошибка опроса — повторим позже',
    }).catch(() => undefined);
  }
}

/**
 * Код и текст закрытия файла без результата по терминальному статусу RD. `canceled` без
 * своего кода RD — `job_canceled` («отменил оператор RD»), но если файл отменили МЫ, это
 * решает запись в БД (`finishFile`, `cancelAware`): отметка `cancel_requested_at` читается в
 * момент записи, а не берётся из захвата опроса — отмена могла прийти между ними.
 */
function failureOf(status: RdStatus): {
  code: string | null;
  message: string | null;
  cancelAware: boolean;
} {
  const canceled = status.state === 'canceled';
  const code =
    status.error?.code ??
    (canceled
      ? 'job_canceled'
      : status.state === 'expired'
        ? 'upload_expired'
        : status.state === 'failed'
          ? 'rd_failed'
          : 'result_unavailable');
  let message = status.error?.message ?? null;
  if (message === null && code !== null) {
    const known = classifyRdFailureCode(code);
    if (known.known) message = `RD: ${known.text}`;
  }
  return { code, message, cancelAware: canceled && !status.error?.code };
}

async function onStatus(
  ctx: Ctx,
  p: {
    file: Claimed;
    status: RdStatus;
    xRequestId: string | null;
    client: RdClient;
    call: { signal: AbortSignal; fileIndex: number };
    fields: RdLogFields;
  },
): Promise<void> {
  const { db, log } = ctx;
  const { file, status, xRequestId, client, call } = p;
  const nextSec = clamp(status.pollAfterSec ?? 15, 1, 300);
  const statusFields: StatusFields = {
    rdState: status.state,
    lastStatus: storableStatus(status.raw),
    ...(xRequestId ? { lastXRequestId: xRequestId } : {}),
  };
  const logFields: RdLogFields = {
    ...p.fields,
    rd_state: status.state,
    x_request_id: xRequestId,
  };

  // Идёт: пишем состояние, следующий опрос — по `poll_after_sec`.
  if (!status.terminal && !isResultState(status.state)) {
    await db
      .update(o)
      .set({ ...statusFields, nextPollAt: secs(nextSec), errorCode: null, errorMessage: null })
      .where(and(eq(o.id, file.ocrId), sql`${o.phase} <> 'finished'`));
    return;
  }

  const failure = failureOf(status);
  const completed = isResultState(status.state) || status.resultAvailable;
  const partial = status.state === 'failed' || status.state === 'canceled';

  // expired и незнакомый терминал: результата нет, закрываем с кодом из статуса.
  if (!completed && !partial) {
    await finishFile(ctx, file, { ...failure, statusFields });
    log.info({ ...logFields, error_code: failure.code }, 'rd: файл завершён без результата');
    return;
  }

  // completed / completed_with_issues — результат обязателен; failed / canceled — один вызов
  // за частичным результатом (RD: «результат по тем страницам, что успели»). Забор, разбор и
  // запись — одна задача очереди «по одному на процесс» (`resultQueue`): следующий файл (в том
  // числе тот же файл в другом опросе) начинает только после записи этого.
  await resultQueue(() =>
    fetchAndStore(ctx, {
      file,
      status,
      statusFields,
      nextSec,
      failure,
      partial,
      client,
      call,
      fields: logFields,
    }),
  );
}

/**
 * Забрать результат файла и записать его (разбор — сразу). Выполняется внутри `resultQueue`.
 *
 * Захват опроса файла (`next_poll_at`, ~204 с) короче очереди и самого забора, поэтому, пока файл
 * ждал своей очереди, следующий `GET /runs/:id` (другая вкладка, истёкший захват) мог захватить
 * его заново. На выходе из очереди захват продлевается ровно на забор (два чтения с перечитыванием
 * ETag + запас) условным UPDATE: 0 строк — файл уже закрыт (его забрал опрос, который стоял в
 * очереди раньше) или отменён — тогда второй `GET /result` не делаем.
 */
async function fetchAndStore(
  ctx: Ctx,
  p: {
    file: Claimed;
    status: RdStatus;
    statusFields: StatusFields;
    nextSec: number;
    failure: { code: string | null; message: string | null; cancelAware: boolean };
    partial: boolean;
    client: RdClient;
    call: { signal: AbortSignal; fileIndex: number };
    fields: RdLogFields;
  },
): Promise<void> {
  const { db, log } = ctx;
  const { file, status, statusFields, nextSec, failure, partial, client, call } = p;
  const logFields = p.fields;

  const [held] = await db
    .update(o)
    // `greatest`: продлевает, но не укорачивает захват, который у файла ещё длиннее.
    .set({
      nextPollAt: sql`greatest(coalesce(${o.nextPollAt}, now()), ${secs(RESULT_CLAIM_MS / 1000)})`,
    })
    .where(and(eq(o.id, file.ocrId), eq(o.phase, 'submitted')))
    .returning({ id: o.id });
  if (!held) return;

  let result: RdResultBody;
  try {
    // Свой срок на выдачу результата — он отсчитывается с начала самого чтения, а не с начала
    // опроса файла: ожидание в очереди не должно съедать срок.
    result = await fetchResult(
      ctx,
      client,
      file,
      { ...call, signal: AbortSignal.timeout(2 * RD_RESULT_WORST_CASE_MS) },
      logFields,
    );
  } catch (err) {
    if (!(err instanceof RdError)) throw err;
    await onResultError(ctx, {
      file,
      err,
      status,
      statusFields,
      nextSec,
      failure,
      partial,
      fields: logFields,
    });
    return;
  }
  // Нулевой символ Postgres в text не принимает: такой результат не сохранить, повтор не поможет.
  if (result.raw.includes('\u0000')) {
    await finishFile(ctx, file, {
      code: RD_LOCAL_CODES.badResponse,
      message: 'Результат RD содержит нулевой символ и не может быть сохранён',
      statusFields,
    });
    log.warn({ ...logFields, error_code: 'bad_response' }, 'rd: результат с нулевым символом');
    return;
  }
  // Полный результат разбирается СРАЗУ: файл годен для извлечения, только если результат
  // разобран (`ocr-ready.ts`). Не разобрался — сырой всё равно сохраняется (вкладка JSON), а
  // код разбора (`bad_response` / `result_schema_unsupported`) ложится в `error_code` файла.
  // Частичный результат (failed / canceled) не разбираем: такой файл «без результата» и так.
  let parseFailure: RdError | null = null;
  if (!partial) {
    try {
      parseOcrResult(result.raw, result.xRequestId);
    } catch (err) {
      if (!(err instanceof RdError)) throw err;
      parseFailure = err;
    }
  }
  // Один UPDATE: фаза, результат, ETag, состояние. Нет ETag у RD — результат сохраняем, etag = null.
  const code = partial ? failure.code : (parseFailure?.code ?? null);
  const saved = await finishFile(ctx, file, {
    code,
    message: partial ? failure.message : (parseFailure?.message ?? null),
    cancelAware: partial && failure.cancelAware,
    statusFields,
    result: { raw: result.raw, etag: result.etag },
  });
  if (saved) {
    log.info(
      { ...logFields, etag_verified: result.etagVerified, error_code: code },
      partial
        ? 'rd: файл завершён, сохранён частичный результат'
        : parseFailure
          ? 'rd: результат получен, но не разобран — файл не годен для извлечения'
          : 'rd: результат получен, файл завершён',
    );
  }
}

/**
 * Забрать результат файла. `ETag` у RD — настоящий sha256, но не совпал с телом: перечитываем
 * ОДИН раз в этом же опросе. Второе чтение сошлось — это была порча в пути, берём его. Снова не
 * сошлось, а тело то же (sha256 двух чтений равны) — значит, `ETag` RD v1 не sha256 отданных
 * байтов (хеш хранимого объекта или другой сериализации; контракт v1 про него молчит): сохраняем
 * результат без отметки проверки (`etagVerified: false`), а не закрываем файл. Тело меняется
 * между чтениями — настоящая порча, обычная неудача забора (бросает `etag_mismatch`).
 */
async function fetchResult(
  ctx: Ctx,
  client: RdClient,
  file: Claimed,
  call: { signal: AbortSignal; fileIndex: number },
  logFields: RdLogFields,
): Promise<RdResultBody> {
  const opts = { ...call, tolerateEtagMismatch: true };
  const first = await client.getResult(file.rdRequestId, opts);
  if (!first.etagMismatch) return first;
  const second = await client.getResult(file.rdRequestId, opts);
  if (!second.etagMismatch) return second;
  if (second.sha256 === first.sha256) {
    ctx.log.warn(
      { ...logFields, error_code: RD_LOCAL_CODES.etagMismatch },
      'rd: ETag результата не равен sha256 тела, тело то же при двух чтениях — сохраняем без проверки',
    );
    return second;
  }
  throw new RdError({
    op: 'result',
    code: RD_LOCAL_CODES.etagMismatch,
    message: 'ETag не совпал с sha256 тела результата, тело меняется между чтениями',
    httpStatus: 200,
    xRequestId: second.xRequestId,
    fileIndex: call.fileIndex,
    transient: true,
  });
}

/**
 * Закрыть файл (условно: уже завершённый не трогаем) и, если это был последний, прогон.
 * `result` — сохранить тело результата (только пока оно не сохранено). Возвращает, записал ли
 * этот вызов.
 */
async function finishFile(
  ctx: Ctx,
  file: Pick<Claimed, 'ocrId'>,
  p: {
    code: string | null;
    message: string | null;
    /**
     * Код — `job_canceled` от `canceled` без своего кода RD: если у файла стоит НАША отметка
     * отмены, это отмена из окна (`canceled_by_user`). Решает SQL при записи: отметка читается
     * в этот момент, а не берётся из захвата опроса (отмена могла прийти между ними).
     */
    cancelAware?: boolean;
    statusFields?: StatusFields;
    result?: { raw: string; etag: string | null };
  },
): Promise<boolean> {
  const { db, run } = ctx;
  const aware = p.cancelAware === true && p.code === 'job_canceled';
  const rows = await db
    .update(o)
    .set({
      phase: 'finished',
      finishedAt: sql`now()`,
      nextPollAt: null,
      sendLeaseUntil: null,
      errorCode: aware
        ? sql`CASE WHEN ${o.cancelRequestedAt} IS NOT NULL THEN ${RD_CANCELED_BY_USER_CODE}::text ELSE ${p.code}::text END`
        : p.code,
      errorMessage: aware
        ? sql`CASE WHEN ${o.cancelRequestedAt} IS NOT NULL THEN ${RD_CANCELED_BY_USER_MESSAGE}::text ELSE ${p.message}::text END`
        : p.message,
      ...(p.statusFields ?? {}),
      ...(p.result ? { resultRaw: p.result.raw, resultEtag: p.result.etag } : {}),
    })
    .where(
      and(
        eq(o.id, file.ocrId),
        sql`${o.phase} <> 'finished'`,
        ...(p.result ? [sql`${o.resultRaw} IS NULL`] : []),
      ),
    )
    .returning({ id: o.id });
  await closeRunIfDone(db, run.id);
  return rows.length > 0;
}

/** RD ответил «нет такой заявки»: только этот код (не любой 404 — им отвечают и прокси, и выкат RD). */
const isRequestNotFound = (err: RdError): boolean =>
  err.httpStatus === 404 && err.code === 'request_not_found';

async function onResultError(
  ctx: Ctx,
  p: {
    file: Claimed;
    err: RdError;
    status: RdStatus;
    statusFields: StatusFields;
    nextSec: number;
    failure: { code: string | null; message: string | null; cancelAware: boolean };
    partial: boolean;
    fields: RdLogFields;
  },
): Promise<void> {
  const { db, log } = ctx;
  const { file, err, status, statusFields, nextSec, failure, partial } = p;
  const logFields: RdLogFields = {
    ...p.fields,
    error_code: err.code,
    x_request_id: err.xRequestId,
  };
  const kind = classifyRdError(err).kind;

  // 409 result_not_ready. Заявка ещё идёт — не сбой, продолжаем опрос. Заявка уже ТЕРМИНАЛЬНА
  // (у RD завершена, а результата нет) — считаем как неудачу: иначе опрос шёл бы вечно.
  if (err.httpStatus === 409 && err.code === RD_CODE_RESULT_NOT_READY) {
    if (!status.terminal) {
      await db
        .update(o)
        .set({ ...statusFields, nextPollAt: secs(nextSec), errorCode: null, errorMessage: null })
        .where(and(eq(o.id, file.ocrId), sql`${o.phase} <> 'finished'`));
      return;
    }
    await countFailedFetch(ctx, {
      file,
      err,
      statusFields,
      nextSec,
      logFields,
      finalCode: partial ? failure.code : 'result_unavailable',
      cancelAware: partial && failure.cancelAware,
      finalText: (n) =>
        partial
          ? (failure.message ?? 'RD закрыл заявку без результата.')
          : `Заявка завершена у RD, но результат не появился за ${n} проверок подряд.`,
    });
    return;
  }

  // 409 result_unavailable: терминален, распознавания не было — результата не будет.
  if (err.httpStatus === 409 && err.code === RD_CODE_RESULT_UNAVAILABLE) {
    await finishFile(ctx, file, {
      code: partial ? failure.code : err.code,
      message: partial ? (failure.message ?? err.message) : err.message,
      cancelAware: partial && failure.cancelAware,
      statusFields,
    });
    log.warn(logFields, 'rd: результат недоступен, файл завершён без результата');
    return;
  }
  // Итог, который повтор не исправит: 404 нет заявки, ответ не разобрать.
  if (
    isRequestNotFound(err) ||
    err.code === RD_LOCAL_CODES.badResponse ||
    err.code === RD_LOCAL_CODES.tooLarge
  ) {
    const code = isRequestNotFound(err) ? 'request_not_found' : err.code;
    await finishFile(ctx, file, { code, message: err.message, statusFields });
    log.warn(logFields, 'rd: результат недоступен, файл завершён');
    return;
  }
  if (isRdAccessDenied(err) || kind === 'access') {
    await db
      .update(o)
      .set({
        ...statusFields,
        nextPollAt: secs(RD_ACCESS_DENIED_PAUSE_SEC),
        errorCode: RD_ACCESS_DENIED_CODE,
        errorMessage: `Нет доступа к RD при получении результата. ${err.message}`,
      })
      .where(and(eq(o.id, file.ocrId), sql`${o.phase} <> 'finished'`));
    log.warn(logFields, 'rd: отказ в доступе при получении результата');
    return;
  }

  // 429 и 503 с `Retry-After`: RD просит подождать, а не отказал — это НЕ неудача забора. Ждём
  // срок RD (с потолком), счётчик `result_fetch_attempts` не растёт: иначе пять таких ответов
  // за ~75 с закрыли бы готовый у RD результат как `result_fetch_failed`. Файл остаётся
  // `submitted`, причина видна в строке (`error_code`), выход — «Отменить» и предел ожидания 6 ч.
  if (err.httpStatus === 429 || (err.httpStatus === 503 && err.retryAfterSec !== null)) {
    await backoff(db, file.ocrId, {
      sec: clamp(err.retryAfterSec ?? TRANSIENT_BACKOFF_SEC, 5, RESULT_RETRY_AFTER_MAX_SEC),
      code: err.code,
      message: err.message,
      xRequestId: err.xRequestId,
      statusFields,
    });
    log.warn(logFields, 'rd: RD просит подождать при выдаче результата, повторим позже');
    return;
  }

  // Сеть, таймаут, 5xx, ETag не совпал (и прочий отказ, который опрос не объяснит): результат НЕ
  // сохраняем, считаем попытки подряд.
  await countFailedFetch(ctx, {
    file,
    err,
    statusFields,
    nextSec,
    logFields,
    finalCode: partial ? failure.code : 'result_fetch_failed',
    cancelAware: partial && failure.cancelAware,
    finalText: (n) =>
      `Не удалось забрать результат за ${n} попыток подряд. Последняя причина: ${err.message}`,
  });
}

/**
 * Неудачная попытка забрать результат: статус сохраняем, счётчик подряд идущих попыток растёт,
 * повтор на следующем опросе; по достижении потолка файл закрывается без результата.
 */
async function countFailedFetch(
  ctx: Ctx,
  p: {
    file: Claimed;
    err: RdError;
    statusFields: StatusFields;
    nextSec: number;
    logFields: RdLogFields;
    finalCode: string | null;
    cancelAware?: boolean;
    finalText: (attempts: number) => string;
  },
): Promise<void> {
  const { db, log } = ctx;
  const [row] = await db
    .update(o)
    .set({
      ...p.statusFields,
      resultFetchAttempts: sql`${o.resultFetchAttempts} + 1`,
      nextPollAt: secs(Math.min(p.nextSec, RESULT_RETRY_MAX_SEC)),
      errorCode: p.err.code,
      errorMessage: p.err.message,
    })
    .where(and(eq(o.id, p.file.ocrId), sql`${o.phase} <> 'finished'`))
    .returning({ attempts: o.resultFetchAttempts });
  if (row && row.attempts >= RD_RESULT_FETCH_MAX_ATTEMPTS) {
    await finishFile(ctx, p.file, {
      code: p.finalCode,
      message: p.finalText(row.attempts),
      ...(p.cancelAware ? { cancelAware: true } : {}),
      statusFields: p.statusFields,
    });
    log.warn(
      { ...p.logFields, attempts: row.attempts, error_code: p.finalCode },
      'rd: результат не забран, файл завершён',
    );
    return;
  }
  log.warn(
    { ...p.logFields, attempts: row?.attempts ?? null },
    'rd: результат не забран, повторим',
  );
}

async function onStatusError(
  ctx: Ctx,
  file: Claimed,
  err: RdError,
  fields: RdLogFields,
): Promise<void> {
  const { db, log } = ctx;
  const logFields: RdLogFields = { ...fields, error_code: err.code, x_request_id: err.xRequestId };
  // RD не знает такой заявки (именно этот код: прочие 404 — прокси, выкат — опрос переживёт).
  if (isRequestNotFound(err)) {
    await finishFile(ctx, file, { code: 'request_not_found', message: err.message });
    log.warn(logFields, 'rd: заявка не найдена, файл завершён');
    return;
  }
  // Отказ в доступе: пауза 60 с, файл остаётся (отмена закроет его локально).
  if (isRdAccessDenied(err)) {
    await backoff(db, file.ocrId, {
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
    await finishFile(ctx, file, { code: err.code, message: err.message });
    log.warn(logFields, 'rd: ответ RD не разобран, файл завершён');
    return;
  }
  await backoff(db, file.ocrId, {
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

/** Ошибка в строку файла, следующий опрос позже. Файл остаётся `submitted`. */
async function backoff(
  db: Db,
  ocrId: string,
  p: {
    sec: number;
    code: string;
    message: string;
    xRequestId?: string | null;
    /** Статус RD, который опрос уже получил (при ожидании результата): сохраняем вместе с паузой. */
    statusFields?: StatusFields;
  },
): Promise<void> {
  await db
    .update(o)
    .set({
      ...(p.statusFields ?? {}),
      nextPollAt: secs(p.sec),
      errorCode: p.code,
      errorMessage: p.message,
      ...(p.xRequestId ? { lastXRequestId: p.xRequestId } : {}),
    })
    .where(and(eq(o.id, ocrId), sql`${o.phase} <> 'finished'`));
}
