import { eq, sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../../db/client.js';
import { edoExportDocuments, sourceDocuments } from '../../db/schema.js';
import { readExportItems } from '../edo/linked-edo-items.js';
import { isServiceItemKind } from './row-key.js';
import { linesSignatureSql } from './signature.js';
import type { Claimed } from './store.js';

/**
 * Строки захваченного документа для автокатегоризации (план «Автокатегоризация УПД»,
 * разделы 3.4 и 4, шаг 3).
 *
 * Два вида документов:
 *  - `edo:` — УПД из реестра ЭДО: XML из S3 тем же разбором, что и портал (`readExportItems`,
 *    срок 15 с внутри); признак «услуга» — ПрТовРаб 2/3 (`isServiceItemKind`);
 *  - `src:` — ручная УПД (0165) и импортированная карточка Диадока: позиции из
 *    `source_document_items`. Признак «услуга» — ПрТовРаб позиции (`item_kind`, 0170), если он
 *    есть (ручная XML-УПД, карточка Диадока); у позиций без признака (скан, правка) строки идут в
 *    модель (решение В2).
 *
 * Сбой документа — значение результата, а не исключение: исполнитель по нему решает, что
 * записать (отложить, закрыть без строк, повторить). Исключение — только ошибка БД.
 */

/** Строка документа: то, что видит модель, и признак «услуга» (ПрТовРаб 2 / 3). */
export type DocumentLine = { name: string; unit: string | null; service: boolean };

export type DocumentLinesResult =
  /** Строки есть. `linesSignature` — только у `src:` (подпись набора строк, см. `signature.ts`). */
  | { kind: 'lines'; lines: DocumentLine[]; linesSignature: string | null }
  /** Ручная УПД ещё распознаётся (`queued` / `processing`): вернуться позже, попытка не считается. */
  | { kind: 'postpone' }
  /**
   * Строк нет и не будет, пока документ не изменится: XML не разобран или больше предела,
   * УПД не распознана или в архиве, строк ноль, документа уже нет. `linesSignature` у `src:` —
   * подпись набора строк на момент чтения: с ней закрытый документ не поднимется обходом
   * подписей, пока строки не изменятся. У `edo:` — `undefined` (подпись не ведётся).
   */
  | { kind: 'skipped'; reason: string; linesSignature?: string | null }
  /** Хранилище не отдало XML (сбой S3, срок чтения): повторить по расписанию. */
  | { kind: 'retry'; errorCode: 'storage_failed' };

const asRows = <T>(result: unknown): T[] => Array.from(result as ArrayLike<T>);

/** Строки реестра ЭДО: S3 → разбор XML → строки. */
async function readExportLines(
  db: Db,
  exportDocumentId: string,
  log: FastifyBaseLogger,
): Promise<DocumentLinesResult> {
  const [doc] = await db
    .select({
      id: edoExportDocuments.id,
      status: edoExportDocuments.status,
      s3Key: edoExportDocuments.s3Key,
      sizeBytes: edoExportDocuments.sizeBytes,
    })
    .from(edoExportDocuments)
    .where(eq(edoExportDocuments.id, exportDocumentId))
    .limit(1);
  if (!doc) return { kind: 'skipped', reason: 'document_missing' };

  const result = await readExportItems(doc, { log });
  if (result.state === 'storage_failed') return { kind: 'retry', errorCode: 'storage_failed' };
  // `incomplete` — только замечания к качеству (суммы, количества): строки при этом есть.
  if (result.state !== 'ready' && result.state !== 'incomplete') {
    return { kind: 'skipped', reason: result.state };
  }
  if (result.items.length === 0) return { kind: 'skipped', reason: 'no_lines' };
  return {
    kind: 'lines',
    lines: result.items.map((item) => ({
      name: item.nameRaw,
      unit: item.unit,
      service: isServiceItemKind(item.itemKind),
    })),
    linesSignature: null,
  };
}

/** Ручная УПД и карточка Диадока: статус документа и позиции вместе с подписью. */
async function readSourceLines(db: Db, sourceDocumentId: string): Promise<DocumentLinesResult> {
  const [doc] = await db
    .select({ status: sourceDocuments.status })
    .from(sourceDocuments)
    .where(eq(sourceDocuments.id, sourceDocumentId))
    .limit(1);
  if (!doc) return { kind: 'skipped', reason: 'document_missing' };
  if (doc.status === 'queued' || doc.status === 'processing') return { kind: 'postpone' };

  // Строки и подпись — ОДНИМ запросом: общий снимок. Две отдельные выборки разошлись бы, если
  // позиции правят между ними, и обход подписей поднял бы документ без причины. Класс статуса в
  // подписи — по статусу, от которого зависит решение ниже (`doc.status`, первый запрос), а не по
  // статусу из этого запроса: если распознавание закончилось между ними (parse_failed → parsed с
  // новыми позициями), документ закроется skipped с подписью «не читается», а живая подпись уже
  // «читается» — она устарела, и обход вернёт документ в течение минуты. Иначе подпись совпала бы
  // с живой, и строки остались бы без категорий навсегда.
  const rows = asRows<{
    name_raw: string;
    unit: string | null;
    item_kind: number | null;
    signature: string | null;
  }>(
    await db.execute(sql`
      WITH items AS MATERIALIZED (
        SELECT name_raw, unit, item_kind, line_no, id
          FROM source_document_items
         WHERE source_document_id = ${sourceDocumentId})
      SELECT i.name_raw, i.unit, i.item_kind,
             (SELECT ${linesSignatureSql('x', sql`${doc.status}::text`)} FROM items x) AS signature
        FROM items i
       ORDER BY i.line_no, i.id`),
  );
  const linesSignature = rows[0]?.signature ?? null;

  // Не распознана или в архиве — строк для модели нет, но подпись фиксируем: иначе обход
  // подписей возвращал бы архивную УПД с позициями в очередь каждую минуту.
  if (doc.status === 'parse_failed' || doc.status === 'archived') {
    return { kind: 'skipped', reason: doc.status, linesSignature };
  }
  if (rows.length === 0) return { kind: 'skipped', reason: 'no_lines', linesSignature };
  return {
    kind: 'lines',
    lines: rows.map((r) => ({
      name: r.name_raw,
      // Единица позиции карточки не бывает NULL, но пустая — это «нет единицы».
      unit: r.unit ? r.unit : null,
      // ПрТовРаб ручной XML-УПД и карточки Диадока (0170): 2 / 3 — услуга, как у строк реестра.
      // NULL (распознанный скан, правка позиции) — не услуга. Ключ тот же, что у портала и ②.
      service: isServiceItemKind(r.item_kind),
    })),
    linesSignature,
  };
}

/** Читает строки захваченного документа (см. описание модуля). */
export async function readDocumentLines(
  db: Db,
  claimed: Pick<Claimed, 'exportDocumentId' | 'sourceDocumentId'>,
  log: FastifyBaseLogger,
): Promise<DocumentLinesResult> {
  if (claimed.exportDocumentId) return readExportLines(db, claimed.exportDocumentId, log);
  if (claimed.sourceDocumentId) return readSourceLines(db, claimed.sourceDocumentId);
  // Недостижимо: CHECK таблицы требует ровно одну ссылку.
  return { kind: 'skipped', reason: 'document_missing' };
}
