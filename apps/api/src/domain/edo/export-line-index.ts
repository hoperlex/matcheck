/**
 * Индекс строк УПД реестра ЭДО — `edo_export_document_lines` (миграция 0170).
 *
 * Строки реестра в БД не хранились: XML разбирается из S3 при каждом открытии
 * (linked-edo-items.ts). Лёгкому режиму ② и сверке нужен состав документа
 * (материалы / доп. расходы) без S3 — для этого здесь название, ПрТовРаб и
 * суммы каждой строки. Правило вида строки — domain/expenses/line-expense.ts;
 * индекс хранит факты XML, а не вывод правила, поэтому смена словаря его не
 * делает устаревшим.
 *
 * XML в реестре неизменяем, и индекс пишется один раз:
 *  - при приёме в реестр (`storeExportXml`);
 *  - лениво — после чтения строк для карточки или ②;
 *  - скриптом `scripts/edo-lines-backfill.ts` для принятых раньше.
 * Источник строк везде один — `fromParsed`/`readExportItems`, с теми же
 * пределами, что у карточки (размер файла, число строк): индекс совпадает с
 * тем, что видно в карточке. Документ сверх пределов не индексируется — его
 * состав остаётся неизвестным, как и в карточке.
 *
 * Запись идемпотентна: строки — `on conflict do nothing`, отметка
 * `lines_indexed_at` ставится только пустой. Сбой записи индекса не роняет
 * вызывающего (чтение карточки, приём в реестр): индекс — вспомогательный.
 */
import { sql as drSql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../../db/client.js';
import { edoExportDocumentLines } from '../../db/schema.js';
import {
  readExportItems,
  type ExportItemsSource,
  type LinkedEdoItem,
  type LinkedEdoItemsResult,
} from './linked-edo-items.js';

/** Число из разбора XML — в строку без арифметики (как `decString` тела 1С). */
function dec(value: number | null | undefined): string | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const text = String(value);
  if (!/e/i.test(text)) return text;
  return value.toFixed(10).replace(/0+$/, '').replace(/\.$/, '');
}

/** ПрТовРаб вне 1–5 в индекс не пишется (CHECK) — как «не заполнен». */
function itemKindOf(value: number | null): number | null {
  return value !== null && Number.isInteger(value) && value >= 1 && value <= 5 ? value : null;
}

export type ExportLineIndexRow = typeof edoExportDocumentLines.$inferInsert;

/** Строки разбора → строки индекса. Только при разобранном XML (ready/incomplete). */
export function indexRowsOf(
  exportDocumentId: string,
  items: readonly LinkedEdoItem[],
): ExportLineIndexRow[] {
  return items.map((item) => ({
    exportDocumentId,
    position: item.position,
    lineNo: item.lineNo,
    nameRaw: item.nameRaw,
    unit: item.unit,
    itemKind: itemKindOf(item.itemKind),
    sumExVat: dec(item.sumExVat),
    vatSum: dec(item.vatSum),
    sum: dec(item.sum),
  }));
}

/** Разобран ли XML: только тогда у результата есть строки для индекса. */
export function isIndexable(result: LinkedEdoItemsResult): boolean {
  return result.state === 'ready' || result.state === 'incomplete';
}

/** Пачка вставки: строк в УПД до UPD_PDF_MAX_ITEMS, параметров — по 9 на строку. */
const INSERT_CHUNK = 500;

/**
 * Записать индекс документа. Возвращает true, если отметку поставил этот вызов
 * (false — индекс уже был или документ не разобран). Строки и отметка — в одной
 * транзакции: отметка без строк означала бы «0 строк».
 */
export async function writeExportLineIndex(
  db: Db,
  exportDocumentId: string,
  result: LinkedEdoItemsResult,
): Promise<boolean> {
  if (!isIndexable(result)) return false;
  const rows = indexRowsOf(exportDocumentId, result.items);
  return db.transaction(async (tx) => {
    for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
      await tx
        .insert(edoExportDocumentLines)
        .values(rows.slice(i, i + INSERT_CHUNK))
        .onConflictDoNothing();
    }
    const marked = await tx.execute<{ id: string }>(drSql`
      update edo_export_documents
         set lines_indexed_at = clock_timestamp()
       where id = ${exportDocumentId} and lines_indexed_at is null
      returning id`);
    return marked.length > 0;
  });
}

/**
 * Ленивое заполнение после чтения строк (карточка, ②): без исключений — сбой
 * записи только в лог. `indexed` — отметка уже стоит, писать нечего.
 */
export async function indexExportLinesQuietly(
  db: Db,
  doc: { id: string; linesIndexedAt?: Date | string | null },
  result: LinkedEdoItemsResult,
  log: Pick<FastifyBaseLogger, 'warn'>,
): Promise<void> {
  if (doc.linesIndexedAt || !isIndexable(result)) return;
  try {
    await writeExportLineIndex(db, doc.id, result);
  } catch (err) {
    log.warn({ err, documentId: doc.id }, 'edo line index: write failed');
  }
}

