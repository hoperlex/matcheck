// Прогоны документа через RD (служебное окно, только admin): список, черновик,
// чтение, результат, отмена. Отправка — runs-send.ts, опрос — runs-poll.ts.
//
// Жизненный цикл строки `rd_extraction_requests`:
//   draft     — превью собрано (тело POST заморожено строкой), в RD ничего нет
//               или заявка заведена, но не подтверждена (`rd_request_id` есть);
//   submitted — заявка принята RD, состояние ведёт опрос;
//   finished  — результат получен или прогон закрыт с ошибкой.
// Один незавершённый прогон на документ (частичный уникальный индекс), поэтому
// «Собрать превью» заменяет прежний черновик, а отправленный незавершённый
// прогон не трогает (409).
//
// Результат RD пишется ТОЛЬКО в таблицы RD; документ, позиции и статусы не
// меняются. Все HTTP-вызовы к RD — вне транзакций БД.

import { randomUUID } from 'node:crypto';
import { and, desc, eq, lt, ne, sql } from 'drizzle-orm';
import type {
  RdCancelResponse,
  RdRunDetail,
  RdRunResultResponse,
  RdRunsResponse,
} from '@matcheck/contracts';
import type { Db } from '../../db/client.js';
import { rdExtractionFiles, rdExtractionRequests as t, sourceDocuments } from '../../db/schema.js';
import { getRdPromptHint } from '../settings/app-settings.js';
import { runRdChecks } from './checks.js';
import { createRdClient, RD_JSON_WORST_CASE_MS } from './client.js';
import { getRdConfig, type RdConfigured } from './config.js';
import { resolveRdComposition } from './composition.js';
import { RdError } from './errors.js';
import { runInRdSlot } from './limiter.js';
import { materializeComposition, RdAbortedError } from './materialize.js';
import { buildRdRequestBody, shouldIncludeOcrText } from './request-body.js';
import {
  loadRun,
  SUMMARY_COLS,
  toRunDetail,
  toRunsResponse,
  type RdStoredFile,
} from './runs-dto.js';
import { RD_DRAFT_MAX_AGE_HOURS, RdRunError, rdRunTuning } from './runs-errors.js';
import {
  cancelQuietly,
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
  return toRunsResponse(getRdConfig(), rows);
}

/**
 * Прогон для окна. В RD НЕ ходит (окно опрашивает черновик раз в 5 с): чтение
 * только из БД и настроек. Опрос отправленного прогона — runs-poll.ts.
 */
export async function getRunDetail(db: Db, runId: string): Promise<RdRunDetail> {
  const row = await loadRun(db, runId);
  if (!row) throw new RdRunError('run_not_found', 404, 'Прогон не найден');
  const currentHint = row.phase === 'draft' ? await getRdPromptHint() : undefined;
  return toRunDetail(row, { config: getRdConfig(), currentHint });
}

