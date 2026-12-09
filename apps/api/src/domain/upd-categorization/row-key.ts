import { createHash } from 'node:crypto';

/** Разделитель полей ключа: U+001F (Unit Separator) в наименованиях и единицах не встречается. */
const SEP = '\u001f';

/**
 * Ключ строки УПД для результатов категоризации (план «Автокатегоризация УПД», раздел 3.2).
 *
 * Устойчивого id у строки УПД нет: строки XML разбираются заново при каждом открытии, а id
 * позиций карточки и ручной УПД пересоздаются при распознавании и правке. Модель видит
 * только наименование и единицу, поэтому ключ — от содержимого:
 * `sha256(trim(name) + U+001F + trim(unit ?? '') + U+001F + ('service' | ''))`.
 *
 * Ничего, кроме обрезки пробелов по краям, не нормализуется: ни регистр, ни пробелы внутри.
 * Две строки документа с одним наименованием и единицей получают один ключ — и одну
 * категорию, в модель уходят один раз. Признак «услуга» (ПрТовРаб 2 или 3) входит в ключ:
 * та же строка как услуга и как товар — разные ключи.
 */
export function categorizationRowKey(row: {
  name: string;
  unit: string | null | undefined;
  service: boolean;
}): string {
  const text =
    row.name.trim() + SEP + (row.unit ?? '').trim() + SEP + (row.service ? 'service' : '');
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Услуга или работа по признаку продавца в XML (`LinkedEdoItem.itemKind`, ПрТовРаб):
 * 2 — работа, 3 — услуга. Такие строки в модель не отправляются, получают статус `service`.
 * Нет признака (null / undefined — ручная УПД, карточка) — не услуга.
 */
export function isServiceItemKind(itemKind: number | null | undefined): boolean {
  return itemKind === 2 || itemKind === 3;
}
