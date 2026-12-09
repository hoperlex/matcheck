import {
  SORTING_MAX_ROWS,
  type Classification,
  type ClassificationItem,
} from '@matcheck/contracts';
import type { SortRowInput } from '../sorting/sorter.js';
import type { DocumentLine } from './lines.js';
import { categorizationRowKey } from './row-key.js';
import type { LineResult } from './store.js';

/**
 * Чистые преобразования исполнителя автокатегоризации (план «Автокатегоризация УПД»,
 * разделы 3.2, 3.3, 4): ключи и дедупликация строк, итог строки-услуги, разбор элемента
 * сортировщика в колонки таблицы. Без БД и сети — проверяются юнит-тестами.
 */

/** Итог строки без вызова модели: услуга или работа (ПрТовРаб 2/3, решение В2). */
export function serviceLineResult(rowKey: string): LineResult {
  return {
    rowKey,
    status: 'service',
    reason: 'service',
    categoryCode: null,
    categoryConfidence: null,
    subcategoryCode: null,
    subcategoryConfidence: null,
    subcategorySkipped: null,
    steps: null,
    directoryVersion: null,
  };
}

/**
 * Элемент сортировщика → итог строки (колонки `upd_categorization_lines`). Элемент `error`
 * итогом не является (null): строка остаётся без результата и повторяется вместе с документом.
 * Остальные статусы переносятся как есть; категория и подкатегория — их код и уверенность
 * (`group`/`subgroup` и шаги захода), `steps` — оба захода целиком, `directoryVersion` — версия
 * справочника, по которой считали.
 */
export function lineResultFromItem(
  item: ClassificationItem,
  directoryVersion: string,
): LineResult | null {
  if (item.status === 'error') return null;
  return {
    rowKey: item.rowKey,
    status: item.status,
    reason: item.reason,
    categoryCode: item.group?.code ?? null,
    categoryConfidence: item.category?.confidence ?? null,
    subcategoryCode: item.subgroup?.code ?? null,
    subcategoryConfidence: item.subcategory?.confidence ?? null,
    subcategorySkipped: item.subcategorySkipped,
    steps: { category: item.category, subcategory: item.subcategory },
    directoryVersion,
  };
}

/**
 * Элемент `error` → то, что известно о строке к моменту, когда попытки кончились: статус
 * `failed`, причина — причина строки (`call_failed`, `invalid_choice`…), категория и шаги как
 * есть. Так сохраняется категория при сбое захода 2 (план «два захода», раздел 4: «ошибка,
 * категория сохраняется»). Строка, у которой нет ни одного шага (не отправлялась: нет ключа,
 * справочник пуст), — null: ей нечего сохранять, пишется голая `failed`. Не `error` — тоже null.
 */
export function failedResultFromItem(
  item: ClassificationItem,
  directoryVersion: string,
): LineResult | null {
  if (item.status !== 'error') return null;
  if (item.category === null && item.subcategory === null) return null;
  return {
    rowKey: item.rowKey,
    status: 'failed',
    reason: item.reason,
    categoryCode: item.group?.code ?? null,
    categoryConfidence: item.category?.confidence ?? null,
    subcategoryCode: item.subgroup?.code ?? null,
    subcategoryConfidence: item.subcategory?.confidence ?? null,
    subcategorySkipped: item.subcategorySkipped,
    steps: { category: item.category, subcategory: item.subcategory },
    directoryVersion,
  };
}

/**
 * Итоги одного ответа сортировщика: готовые строки, ключи строк без итога (`error`), то, что
 * известно о таких строках (`failedResults`, пишется только на последней неудачной попытке), и
 * причина первой строки без итога (`errorReason`): вызовы удались, но ответ модели не годится
 * (`invalid_choice`, `missing_answer`, `unexpected_answer`) — сортировщик тогда оставляет
 * `classification.error` пустым, и без причины строки код сбоя документа был бы ложным.
 */
export function resultsFromClassification(classification: Classification): {
  results: LineResult[];
  unresolvedRowKeys: string[];
  failedResults: LineResult[];
  errorReason: string | null;
} {
  const results: LineResult[] = [];
  const unresolvedRowKeys: string[] = [];
  const failedResults: LineResult[] = [];
  let errorReason: string | null = null;
  const { directoryVersion } = classification.classifier;
  for (const item of classification.items) {
    const result = lineResultFromItem(item, directoryVersion);
    if (result) {
      results.push(result);
      continue;
    }
    unresolvedRowKeys.push(item.rowKey);
    errorReason ??= item.reason;
    const failed = failedResultFromItem(item, directoryVersion);
    if (failed) failedResults.push(failed);
  }
  return { results, unresolvedRowKeys, failedResults, errorReason };
}

export type PreparedRows = {
  /** Итоги, готовые без модели: строки-услуги, которых ещё нет среди готовых. */
  serviceResults: LineResult[];
  /** Строки для модели: без услуг, без дублей, без ключей, у которых уже есть итог. */
  toClassify: SortRowInput[];
};

/**
 * Строки документа → что считать в этом прогоне.
 *  - Ключ строки — от содержимого (`categorizationRowKey`): одинаковые строки документа
 *    получают один ключ и в модель уходят один раз (берётся первая по порядку документа).
 *  - Ключи из `existing` (уже есть итог не `failed`) пропускаются: повторный прогон и дослать
 *    «только новые» — одно и то же действие.
 *  - Услуги и работы получают итог `service` сразу, модель их не видит.
 */
export function prepareRows(
  lines: readonly DocumentLine[],
  existing: ReadonlySet<string>,
): PreparedRows {
  const seen = new Set<string>();
  const serviceResults: LineResult[] = [];
  const toClassify: SortRowInput[] = [];
  for (const line of lines) {
    const rowKey = categorizationRowKey(line);
    if (seen.has(rowKey) || existing.has(rowKey)) continue;
    seen.add(rowKey);
    if (line.service) serviceResults.push(serviceLineResult(rowKey));
    else toClassify.push({ rowKey, name: line.name, unit: line.unit });
  }
  return { serviceResults, toClassify };
}

/** Части не больше `size` строк (по умолчанию — предел одного запроса сортировщика). */
export function chunkRows<T>(rows: readonly T[], size: number = SORTING_MAX_ROWS): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < rows.length; i += size) chunks.push(rows.slice(i, i + size));
  return chunks;
}
