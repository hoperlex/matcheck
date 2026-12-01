// Строка прогона → DTO окна. Здесь же список колонок, который читают все
// запросы прогона: БЕЗ `result_raw` (тело результата до 32 МБ с данными документа
// читается только маршрутом результата), вместо него — признак `hasResult`.
//
// В DTO никогда не попадают: токен, S3-ключи вложений, ссылки загрузки, ответ
// `POST /requests`. Ничего из этого в строке прогона и нет — а S3-ключ в составе
// файлов есть, поэтому состав переписывается поле за полем, а не отдаётся как есть.

import { eq, sql } from 'drizzle-orm';
import type {
  RdCheck,
  RdFile,
  RdRunDetail,
  RdRunSummary,
  RdRunsResponse,
} from '@matcheck/contracts';
import type { Db } from '../../db/client.js';
import { rdExtractionRequests as t } from '../../db/schema.js';
import { evaluateCanSend } from './checks.js';
import type { RdConfig } from './config.js';
import { RD_ABANDON_AFTER_MINUTES, RD_DRAFT_MAX_AGE_HOURS } from './runs-errors.js';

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

/** Колонки прогона для чтения: всё, кроме `result_raw`, плюс вычисляемые по часам БД признаки. */
export const RUN_COLS = {
  id: t.id,
  sourceDocumentId: t.sourceDocumentId,
  phase: t.phase,
  externalRequestId: t.externalRequestId,
  rdRequestId: t.rdRequestId,
  requestBody: t.requestBody,
  promptHint: t.promptHint,
  files: t.files,
  checks: t.checks,
  sendLeaseUntil: t.sendLeaseUntil,
  cancelRequestedAt: t.cancelRequestedAt,
  rdState: t.rdState,
  lastStatus: t.lastStatus,
  nextPollAt: t.nextPollAt,
  errorCode: t.errorCode,
  errorMessage: t.errorMessage,
  lastXRequestId: t.lastXRequestId,
  resultFetchAttempts: t.resultFetchAttempts,
  createdAt: t.createdAt,
  submittedAt: t.submittedAt,
  finishedAt: t.finishedAt,
  hasResult: sql<boolean>`${t.resultRaw} IS NOT NULL`,
  // Часы БД, а не процесса: аренда и возраст черновика сравниваются с `now()` сервера БД.
  leaseLive: sql<boolean>`coalesce(${t.sendLeaseUntil} > now(), false)`,
  /** Отправлен давно (срок RD + запас вышел): прогон можно закрыть локально, если RD не отвечает. */
  abandonable: sql<boolean>`coalesce(${t.submittedAt} < now() - ${RD_ABANDON_AFTER_MINUTES}::int * interval '1 minute', false)`,
  draftExpired: sql<boolean>`${t.createdAt} < now() - ${RD_DRAFT_MAX_AGE_HOURS}::int * interval '1 hour'`,
};

function selectRuns(db: Db) {
  return db.select(RUN_COLS).from(t);
}
export type RunRow = Awaited<ReturnType<ReturnType<typeof selectRuns>['limit']>>[number];

/** Колонки списка прогонов документа: без файлов, тела запроса и результата. */
export const SUMMARY_COLS = {
  id: t.id,
  phase: t.phase,
  rdState: t.rdState,
  externalRequestId: t.externalRequestId,
  createdAt: t.createdAt,
  submittedAt: t.submittedAt,
  finishedAt: t.finishedAt,
  errorCode: t.errorCode,
  // Признак, не тело: `result_raw` в список не читается.
  hasResult: sql<boolean>`${t.resultRaw} IS NOT NULL`,
};
export type SummaryRow = Pick<
  typeof t.$inferSelect,
  Exclude<keyof typeof SUMMARY_COLS, 'hasResult'>
> & {
  hasResult: boolean;
};

/** Строка прогона по id; нет — null. */
export async function loadRun(db: Db, runId: string): Promise<RunRow | null> {
  const [row] = await selectRuns(db).where(eq(t.id, runId)).limit(1);
  return row ?? null;
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

export function toRunSummary(row: SummaryRow): RdRunSummary {
  return {
    id: row.id,
    phase: row.phase,
    rdState: row.rdState,
    externalRequestId: row.externalRequestId,
    createdAt: row.createdAt.toISOString(),
    submittedAt: iso(row.submittedAt),
    finishedAt: iso(row.finishedAt),
    errorCode: row.errorCode,
    hasResult: row.hasResult,
  };
}

export function toRunsResponse(config: RdConfig, rows: SummaryRow[]): RdRunsResponse {
  return {
    configured: config.configured,
    configError: config.error,
    runs: rows.map(toRunSummary),
  };
}

function storedFiles(row: RunRow): RdStoredFile[] {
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
  const list = Array.isArray(row.files) ? (row.files as unknown as RdStoredFile[]) : [];
  return list.find((f) => f.file_index === fileIndex)?.name ?? null;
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
  if (row.requestBody === '' || storedFiles(row).length === 0) {
    return { canSend: false, reason: 'В заявке нет файлов' };
  }
  return { canSend: true, reason: null };
}

/**
 * DTO прогона. `currentHint` — подсказка из «Настроек» СЕЙЧАС; нужна только
 * черновику (undefined — не сравниваем, `promptHintChanged: false`).
 */
export function toRunDetail(
  row: RunRow,
  ctx: { config: RdConfig; currentHint: string | null | undefined },
): RdRunDetail {
  const verdict = sendVerdict(row, ctx.config);
  const isDraft = row.phase === 'draft';
  return {
    ...toRunSummary(row),
    sourceDocumentId: row.sourceDocumentId,
    requestBody: row.requestBody,
    promptHint: row.promptHint,
    files: toRdFiles(row),
    checks: (row.checks ?? []) as RdCheck[],
    canSend: verdict.canSend,
    sendBlockedReason: verdict.canSend ? null : verdict.reason,
    sendInProgress: isDraft && row.leaseLive,
    promptHintChanged:
      isDraft && ctx.currentHint !== undefined && (row.promptHint ?? null) !== ctx.currentHint,
    draftExpired: isDraft && row.draftExpired,
    rdRequestId: row.rdRequestId,
    lastStatus: row.lastStatus ?? null,
    nextPollAt: iso(row.nextPollAt),
    cancelRequestedAt: iso(row.cancelRequestedAt),
    errorMessage: row.errorMessage,
    lastXRequestId: row.lastXRequestId,
    rdHost: ctx.config.configured ? ctx.config.host : null,
  };
}
