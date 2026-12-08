/**
 * Строки на сортировку, которые берёт сервер (`target` запроса):
 *  - `source_document` — позиции распознанного документа по номеру строки, ключ `sdi:<id>`;
 *  - `rd_run` — позиции извлечения OpenRouter в окне RD (`rd_or_extractions.result_json`,
 *    форма `UpdPdfParsed` как вернула модель), ключ `rd:<попытка>:<номер позиции с 0>`.
 *
 * Права и видимость документа проверяет маршрут, здесь — только чтение.
 */
import { and, desc, eq, isNotNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { rdOrExtractions, sourceDocumentItems } from '../../db/schema.js';
import type { SortRowInput } from './sorter.js';

export async function loadSourceDocumentRows(
  db: Db,
  sourceDocumentId: string,
): Promise<SortRowInput[]> {
  const items = await db
    .select({
      id: sourceDocumentItems.id,
      name: sourceDocumentItems.nameRaw,
      unit: sourceDocumentItems.unit,
    })
    .from(sourceDocumentItems)
    .where(eq(sourceDocumentItems.sourceDocumentId, sourceDocumentId))
    .orderBy(sourceDocumentItems.lineNo, sourceDocumentItems.id);
  return items.map((i) => ({ rowKey: `sdi:${i.id}`, name: i.name, unit: i.unit }));
}

/** Значение поля позиции: camelCase, иначе snake_case (модель пишет по-разному). */
function itemField(raw: Record<string, unknown>, camel: string, snake: string): unknown {
  const v = raw[camel];
  return v !== undefined && v !== null ? v : raw[snake];
}

function text(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
}

/**
 * Позиции ответа модели как есть: не объект — позиция пропускается, но номер позиции
 * (ключ строки) остаётся её местом в ответе, как в окне RD.
 */
export function rowsFromExtractionResult(attemptNo: number, result: unknown): SortRowInput[] {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return [];
  const items = (result as Record<string, unknown>).items;
  if (!Array.isArray(items)) return [];
  const rows: SortRowInput[] = [];
  items.forEach((raw: unknown, index) => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return;
    const item = raw as Record<string, unknown>;
    const unit = text(item.unit);
    rows.push({
      rowKey: `rd:${attemptNo}:${index}`,
      name: text(itemField(item, 'nameRaw', 'name_raw')) ?? '',
      unit: unit !== null && unit.trim() !== '' ? unit : null,
    });
  });
  return rows;
}

/**
 * Попытка извлечения прогона RD с результатом: указанная или последняя завершённая.
 * null — прогона/попытки нет или у неё нет результата.
 */
export async function loadRdRunRows(
  db: Db,
  runId: string,
  attemptNo?: number,
): Promise<{ attemptNo: number; rows: SortRowInput[] } | null> {
  const conditions = [
    eq(rdOrExtractions.runId, runId),
    eq(rdOrExtractions.phase, 'finished'),
    isNotNull(rdOrExtractions.resultJson),
  ];
  if (attemptNo !== undefined) conditions.push(eq(rdOrExtractions.attemptNo, attemptNo));
  const [attempt] = await db
    .select({ attemptNo: rdOrExtractions.attemptNo, result: rdOrExtractions.resultJson })
    .from(rdOrExtractions)
    .where(and(...conditions))
    .orderBy(desc(rdOrExtractions.attemptNo))
    .limit(1);
  if (!attempt) return null;
  return {
    attemptNo: attempt.attemptNo,
    rows: rowsFromExtractionResult(attempt.attemptNo, attempt.result),
  };
}
