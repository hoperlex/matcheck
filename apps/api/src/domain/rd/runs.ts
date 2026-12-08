// Прогоны документа через RD OCR v1 (служебное окно, только admin): список, черновик,
// чтение, результат, отмена. Отправка — runs-send.ts, опрос — runs-poll.ts.
//
// Жизненный цикл строки `rd_extraction_requests` (прогон — сводная запись):
//   draft     — превью собрано: состав, проверки, по заявке на КАЖДЫЙ файл в
//               `rd_ocr_requests` (`pending`, замороженное тело POST файла); в RD ничего нет;
//   submitted — «Отправить» нажата: файлы уходят в RD по одному, неотправленные досылает
//               опрос, состояние каждого файла — в `rd_ocr_requests`;
//   finished  — все файлы завершены (результат OCR или закрыты с кодом), либо прогон закрыт
//               локально (отмена, RD недоступен по доступу).
// Один незавершённый прогон на документ (частичный уникальный индекс), поэтому
// «Собрать превью» заменяет прежний черновик, а отправленный незавершённый
// прогон не трогает (409).
//
// Результат RD пишется ТОЛЬКО в таблицы окна; документ, позиции и статусы не
// меняются. Все HTTP-вызовы к RD — вне транзакций БД.

import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, lt, ne, sql } from 'drizzle-orm';
import type {
  RdCancelResponse,
  RdRunDetail,
  RdRunResultResponse,
  RdRunsResponse,
} from '@matcheck/contracts';
import type { Db } from '../../db/client.js';
import {
  rdExtractionFiles,
  rdExtractionRequests as t,
  rdOcrRequests as o,
  sourceDocuments,
} from '../../db/schema.js';
import { runRdChecks } from './checks.js';
import { createRdClient, RD_JSON_WORST_CASE_MS } from './client.js';
import { getRdConfig, type RdConfigured } from './config.js';
import { resolveRdComposition, type RdBlocker } from './composition.js';
import { RdError } from './errors.js';
import { listExtractionRaws } from './extractions-dto.js';
import { runInRdSlot } from './limiter.js';
import { materializeComposition, RdAbortedError } from './materialize.js';
import { buildRdOcrRequestBody } from './request-body.js';
import {
  buildRunDetail,
  loadOcrRows,
  loadRun,
  SUMMARY_COLS,
  toRunsResponse,
  type OcrRow,
  type RdStoredFile,
  type RunRow,
} from './runs-dto.js';
import { RD_DRAFT_MAX_AGE_HOURS, RdRunError, rdRunTuning } from './runs-errors.js';
import {
  cancelQuietly,
  closeRunIfDone,
  describeUnexpected,
  isRdAccessDenied,
  storableStatus,
  RD_ACCESS_DENIED_CODE,
  type RdLog,
} from './runs-util.js';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

// ─── Чтение ─────────────────────────────────────────────────────────────────

async function assertDocumentExists(db: Db, documentId: string): Promise<void> {
  const [doc] = await db
    .select({ id: sourceDocuments.id })
    .from(sourceDocuments)
    .where(eq(sourceDocuments.id, documentId))
    .limit(1);
  if (!doc) throw new RdRunError('document_not_found', 404, 'Документ не найден');
}

/** Настроен ли RD и прогоны документа без результатов, новые сверху. */
export async function listRuns(db: Db, documentId: string): Promise<RdRunsResponse> {
  await assertDocumentExists(db, documentId);
  const rows = await db
    .select(SUMMARY_COLS)
    .from(t)
    .where(eq(t.sourceDocumentId, documentId))
    .orderBy(desc(t.createdAt), desc(t.id));
  return toRunsResponse(db, getRdConfig(), rows);
}

/**
 * Прогон для окна. В RD НЕ ходит (окно опрашивает прогон раз в 5 с): чтение только из БД и
 * настроек. Опрос отправленного прогона и досылка файлов — runs-poll.ts.
 */
export async function getRunDetail(db: Db, runId: string): Promise<RdRunDetail> {
  const row = await loadRun(db, runId);
  if (!row) throw new RdRunError('run_not_found', 404, 'Прогон не найден');
  return buildRunDetail(db, row, getRdConfig());
}

/**
 * Тела результатов OCR по файлам как пришли от RD (у файла без результата — null) и сырые
 * ответы OpenRouter по попыткам извлечения. Результата нет ни у одного файла — 404.
 */