// ───────────────────────────── Догрузка ─────────────────────────────────

export type LineIndexBackfillDeps = {
  db: Db;
  /** Чтение строк документа; по умолчанию `readExportItems` (S3, пределы карточки). */
  read?: (doc: ExportItemsSource) => Promise<LinkedEdoItemsResult>;
  log: Pick<FastifyBaseLogger, 'warn' | 'error'>;
  /** false — только посчитать, ничего не писать. */
  apply: boolean;
  /** Только документы, полученные за столько дней (по received_at, иначе created_at). */
  days?: number;
  /** Только документы этой учётки ЭДО; по умолчанию все. */
  accountId?: string;
  /** Не больше стольких документов за запуск. */
  limit?: number;
  /** Сколько файлов читать одновременно. */
  concurrency?: number;
  /** Пауза между пачками, мс — чтобы не давить на хранилище в рабочее время. */
  pauseMs?: number;
  signal?: AbortSignal;
  onProgress?: (report: LineIndexBackfillReport) => void;
};

export type LineIndexBackfillReport = {
  /** Документов без индекса, взятых в работу. */
  scanned: number;
  /** Индекс записан (при пробном подсчёте — был бы записан). */
  indexed: number;
  /** Строк в записанных индексах. */
  lines: number;
  /** Отметку поставил кто-то раньше (карточка, приём) — за время чтения. */
  alreadyIndexed: number;
  /** Не разобран или сверх пределов: состав остаётся неизвестным, повтор возьмёт снова. */
  skipped: Record<string, number>;
  failures: { id: string; reason: string }[];
  stopped: boolean;
};

const BATCH = 200;

type Candidate = { id: string; status: string; s3_key: string | null; size_bytes: number | null };

export async function backfillExportLineIndex(
  deps: LineIndexBackfillDeps,
): Promise<LineIndexBackfillReport> {
  const report: LineIndexBackfillReport = {
    scanned: 0,
    indexed: 0,
    lines: 0,
    alreadyIndexed: 0,
    skipped: {},
    failures: [],
    stopped: false,
  };
  const read =
    deps.read ??
    ((doc: ExportItemsSource) => readExportItems(doc, { log: deps.log as FastifyBaseLogger }));
  const limit = deps.limit ?? Number.POSITIVE_INFINITY;
  const concurrency = Math.max(1, deps.concurrency ?? 4);
  const since = deps.days
    ? drSql`and coalesce(received_at, created_at) >= now() - make_interval(days => ${deps.days})`
    : drSql``;
  const account = deps.accountId ? drSql`and edo_account_id = ${deps.accountId}::uuid` : drSql``;
  // Постранично по id: каждый документ — один раз за запуск, даже если он не
  // разобрался и остался под условием выборки.
  let afterId = '00000000-0000-0000-0000-000000000000';

  const one = async (row: Candidate): Promise<void> => {
    let result: LinkedEdoItemsResult;
    try {
      result = await read({
        id: row.id,
        status: row.status,
        s3Key: row.s3_key,
        sizeBytes: row.size_bytes,
      });
    } catch (err) {
      report.failures.push({
        id: row.id,
        reason: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (!isIndexable(result)) {
      report.skipped[result.state] = (report.skipped[result.state] ?? 0) + 1;
      if (result.state === 'storage_failed')
        report.failures.push({ id: row.id, reason: 'хранилище' });
      return;
    }
    if (!deps.apply) {
      report.indexed += 1;
      report.lines += result.items.length;
      return;
    }
    try {
      if (await writeExportLineIndex(deps.db, row.id, result)) {
        report.indexed += 1;
        report.lines += result.items.length;
      } else {
        report.alreadyIndexed += 1;
      }
    } catch (err) {
      report.failures.push({
        id: row.id,
        reason: `запись: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  };

  while (report.scanned < limit) {
    if (deps.signal?.aborted) {
      report.stopped = true;
      break;
    }
    const take = Math.min(BATCH, limit - report.scanned);
    const rows = (await deps.db.execute(drSql`
      select id::text as id, status, s3_key, size_bytes
        from edo_export_documents
       where status = 'stored' and s3_key is not null and lines_indexed_at is null
         and id > ${afterId}::uuid ${since} ${account}
       order by id
       limit ${take}`)) as unknown as Candidate[];
    if (rows.length === 0) break;
    afterId = rows[rows.length - 1]!.id;
    for (let i = 0; i < rows.length; i += concurrency) {
      if (deps.signal?.aborted) {
        report.stopped = true;
        break;
      }
      const slice = rows.slice(i, i + concurrency);
      await Promise.all(slice.map(one));
      report.scanned += slice.length;
    }
    deps.onProgress?.(report);
    if (report.stopped) break;
    if (deps.pauseMs) await new Promise((resolve) => setTimeout(resolve, deps.pauseMs));
  }
  return report;
}
