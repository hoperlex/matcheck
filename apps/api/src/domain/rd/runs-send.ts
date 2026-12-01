// Отправка черновика в RD (план, п. 1.5).
//
//   аренда → проверка файлов → POST /requests (замороженное тело, строкой) →
//   запись rd_request_id → PUT по uploads[] (по file_index) → POST /complete →
//   одна транзакция «submitted».
//
// Инварианты:
//  * аренда (`send_lease_until`) вместо хранимого состояния «отправляется»:
//    рестарт API посреди отправки — аренда истекла, кнопка снова работает;
//  * байты читаются ТОЛЬКО после захвата аренды; «как есть» перечитываются из S3
//    и сверяются с sha256 черновика (не совпало — 409 «файл изменился»), вырезки
//    лежат в `rd_extraction_files`;
//  * HTTP-вызовы к RD — вне транзакций БД; все с `signal` общего бюджета
//    (5 минут ВМЕСТЕ с очередью ограничителя: меньше аренды и таймаута веба);
//  * любой сбой до успешного `complete` — строка остаётся `draft`, аренда снята,
//    причина в `error_code`/`error_message` (повтор — тем же телом и ключом: RD
//    вернёт `duplicate: true` и свежие ссылки); исключение — `422` на `complete`
//    и терминальное состояние при повторном `POST`: ключ сгорел, прогон
//    завершается с ошибкой;
//  * в память — один файл за раз.

import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import type { RdRunDetail } from '@matcheck/contracts';
import type { Db } from '../../db/client.js';
import { rdExtractionFiles, rdExtractionRequests as t } from '../../db/schema.js';
import { getObject } from '../storage/s3.signer.js';
import { evaluateCanSend } from './checks.js';
import { createRdClient } from './client.js';
import { getRdConfig, type RdConfigured } from './config.js';
import { RdError } from './errors.js';
import { runInRdSlot } from './limiter.js';
import type { RdStatus, RdUploadTarget } from './parse.js';
import {
  loadRun,
  RUN_COLS,
  storedFileName,
  toRunDetail,
  type RdStoredFile,
  type RunRow,
} from './runs-dto.js';
import { RD_DRAFT_MAX_AGE_HOURS, RdRunError, rdRunTuning } from './runs-errors.js';
import {
  cancelQuietly,
  isRdAccessDenied,
  storableStatus,
  RD_ACCESS_DENIED_CODE,
  type RdLog,
  type RdLogFields,
} from './runs-util.js';

const sha256Hex = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex');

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

