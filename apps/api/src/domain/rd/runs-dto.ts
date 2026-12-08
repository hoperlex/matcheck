// Строки прогона и заявок файлов → DTO окна. Здесь же списки колонок, которые читают
// все запросы: БЕЗ `result_raw` (тело результата OCR до 16 МБ с данными документа
// читается только маршрутом результата), вместо него — признак `hasResult`.
//
// RD OCR v1: прогон (`rd_extraction_requests`) — сводная запись (черновик, состав,
// проверки, фаза), а заявка RD — на КАЖДЫЙ файл (`rd_ocr_requests`). Состояние RD, ход
// опроса, результат и ошибки живут у файла; у прогона они только выводятся.
//
// В DTO никогда не попадают: токен, S3-ключи вложений, ссылки загрузки, ответ
// `POST /requests`. Ничего из этого в строках нет — а S3-ключ в составе файлов есть,
// поэтому состав переписывается поле за полем, а не отдаётся как есть.

import { asc, eq, inArray, sql } from 'drizzle-orm';
import type {
  RdCheck,
  RdFile,
  RdOcrRequest,
  RdRunDetail,
  RdRunSummary,
  RdRunsResponse,
} from '@matcheck/contracts';
import type { Db } from '../../db/client.js';
import { rdExtractionRequests as t, rdOcrRequests as o } from '../../db/schema.js';
import { getRdOrModel } from '../settings/app-settings.js';
import { evaluateCanSend } from './checks.js';
import type { RdConfig } from './config.js';
import { listExtractionsForRun } from './extractions-dto.js';
import { isOcrFileUsable, isOcrResultState, isRdRunOcrReady } from './ocr-ready.js';
import { loadRdDocKind, rdExtractionVerdict } from './or-verdict.js';
import { RD_DRAFT_MAX_AGE_HOURS, RD_OCR_ABANDON_AFTER_MINUTES } from './runs-errors.js';

/** Файл заявки в `rd_extraction_requests.files` (jsonb). `s3_key` — только у файлов «как есть». */
export type RdStoredFile = {
  file_index: number;
  name: string;
  mime: string;
  size: number;
  sha256: string;
  /** Листы исходного вложения, с 1. */
  pages: number[];
  /** Листов в файле заявки (по ним RD считает `max_pages`). */
  page_count: number;
  attachment_id: string;
  s3_key: string | null;
  /** true — вырезка листов PDF (байты в `rd_extraction_files`). */
  derived: boolean;
};

/** Колонки прогона для чтения: вычисляемые признаки считаются по часам БД. */
export const RUN_COLS = {
  id: t.id,
  sourceDocumentId: t.sourceDocumentId,
  phase: t.phase,
  externalRequestId: t.externalRequestId,
  files: t.files,
  checks: t.checks,
  sendLeaseUntil: t.sendLeaseUntil,
  cancelRequestedAt: t.cancelRequestedAt,
  errorCode: t.errorCode,
  errorMessage: t.errorMessage,
  createdAt: t.createdAt,
  submittedAt: t.submittedAt,
  finishedAt: t.finishedAt,
  // Часы БД, а не процесса: аренда и возраст черновика сравниваются с `now()` сервера БД.
  leaseLive: sql<boolean>`coalesce(${t.sendLeaseUntil} > now(), false)`,
  draftExpired: sql<boolean>`${t.createdAt} < now() - ${RD_DRAFT_MAX_AGE_HOURS}::int * interval '1 hour'`,
};

function selectRuns(db: Db) {
  return db.select(RUN_COLS).from(t);
}
export type RunRow = Awaited<ReturnType<ReturnType<typeof selectRuns>['limit']>>[number];

