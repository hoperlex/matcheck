// Отправка прогона в RD OCR v1: заявка на КАЖДЫЙ файл (план, §3).
//
//   «Отправить»:  аренда прогона → проверка файлов (S3, sha256) → draft → submitted →
//                 файлы по порядку.
//   Файл:         аренда файла → байты (читаются ТОЛЬКО после аренды) →
//                 POST /requests (замороженное тело файла, строкой) → запись rd_request_id →
//                 PUT по upload.url → POST /complete → phase = submitted.
//   Досылка:      то, что не ушло сразу (429 client_backlog_full, сбой RD, обрыв), остаётся
//                 `pending` с `next_send_at`; досылает опрос окна (`runs-poll.ts`) тем же
//                 `sendDueFiles`.
//
// Инварианты:
//  * аренда прогона (`send_lease_until`) защищает только черновик до перехода в `submitted`:
//    «Новое превью» и вторая отправка не затрут то, что идёт; рестарт API — аренда истекла;
//  * аренда файла (`rd_ocr_requests.send_lease_until`) — то же на уровне заявки: два
//    отправителя (две вкладки, опрос и «Отправить») не пошлют один файл дважды;
//  * все записи файла условные (`WHERE phase = 'pending'`): закрытый файл не перезаписывается;
//  * HTTP-вызовы к RD — вне транзакций БД; все с `signal` общего бюджета;
//  * повтор после обрыва — тем же телом и ключом: RD вернёт тот же `request_id`
//    (`duplicate: true`) и свежую ссылку, пока заявка в `uploading`;
//  * в память — один файл за раз; байты вырезок остаются в `rd_extraction_files` (нужны
//    извлечению через OpenRouter: модель читает те же файлы, что ушли в RD).

import { createHash } from 'node:crypto';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import type { RdRunDetail } from '@matcheck/contracts';
import type { Db } from '../../db/client.js';
import {
  rdExtractionFiles,
  rdExtractionRequests as t,
  rdOcrRequests as o,
} from '../../db/schema.js';
import { getObject } from '../storage/s3.signer.js';
import { evaluateCanSend } from './checks.js';
import { createRdClient, type RdClient } from './client.js';
import { getRdConfig, type RdConfigured } from './config.js';
import { classifyRdError, RD_LOCAL_CODES, RdError } from './errors.js';
import { runInRdSlot } from './limiter.js';
import type { RdStatus, RdUploadTarget } from './parse.js';
import { buildRunDetail, loadRun, RUN_COLS, type RdStoredFile, type RunRow } from './runs-dto.js';
import {
  RD_ACCESS_DENIED_PAUSE_SEC,
  RD_DRAFT_MAX_AGE_HOURS,
  RD_SEND_RETRY_PAUSE_SEC,
  RdRunError,
  rdRunTuning,
} from './runs-errors.js';
import {
  cancelQuietly,
  closeRunIfDone,
  describeUnexpected,
  RD_ACCESS_DENIED_CODE,
  storableStatus,
  type RdLog,
  type RdLogFields,
} from './runs-util.js';

const sha256Hex = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex');
const clamp = (n: number, lo: number, hi: number) => Math.min(Math.max(n, lo), hi);
const secs = (n: number) => sql`now() + ${n}::double precision * interval '1 second'`;

/** Коды S3, которыми отвечает хранилище на просроченную ссылку загрузки. */
const EXPIRED_LINK_CODES = new Set([
  'ExpiredToken',
  'ExpiredRequest',
  'RequestExpired',
  'AccessDenied',
]);

function isExpiredLink(err: RdError): boolean {
  return (
    err.op === 'upload' &&
    (err.httpStatus === 403 || err.httpStatus === 400) &&
    EXPIRED_LINK_CODES.has(err.code)
  );
}

/** Прогон или файл исчез / перешёл в другую фазу посреди отправки (документ удалили, отмена). */
class LostFile extends Error {
  constructor(readonly rdRequestId: string | null) {
    super('Заявка файла изменилась во время отправки');
  }
}

export function storedFilesOf(row: Pick<RunRow, 'files'>): RdStoredFile[] {
  return (Array.isArray(row.files) ? (row.files as unknown as RdStoredFile[]) : [])
    .slice()
    .sort((a, b) => a.file_index - b.file_index);
}