/** Прогон исчез или перешёл в другую фазу посреди отправки (документ удалили, другой отправитель успел). */
class LostRun extends Error {
  constructor(readonly rdRequestId: string | null) {
    super('Прогон изменился во время отправки');
  }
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
  if (row.requestBody === '' || (row.files as unknown[]).length === 0) {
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

  // Аренда: захват условным UPDATE; `RETURNING` отдаёт сразу строку прогона. Не захватилось —
  // кто-то отправляет, либо прогон ушёл. Проверки черновика (состав, возраст) уже сделаны в
  // `sendRun` и в `WHERE`: черновик неизменяем, второй раз их не повторяем.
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
  let rdRequestId = row.rdRequestId;
  let xRequestId: string | null = null;

  // Всё после захвата аренды — внутри `try`: любой сбой снимает аренду (иначе она держалась бы 6 минут).
  try {
    const client = createRdClient(config);
    const files = (row.files as unknown as RdStoredFile[])
      .slice()
      .sort((a, b) => a.file_index - b.file_index);

    // 1. Файлы на месте и не изменились — ДО заведения заявки в RD.
    await verifyBeforeCreate(db, runId, files, budget);

    // 2. Заявка: замороженное тело строкой, без пересборки.
    const first = await client.createRequest(row.requestBody, { signal: budget });
    let created = first.request;
    rdRequestId = created.requestId;
    xRequestId = first.xRequestId;
    await recordRdRequestId(db, runId, rdRequestId);

    // Состояние после `uploading` — прошлый `complete` прошёл, ответ потерялся: прогон уходит в
    // `submitted`, дальше его ведёт опрос (`error.code` RD, возможный результат — даже у
    // `failed`/`canceled`). Локально закрываем только `expired`: файлы не подтвердили вовремя,
    // заявку не вернуть.
    if (created.state === 'expired') {
      return await finishExpiredAtCreate(db, {
        row,
        config,
        log,
        fields,
        rdRequestId,
        xRequestId,
      });
    }
    let status: RdStatus | null = null;
    let state = created.state;

    if (created.state === 'uploading') {
      // 3. Загрузка по `uploads[]` (по file_index) и подтверждение; один повтор за свежими ссылками.
      let targets = indexTargets(created.uploads);
      let refreshed = false;
      const refresh = async () => {
        refreshed = true;
        const again = await client.createRequest(row.requestBody, { signal: budget });
        xRequestId = again.xRequestId;
        created = again.request;
        if (created.requestId !== rdRequestId) {
          throw new RdError({
            op: 'create',
            code: 'bad_response',
            message: 'повторное создание заявки вернуло другой идентификатор',
          });
        }
        targets = indexTargets(created.uploads);
      };

      let pending = files.map((f) => f.file_index);
      for (;;) {
        // Загрузка ещё не загруженных файлов.
        let restart = false;
        for (const index of [...pending]) {
          const file = files.find((f) => f.file_index === index);
          const target = targets.get(index);
          // Номер файла назвал RD (`upload_missing`): которого нет в нашем составе — не наш файл.
          if (!file) {
            throw new RdError({
              op: 'complete',
              code: 'bad_response',
              message: 'RD назвал файл, которого нет в заявке',
              fileIndex: index,
            });
          }
          if (!target) {
            throw new RdError({
              op: 'create',
              code: 'bad_response',
              message: 'RD не выдал ссылку загрузки для файла',
              fileIndex: index,
            });
          }
          const bytes = await readFileBytes(db, runId, file, budget);
          try {
            await client.uploadFile(target, bytes, { signal: budget });
          } catch (err) {
            if (err instanceof RdError && isExpiredLink(err) && !refreshed) {
              await refresh();
              if (created.state !== 'uploading') break; // заявка уже ушла дальше — ниже
              restart = true;
              break;
            }
            throw err;
          }
          pending = pending.filter((i) => i !== index);
        }
        if (created.state !== 'uploading') {
          state = created.state;
          break;
        }
        if (restart) continue;

        try {
          const done = await client.completeRequest(rdRequestId, { signal: budget });
          status = done.status;
          xRequestId = done.xRequestId ?? xRequestId;
          state = status?.state ?? 'uploaded';
          break;
        } catch (err) {
          if (
            err instanceof RdError &&
            err.op === 'complete' &&
            err.code === 'upload_missing' &&
            !refreshed
          ) {
            await refresh();
            if (created.state !== 'uploading') {
              state = created.state;
              break;
            }
            pending = err.fileIndex !== null ? [err.fileIndex] : files.map((f) => f.file_index);
            continue;
          }
          throw err;
        }
      }
      if (state === 'expired' && status === null) {
        return await finishExpiredAtCreate(db, {
          row,
          config,
          log,
          fields,
          rdRequestId,
          xRequestId,
        });
      }
    }

    // 4. Одна транзакция: submitted + удаление байтов вырезок.
    await submitRun(db, { runId, rdRequestId, state, status, xRequestId });
    log.info(
      { ...fields, request_id: rdRequestId, rd_state: state, x_request_id: xRequestId },
      'rd: прогон отправлен',
    );
  } catch (err) {
    const outcome =
      err instanceof LostRun
        ? err
        : await failSend(db, { err, row, log, fields, rdRequestId, xRequestId });
    if (outcome instanceof LostRun) {
      return settleLostRun(db, {
        config,
        log,
        fields,
        runId,
        rdRequestId: outcome.rdRequestId ?? rdRequestId,
      });
    }
    throw outcome;
  }

  const fresh = await loadRun(db, runId);
  if (!fresh) throw new RdRunError('run_not_found', 404, 'Прогон не найден');
  return toRunDetail(fresh, { config, currentHint: undefined });
}

function indexTargets(uploads: RdUploadTarget[]): Map<number, RdUploadTarget> {
  return new Map(uploads.map((u) => [u.fileIndex, u]));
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
 * До заведения заявки в RD: «как есть» читаем и сверяем по очереди (байты тут же
 * отпускаем), вырезки сверяем в самой БД (`sha256()`), не вытаскивая байты.
 */
async function verifyBeforeCreate(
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

// ─── Запись состояния ───────────────────────────────────────────────────────

/** `rd_request_id` — сразу после успешного `POST`: фаза не меняется. */
async function recordRdRequestId(db: Db, runId: string, rdRequestId: string): Promise<void> {
  const rows = await db
    .update(t)
    .set({ rdRequestId })
    .where(and(eq(t.id, runId), eq(t.phase, 'draft')))
    .returning({ id: t.id });
  if (rows.length === 0) throw new LostRun(rdRequestId);
}

/** Успех: `submitted`, `rd_request_id`, аренда снята, ошибки обнулены, байты вырезок удалены. */
async function submitRun(
  db: Db,
  p: {
    runId: string;
    rdRequestId: string;
    state: string;
    status: RdStatus | null;
    xRequestId: string | null;
  },
): Promise<void> {
  const ok = await db.transaction(async (tx) => {
    const rows = await tx
      .update(t)
      .set({
        phase: 'submitted',
        rdRequestId: p.rdRequestId,
        submittedAt: sql`now()`,
        sendLeaseUntil: null,
        nextPollAt: sql`now()`,
        rdState: p.state,
        lastStatus: p.status ? storableStatus(p.status.raw) : null,
        lastXRequestId: p.xRequestId,
        // Ошибка прошлой отправки к ходу заявки не относится — окно хода показало бы её как текущую.
        errorCode: null,
        errorMessage: null,
      })
      .where(and(eq(t.id, p.runId), eq(t.phase, 'draft')))
      .returning({ id: t.id });
    if (rows.length === 0) return false;
    await tx.delete(rdExtractionFiles).where(eq(rdExtractionFiles.requestId, p.runId));
    return true;
  });
  if (!ok) throw new LostRun(p.rdRequestId);
}

/** Черновик остаётся: аренда снята, причина записана (повтор — тем же телом и ключом). */
async function releaseDraft(
  db: Db,
  runId: string,
  e: { code: string; message: string; xRequestId?: string | null },
): Promise<void> {
  await db
    .update(t)
    .set({
      sendLeaseUntil: null,
      errorCode: e.code,
      errorMessage: e.message,
      ...(e.xRequestId ? { lastXRequestId: e.xRequestId } : {}),
    })
    .where(and(eq(t.id, runId), eq(t.phase, 'draft')));
}

/** Прогон завершается с ошибкой (ключ заявки сгорел): нужен новый прогон. */
async function finishDraftWithError(
  db: Db,
  p: {
    runId: string;
    rdRequestId: string | null;
    rdState: string | null;
    code: string;
    message: string;
    xRequestId: string | null;
  },
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .update(t)
      .set({
        phase: 'finished',
        finishedAt: sql`now()`,
        sendLeaseUntil: null,
        nextPollAt: null,
        errorCode: p.code,
        errorMessage: p.message,
        ...(p.rdRequestId ? { rdRequestId: p.rdRequestId } : {}),
        ...(p.rdState ? { rdState: p.rdState } : {}),
        ...(p.xRequestId ? { lastXRequestId: p.xRequestId } : {}),
      })
      .where(and(eq(t.id, p.runId), eq(t.phase, 'draft')))
      .returning({ id: t.id });
    if (rows.length === 0) return false;
    await tx.delete(rdExtractionFiles).where(eq(rdExtractionFiles.requestId, p.runId));
    return true;
  });
}

const EXPIRED_AT_CREATE = {
  code: 'upload_expired',
  text: 'RD закрыл заявку: файлы не подтвердили вовремя. Нужен новый прогон.',
};

/**
 * Повторный `POST` вернул `expired` (прошлая отправка оборвалась, а заявка у RD дожила до
 * срока загрузки): ключ сгорел, прогон завершён с ошибкой, нужен новый. Другие терминальные
 * состояния сюда не попадают — их ведёт опрос.
 */
async function finishExpiredAtCreate(
  db: Db,
  p: {
    row: RunRow;
    config: RdConfigured;
    log: RdLog;
    fields: RdLogFields;
    rdRequestId: string;
    xRequestId: string | null;
  },
): Promise<RdRunDetail> {
  const ok = await finishDraftWithError(db, {
    runId: p.row.id,
    rdRequestId: p.rdRequestId,
    rdState: 'expired',
    code: EXPIRED_AT_CREATE.code,
    message: EXPIRED_AT_CREATE.text,
    xRequestId: p.xRequestId,
  });
  if (!ok) throw new LostRun(p.rdRequestId);
  p.log.warn(
    {
      ...p.fields,
      request_id: p.rdRequestId,
      rd_state: 'expired',
      error_code: EXPIRED_AT_CREATE.code,
    },
    'rd: заявка закрыта у RD до отправки',
  );
  throw new RdRunError('rd_rejected', 422, EXPIRED_AT_CREATE.text);
}

/**
 * Итоговая запись не нашла черновик (0 строк): перечитываем. Строки нет
 * (документ удалили) или она ушла с другим `rd_request_id` — заявка RD нам не
 * нужна, закрываем её. Строка уже `submitted`/`finished` с ТЕМ ЖЕ `rd_request_id`
 * (выиграл другой отправитель после истёкшей аренды) — отмену НЕ шлём.
 */
async function settleLostRun(
  db: Db,
  p: {
    config: RdConfigured;
    log: RdLog;
    fields: RdLogFields;
    runId: string;
    rdRequestId: string | null;
  },
): Promise<RdRunDetail> {
  const now = await loadRun(db, p.runId);
  if (now && p.rdRequestId && now.rdRequestId === p.rdRequestId) {
    return toRunDetail(now, { config: p.config, currentHint: undefined });
  }
  if (p.rdRequestId) {
    await cancelQuietly(createRdClient(p.config), p.rdRequestId, p.log, p.fields);
  }
  if (!now) {
    throw new RdRunError('run_not_found', 404, 'Прогон удалён во время отправки');
  }
  throw new RdRunError('run_finished', 409, 'Прогон изменился во время отправки — обновите окно');
}

// ─── Сбои ───────────────────────────────────────────────────────────────────

/**
 * «… — пересоберите превью» ставится после сути ошибки, а служебное `X-Request-ID` (его
 * `RdError` дописывает в конец текста) остаётся хвостом: суть, совет, потом справка для RD.
 */
function rebuildHintText(message: string, suffix: string): string {
  const marker = '; X-Request-ID ';
  const at = message.lastIndexOf(marker);
  const main = at >= 0 ? message.slice(0, at) : message;
  const tail = at >= 0 ? message.slice(at) : '';
  return `${main}${suffix} — пересоберите превью${tail}`;
}

/** Записывает сбой в строку и возвращает ошибку для ответа. */
async function failSend(
  db: Db,
  p: {
    err: unknown;
    row: RunRow;
    log: RdLog;
    fields: RdLogFields;
    rdRequestId: string | null;
    xRequestId: string | null;
  },
): Promise<unknown> {
  const { err, row, log, fields } = p;
  const runId = row.id;

  // `rd_rejected` брошен после того, как прогон УЖЕ закрыт (строка finished, журнал записан):
  // ни снимать аренду, ни писать вторую строку журнала не нужно.
  if (err instanceof RdRunError && err.code === 'rd_rejected') return err;

  // Наши отказы (файл изменился, хранилище, таймаут очереди): черновик остаётся.
  if (err instanceof RdRunError) {
    await releaseDraft(db, runId, { code: err.code, message: err.message });
    log.warn(
      { ...fields, request_id: p.rdRequestId, error_code: err.code },
      'rd: отправка отклонена',
    );
    return err;
  }

  if (!(err instanceof RdError)) {
    // Неожиданный сбой (БД и т. п.): аренду снимаем, подробности — в журнал ошибки сервера.
    await releaseDraft(db, runId, {
      code: 'send_internal_error',
      message: 'Внутренняя ошибка отправки — повторите; если повторяется, сообщите разработчику',
    }).catch(() => undefined);
    return err;
  }

  const fileName = storedFileName(row, err.fileIndex);
  const suffix = fileName ? ` [файл «${fileName}»]` : '';
  const retry = err.retryAfterSec;
  const logFields = {
    ...fields,
    request_id: p.rdRequestId,
    error_code: err.code,
    x_request_id: err.xRequestId ?? p.xRequestId,
    file_index: err.fileIndex,
  };

  // Бюджет отправки (5 мин) вышел.
  if (err.code === 'aborted') {
    const message =
      'Отправка не уложилась в отведённое время. Заявка у RD сохраняется — повторите отправку.';
    await releaseDraft(db, runId, { code: 'send_timeout', message });
    log.warn({ ...logFields, error_code: 'send_timeout' }, 'rd: бюджет отправки исчерпан');
    return new RdRunError('send_timeout', 409, message);
  }

  // 422 на `complete`: ключ сгорел, нужен новый прогон.
  if (err.op === 'complete' && err.httpStatus === 422) {
    const message = `RD не принял загруженный файл — нужен новый прогон. ${err.message}${suffix}`;
    const ok = await finishDraftWithError(db, {
      runId,
      rdRequestId: p.rdRequestId,
      rdState: null,
      code: err.code,
      message,
      xRequestId: err.xRequestId,
    });
    log.warn(logFields, 'rd: заявка отклонена при подтверждении загрузки');
    return ok ? new RdRunError('rd_rejected', 422, message) : new LostRun(p.rdRequestId);
  }

  // Отказ в доступе: настройка на стороне RD, повторять бессмысленно.
  if (isRdAccessDenied(err)) {
    const message = `Ошибка доступа к RD — настройка на стороне RD. ${err.message}${suffix}`;
    await releaseDraft(db, runId, {
      code: RD_ACCESS_DENIED_CODE,
      message,
      xRequestId: err.xRequestId,
    });
    log.warn(logFields, 'rd: отказ в доступе при отправке');
    return new RdRunError('rd_access_denied', 409, message);
  }

  // RD занят / приём выключен / сеть / 5xx — подождать и повторить.
  const busy =
    err.transient ||
    err.httpStatus === 429 ||
    (err.httpStatus === 404 && err.code === 'document_extraction_disabled') ||
    (err.httpStatus !== null && err.httpStatus >= 500);
  // RD отверг само тело заявки (422 invalid_request / unsupported_media_type, 413, 409 request_conflict):
  // тело заморожено, ключ тот же — повтор даст то же самое. Нужно пересобрать превью.
  const bodyRejected =
    err.op === 'create' &&
    err.httpStatus !== null &&
    err.httpStatus >= 400 &&
    err.httpStatus < 500 &&
    ![401, 403, 404, 429].includes(err.httpStatus);
  const message = busy
    ? `RD занят или приём выключен — повторите позже. ${err.message}${suffix}`
    : bodyRejected
      ? rebuildHintText(err.message, suffix)
      : `${err.message}${suffix}`;
  await releaseDraft(db, runId, { code: err.code, message, xRequestId: err.xRequestId });
  log.warn(logFields, 'rd: отправка не удалась');
  return new RdRunError('rd_send_failed', 409, message, retry);
}