/** Колонки заявки файла для чтения: без `result_raw` (вместо него `hasResult`). */
export const OCR_COLS = {
  id: o.id,
  runId: o.runId,
  fileIndex: o.fileIndex,
  externalRequestId: o.externalRequestId,
  requestBody: o.requestBody,
  phase: o.phase,
  sendLeaseUntil: o.sendLeaseUntil,
  nextSendAt: o.nextSendAt,
  rdRequestId: o.rdRequestId,
  rdState: o.rdState,
  lastStatus: o.lastStatus,
  nextPollAt: o.nextPollAt,
  lastXRequestId: o.lastXRequestId,
  resultFetchAttempts: o.resultFetchAttempts,
  errorCode: o.errorCode,
  errorMessage: o.errorMessage,
  submittedAt: o.submittedAt,
  finishedAt: o.finishedAt,
  cancelRequestedAt: o.cancelRequestedAt,
  hasResult: sql<boolean>`${o.resultRaw} IS NOT NULL`,
  leaseLive: sql<boolean>`coalesce(${o.sendLeaseUntil} > now(), false)`,
  /** Отправлен давно (предел ожидания вышел): заявку можно закрыть локально, если RD не отвечает. */
  abandonable: sql<boolean>`coalesce(${o.submittedAt} < now() - ${RD_OCR_ABANDON_AFTER_MINUTES}::int * interval '1 minute', false)`,
};

function selectOcr(db: Db) {
  return db.select(OCR_COLS).from(o);
}
export type OcrRow = Awaited<ReturnType<ReturnType<typeof selectOcr>['limit']>>[number];

/** Строка прогона по id; нет — null. */
export async function loadRun(db: Db, runId: string): Promise<RunRow | null> {
  const [row] = await selectRuns(db).where(eq(t.id, runId)).limit(1);
  return row ?? null;
}

/** Заявки файлов прогона по `file_index`. */
export async function loadOcrRows(db: Db, runId: string): Promise<OcrRow[]> {
  return selectOcr(db).where(eq(o.runId, runId)).orderBy(asc(o.fileIndex));
}

/** Колонки списка прогонов документа: без файлов, тела запроса и результата. */
export const SUMMARY_COLS = {
  id: t.id,
  phase: t.phase,
  externalRequestId: t.externalRequestId,
  createdAt: t.createdAt,
  submittedAt: t.submittedAt,
  finishedAt: t.finishedAt,
  errorCode: t.errorCode,
};
export type SummaryRow = Pick<typeof t.$inferSelect, keyof typeof SUMMARY_COLS>;

/** Что нужно сводке прогона от строки заявки файла. */
export type OcrSummaryRow = Pick<
  OcrRow,
  'fileIndex' | 'phase' | 'rdState' | 'hasResult' | 'errorCode'
>;

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

/**
 * Сводка прогона по файлам.
 *  - `hasResult` — результат OCR сохранён хотя бы у одного файла (его можно забрать через
 *    `GET /runs/:id/result`; у `failed`/`canceled` после запуска это частичный результат);
 *  - `rdState` — у завершённого прогона: у всех файлов годный результат (`isOcrFileUsable`) —
 *    `completed` (если хоть у одного `completed_with_issues`, то он); не годен хоть один файл —
 *    null: это не состояние RD, подпись — по коду прогона (`ocr_incomplete` или код файла). Это же
 *    у файла `completed*` без сохранённого или без разобранного результата. Если результата нет ни
 *    у одного файла из-за исхода RD (`failed`, `canceled`, `expired`) — состояние первого файла;
 *    закрыт локально — null.
 *    У идущего прогона сводного состояния нет — состояния файлов в `ocrRequests`.
 */