/** Отказ ДО захвата аренды: фаза, аренда, возраст, проверки черновика. */
function sendRefusal(row: RunRow): RdRunError | null {
  if (row.phase === 'submitted') {
    return new RdRunError('already_sent', 409, 'Прогон уже отправлен в RD');
  }
  if (row.phase === 'finished') {
    return new RdRunError('run_finished', 409, 'Прогон завершён — соберите новое превью');
  }
  if (row.leaseLive) {
    return new RdRunError('send_in_progress', 409, 'Уже отправляется — дождитесь результата');
  }
  if (row.draftExpired) {
    return new RdRunError(
      'draft_expired',
      409,
      `Черновику больше ${RD_DRAFT_MAX_AGE_HOURS} часов — пересоберите превью`,
    );
  }
  const verdict = evaluateCanSend(row.checks ?? []);
  if (!verdict.canSend) {
    return new RdRunError('send_blocked', 409, verdict.reason ?? 'Отправка недоступна');
  }
  if (storedFilesOf(row).length === 0) {
    return new RdRunError('send_blocked', 409, 'В заявке нет файлов');
  }
  return null;
}

export async function sendRun(db: Db, runId: string, log: RdLog): Promise<RdRunDetail> {
  const config = getRdConfig();
  if (!config.configured) throw new RdRunError('rd_not_configured', 409, config.error);
  // Бюджет считается от входа в обработчик — вместе с ожиданием в очереди ограничителя.
  const budget = AbortSignal.timeout(rdRunTuning.sendBudgetMs);

  // Быстрый отказ без очереди: двойной щелчок и устаревшее окно не занимают слот.
  const pre = await loadRun(db, runId);
  if (!pre) throw new RdRunError('run_not_found', 404, 'Прогон не найден');
  const early = sendRefusal(pre);
  if (early) throw early;

  return runInRdSlot(
    budget,
    () => doSend(db, { config, runId, log, budget }),
    () => new RdRunError('send_timeout', 409, 'Отправка не дождалась очереди — повторите'),
  );
}

async function doSend(
  db: Db,
  p: { config: RdConfigured; runId: string; log: RdLog; budget: AbortSignal },
): Promise<RdRunDetail> {
  const { config, runId, log, budget } = p;
  if (budget.aborted) {
    throw new RdRunError('send_timeout', 409, 'Отправка не дождалась очереди — повторите');
  }

  // Аренда прогона: захват условным UPDATE; `RETURNING` отдаёт сразу строку прогона. Не
  // захватилось — кто-то отправляет, либо прогон ушёл. Проверки черновика (состав, возраст)
  // уже сделаны в `sendRun` и в `WHERE`: черновик неизменяем, второй раз их не повторяем.
  const [row] = await db
    .update(t)
    .set({
      sendLeaseUntil: sql`now() + ${rdRunTuning.leaseMs}::double precision * interval '1 millisecond'`,
      errorCode: null,
      errorMessage: null,
    })
    .where(
      and(
        eq(t.id, runId),
        eq(t.phase, 'draft'),
        sql`(${t.sendLeaseUntil} IS NULL OR ${t.sendLeaseUntil} < now())`,
        sql`${t.createdAt} >= now() - ${RD_DRAFT_MAX_AGE_HOURS}::int * interval '1 hour'`,
      ),
    )
    .returning(RUN_COLS);
  if (!row) {
    const now = await loadRun(db, runId);
    if (!now) throw new RdRunError('run_not_found', 404, 'Прогон не найден');
    throw (
      sendRefusal(now) ??
      new RdRunError('send_in_progress', 409, 'Уже отправляется — дождитесь результата')
    );
  }

  const fields: RdLogFields = {
    run_id: runId,
    document_id: row.sourceDocumentId,
    external_request_id: row.externalRequestId,
  };

  // До перехода в `submitted`: любой сбой оставляет черновик (аренда снята, причина записана,
  // в RD ничего не заведено) — «Отправить» снова доступна.
  try {
    await verifyBeforeSubmit(db, runId, storedFilesOf(row), budget);
    const moved = await db
      .update(t)
      .set({
        phase: 'submitted',
        submittedAt: sql`now()`,
        sendLeaseUntil: null,
        errorCode: null,
        errorMessage: null,
      })
      .where(and(eq(t.id, runId), eq(t.phase, 'draft')))
      .returning({ id: t.id });
    if (moved.length === 0) {
      const now = await loadRun(db, runId);
      if (!now) throw new RdRunError('run_not_found', 404, 'Прогон удалён во время отправки');
      throw new RdRunError(
        'run_finished',
        409,
        'Прогон изменился во время отправки — обновите окно',
      );
    }
  } catch (err) {
    await failBeforeSubmit(db, { err, runId, log, fields });
    throw err;
  }
  log.info({ ...fields, file_count: storedFilesOf(row).length }, 'rd: прогон отправляется');

  // Файлы по порядку. Сбои файлов обрабатываются на уровне файла (пауза, закрытие с кодом);
  // наверх выходит только неожиданное.
  const submitted = await loadRun(db, runId);
  if (!submitted) throw new RdRunError('run_not_found', 404, 'Прогон не найден');
  await sendDueFiles(db, { config, run: submitted, log, signal: budget });

  const fresh = await loadRun(db, runId);
  if (!fresh) throw new RdRunError('run_not_found', 404, 'Прогон не найден');
  return buildRunDetail(db, fresh, config);
}

