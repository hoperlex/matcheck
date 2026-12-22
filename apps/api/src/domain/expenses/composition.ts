/**
 * Состав юридических УПД пачкой — для ② диспетчера, карточки и сверки
 * (план temp/upd-additional-expenses, ред. 3, B1).
 *
 * Правило одно — `compositionOfLines` (marks.ts) от переданных строк и правок.
 * Здесь — только загрузка входа ПАЧКОЙ (индекс строк реестра, строки позиций
 * ручных и импортных УПД, правки — по одному запросу на всё множество
 * документов, не по запросу на документ) и выбор источника строк:
 *  - реестр: строки индекса (`edo_export_document_lines`); нет индекса —
 *    `unknown`. Свежепрочитанные строки XML (полный режим ②) вызывающий
 *    подставляет сам, они важнее индекса;
 *  - ручная и импортная УПД: сырые строки `source_document_items` (номер строки,
 *    ПрТовРаб, ключ `i<sha>` — как у `loadExpenseLines`), не строки тела для 1С.
 *    Пока УПД распознаётся или не распозналась — `unknown`, а не `empty`.
 */
import { and, asc, eq, inArray, isNotNull, or } from 'drizzle-orm';
import type { DocumentComposition, ExpenseMark } from '@matcheck/contracts';
import type { Db } from '../../db/client.js';
import {
  edoExportDocumentLines,
  edoExportDocuments,
  sourceDocumentItems,
  sourceDocuments,
  updLineExpenseMarks,
} from '../../db/schema.js';
import {
  compositionOfLines,
  type ExpenseDocRef,
  type ExpenseLineInput,
  type MarkInput,
} from './marks.js';

/** Статусы документа-источника, при которых строк ещё или уже нет: состав неизвестен. */
export const SOURCE_LINES_NOT_READY: readonly string[] = [
  'queued',
  'processing',
  'parse_failed',
  'archived',
];

/** Ключ документа в наборах: `edo:<id>` — реестр, `src:<id>` — документ-источник. */
export function docSetKey(ref: ExpenseDocRef): string {
  return ref.kind === 'export' ? `edo:${ref.id}` : `src:${ref.id}`;
}

export type MarkSets = ReadonlyMap<string, ReadonlyMap<string, MarkInput>>;
const NO_MARKS: ReadonlyMap<string, MarkInput> = new Map();

/** Правки документов одним запросом. Ключ набора — `docSetKey`, внутри — по ключу строки. */
export async function loadMarkSets(
  db: Pick<Db, 'select'>,
  ids: { exportIds: readonly string[]; sourceIds: readonly string[] },
): Promise<Map<string, Map<string, MarkInput>>> {
  const out = new Map<string, Map<string, MarkInput>>();
  const where = [
    ids.exportIds.length
      ? inArray(updLineExpenseMarks.exportDocumentId, [...ids.exportIds])
      : undefined,
    ids.sourceIds.length
      ? inArray(updLineExpenseMarks.sourceDocumentId, [...ids.sourceIds])
      : undefined,
  ].filter((c) => c !== undefined);
  if (where.length === 0) return out;
  const rows = await db
    .select({
      exportDocumentId: updLineExpenseMarks.exportDocumentId,
      sourceDocumentId: updLineExpenseMarks.sourceDocumentId,
      lineKey: updLineExpenseMarks.lineKey,
      nameRaw: updLineExpenseMarks.nameRaw,
      mark: updLineExpenseMarks.mark,
    })
    .from(updLineExpenseMarks)
    .where(or(...where));
  for (const r of rows) {
    const key = r.exportDocumentId ? `edo:${r.exportDocumentId}` : `src:${r.sourceDocumentId}`;
    const set = out.get(key) ?? new Map<string, MarkInput>();
    set.set(r.lineKey, { lineKey: r.lineKey, nameRaw: r.nameRaw, mark: r.mark as ExpenseMark });
    out.set(key, set);
  }
  return out;
}

/**
 * Строки индекса реестра одним запросом. В ответе только проиндексированные
 * документы (даже с нулём строк): нет записи — индекса нет, состав неизвестен.
 */
export async function loadIndexedLines(
  db: Pick<Db, 'select'>,
  exportIds: readonly string[],
): Promise<Map<string, ExpenseLineInput[]>> {
  const out = new Map<string, ExpenseLineInput[]>();
  if (exportIds.length === 0) return out;
  const rows = await db
    .select({
      documentId: edoExportDocuments.id,
      position: edoExportDocumentLines.position,
      lineNo: edoExportDocumentLines.lineNo,
      nameRaw: edoExportDocumentLines.nameRaw,
      unit: edoExportDocumentLines.unit,
      sum: edoExportDocumentLines.sum,
      itemKind: edoExportDocumentLines.itemKind,
    })
    .from(edoExportDocuments)
    .leftJoin(
      edoExportDocumentLines,
      eq(edoExportDocumentLines.exportDocumentId, edoExportDocuments.id),
    )
    .where(
      and(
        inArray(edoExportDocuments.id, [...exportIds]),
        isNotNull(edoExportDocuments.linesIndexedAt),
      ),
    )
    .orderBy(asc(edoExportDocuments.id), asc(edoExportDocumentLines.position));
  for (const r of rows) {
    const list = out.get(r.documentId) ?? [];
    if (r.position !== null && r.nameRaw !== null) {
      list.push({
        position: r.position,
        lineNo: r.lineNo,
        nameRaw: r.nameRaw,
        unit: r.unit,
        qty: null,
        sum: r.sum,
        itemKind: r.itemKind,
      });
    }
    out.set(r.documentId, list);
  }
  return out;
}

