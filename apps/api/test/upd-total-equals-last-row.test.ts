import { describe, expect, it } from 'vitest';
import { totalEqualsLastRow, validateUpdTotals } from '../src/domain/edo/upd-validation.js';

// Боевой пример (06080b9d, 20.11.2026): 8 строк по 3,5 млн, итог и НДС документа —
// ровно сумма и НДС восьмой строки.
const rows = [
  { qty: 105, price: 1524.2, sum: 195250.65, vatRate: 22, vatSum: 35208.97 },
  { qty: 145, price: 2448.16, sum: 433080.2, vatRate: 22, vatSum: 78096.44 },
  { qty: 9, price: 7715.43, sum: 84715.47, vatRate: 22, vatSum: 15276.56 },
];

describe('totalEqualsLastRow', () => {
  it('итог и НДС равны последней строке, строк больше одной → отметка', () => {
    expect(totalEqualsLastRow({ totalSum: 84715.47, vatSum: 15276.56, items: rows })).toBe(true);
  });

  it('документ из одной строки: итог законно равен строке', () => {
    expect(totalEqualsLastRow({ totalSum: 84715.47, vatSum: 15276.56, items: [rows[2]!] })).toBe(
      false,
    );
  });

  it('итог сходится с суммой строк → не отметка, даже если последняя строка случайно равна', () => {
    const items = [
      { qty: 1, price: 0, sum: 0, vatRate: 22, vatSum: 0 },
      { qty: 1, price: 100, sum: 100, vatRate: 22, vatSum: 18.03 },
    ];
    expect(totalEqualsLastRow({ totalSum: 100, vatSum: 18.03, items })).toBe(false);
  });

  it('НДС документа не равен НДС последней строки → не отметка', () => {
    expect(totalEqualsLastRow({ totalSum: 84715.47, vatSum: 99999, items: rows })).toBe(false);
  });

  it('НДС документа не прочитан → решает только итог', () => {
    expect(totalEqualsLastRow({ totalSum: 84715.47, vatSum: null, items: rows })).toBe(true);
  });

  it('итог не прочитан или у последней строки нет суммы → не отметка', () => {
    expect(totalEqualsLastRow({ totalSum: null, vatSum: null, items: rows })).toBe(false);
    const noSum = [...rows.slice(0, 2), { ...rows[2]!, sum: null }];
    expect(totalEqualsLastRow({ totalSum: 84715.47, vatSum: null, items: noSum })).toBe(false);
  });

  it('предупреждение ставится только при detectRecognitionWarnings и не меняет hasMismatch', () => {
    const parsed = { totalSum: 84715.47, vatSum: 15276.56, items: rows };
    const off = validateUpdTotals(parsed);
    expect(off.warnings ?? []).toHaveLength(0);
    const on = validateUpdTotals(parsed, { detectRecognitionWarnings: true });
    expect(on.warnings?.some((w) => w.name === 'total_equals_last_row')).toBe(true);
    expect(on.hasMismatch).toBe(off.hasMismatch);
  });
});