/** Черновик остаётся: аренда снята, причина записана (повтор — тем же телом и ключом). */
async function failBeforeSubmit(
  db: Db,
  p: { err: unknown; runId: string; log: RdLog; fields: RdLogFields },
): Promise<void> {
  const { err, runId, log, fields } = p;
  if (err instanceof RdRunError && (err.code === 'run_not_found' || err.code === 'run_finished')) {
    return; // прогон ушёл из-под нас: снимать нечего
  }
  if (err instanceof RdRunError) {
    await releaseDraft(db, runId, { code: err.code, message: err.message });
    log.warn({ ...fields, error_code: err.code }, 'rd: отправка отклонена');
    return;
  }
  // Неожиданный сбой (БД и т. п.): аренду снимаем, подробности — в журнал ошибки сервера.
  await releaseDraft(db, runId, {
    code: 'send_internal_error',
    message: 'Внутренняя ошибка отправки — повторите; если повторяется, сообщите разработчику',
  }).catch(() => undefined);
}

async function releaseDraft(
  db: Db,
  runId: string,
  e: { code: string; message: string },
): Promise<void> {
  await db
    .update(t)
    .set({ sendLeaseUntil: null, errorCode: e.code, errorMessage: e.message })
    .where(and(eq(t.id, runId), eq(t.phase, 'draft')));
}

// ─── Байты ──────────────────────────────────────────────────────────────────

/**
 * Файл заявки целиком: «как есть» — из S3 (с проверкой sha256 и размера черновика),
 * вырезка — из `rd_extraction_files`. Вызывается по одному файлу.
 */
async function readFileBytes(
  db: Db,
  runId: string,
  file: RdStoredFile,
  signal: AbortSignal,
): Promise<Buffer> {
  let buf: Buffer;
  if (file.derived) {
    const [r] = await db
      .select({ bytes: rdExtractionFiles.bytes })
      .from(rdExtractionFiles)
      .where(
        and(
          eq(rdExtractionFiles.requestId, runId),
          eq(rdExtractionFiles.fileIndex, file.file_index),
        ),
      )
      .limit(1);
    if (!r) {
      throw new RdRunError(
        'draft_bytes_missing',
        409,
        `Байты вырезки «${file.name}» не найдены — пересоберите превью`,
      );
    }
    buf = r.bytes;
  } else {
    if (!file.s3_key) {
      throw new RdRunError(
        'draft_bytes_missing',
        409,
        `У файла «${file.name}» нет адреса в хранилище — пересоберите превью`,
      );
    }
    try {
      buf = await getObject(file.s3_key, { signal });
    } catch (err) {
      if (signal.aborted) {
        throw new RdRunError(
          'send_timeout',
          409,
          'Отправка не уложилась в отведённое время — повторите',
        );
      }
      // Текст ошибки S3 несёт ключ объекта — в ответ и в строку прогона не кладём.
      if (err instanceof Error && /\bHTTP 404\b/.test(err.message)) {
        throw new RdRunError(
          'file_changed',
          409,
          `Файл «${file.name}» не найден в хранилище — пересоберите превью`,
        );
      }
      throw new RdRunError(
        'storage_failed',
        409,
        `Не удалось прочитать файл «${file.name}» из хранилища — повторите отправку`,
      );
    }
  }
  if (buf.length !== file.size || sha256Hex(buf) !== file.sha256) {
    throw new RdRunError(
      'file_changed',
      409,
      `Файл «${file.name}» изменился после сборки превью — пересоберите превью`,
    );
  }
  return buf;
}

/**
 * До перехода в `submitted`: «как есть» читаем и сверяем по очереди (байты тут же
 * отпускаем), вырезки сверяем в самой БД (`sha256()`), не вытаскивая байты. Устаревшее
 * превью отвергается целиком, пока в RD ничего не заведено.
 */