/** Сырая строка позиции документа-источника (`source_document_items`). */
export type SourceLineRow = {
  line_no: number | null;
  name_raw: string;
  qty: string | number | null;
  unit: string | null;
  sum: string | number | null;
  item_kind: number | null;
};

/**
 * Вход правила из сырых строк позиций — так же, как `loadExpenseLines`: номер
 * строки и ПрТовРаб из БД, а не строки тела для 1С (там номер подменён на
 * порядковый, а ПрТовРаб — `null`). Строки приходят в порядке `line_no, id`.
 */
export function sourceLineInputs(rows: readonly SourceLineRow[]): ExpenseLineInput[] {
  return rows.map((r, position) => ({
    position,
    lineNo: r.line_no,
    nameRaw: r.name_raw,
    unit: r.unit || null,
    qty: r.qty,
    sum: r.sum,
    itemKind: r.item_kind,
  }));
}

/** Состав документа реестра: свежие строки, иначе индекс, иначе `unknown`. */
export function exportComposition(
  id: string,
  lines: readonly ExpenseLineInput[] | null | undefined,
  indexLines: ReadonlyMap<string, readonly ExpenseLineInput[]>,
  marks: MarkSets,
): DocumentComposition {
  return compositionOfLines(
    { kind: 'export', id },
    lines ?? indexLines.get(id) ?? null,
    marks.get(`edo:${id}`) ?? NO_MARKS,
  );
}

/** Состав документа-источника по сырым строкам; не готов к чтению — `unknown`. */
export function sourceComposition(
  id: string,
  status: string | undefined,
  rows: readonly SourceLineRow[] | undefined,
  marks: MarkSets,
): DocumentComposition {
  if (status === undefined || SOURCE_LINES_NOT_READY.includes(status)) return 'unknown';
  return compositionOfLines(
    { kind: 'source', id },
    sourceLineInputs(rows ?? []),
    marks.get(`src:${id}`) ?? NO_MARKS,
  );
}

/**
 * Состав документов пачкой (три-четыре запроса на всё множество): индекс
 * реестра, статусы и позиции документов-источников, правки. Ключ ответа —
 * `docSetKey`. Для сверки и других мест, где строки XML не читаются.
 */
export async function loadDocumentCompositions(
  db: Pick<Db, 'select'>,
  ids: { exportIds: readonly string[]; sourceIds: readonly string[] },
): Promise<Map<string, DocumentComposition>> {
  const out = new Map<string, DocumentComposition>();
  const exportIds = [...new Set(ids.exportIds)];
  const sourceIds = [...new Set(ids.sourceIds)];
  if (exportIds.length === 0 && sourceIds.length === 0) return out;

  const indexLines = await loadIndexedLines(db, exportIds);
  const marks = await loadMarkSets(db, { exportIds, sourceIds });
  for (const id of exportIds) out.set(`edo:${id}`, exportComposition(id, null, indexLines, marks));

  if (sourceIds.length > 0) {
    const statuses = new Map(
      (
        await db
          .select({ id: sourceDocuments.id, status: sourceDocuments.status })
          .from(sourceDocuments)
          .where(inArray(sourceDocuments.id, sourceIds))
      ).map((r) => [r.id, r.status as string]),
    );
    const items = await db
      .select({
        sourceDocumentId: sourceDocumentItems.sourceDocumentId,
        line_no: sourceDocumentItems.lineNo,
        name_raw: sourceDocumentItems.nameRaw,
        qty: sourceDocumentItems.qty,
        unit: sourceDocumentItems.unit,
        sum: sourceDocumentItems.sum,
        item_kind: sourceDocumentItems.itemKind,
      })
      .from(sourceDocumentItems)
      .where(inArray(sourceDocumentItems.sourceDocumentId, sourceIds))
      .orderBy(
        asc(sourceDocumentItems.sourceDocumentId),
        asc(sourceDocumentItems.lineNo),
        asc(sourceDocumentItems.id),
      );
    const bySource = new Map<string, SourceLineRow[]>();
    for (const { sourceDocumentId, ...row } of items) {
      const list = bySource.get(sourceDocumentId) ?? [];
      list.push(row);
      bySource.set(sourceDocumentId, list);
    }
    for (const id of sourceIds) {
      out.set(`src:${id}`, sourceComposition(id, statuses.get(id), bySource.get(id), marks));
    }
  }
  return out;
}