export function summarizeRun(
  phase: string,
  rows: readonly OcrSummaryRow[],
): { hasResult: boolean; rdState: string | null } {
  const hasResult = rows.some((r) => r.hasResult);
  if (phase !== 'finished' || rows.length === 0) return { hasResult, rdState: null };
  const sorted = [...rows].sort((a, b) => a.fileIndex - b.fileIndex);
  const usable = sorted.filter((r) => isOcrFileUsable(r));
  if (usable.length === sorted.length) {
    const issues = sorted.some((r) => r.rdState === 'completed_with_issues');
    return { hasResult, rdState: issues ? 'completed_with_issues' : 'completed' };
  }
  if (usable.length > 0) return { hasResult, rdState: null };
  // Ни одного годного: состояние RD первого файла (failed / canceled / expired). `completed*` у
  // негодного файла (результат не забран или не разобран) — не итог RD, а наш отказ: состояния нет.
  const first = sorted[0]!;
  return { hasResult, rdState: isOcrResultState(first.rdState) ? null : first.rdState };
}

export function toRunSummary(row: SummaryRow, files: readonly OcrSummaryRow[]): RdRunSummary {
  const sum = summarizeRun(row.phase, files);
  return {
    id: row.id,
    phase: row.phase,
    rdState: sum.rdState,
    externalRequestId: row.externalRequestId,
    createdAt: row.createdAt.toISOString(),
    submittedAt: iso(row.submittedAt),
    finishedAt: iso(row.finishedAt),
    errorCode: row.errorCode,
    hasResult: sum.hasResult,
  };
}

/** Список прогонов документа: сводки считаются по заявкам файлов (один запрос на все прогоны). */
export async function toRunsResponse(
  db: Db,
  config: RdConfig,
  rows: SummaryRow[],
): Promise<RdRunsResponse> {
  const byRun = new Map<string, OcrSummaryRow[]>();
  if (rows.length > 0) {
    const fileRows = await db
      .select({
        runId: o.runId,
        fileIndex: o.fileIndex,
        phase: o.phase,
        rdState: o.rdState,
        errorCode: o.errorCode,
        hasResult: sql<boolean>`${o.resultRaw} IS NOT NULL`,
      })
      .from(o)
      .where(
        inArray(
          o.runId,
          rows.map((r) => r.id),
        ),
      );
    for (const f of fileRows) {
      const list = byRun.get(f.runId) ?? [];
      list.push(f);
      byRun.set(f.runId, list);
    }
  }
  return {
    configured: config.configured,
    configError: config.error,
    runs: rows.map((r) => toRunSummary(r, byRun.get(r.id) ?? [])),
  };
}

function storedFiles(row: Pick<RunRow, 'files'>): RdStoredFile[] {
  return (Array.isArray(row.files) ? (row.files as unknown as RdStoredFile[]) : [])
    .slice()
    .sort((a, b) => a.file_index - b.file_index);
}

/** Файлы для окна: S3-ключ и прочее лишнее не переносим. */
function toRdFiles(row: RunRow): RdFile[] {
  return storedFiles(row).map((f) => ({
    fileIndex: f.file_index,
    name: f.name,
    mime: f.mime,
    size: f.size,
    sha256: f.sha256,
    pages: f.pages,
    attachmentId: f.attachment_id,
    method: f.derived ? ('cut' as const) : ('as_is' as const),
  }));
}

/** Имя файла заявки по `file_index` — для текстов ошибок. */
export function storedFileName(
  row: Pick<RunRow, 'files'>,
  fileIndex: number | null,
): string | null {
  if (fileIndex === null) return null;
  return storedFiles(row).find((f) => f.file_index === fileIndex)?.name ?? null;
}

/** Можно ли сейчас отправить и, если нет, почему. */
export function sendVerdict(
  row: RunRow,
  config: RdConfig,
): { canSend: boolean; reason: string | null } {
  if (row.phase === 'submitted') return { canSend: false, reason: 'Прогон уже отправлен в RD' };
  if (row.phase === 'finished') {
    return { canSend: false, reason: 'Прогон завершён — соберите новое превью' };
  }
  if (row.leaseLive) return { canSend: false, reason: 'Уже отправляется' };
  if (row.draftExpired) {
    return { canSend: false, reason: 'Черновику больше 24 часов — пересоберите превью' };
  }
  if (!config.configured) return { canSend: false, reason: config.error };
  const verdict = evaluateCanSend((row.checks ?? []) as RdCheck[]);
  if (!verdict.canSend) return verdict;
  if (storedFiles(row).length === 0) {
    return { canSend: false, reason: 'В заявке нет файлов' };
  }
  return { canSend: true, reason: null };
}