async function verifyBeforeSubmit(
  db: Db,
  runId: string,
  files: RdStoredFile[],
  signal: AbortSignal,
): Promise<void> {
  const cuts = files.filter((f) => f.derived);
  if (cuts.length > 0) {
    const rows = (await db.execute(
      sql`select file_index, length(bytes) as len, encode(sha256(bytes), 'hex') as sha
          from rd_extraction_files where request_id = ${runId}::uuid`,
    )) as unknown as Array<{ file_index: number; len: number; sha: string }>;
    for (const f of cuts) {
      const r = rows.find((x) => Number(x.file_index) === f.file_index);
      if (!r) {
        throw new RdRunError(
          'draft_bytes_missing',
          409,
          `Байты вырезки «${f.name}» не найдены — пересоберите превью`,
        );
      }
      if (Number(r.len) !== f.size || r.sha !== f.sha256) {
        throw new RdRunError(
          'file_changed',
          409,
          `Вырезка «${f.name}» повреждена — пересоберите превью`,
        );
      }
    }
  }
  for (const f of files) {
    if (f.derived) continue;
    await readFileBytes(db, runId, f, signal);
  }
}

// ─── Файлы ──────────────────────────────────────────────────────────────────

export type SendDueParams = {
  config: RdConfigured;
  /** Прогон в фазе `submitted` (файлы состава берутся из его `files`). */
  run: RunRow;
  log: RdLog;
  /** Общий срок: прерывает идущие вызовы RD. */
  signal: AbortSignal;
  /** После этого момента (мс) новые файлы не начинаются; идущий доделывается. */
  softDeadline?: number;
};

type Outcome = 'submitted' | 'closed' | 'wait' | 'skipped' | 'stopped';

/**
 * Отправить файлы прогона, которым подошёл срок (`pending`, нет паузы `next_send_at`, нет
 * живой аренды), по порядку `file_index`. Первая пауза (429 `client_backlog_full`, сбой RD,
 * отказ по доступу) останавливает отправку: этот файл и следующие ждут. Заканчивает проверкой
 * «все файлы завершены» — закрывает прогон. Бросает только неожиданное (БД, код).
 */
export async function sendDueFiles(db: Db, p: SendDueParams): Promise<void> {
  const { run } = p;
  const files = new Map(storedFilesOf(run).map((f) => [f.file_index, f]));
  const due = await db
    .select({ id: o.id, fileIndex: o.fileIndex })
    .from(o)
    .where(
      and(
        eq(o.runId, run.id),
        eq(o.phase, 'pending'),
        isNull(o.cancelRequestedAt),
        sql`(${o.nextSendAt} IS NULL OR ${o.nextSendAt} <= now())`,
        sql`(${o.sendLeaseUntil} IS NULL OR ${o.sendLeaseUntil} <= now())`,
      ),
    )
    .orderBy(asc(o.fileIndex));

  for (const f of due) {
    if (p.signal.aborted) break;
    if (p.softDeadline !== undefined && Date.now() > p.softDeadline) break;
    const file = files.get(f.fileIndex);
    if (!file) continue; // заявка вне состава (чужая строка): не наш файл
    const outcome = await sendFile(db, p, f.id, file);
    if (outcome === 'wait' || outcome === 'stopped') break;
  }
  await closeRunIfDone(db, run.id);
}

/** Есть ли у прогона файлы, которые пора слать (дешёвая проверка до захвата слота ограничителя). */
export async function hasDueFiles(db: Db, runId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: o.id })
    .from(o)
    .where(
      and(
        eq(o.runId, runId),
        eq(o.phase, 'pending'),
        isNull(o.cancelRequestedAt),
        sql`(${o.nextSendAt} IS NULL OR ${o.nextSendAt} <= now())`,
        sql`(${o.sendLeaseUntil} IS NULL OR ${o.sendLeaseUntil} <= now())`,
      ),
    )
    .limit(1);
  return Boolean(row);
}

type Claimed = { requestBody: string; rdRequestId: string | null };