export async function getRunResult(db: Db, runId: string): Promise<RdRunResultResponse> {
  const [run] = await db.select({ id: t.id }).from(t).where(eq(t.id, runId)).limit(1);
  if (!run) throw new RdRunError('run_not_found', 404, 'Прогон не найден');
  const files = await db
    .select({ fileIndex: o.fileIndex, resultRaw: o.resultRaw, resultEtag: o.resultEtag })
    .from(o)
    .where(eq(o.runId, runId))
    .orderBy(asc(o.fileIndex));
  if (files.every((f) => f.resultRaw === null)) {
    throw new RdRunError('result_not_found', 404, 'У прогона нет сохранённого результата');
  }
  return {
    files,
    extractionRaws: await listExtractionRaws(runId, db),
  };
}

// ─── Черновик ───────────────────────────────────────────────────────────────

/** Часы БД с микросекундами (строкой: drizzle отдаёт timestamptz сырого SQL текстом). */
async function dbClock(db: Db): Promise<string> {
  const rows = await db.execute(sql`select clock_timestamp()::text as t`);
  return String((rows as unknown as Array<{ t: string }>)[0]!.t);
}

const draftFreeLease = sql`(${t.sendLeaseUntil} IS NULL OR ${t.sendLeaseUntil} < now())`;

/**
 * Незавершённый прогон документа, который заменить нельзя: отправленный или
 * черновик с живой арендой. Черновик со свободной арендой заменяется.
 */
async function assertNoBlockingRun(q: Db | Tx, documentId: string): Promise<void> {
  const [open] = await q
    .select({
      phase: t.phase,
      leaseLive: sql<boolean>`coalesce(${t.sendLeaseUntil} > now(), false)`,
    })
    .from(t)
    .where(and(eq(t.sourceDocumentId, documentId), ne(t.phase, 'finished')))
    .limit(1);
  if (!open) return;
  if (open.phase === 'submitted') {
    throw new RdRunError(
      'open_run_exists',
      409,
      'По документу уже идёт прогон в RD — сначала дождитесь его завершения или отмените',
    );
  }
  if (open.leaseLive) {
    throw new RdRunError(
      'send_in_progress',
      409,
      'Черновик сейчас отправляется — дождитесь результата отправки',
    );
  }
}

function pgErrorCode(err: unknown): { code?: string; constraint?: string } {
  const e = err as {
    code?: unknown;
    constraint_name?: unknown;
    cause?: { code?: unknown; constraint_name?: unknown };
  } | null;
  const src = typeof e?.code === 'string' ? e : e?.cause;
  return {
    ...(typeof src?.code === 'string' ? { code: src.code } : {}),
    ...(typeof src?.constraint_name === 'string' ? { constraint: src.constraint_name } : {}),
  };
}

/** Сбой чтения из S3 (ответ не 2xx, сеть, срок попытки): повтор имеет смысл, документ тут ни при чём. */
function isStorageFailure(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    /^S3 /.test(err.message) ||
    err.name === 'TimeoutError' ||
    err.name === 'AbortError' ||
    (err instanceof TypeError && err.message === 'fetch failed')
  );
}

/** Сбой `capabilities` при сборке превью → отказ с причиной (черновик не создаётся). */
function capabilitiesFailure(err: unknown): RdRunError | null {
  if (!(err instanceof RdError)) return null;
  if (err.code === 'aborted') {
    return new RdRunError(
      'draft_timeout',
      409,
      'Сборка превью не уложилась в отведённое время — повторите',
    );
  }
  if (isRdAccessDenied(err)) {
    return new RdRunError(
      'rd_access_denied',
      409,
      `Ошибка доступа к RD — настройка на стороне RD. ${err.message}`,
    );
  }
  return new RdRunError(
    'rd_unavailable',
    409,
    `RD не ответил на запрос возможностей: ${err.message}`,
    err.retryAfterSec,
  );
}

/**
 * Собрать черновик: возможности RD, состав и байты файлов, проверки, тело
 * запроса готовой строкой — и записать вместо прежнего черновика документа.
 *
 * Бюджет — `rdRunTuning.draftBudgetMs` ВМЕСТЕ с ожиданием в очереди
 * ограничителя (у веба таймаут 120 с).
 *
 * Два запроса `/draft` подряд: заменить прежний черновик можно только тому,
 * кто начал сборку ПОСЛЕ его появления. Кто начал раньше (второй из пары
 * параллельных) — 409: иначе двойной щелчок оставил бы админу превью, id
 * которого сразу удалён.
 */