/** Тело результата как пришло от RD и его ETag. */
export async function getRunResult(db: Db, runId: string): Promise<RdRunResultResponse> {
  const [row] = await db
    .select({ resultRaw: t.resultRaw, resultEtag: t.resultEtag })
    .from(t)
    .where(eq(t.id, runId))
    .limit(1);
  if (!row) throw new RdRunError('run_not_found', 404, 'Прогон не найден');
  if (row.resultRaw === null) {
    throw new RdRunError('result_not_found', 404, 'У прогона нет сохранённого результата');
  }
  return { resultRaw: row.resultRaw, resultEtag: row.resultEtag };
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

  const hint = await getRdPromptHint();
  const composition = await resolveRdComposition(db, documentId);
  let blockers = [...composition.blockers];
  let materialFiles: Awaited<ReturnType<typeof materializeComposition>>['files'] = [];
  if (blockers.length === 0) {
    try {
      const mat = await materializeComposition(composition.files, {
        maxTotalBytes: caps.maxFileBytes,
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

  const checks = runRdChecks({
    limits: {
      enabled: caps.enabled,
      maxFileBytes: caps.maxFileBytes,
      maxPages: caps.maxPages,
      maxFiles: caps.maxFiles,
      allowedMimeTypes: caps.allowedMimeTypes,
      maxPromptHintChars: caps.maxPromptHintChars,
      resultSchemaVersion: caps.resultSchemaVersion,
      features: caps.features,
    },
    files: materialFiles.map((f) => ({
      name: f.name,
      mime: f.mime,
      size: f.size,
      pageCount: f.pageCount,
    })),
    promptHint: hint,
    blockers,
  });

  const runId = randomUUID();
  const externalRequestId = `matcheck:sd:${documentId}:${runId}`;
  const requestBody =
    materialFiles.length > 0
      ? buildRdRequestBody({
          externalRequestId,
          externalProjectId: config.externalProjectId,
          projectName: config.projectName,
          promptHint: hint,
          includeOcrText: shouldIncludeOcrText(caps.features),
          files: materialFiles.map((f) => ({
            name: f.name,
            mime: f.mime,
            size: f.size,
            sha256: f.sha256,
          })),
        })
      : '';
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
  let dropped: Array<{ id: string; rdRequestId: string | null }>;
  try {
    dropped = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`rd-draft:${documentId}`}))`);

      // Черновики старше суток (любых документов) со свободной арендой — мусор окна.
      const stale = await tx
        .delete(t)
        .where(
          and(
            eq(t.phase, 'draft'),
            lt(t.createdAt, sql`now() - ${RD_DRAFT_MAX_AGE_HOURS}::int * interval '1 hour'`),
            draftFreeLease,
          ),
        )
        .returning({ id: t.id, rdRequestId: t.rdRequestId });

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

      const replaced = await tx
        .delete(t)
        .where(and(eq(t.sourceDocumentId, documentId), eq(t.phase, 'draft'), draftFreeLease))
        .returning({ id: t.id, rdRequestId: t.rdRequestId });

      // Остался отправленный прогон или черновик с живой арендой — откат (удаления выше отменятся).
      await assertNoBlockingRun(tx, documentId);

      await tx.insert(t).values({
        id: runId,
        sourceDocumentId: documentId,
        phase: 'draft',
        externalRequestId,
        requestBody,
        promptHint: hint,
        files: stored as unknown as Record<string, unknown>[],
        checks,
        createdBy: p.userId,
        // Не `now()` (начало транзакции): сравнение с началом чужой сборки идёт по часам БД.
        createdAt: sql`clock_timestamp()`,
      });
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
      return [...stale, ...replaced];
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

  // Заявки удалённых черновиков закрываем у RD (вне транзакции, best effort).
  await Promise.all(
    dropped.map((d) =>
      d.rdRequestId
        ? cancelQuietly(client, d.rdRequestId, log, { run_id: d.id, document_id: documentId })
        : Promise.resolve(),
    ),
  );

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
  return toRunDetail(row, { config, currentHint: hint });
}

// ─── Отмена ─────────────────────────────────────────────────────────────────

/**
 * Черновик — удаляется (аренда занята — 409; была заявка в RD — отменяем её
 * «на всякий случай»). Отправленный — отмена в RD + отметка; состояние дальше
 * ведёт опрос. Недоступен по доступу (401/403, RD не настроен) — закрывается
 * локально (`abandoned_local`). Завершённый — 409.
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
      const [gone] = await db
        .delete(t)
        .where(and(eq(t.id, runId), eq(t.phase, 'draft'), draftFreeLease))
        .returning({ rdRequestId: t.rdRequestId });
      if (gone) {
        if (gone.rdRequestId && config.configured) {
          await cancelQuietly(createRdClient(config), gone.rdRequestId, log, {
            run_id: runId,
            document_id: row.sourceDocumentId,
          });
        }
        log.info({ run_id: runId, document_id: row.sourceDocumentId }, 'rd: черновик удалён');
        return { deleted: true };
      }
      continue; // за время чтения черновик отправили или взяли в аренду — читаем заново
    }

    return cancelSubmitted(db, row, config, log);
  }
  throw new RdRunError('send_in_progress', 409, 'Прогон меняется — повторите отмену');
}

async function closeFinished(
  db: Db,
  runId: string,
  fields: { errorCode: string; errorMessage: string },
): Promise<void> {
  await db
    .update(t)
    .set({
      phase: 'finished',
      errorCode: fields.errorCode,
      errorMessage: fields.errorMessage,
      finishedAt: sql`now()`,
      nextPollAt: null,
      sendLeaseUntil: null,
    })
    .where(and(eq(t.id, runId), eq(t.phase, 'submitted')));
}

async function cancelSubmitted(
  db: Db,
  row: NonNullable<Awaited<ReturnType<typeof loadRun>>>,
  config: ReturnType<typeof getRdConfig>,
  log: RdLog,
): Promise<RdCancelResponse> {
  const runId = row.id;
  const fields = { run_id: runId, document_id: row.sourceDocumentId };
  const abandon = async (why: string) => {
    await closeFinished(db, runId, {
      errorCode: 'abandoned_local',
      errorMessage: `${why} Прогон закрыт у нас; заявка в RD могла продолжить работу.`,
    });
    log.warn(
      { ...fields, request_id: row.rdRequestId, error_code: 'abandoned_local' },
      'rd: закрыт локально',
    );
    return reload(db, runId, config);
  };

  // RD не настроен — вызывать нечем, документ освобождаем локально.
  if (!config.configured) return abandon('RD не настроен — отмену отправить некуда.');
  if (!row.rdRequestId) return abandon('У прогона нет заявки в RD.');

  // Последний опрос упёрся в отказ по доступу: пробуем отмену ещё раз (доступ могли вернуть),
  // но коротко и без шума — не получилось, закрываем локально.
  const accessWasDenied = row.errorCode === RD_ACCESS_DENIED_CODE;
  try {
    const { status, xRequestId } = await createRdClient(config).cancelRequest(row.rdRequestId, {
      signal: AbortSignal.timeout(
        accessWasDenied ? rdRunTuning.bestEffortCancelMs : RD_JSON_WORST_CASE_MS,
      ),
    });
    await db
      .update(t)
      .set({
        cancelRequestedAt: sql`coalesce(${t.cancelRequestedAt}, now())`,
        // Следующее чтение прогона сразу спросит RD о состоянии.
        nextPollAt: sql`now()`,
        errorCode: null,
        errorMessage: null,
        lastXRequestId: xRequestId,
        ...(status ? { rdState: status.state, lastStatus: storableStatus(status.raw) } : {}),
      })
      .where(and(eq(t.id, runId), eq(t.phase, 'submitted')));
    log.info(
      {
        ...fields,
        request_id: row.rdRequestId,
        rd_state: status?.state ?? null,
        x_request_id: xRequestId,
      },
      'rd: отмена отправлена',
    );
  } catch (err) {
    if (!(err instanceof RdError)) throw err;
    if (isRdAccessDenied(err)) {
      return abandon(`RD отказал в доступе при отмене (${err.message}).`);
    }
    if (err.httpStatus === 404 && err.code === 'request_not_found') {
      await closeFinished(db, runId, {
        errorCode: 'request_not_found',
        errorMessage: `RD не знает такой заявки (${err.message}).`,
      });
      return reload(db, runId, config);
    }
    if (accessWasDenied) {
      return abandon(`RD по-прежнему не принимает отмену (${err.message}).`);
    }
    // RD недоступен (5xx, сеть, таймаут), а срок обработки у него давно вышел: заявка там уже
    // терминальна, теряется лишь результат, который не забрать, — не держим документ вечно.
    // 429 — RD жив, просто просит подождать: этот случай закрытием не решаем.
    if (err.httpStatus !== 429 && row.abandonable) {
      return abandon(`RD не отвечает на отмену (${err.message}), а срок обработки заявки вышел.`);
    }
    log.warn(
      {
        ...fields,
        request_id: row.rdRequestId,
        error_code: err.code,
        x_request_id: err.xRequestId,
      },
      'rd: отмена не удалась',
    );
    throw new RdRunError(
      'rd_cancel_failed',
      409,
      `Не удалось отправить отмену в RD: ${err.message}`,
      err.retryAfterSec,
    );
  }
  return reload(db, runId, config);
}

async function reload(
  db: Db,
  runId: string,
  config: ReturnType<typeof getRdConfig>,
): Promise<RdRunDetail> {
  const row = await loadRun(db, runId);
  if (!row) throw new RdRunError('run_not_found', 404, 'Прогон не найден');
  return toRunDetail(row, { config, currentHint: undefined });
}