async function sendFile(
  db: Db,
  p: SendDueParams,
  ocrId: string,
  file: RdStoredFile,
): Promise<Outcome> {
  const { config, run, log, signal } = p;
  const fileIndex = file.file_index;
  const fields: RdLogFields = {
    run_id: run.id,
    document_id: run.sourceDocumentId,
    external_request_id: run.externalRequestId,
    file_index: fileIndex,
  };

  // Аренда файла. Не захватилась — файл уже отправляет кто-то другой, он закрыт или ждёт.
  const [claimed] = (await db
    .update(o)
    .set({
      sendLeaseUntil: sql`now() + ${rdRunTuning.leaseMs}::double precision * interval '1 millisecond'`,
    })
    .where(
      and(
        eq(o.id, ocrId),
        eq(o.phase, 'pending'),
        isNull(o.cancelRequestedAt),
        sql`(${o.nextSendAt} IS NULL OR ${o.nextSendAt} <= now())`,
        sql`(${o.sendLeaseUntil} IS NULL OR ${o.sendLeaseUntil} <= now())`,
        sql`EXISTS (SELECT 1 FROM rd_extraction_requests r WHERE r.id = ${o.runId} AND r.phase = 'submitted')`,
      ),
    )
    .returning({ requestBody: o.requestBody, rdRequestId: o.rdRequestId })) as Claimed[];
  if (!claimed) return 'skipped';

  const client = createRdClient(config);
  const call = { signal, fileIndex };
  let rdRequestId = claimed.rdRequestId;
  let xRequestId: string | null = null;

  try {
    const bytes = await readFileBytes(db, run.id, file, signal);

    // Заявка: замороженное тело файла строкой, без пересборки.
    const first = await client.createRequest(claimed.requestBody, call);
    let created = first.request;
    rdRequestId = created.requestId;
    xRequestId = first.xRequestId;
    await recordRdRequestId(db, ocrId, rdRequestId);

    // Повторный `POST` вернул `expired` (прошлая отправка оборвалась, заявка у RD дожила до
    // срока загрузки): ключ сгорел, файл закрыт, нужен новый прогон.
    if (created.state === 'expired') {
      return await closeFile(db, p, ocrId, {
        code: 'upload_expired',
        message: 'RD закрыл заявку: файл не подтвердили вовремя. Нужен новый прогон.',
        rdState: 'expired',
        rdRequestId,
        xRequestId,
        fields,
        cancelInRd: false,
      });
    }

    let status: RdStatus | null = null;
    let state = created.state;

    if (created.state === 'uploading') {
      // Загрузка и подтверждение; один повтор за свежей ссылкой (протухла ссылка,
      // `upload_missing`, пустой объект или не тот размер).
      let target: RdUploadTarget = created.upload!;
      let refreshed = false;
      const refresh = async () => {
        refreshed = true;
        const again = await client.createRequest(claimed.requestBody, call);
        xRequestId = again.xRequestId;
        created = again.request;
        if (created.requestId !== rdRequestId) {
          throw new RdError({
            op: 'create',
            code: RD_LOCAL_CODES.badResponse,
            message: 'повторное создание заявки вернуло другой идентификатор',
            fileIndex,
          });
        }
        if (created.upload) target = created.upload;
      };

      for (;;) {
        try {
          await client.uploadFile(target, bytes, call);
        } catch (err) {
          if (err instanceof RdError && isExpiredLink(err) && !refreshed) {
            await refresh();
            if (created.state !== 'uploading') {
              state = created.state;
              break; // заявка уже ушла дальше — загружать нечего
            }
            continue;
          }
          throw err;
        }
        try {
          const done = await client.completeRequest(rdRequestId, call);
          status = done.status;
          xRequestId = done.xRequestId ?? xRequestId;
          state = status?.state ?? 'uploaded';
          break;
        } catch (err) {
          if (err instanceof RdError && err.op === 'complete' && !refreshed) {
            const kind = classifyRdError(err).kind;
            if (kind === 'upload_pending' || kind === 'reupload') {
              await refresh();
              if (created.state !== 'uploading') {
                state = created.state;
                break;
              }
              continue;
            }
          }
          throw err;
        }
      }
      if (state === 'expired' && status === null) {
        return await closeFile(db, p, ocrId, {
          code: 'upload_expired',
          message: 'RD закрыл заявку: файл не подтвердили вовремя. Нужен новый прогон.',
          rdState: 'expired',
          rdRequestId,
          xRequestId,
          fields,
          cancelInRd: false,
        });
      }
    }

    await submitFile(db, ocrId, { rdRequestId, state, status, xRequestId });
    log.info(
      { ...fields, request_id: rdRequestId, rd_state: state, x_request_id: xRequestId },
      'rd: файл отправлен',
    );
    return 'submitted';
  } catch (err) {
    try {
      return await onFileFailure(db, p, ocrId, { err, fields, rdRequestId, xRequestId, client });
    } catch (inner) {
      // Файл закрыли/отменили, пока мы записывали сбой: отправка ему не нужна.
      if (!(inner instanceof LostFile)) throw inner;
      await settleLostFile(db, p, ocrId, inner, fields);
      return 'closed';
    }
  }
}