export function toOcrRequest(r: OcrRow): RdOcrRequest {
  return {
    fileIndex: r.fileIndex,
    phase: r.phase,
    externalRequestId: r.externalRequestId,
    requestBody: r.requestBody,
    rdRequestId: r.rdRequestId,
    rdState: r.rdState,
    lastStatus: r.lastStatus ?? null,
    nextSendAt: iso(r.nextSendAt),
    nextPollAt: iso(r.nextPollAt),
    lastXRequestId: r.lastXRequestId,
    errorCode: r.errorCode,
    errorMessage: r.errorMessage,
    hasResult: r.hasResult,
    submittedAt: iso(r.submittedAt),
    finishedAt: iso(r.finishedAt),
    cancelRequestedAt: iso(r.cancelRequestedAt),
  };
}

/** Ближайший срок следующего опроса среди заявок файлов; нет — null. */
function earliestPoll(rows: readonly OcrRow[]): Date | null {
  let min: Date | null = null;
  for (const r of rows) {
    if (r.phase !== 'submitted' || !r.nextPollAt) continue;
    if (!min || r.nextPollAt < min) min = r.nextPollAt;
  }
  return min;
}

/**
 * DTO прогона целиком: превью (тела `POST` по файлам, состав, проверки), заявки файлов,
 * вердикт извлечения, попытки извлечения, готовность OCR. Результатов в нём нет —
 * отдельным запросом `GET /runs/:id/result`.
 */
export async function buildRunDetail(db: Db, row: RunRow, config: RdConfig): Promise<RdRunDetail> {
  const ocrRows = await loadOcrRows(db, row.id);
  const [docKind, model, extractions] = await Promise.all([
    loadRdDocKind(db, row.sourceDocumentId),
    getRdOrModel(),
    listExtractionsForRun(row.id, db),
  ]);
  const stored = storedFiles(row);
  const verdict = sendVerdict(row, config);
  const sum = summarizeRun(row.phase, ocrRows);
  const isDraft = row.phase === 'draft';
  return {
    id: row.id,
    phase: row.phase,
    rdState: sum.rdState,
    externalRequestId: row.externalRequestId,
    createdAt: row.createdAt.toISOString(),
    submittedAt: iso(row.submittedAt),
    finishedAt: iso(row.finishedAt),
    errorCode: row.errorCode,
    hasResult: sum.hasResult,
    sourceDocumentId: row.sourceDocumentId,
    files: toRdFiles(row),
    checks: (row.checks ?? []) as RdCheck[],
    canSend: verdict.canSend,
    sendBlockedReason: verdict.canSend ? null : verdict.reason,
    sendInProgress:
      (isDraft && row.leaseLive) || ocrRows.some((r) => r.phase === 'pending' && r.leaseLive),
    draftExpired: isDraft && row.draftExpired,
    // Заявка RD — на файл: `request_id`, статус, тело `POST`, `X-Request-ID` — в `ocrRequests`.
    nextPollAt: iso(earliestPoll(ocrRows)),
    cancelRequestedAt: iso(row.cancelRequestedAt),
    errorMessage: row.errorMessage,
    rdHost: config.configured ? config.host : null,
    ocrRequests: ocrRows.map(toOcrRequest),
    extraction: rdExtractionVerdict({
      docKind,
      pageCount: stored.reduce((n, f) => n + f.page_count, 0),
      model,
    }),
    extractions,
    ocrReady: isRdRunOcrReady(
      stored.map((f) => ({ fileIndex: f.file_index })),
      ocrRows,
    ).ready,
  };
}
