/**
 * Ручные правки диспетчера «вид доп. услуги / это материал» у строк юридической
 * УПД (`upd_line_expense_marks`, миграция 0170) и вид строк с их учётом.
 *
 * Правка — свойство документа, не приёмки: общая УПД нескольких машин размечена
 * одинаково. Ключ строки:
 *  - УПД реестра — `p<position>`: XML неизменяем, порядок строк стабилен;
 *  - позиции `source_document_items` (ручная УПД, карточка Диадока) —
 *    `i<sha256 содержимого>`: позиции пересоздаются при перераспознавании и
 *    правке карточки, id нестабильны. Пересоздание с тем же содержимым правку
 *    сохраняет; изменение строки — снимает (правка не применяется).
 * Версия документа — то, что видел диспетчер: у реестра `content_sha256`, у
 * позиций — отпечаток всех ключей по порядку. Запись правки сверяет версию и
 * отвечает конфликтом, если документ успел измениться.
 *
 * Правка применяется, только если название строки совпало с записанным
 * (`name_raw`): защита от сдвига строк у позиций с одинаковым содержимым.
 */
import { createHash } from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import type { ExpenseKind, ExpenseMark } from '@matcheck/contracts';
import type { Db } from '../../db/client.js';
import {
  edoExportDocumentLines,
  edoExportDocuments,
  sourceDocumentItems,
  updLineExpenseMarks,
  users,
} from '../../db/schema.js';
import {
  autoExpense,
  documentComposition,
  effectiveExpense,
  type AutoExpense,
  type DocumentComposition,
  type EffectiveExpense,
} from './line-expense.js';

export type ExpenseDocRef = { kind: 'export'; id: string } | { kind: 'source'; id: string };

/** Строка документа — то, что нужно правилу и ключу. Числа — как в источнике. */
export type ExpenseLineInput = {
  position: number;
  lineNo: number | null;
  nameRaw: string;
  unit: string | null;
  qty: number | string | null;
  sum: number | string | null;
  itemKind: number | null;
};

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Число из БД ("12.5000") и из разбора (12.5) — в одну запись. */
function num(value: number | string | null): string {
  if (value === null || value === '') return '';
  const n = Number(value);
  return Number.isFinite(n) ? String(n) : String(value);
}

/** Ключ строки: позиция у реестра, отпечаток содержимого у позиций. */
export function expenseLineKey(ref: ExpenseDocRef, line: ExpenseLineInput): string {
  if (ref.kind === 'export') return `p${line.position}`;
  return `i${sha256(
    [
      num(line.lineNo),
      line.nameRaw.trim(),
      (line.unit ?? '').trim(),
      num(line.qty),
      num(line.sum),
    ].join('\u001f'),
  )}`;
}

/** Версия позиций документа: ключи всех строк по порядку. */
export function sourceDocumentVersion(keys: readonly string[]): string {
  return `s${sha256(keys.join('\n'))}`;
}

export type StoredMark = {
  lineKey: string;
  nameRaw: string;
  mark: ExpenseMark;
  setByUserId: string | null;
  setByName: string | null;
  setAt: Date;
};

const refColumn = (ref: ExpenseDocRef) =>
  ref.kind === 'export'
    ? updLineExpenseMarks.exportDocumentId
    : updLineExpenseMarks.sourceDocumentId;

/** Правки документа по ключу строки. */
export async function loadExpenseMarks(
  db: Pick<Db, 'select'>,
  ref: ExpenseDocRef,
): Promise<Map<string, StoredMark>> {
  const rows = await db
    .select({
      lineKey: updLineExpenseMarks.lineKey,
      nameRaw: updLineExpenseMarks.nameRaw,
      mark: updLineExpenseMarks.mark,
      setByUserId: updLineExpenseMarks.setByUserId,
      setByName: users.fullName,
      setByEmail: users.email,
      setAt: updLineExpenseMarks.setAt,
    })
    .from(updLineExpenseMarks)
    .leftJoin(users, eq(users.id, updLineExpenseMarks.setByUserId))
    .where(eq(refColumn(ref), ref.id));
  return new Map(
    rows.map((r) => [
      r.lineKey,
      {
        lineKey: r.lineKey,
        nameRaw: r.nameRaw,
        mark: r.mark as ExpenseMark,
        setByUserId: r.setByUserId,
        setByName: r.setByName || r.setByEmail || null,
        setAt: r.setAt,
      },
    ]),
  );
}

export type LineExpenseView = {
  key: string;
  auto: AutoExpense | null;
  mark: { mark: ExpenseMark; by: string | null; at: string } | null;
  effective: EffectiveExpense | null;
};

/** Вид строк с учётом правок. Правка с чужим названием не применяется. */
export function viewExpenseLines(
  ref: ExpenseDocRef,
  lines: readonly ExpenseLineInput[],
  marks: ReadonlyMap<string, StoredMark>,
): LineExpenseView[] {
  return lines.map((line) => {
    const key = expenseLineKey(ref, line);
    const auto = autoExpense({ name: line.nameRaw, itemKind: line.itemKind });
    const stored = marks.get(key);
    const mark = stored && stored.nameRaw.trim() === line.nameRaw.trim() ? stored : null;
    return {
      key,
      auto,
      mark: mark ? { mark: mark.mark, by: mark.setByName, at: mark.setAt.toISOString() } : null,
      effective: effectiveExpense(auto, mark?.mark),
    };
  });
}

export function compositionOf(views: readonly LineExpenseView[] | null): DocumentComposition {
  return documentComposition(views ? views.map((v) => v.effective) : null);
}