/** `rd_request_id` — сразу после успешного `POST`: фаза не меняется, файл остаётся `pending`. */
async function recordRdRequestId(db: Db, ocrId: string, rdRequestId: string): Promise<void> {
  const rows = await db
    .update(o)
    .set({ rdRequestId })
    .where(and(eq(o.id, ocrId), eq(o.phase, 'pending')))
    .returning({ id: o.id });
  if (rows.length === 0) throw new LostFile(rdRequestId);
}

/** Успех: `submitted`, `rd_request_id`, аренда снята, ошибки обнулены, опрос — сразу. */
async function submitFile(
  db: Db,
  ocrId: string,
  p: {
    rdRequestId: string;
    state: string | null;
    status: RdStatus | null;
    xRequestId: string | null;
  },
): Promise<void> {
  const rows = await db
    .update(o)
    .set({
      phase: 'submitted',
      rdRequestId: p.rdRequestId,
      submittedAt: sql`now()`,
      sendLeaseUntil: null,
      nextSendAt: null,
      nextPollAt: sql`now()`,
      rdState: p.state,
      lastStatus: p.status ? storableStatus(p.status.raw) : null,
      lastXRequestId: p.xRequestId,
      // Ошибка прошлой попытки (пауза, сбой) к ходу заявки не относится — окно показало бы её как текущую.
      errorCode: null,
      errorMessage: null,
    })
    .where(and(eq(o.id, ocrId), eq(o.phase, 'pending')))
    .returning({ id: o.id });
  if (rows.length === 0) throw new LostFile(p.rdRequestId);
}

/**
 * Файл закрывается с ошибкой (`phase = finished`): ключ заявки сгорел либо повтор тем же
 * запросом бессмыслен. Условно (`phase = 'pending'`). Заявку в RD, если она заведена,
 * отменяем «на всякий случай» (иначе в `uploading` до 20 минут держит квоту проекта).
 */
async function closeFile(
  db: Db,
  p: SendDueParams,
  ocrId: string,
  c: {
    code: string;
    message: string;
    rdState?: string | null;
    rdRequestId: string | null;
    xRequestId: string | null;
    fields: RdLogFields;
    cancelInRd: boolean;
  },
): Promise<Outcome> {
  const rows = await db
    .update(o)
    .set({
      phase: 'finished',
      finishedAt: sql`now()`,
      sendLeaseUntil: null,
      nextSendAt: null,
      nextPollAt: null,
      errorCode: c.code,
      errorMessage: c.message,
      ...(c.rdRequestId ? { rdRequestId: c.rdRequestId } : {}),
      ...(c.rdState ? { rdState: c.rdState } : {}),
      ...(c.xRequestId ? { lastXRequestId: c.xRequestId } : {}),
    })
    .where(and(eq(o.id, ocrId), eq(o.phase, 'pending')))
    .returning({ id: o.id });
  if (rows.length === 0) throw new LostFile(c.rdRequestId);
  p.log.warn(
    { ...c.fields, request_id: c.rdRequestId, error_code: c.code, x_request_id: c.xRequestId },
    'rd: файл закрыт с ошибкой при отправке',
  );
  if (c.cancelInRd && c.rdRequestId) {
    await cancelQuietly(createRdClient(p.config), c.rdRequestId, p.log, c.fields);
  }
  return 'closed';
}

/**
 * Файл ждёт: остаётся `pending`, аренда снята, `next_send_at` = через `sec` с; все следующие
 * ещё не отправленные файлы прогона ждут не меньше (RD занят или недоступен — не молотим его
 * остальными файлами).
 */
async function waitFile(
  db: Db,
  p: SendDueParams,
  ocrId: string,
  fileIndex: number,
  w: {
    sec: number;
    code: string;
    message: string;
    rdRequestId: string | null;
    xRequestId: string | null;
    fields: RdLogFields;
  },
): Promise<Outcome> {
  const rows = await db
    .update(o)
    .set({
      sendLeaseUntil: null,
      nextSendAt: secs(w.sec),
      errorCode: w.code,
      errorMessage: w.message,
      ...(w.rdRequestId ? { rdRequestId: w.rdRequestId } : {}),
      ...(w.xRequestId ? { lastXRequestId: w.xRequestId } : {}),
    })
    .where(and(eq(o.id, ocrId), eq(o.phase, 'pending')))
    .returning({ id: o.id });
  if (rows.length === 0) throw new LostFile(w.rdRequestId);
  await db
    .update(o)
    .set({ nextSendAt: sql`greatest(coalesce(${o.nextSendAt}, now()), ${secs(w.sec)})` })
    .where(
      and(
        eq(o.runId, p.run.id),
        eq(o.phase, 'pending'),
        sql`${o.fileIndex} > ${fileIndex}`,
        isNull(o.cancelRequestedAt),
        sql`(${o.sendLeaseUntil} IS NULL OR ${o.sendLeaseUntil} <= now())`,
      ),
    );
  p.log.warn(
    {
      ...w.fields,
      request_id: w.rdRequestId,
      error_code: w.code,
      x_request_id: w.xRequestId,
      retry_after_sec: w.sec,
    },
    'rd: отправка файла отложена',
  );
  return 'wait';
}

