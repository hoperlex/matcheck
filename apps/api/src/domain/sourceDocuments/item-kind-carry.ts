/**
 * Перенос ПрТовРаб (`source_document_items.item_kind`, миграция 0170) при полной замене позиций
 * документа правкой из карточки.
 *
 * PATCH `/api/v1/source-documents/:id` с `items` удаляет все позиции и вставляет новые, а в теле
 * запроса ПрТовРаб нет (форма его не знает; контракт не менялся). Без переноса любое сохранение
 * ручной XML-УПД или карточки Диадока стирало бы признак: подпись строк менялась бы (в ней есть
 * `item_kind`), документ возвращался бы в очередь категоризации, а бывшие строки-услуги (2 / 3)
 * уходили бы в модель и получали категории.
 *
 * Правило: новая позиция берёт признак у старой позиции ТОГО ЖЕ документа с той же парой
 * `(trim(наименование), единица)`; при повторах пары k-я новая позиция берёт признак k-й старой
 * (в порядке `line_no`). Позиция без пары (новая, переименованная, с другой единицей) получает
 * `NULL` — признак «услуга» у переименованной строки пропадает, это принятое поведение: по
 * новому наименованию нельзя утверждать, что это та же строка.
 */

export type OldItemKind = { nameRaw: string; unit: string | null; itemKind: number | null };
export type NewItemKey = { nameRaw: string; unit: string | null };

const pairKey = (nameRaw: string, unit: string | null): string =>
  `${nameRaw.trim()}\u001f${unit ?? ''}`;

/**
 * ПрТовРаб для каждой новой позиции (в порядке `newItems`). `oldItems` — старые позиции документа
 * в порядке `line_no`.
 */
export function carryItemKinds(
  oldItems: readonly OldItemKind[],
  newItems: readonly NewItemKey[],
): (number | null)[] {
  const queues = new Map<string, (number | null)[]>();
  for (const old of oldItems) {
    const key = pairKey(old.nameRaw, old.unit);
    const queue = queues.get(key);
    if (queue) queue.push(old.itemKind);
    else queues.set(key, [old.itemKind]);
  }
  return newItems.map((item) => {
    const queue = queues.get(pairKey(item.nameRaw, item.unit));
    return queue && queue.length > 0 ? queue.shift()! : null;
  });
}