/** Строки документа из БД: индекс реестра или позиции. null — реестр не индексирован. */
export async function loadExpenseLines(
  db: Pick<Db, 'select'>,
  ref: ExpenseDocRef,
): Promise<ExpenseLineInput[] | null> {
  if (ref.kind === 'export') {
    const [doc] = await db
      .select({ indexedAt: edoExportDocuments.linesIndexedAt })
      .from(edoExportDocuments)
      .where(eq(edoExportDocuments.id, ref.id))
      .limit(1);
    if (!doc?.indexedAt) return null;
    const rows = await db
      .select({
        position: edoExportDocumentLines.position,
        lineNo: edoExportDocumentLines.lineNo,
        nameRaw: edoExportDocumentLines.nameRaw,
        unit: edoExportDocumentLines.unit,
        sum: edoExportDocumentLines.sum,
        itemKind: edoExportDocumentLines.itemKind,
      })
      .from(edoExportDocumentLines)
      .where(eq(edoExportDocumentLines.exportDocumentId, ref.id))
      .orderBy(asc(edoExportDocumentLines.position));
    return rows.map((r) => ({ ...r, qty: null }));
  }
  const rows = await db
    .select({
      lineNo: sourceDocumentItems.lineNo,
      nameRaw: sourceDocumentItems.nameRaw,
      unit: sourceDocumentItems.unit,
      qty: sourceDocumentItems.qty,
      sum: sourceDocumentItems.sum,
      itemKind: sourceDocumentItems.itemKind,
    })
    .from(sourceDocumentItems)
    .where(eq(sourceDocumentItems.sourceDocumentId, ref.id))
    .orderBy(asc(sourceDocumentItems.lineNo), asc(sourceDocumentItems.id));
  return rows.map((r, position) => ({ ...r, position, unit: r.unit || null }));
}

/**
 * Записать правку строки (null — снять). Идемпотентно: та же правка с тем же
 * названием уже стоит — ничего не пишется (ни автор, ни время). Возвращает
 * true, если в БД что-то изменилось. Вызывать в транзакции под блокировкой
 * приёмок документа.
 */
export async function writeExpenseMark(
  tx: Pick<Db, 'select' | 'insert' | 'update' | 'delete'>,
  ref: ExpenseDocRef,
  line: { key: string; nameRaw: string },
  mark: ExpenseMark | null,
  userId: string | null,
): Promise<boolean> {
  const where = and(eq(refColumn(ref), ref.id), eq(updLineExpenseMarks.lineKey, line.key));
  const [current] = await tx
    .select({ mark: updLineExpenseMarks.mark, nameRaw: updLineExpenseMarks.nameRaw })
    .from(updLineExpenseMarks)
    .where(where)
    .limit(1);
  if (mark === null) {
    if (!current) return false;
    await tx.delete(updLineExpenseMarks).where(where);
    return true;
  }
  if (current && current.mark === mark && current.nameRaw === line.nameRaw) return false;
  if (current) {
    await tx
      .update(updLineExpenseMarks)
      .set({ mark, nameRaw: line.nameRaw, setByUserId: userId, setAt: new Date() })
      .where(where);
    return true;
  }
  await tx.insert(updLineExpenseMarks).values({
    exportDocumentId: ref.kind === 'export' ? ref.id : null,
    sourceDocumentId: ref.kind === 'source' ? ref.id : null,
    lineKey: line.key,
    nameRaw: line.nameRaw,
    mark,
    setByUserId: userId,
  });
  return true;
}

/** Снять все правки документа («Как определено автоматически» для всей УПД). Возвращает true, если было что снимать. */
export async function clearExpenseMarks(
  tx: Pick<Db, 'delete'>,
  ref: ExpenseDocRef,
): Promise<boolean> {
  const removed = await tx
    .delete(updLineExpenseMarks)
    .where(eq(refColumn(ref), ref.id))
    .returning({ id: updLineExpenseMarks.id });
  return removed.length > 0;
}

/**
 * Правки для действия «вся УПД»: `expenses` — строкам, которые сейчас не
 * расход, вид `kind` (строки-расходы сохраняют свой); `materials` — всем
 * строкам «материал». Возвращает пары (строка → правка) для записи.
 */
export function bulkMarks(
  views: readonly LineExpenseView[],
  action: 'expenses' | 'materials',
  kind: ExpenseKind,
): { key: string; mark: ExpenseMark }[] {
  if (action === 'materials') return views.map((v) => ({ key: v.key, mark: 'material' as const }));
  return views.filter((v) => v.effective === null).map((v) => ({ key: v.key, mark: kind }));
}

export type DocumentExpenseView = {
  /** null — строки не разобраны: правка невозможна, тип неизвестен. */
  documentVersion: string | null;
  composition: DocumentComposition;
  views: LineExpenseView[];
};

/**
 * Вид строк для ответа «строки УПД» (GET …/items): по разобранным строкам и
 * правкам документа. `exportSha256` — версия УПД реестра (`content_sha256`).
 */
export async function documentExpenseView(
  db: Pick<Db, 'select'>,
  ref: ExpenseDocRef,
  lines: readonly ExpenseLineInput[] | null,
  exportSha256: string | null,
): Promise<DocumentExpenseView> {
  if (lines === null) return { documentVersion: null, composition: 'unknown', views: [] };
  const views = viewExpenseLines(ref, lines, await loadExpenseMarks(db, ref));
  const documentVersion =
    ref.kind === 'export' ? exportSha256 : sourceDocumentVersion(views.map((v) => v.key));
  return { documentVersion, composition: compositionOf(views), views };
}