export async function createDraft(
  db: Db,
  input: { documentId: string; userId: string | null; log: RdLog },
): Promise<RdRunDetail> {
  const { documentId, userId, log } = input;
  const budget = AbortSignal.timeout(rdRunTuning.draftBudgetMs);
  const config = getRdConfig();
  if (!config.configured) throw new RdRunError('rd_not_configured', 409, config.error);
  // Первое обращение к БД: начало сборки для сверки с чужим черновиком (draft_race).
  // Раньше любой проверки и очереди — иначе второй из пары параллельных запросов мог
  // «начать позже» первого только потому, что его запросы запоздали.
  const startedAt = await dbClock(db);
  await assertDocumentExists(db, documentId);
  // Быстрый отказ до очереди и тяжёлой сборки (окончательная проверка — в транзакции).
  await assertNoBlockingRun(db, documentId);

  return runInRdSlot(
    budget,
    () => buildDraft(db, { config, documentId, userId, log, budget, startedAt }),
    () =>
      new RdRunError(
        'draft_timeout',
        409,
        'Сборка превью не дождалась очереди — повторите через минуту',
      ),
  );
}

async function buildDraft(
  db: Db,
  p: {
    config: RdConfigured;
    documentId: string;
    userId: string | null;
    log: RdLog;
    budget: AbortSignal;
    startedAt: string;
  },
): Promise<RdRunDetail> {
  const { config, documentId, log, budget, startedAt } = p;
  if (budget.aborted) {
    throw new RdRunError(
      'draft_timeout',
      409,
      'Сборка превью не дождалась очереди — повторите через минуту',
    );
  }
  const client = createRdClient(config);

  let caps;
  try {
    caps = (await client.getCapabilities({ signal: budget })).capabilities;
  } catch (err) {
    throw capabilitiesFailure(err) ?? err;
  }

  const composition = await resolveRdComposition(db, documentId);
  let blockers: RdBlocker[] = [...composition.blockers];
  let materialFiles: Awaited<ReturnType<typeof materializeComposition>>['files'] = [];
  if (blockers.length === 0) {
    try {
      // Лимит RD (`max_file_bytes`) — на КАЖДЫЙ файл (итог — в `runRdChecks`); здесь он же —
      // предел чтения одного вложения до скачивания (вместе с фиксированным потолком окна).
      // Общего предела на все файлы у RD v1 нет: сумма вложений память не определяет.
      const mat = await materializeComposition(composition.files, {
        maxFileBytes: caps.maxFileBytes,
        signal: budget,
      });
      materialFiles = mat.files;
      blockers = mat.blockers;
    } catch (err) {
      if (err instanceof RdAbortedError) {
        throw new RdRunError('draft_timeout', 409, err.message);
      }
      if (isStorageFailure(err)) {
        // Текст ошибки S3 несёт ключ вложения — в ответ и в журнал его не кладём.
        log.warn(
          { document_id: documentId, error_code: 'storage_failed', ...describeUnexpected(err) },
          'rd: сбой хранилища при сборке превью',
        );
        throw new RdRunError(
          'storage_failed',
          409,
          'Не удалось прочитать вложение из хранилища — повторите сборку превью',
        );
      }
      throw err;
    }
  }
  // Состав с блокировками — «состав не собран»: частичный список файлов окно не показывает.
  if (blockers.length > 0) materialFiles = [];

  // Тело POST — на каждый файл, готовой строкой (превью = отправленному). Кривой вход
  // (имя длиннее 1024 символов и т. п.) — блокировка с причиной, а не 500.
  const runId = randomUUID();
  const externalRequestId = `matcheck:sd:${documentId}:${runId}`;
  const ocrRows: Array<{ fileIndex: number; externalRequestId: string; requestBody: string }> = [];
  try {
    for (const f of materialFiles) {
      const key = `${externalRequestId}:f${f.fileIndex}`;
      ocrRows.push({
        fileIndex: f.fileIndex,
        externalRequestId: key,
        requestBody: buildRdOcrRequestBody({
          externalRequestId: key,
          externalProjectId: config.externalProjectId,
          projectName: config.projectName,
          file: {
            name: f.name,
            displayName: f.name,
            mime: f.mime,
            size: f.size,
            sha256: f.sha256,
          },
        }),
      });
    }
  } catch (err) {
    ocrRows.length = 0;
    materialFiles = [];
    blockers = [
      ...blockers,
      {
        code: 'request_body_invalid',
        message: `Заявку RD для файла собрать нельзя: ${err instanceof Error ? err.message : 'неверные данные'}`,
      },
    ];
  }

  const checks = runRdChecks({
    limits: {
      enabled: caps.enabled,
      maxFileBytes: caps.maxFileBytes,
      maxPages: caps.maxPages,
      allowedMimeTypes: caps.allowedMimeTypes,
    },
    files: materialFiles.map((f) => ({
      name: f.name,
      mime: f.mime,
      size: f.size,
      pageCount: f.pageCount,
    })),
    blockers,
  });

  const stored: RdStoredFile[] = materialFiles.map((f) => ({
    file_index: f.fileIndex,
    name: f.name,
    mime: f.mime,
    size: f.size,
    sha256: f.sha256,
    pages: f.pages,
    page_count: f.pageCount,
    attachment_id: f.attachmentId,
    s3_key: f.method === 'as_is' ? f.s3Key : null,
    derived: f.method === 'cut',
  }));

  // Короткая транзакция под замком документа: сборка — выше, вне замка.
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`rd-draft:${documentId}`}))`);

      // Черновики старше суток (любых документов) со свободной арендой — мусор окна.
      await tx
        .delete(t)
        .where(
          and(
            eq(t.phase, 'draft'),
            lt(t.createdAt, sql`now() - ${RD_DRAFT_MAX_AGE_HOURS}::int * interval '1 hour'`),
            draftFreeLease,
          ),
        )
        .returning({ id: t.id });

      // Черновик документа, появившийся после начала нашей сборки, — чужой свежий: не затираем.
      const [newer] = await tx
        .select({ id: t.id })
        .from(t)
        .where(
          and(
            eq(t.sourceDocumentId, documentId),
            eq(t.phase, 'draft'),
            sql`${t.createdAt} > ${startedAt}::timestamptz`,
          ),
        )
        .limit(1);
      if (newer) {
        throw new RdRunError(
          'draft_race',
          409,
          'Превью по этому документу только что собрал другой запрос — обновите окно',
        );
      }

      await tx
        .delete(t)
        .where(and(eq(t.sourceDocumentId, documentId), eq(t.phase, 'draft'), draftFreeLease));

      // Остался отправленный прогон или черновик с живой арендой — откат (удаления выше отменятся).
      await assertNoBlockingRun(tx, documentId);

      await tx.insert(t).values({
        id: runId,
        sourceDocumentId: documentId,
        phase: 'draft',
        externalRequestId,
        // Тела POST — у заявок файлов (`rd_ocr_requests`): у прогона целиком тела нет.
        requestBody: '',
        files: stored as unknown as Record<string, unknown>[],
        checks,
        createdBy: p.userId,
        // Не `now()` (начало транзакции): сравнение с началом чужой сборки идёт по часам БД.
        createdAt: sql`clock_timestamp()`,
      });
      // Заявка на каждый файл: `pending`, тело заморожено.
      if (ocrRows.length > 0) {
        await tx.insert(o).values(
          ocrRows.map((r) => ({
            runId,
            fileIndex: r.fileIndex,
            externalRequestId: r.externalRequestId,
            requestBody: r.requestBody,
          })),
        );
      }
      // Байты вырезок — отдельными короткими запросами, по одному файлу.
      for (const f of materialFiles) {
        if (f.method !== 'cut') continue;
        if (!f.bytes) throw new Error('rd: у вырезки нет байтов');
        await tx.insert(rdExtractionFiles).values({
          requestId: runId,
          fileIndex: f.fileIndex,
          bytes: f.bytes,
        });
      }
    });
  } catch (err) {
    if (err instanceof RdRunError) throw err;
    const pg = pgErrorCode(err);
    if (pg.code === '23505') {
      throw new RdRunError(
        'open_run_exists',
        409,
        'По документу уже есть незавершённый прогон — обновите окно',
      );
    }
    if (pg.code === '23503' && pg.constraint?.includes('source_document')) {
      throw new RdRunError('document_not_found', 404, 'Документ не найден');
    }
    throw err;
  }

  log.info(
    {
      run_id: runId,
      document_id: documentId,
      external_request_id: externalRequestId,
      file_count: stored.length,
      blocker_codes: blockers.map((b) => b.code),
    },
    'rd: черновик собран',
  );

  const row = await loadRun(db, runId);
  if (!row) throw new RdRunError('run_not_found', 404, 'Прогон не найден');
  return buildRunDetail(db, row, config);
}

// ─── Отмена ─────────────────────────────────────────────────────────────────

/**
 * Черновик — удаляется (аренда занята — 409). Отправленный — по файлам: неотправленные
 * закрываются локально, отправленные получают `POST /cancel` в RD и закрываются по опросу.
 * RD недоступен по доступу (401/403, не настроен) — файл закрывается локально
 * (`abandoned_local`). Завершённый — 409.
 */
export async function cancelRun(db: Db, runId: string, log: RdLog): Promise<RdCancelResponse> {
  const config = getRdConfig();
  for (let pass = 0; pass < 2; pass += 1) {
    const row = await loadRun(db, runId);
    if (!row) throw new RdRunError('run_not_found', 404, 'Прогон не найден');
    if (row.phase === 'finished') {
      throw new RdRunError('run_finished', 409, 'Прогон уже завершён — отменять нечего');
    }

    if (row.phase === 'draft') {
      if (row.leaseLive) {
        throw new RdRunError('send_in_progress', 409, 'Идёт отправка — отменить сейчас нельзя');
      }
      const gone = await db
        .delete(t)
        .where(and(eq(t.id, runId), eq(t.phase, 'draft'), draftFreeLease))
        .returning({ id: t.id });
      if (gone.length > 0) {
        log.info({ run_id: runId, document_id: row.sourceDocumentId }, 'rd: черновик удалён');
        return { deleted: true };
      }
      continue; // за время чтения черновик отправили или взяли в аренду — читаем заново
    }

    return cancelSubmitted(db, row, config, log);
  }
  throw new RdRunError('send_in_progress', 409, 'Прогон меняется — повторите отмену');
}

/** Закрыть файл локально (условно: завершённый не трогаем). Возвращает, записал ли этот вызов. */
async function closeFileLocally(
  db: Db,
  fileId: string,
  f: { errorCode: string; errorMessage: string; onlyPending?: boolean },
): Promise<boolean> {
  const rows = await db
    .update(o)
    .set({
      phase: 'finished',
      errorCode: f.errorCode,
      errorMessage: f.errorMessage,
      finishedAt: sql`now()`,
      nextPollAt: null,
      nextSendAt: null,
      sendLeaseUntil: null,
      cancelRequestedAt: sql`coalesce(${o.cancelRequestedAt}, now())`,
    })
    .where(
      and(
        eq(o.id, fileId),
        f.onlyPending
          ? and(
              eq(o.phase, 'pending'),
              sql`(${o.sendLeaseUntil} IS NULL OR ${o.sendLeaseUntil} < now())`,
            )
          : ne(o.phase, 'finished'),
      ),
    )
    .returning({ id: o.id });
  return rows.length > 0;
}

async function cancelSubmitted(
  db: Db,
  row: RunRow,
  config: ReturnType<typeof getRdConfig>,
  log: RdLog,
): Promise<RdCancelResponse> {
  const runId = row.id;
  const fields = { run_id: runId, document_id: row.sourceDocumentId };
  const files = (await loadOcrRows(db, runId)).filter((f) => f.phase !== 'finished');

  // Файл отправляется прямо сейчас (аренда жива): отменить нельзя, как и черновик на отправке.
  if (files.some((f) => f.phase === 'pending' && f.leaseLive)) {
    throw new RdRunError('send_in_progress', 409, 'Идёт отправка — отменить сейчас нельзя');
  }

  // Неотправленные файлы — локально. Если заявка в RD уже заведена (отправка оборвалась),
  // закрываем и её.
  let raced = false;
  for (const f of files.filter((x) => x.phase === 'pending')) {
    const closed = await closeFileLocally(db, f.id, {
      errorCode: 'canceled_local',
      errorMessage: 'Отменён до отправки в RD.',
      onlyPending: true,
    });
    if (!closed) {
      raced = true;
      continue;
    }
    if (f.rdRequestId && config.configured) {
      await cancelQuietly(createRdClient(config), f.rdRequestId, log, {
        ...fields,
        file_index: f.fileIndex,
      });
    }
  }
  if (raced) {
    throw new RdRunError('send_in_progress', 409, 'Идёт отправка — отменить сейчас нельзя');
  }

  // Отправленные — `POST /cancel` каждому; состояние дальше ведёт опрос.
  let failure: RdRunError | null = null;
  for (const f of files.filter((x) => x.phase === 'submitted')) {
    const err = await cancelFileInRd(db, { row, file: f, config, log, fields });
    failure ??= err;
  }

  // Отметка отмены прогона — только если RD принял отмену у всех (отказ — отметки нет, как раньше).
  if (!failure) {
    await db
      .update(t)
      .set({ cancelRequestedAt: sql`coalesce(${t.cancelRequestedAt}, now())` })
      .where(and(eq(t.id, runId), eq(t.phase, 'submitted')));
  }
  await closeRunIfDone(db, runId);
  if (failure) throw failure;
  const fresh = await loadRun(db, runId);
  if (!fresh) throw new RdRunError('run_not_found', 404, 'Прогон не найден');
  return buildRunDetail(db, fresh, config);
}

/** Отмена одной заявки в RD. Возвращает отказ, который нужно показать (после обработки остальных файлов). */
async function cancelFileInRd(
  db: Db,
  p: {
    row: RunRow;
    file: OcrRow;
    config: ReturnType<typeof getRdConfig>;
    log: RdLog;
    fields: { run_id: string; document_id: string };
  },
): Promise<RdRunError | null> {
  const { file, config, log } = p;
  const fields = { ...p.fields, file_index: file.fileIndex, request_id: file.rdRequestId };
  const abandon = async (why: string) => {
    await closeFileLocally(db, file.id, {
      errorCode: 'abandoned_local',
      errorMessage: `${why} Заявка закрыта у нас; в RD она могла продолжить работу.`,
    });
    log.warn({ ...fields, error_code: 'abandoned_local' }, 'rd: файл закрыт локально');
    return null;
  };

  // RD не настроен — вызывать нечем, документ освобождаем локально.
  if (!config.configured) return abandon('RD не настроен — отмену отправить некуда.');
  if (!file.rdRequestId) return abandon('У заявки файла нет номера в RD.');

  // Последний опрос упёрся в отказ по доступу: пробуем отмену ещё раз (доступ могли вернуть),
  // но коротко и без шума — не получилось, закрываем локально.
  const accessWasDenied = file.errorCode === RD_ACCESS_DENIED_CODE;
  try {
    const { status, xRequestId } = await createRdClient(config).cancelRequest(file.rdRequestId, {
      signal: AbortSignal.timeout(
        accessWasDenied ? rdRunTuning.bestEffortCancelMs : RD_JSON_WORST_CASE_MS,
      ),
      fileIndex: file.fileIndex,
    });
    await db
      .update(o)
      .set({
        cancelRequestedAt: sql`coalesce(${o.cancelRequestedAt}, now())`,
        // Следующее чтение прогона сразу спросит RD о состоянии.
        nextPollAt: sql`now()`,
        errorCode: null,
        errorMessage: null,
        lastXRequestId: xRequestId,
        ...(status ? { rdState: status.state, lastStatus: storableStatus(status.raw) } : {}),
      })
      .where(and(eq(o.id, file.id), eq(o.phase, 'submitted')));
    log.info(
      { ...fields, rd_state: status?.state ?? null, x_request_id: xRequestId },
      'rd: отмена отправлена',
    );
    return null;
  } catch (err) {
    if (!(err instanceof RdError)) throw err;
    if (isRdAccessDenied(err)) {
      return abandon(`RD отказал в доступе при отмене (${err.message}).`);
    }
    if (err.httpStatus === 404 && err.code === 'request_not_found') {
      await db
        .update(o)
        .set({
          phase: 'finished',
          errorCode: 'request_not_found',
          errorMessage: `RD не знает такой заявки (${err.message}).`,
          finishedAt: sql`now()`,
          nextPollAt: null,
          sendLeaseUntil: null,
        })
        .where(and(eq(o.id, file.id), ne(o.phase, 'finished')));
      return null;
    }
    if (accessWasDenied) {
      return abandon(`RD по-прежнему не принимает отмену (${err.message}).`);
    }
    // RD недоступен (5xx, сеть, таймаут), а предел ожидания заявки давно вышел: заявка там уже
    // терминальна, теряется лишь результат, который не забрать, — не держим документ вечно.
    // 429 — RD жив, просто просит подождать: этот случай закрытием не решаем.
    if (err.httpStatus !== 429 && file.abandonable) {
      return abandon(`RD не отвечает на отмену (${err.message}), а предел ожидания заявки вышел.`);
    }
    log.warn(
      { ...fields, error_code: err.code, x_request_id: err.xRequestId },
      'rd: отмена не удалась',
    );
    return new RdRunError(
      'rd_cancel_failed',
      409,
      `Не удалось отправить отмену в RD: ${err.message}`,
      err.retryAfterSec,
    );
  }
}