/** Сбой отправки файла → пауза, закрытие или остановка (ветвление по `classifyRdError`). */
async function onFileFailure(
  db: Db,
  p: SendDueParams,
  ocrId: string,
  f: {
    err: unknown;
    fields: RdLogFields;
    rdRequestId: string | null;
    xRequestId: string | null;
    client: RdClient;
  },
): Promise<Outcome> {
  const { err, fields } = f;
  const fileIndex = fields.file_index ?? 0;
  const base = { rdRequestId: f.rdRequestId, xRequestId: f.xRequestId, fields };

  // Заявку файла закрыли/отменили, пока мы отправляли: отправка не нужна.
  if (err instanceof LostFile) {
    await settleLostFile(db, p, ocrId, err, fields);
    return 'closed';
  }

  // Наши отказы чтения байтов.
  if (err instanceof RdRunError) {
    if (err.code === 'send_timeout') {
      return stopFile(db, p, ocrId, base, fields);
    }
    if (err.code === 'storage_failed') {
      return waitFile(db, p, ocrId, fileIndex, {
        ...base,
        sec: RD_SEND_RETRY_PAUSE_SEC,
        code: err.code,
        message: err.message,
      });
    }
    // file_changed, draft_bytes_missing: пересобрать превью — новый прогон.
    return closeFile(db, p, ocrId, {
      ...base,
      code: err.code,
      message: err.message,
      cancelInRd: false,
    });
  }

  if (!(err instanceof RdError)) {
    // Неожиданный сбой (БД и т. п.): аренду снимаем, пауза, подробности — в журнал ошибки сервера.
    await db
      .update(o)
      .set({
        sendLeaseUntil: null,
        nextSendAt: secs(60),
        errorCode: 'send_internal_error',
        errorMessage:
          'Внутренняя ошибка отправки — повторим позже; если повторяется, сообщите разработчику',
      })
      .where(and(eq(o.id, ocrId), eq(o.phase, 'pending')))
      .catch(() => undefined);
    p.log.error(
      { ...fields, error_code: 'send_internal_error', ...describeUnexpected(err) },
      'rd: сбой отправки файла',
    );
    throw err;
  }

  const cls = classifyRdError(err);
  const withErr = { ...base, xRequestId: err.xRequestId ?? base.xRequestId };
  const retry = err.retryAfterSec;

  // Любой отказ ЗАГРУЗКИ (S3 по ссылке): ссылка живёт недолго и выдаётся заново повторным `POST`,
  // поэтому это не отказ в доступе к RD и не отказ заявки — файл ждёт и пробует со свежей ссылкой.
  if (err.op === 'upload' && cls.kind !== 'local') {
    return waitFile(db, p, ocrId, fileIndex, {
      ...withErr,
      sec: clamp(retry ?? RD_SEND_RETRY_PAUSE_SEC, 5, 300),
      code: err.code,
      message: err.message,
    });
  }

  switch (cls.kind) {
    case 'backlog':
      // 429 client_backlog_full / rate_limited: ждать Retry-After, попытку не тратить. Заявка в RD
      // уже заведена (`rd_request_id` есть — 429 пришёл на `complete`) — не дольше 300 с: заявка в
      // `uploading` живёт у RD ограниченное время, и пауза в час гарантировала бы `expired`.
      return waitFile(db, p, ocrId, fileIndex, {
        ...withErr,
        sec: clamp(retry ?? RD_SEND_RETRY_PAUSE_SEC, 1, f.rdRequestId ? 300 : 3600),
        code: err.code,
        message: err.message,
      });
    case 'unavailable':
    case 'upload_pending':
      return waitFile(db, p, ocrId, fileIndex, {
        ...withErr,
        sec: clamp(retry ?? RD_SEND_RETRY_PAUSE_SEC, 5, 300),
        code: err.code,
        message: err.message,
      });
    case 'disabled':
      // Контур выключен в RD: отложить тем же телом.
      return waitFile(db, p, ocrId, fileIndex, {
        ...withErr,
        sec: clamp(retry ?? 60, 5, 300),
        code: err.code,
        message: err.message,
      });
    case 'access':
      // Настройка на стороне RD: пауза, «Отмена» закроет файл локально.
      return waitFile(db, p, ocrId, fileIndex, {
        ...withErr,
        sec: RD_ACCESS_DENIED_PAUSE_SEC,
        code: RD_ACCESS_DENIED_CODE,
        message: `Ошибка доступа к RD — настройка на стороне RD. ${err.message}`,
      });
    case 'invalid_state':
      // `complete` по уже отменённой/просроченной заявке: пусть опрос заберёт её терминальное состояние.
      if (f.rdRequestId) {
        await submitFile(db, ocrId, {
          rdRequestId: f.rdRequestId,
          state: null,
          status: null,
          xRequestId: withErr.xRequestId,
        });
        return 'submitted';
      }
      return closeFile(db, p, ocrId, {
        ...withErr,
        code: err.code,
        message: err.message,
        cancelInRd: false,
      });
    case 'local':
      if (err.code === RD_LOCAL_CODES.aborted) return stopFile(db, p, ocrId, base, fields);
      if (err.code === RD_LOCAL_CODES.badResponse) {
        // Ответ RD не разобрать (прокси, сбой): повторим позже.
        return waitFile(db, p, ocrId, fileIndex, {
          ...withErr,
          sec: 60,
          code: err.code,
          message: err.message,
        });
      }
      return closeFile(db, p, ocrId, {
        ...withErr,
        code: err.code,
        message: err.message,
        cancelInRd: true,
      });
    case 'unknown':
      if (cls.retrySame) {
        return waitFile(db, p, ocrId, fileIndex, {
          ...withErr,
          sec: clamp(retry ?? RD_SEND_RETRY_PAUSE_SEC, 5, 300),
          code: err.code,
          message: err.message,
        });
      }
      return closeFile(db, p, ocrId, {
        ...withErr,
        code: err.code,
        message: err.message,
        cancelInRd: true,
      });
    default:
      // rejected, reupload, not_found, result_*: тело или файл отвергнуты — повтор даст то же.
      return closeFile(db, p, ocrId, {
        ...withErr,
        code: err.code,
        message:
          cls.kind === 'rejected'
            ? `RD не принял заявку файла — нужен новый прогон. ${err.message}`
            : err.message,
        cancelInRd: cls.kind !== 'not_found',
      });
  }
}

