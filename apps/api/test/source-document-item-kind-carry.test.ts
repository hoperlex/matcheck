/**
 * Перенос ПрТовРаб при замене позиций документа правкой из карточки
 * (domain/sourceDocuments/item-kind-carry.ts). Без базы; PATCH целиком — в
 * test/integration/dispatcher-categories.int.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { carryItemKinds } from '../src/domain/sourceDocuments/item-kind-carry.js';

const old = (nameRaw: string, unit: string | null, itemKind: number | null) => ({
  nameRaw,
  unit,
  itemKind,
});
const item = (nameRaw: string, unit: string | null) => ({ nameRaw, unit });

describe('carryItemKinds', () => {
  it('совпавшая пара «наименование + единица» берёт признак старой строки, порядок строк не важен', () => {
    const kinds = carryItemKinds(
      [old('Доставка', 'усл', 3), old('Блок', 'м3', 1)],
      [item('Блок', 'м3'), item('Доставка', 'усл')],
    );
    expect(kinds).toEqual([1, 3]);
  });

  it('несовпавшие строки (новая, переименованная, другая единица) — NULL', () => {
    expect(
      carryItemKinds(
        [old('Доставка', 'усл', 3)],
        [item('Доставка (перевозка)', 'усл'), item('Доставка', 'рейс'), item('Разгрузка', 'усл')],
      ),
    ).toEqual([null, null, null]);
  });

  it('повторы пары: k-я новая строка берёт признак k-й старой, лишние — NULL', () => {
    const olds = [old('Доставка', 'усл', 3), old('Доставка', 'усл', 1)];
    expect(carryItemKinds(olds, [item('Доставка', 'усл'), item('Доставка', 'усл')])).toEqual([
      3, 1,
    ]);
    expect(
      carryItemKinds(olds, [
        item('Доставка', 'усл'),
        item('Доставка', 'усл'),
        item('Доставка', 'усл'),
      ]),
    ).toEqual([3, 1, null]);
    expect(carryItemKinds(olds, [item('Доставка', 'усл')])).toEqual([3]);
  });

  it('у старой строки признака не было — у новой тоже NULL, и очередь пары всё равно сдвигается', () => {
    expect(
      carryItemKinds(
        [old('Блок', 'м3', null), old('Блок', 'м3', 2)],
        [item('Блок', 'м3'), item('Блок', 'м3')],
      ),
    ).toEqual([null, 2]);
  });

  it('пробелы по краям наименования не мешают; единица — как есть, NULL равен пустой', () => {
    expect(carryItemKinds([old(' Доставка ', 'усл', 3)], [item('Доставка', 'усл')])).toEqual([3]);
    expect(carryItemKinds([old('Доставка', 'усл', 3)], [item('Доставка', 'усл ')])).toEqual([null]);
    expect(carryItemKinds([old('Услуга', null, 2)], [item('Услуга', '')])).toEqual([2]);
  });

  it('старых строк нет или новых нет — пусто / NULL', () => {
    expect(carryItemKinds([], [item('Блок', 'м3')])).toEqual([null]);
    expect(carryItemKinds([old('Блок', 'м3', 1)], [])).toEqual([]);
  });
});