/** Бюджет отправки вышел посреди файла: аренда снята, файл — на следующий опрос (заявка у RD сохраняется). */
async function stopFile(
  db: Db,
  p: SendDueParams,
  ocrId: string,
  b: { rdRequestId: string | null; xRequestId: string | null },
  fields: RdLogFields,
): Promise<Outcome> {
  await db
    .update(o)
    .set({
      sendLeaseUntil: null,
      nextSendAt: sql`now()`,
      errorCode: 'send_timeout',
      errorMessage:
        'Отправка не уложилась в отведённое время. Заявка у RD сохраняется — досылка продолжится.',
      ...(b.rdRequestId ? { rdRequestId: b.rdRequestId } : {}),
      ...(b.xRequestId ? { lastXRequestId: b.xRequestId } : {}),
    })
    .where(and(eq(o.id, ocrId), eq(o.phase, 'pending')));
  p.log.warn({ ...fields, error_code: 'send_timeout' }, 'rd: бюджет отправки исчерпан');
  return 'stopped';
}

/**
 * Итоговая запись не нашла файл в `pending` (0 строк): перечитываем. Строки нет (документ
 * удалили) или файл ушёл с другим `rd_request_id` — заявка RD нам не нужна, закрываем её.
 * Строка уже `submitted`/`finished` с ТЕМ ЖЕ `rd_request_id` (выиграл другой отправитель после
 * истёкшей аренды) — отмену НЕ шлём.
 */
async function settleLostFile(
  db: Db,
  p: SendDueParams,
  ocrId: string,
  lost: LostFile,
  fields: RdLogFields,
): Promise<void> {
  const [now] = await db
    .select({ rdRequestId: o.rdRequestId })
    .from(o)
    .where(eq(o.id, ocrId))
    .limit(1);
  if (now && lost.rdRequestId && now.rdRequestId === lost.rdRequestId) return;
  if (lost.rdRequestId) {
    await cancelQuietly(createRdClient(p.config), lost.rdRequestId, p.log, fields);
  }
}
