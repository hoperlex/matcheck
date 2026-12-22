/**
 * Сводки блока с УПД из ЭДО: «ЭДО: …» и «Факт: …».
 *
 * Главное: неизвестное не считается нулём. Строка без цены, УПД без итога —
 * видны пометкой, а не тонут в сумме, которая выглядит полной.
 */
import { describe, expect, it } from 'vitest';
import { formatMoneyRu } from '../../shared/utils/formatRu';
import {
  deliveriesAccusative,
  edoLineSplit,
  edoTotals,
  factTotals,
  formatPartialSum,
  lineSplitText,
  lineSplitWarning,
  sharedFactTotals,
  type FactRow,
} from './edoSectionTotals';
import type { EdoItem, EdoItemsResponse } from './useDeliveryEdoItems';

const row = (over: Partial<FactRow> = {}): FactRow => ({
  qtyActual: null,
  qtyPlanned: null,
  price: null,
  vatRate: null,
  vatSum: null,
  ...over,
});

const doc = (totals: EdoItemsResponse['totals'], items = 1): EdoItemsResponse => ({
  matchId: 'm',
  source: 'export',
  label: { operator: 'sbis', docNumber: '1', docDate: null, correctionNumber: null },
  state: 'ready',
  totals,
  reasons: [],
  items: Array.from({ length: items }, (_, position) => ({
    position,
    lineNo: position + 1,
    nameRaw: `Позиция ${position + 1}`,
    qty: 1,
    unit: 'шт',
    unitCode: null,
    price: 1,
    sumExVat: 1,
    vatRate: null,
    vatSum: null,
    sum: 1,
    itemKind: 1,
    productCode: null,
  })),
});

describe('factTotals — по правилу сохранения', () => {
  it('приёмка 21768, УПД 41296: без НДС Σ qty × price, НДС — из строк', () => {
    // Две строки факта по бумажной УПД: цены и НДС как в базе.
    const totals = factTotals([
      row({ qtyPlanned: '45', price: '128.79', vatSum: '1275.02' }),
      row({ qtyPlanned: '45', price: '129.51', vatSum: '1282.15' }),
    ]);
    expect(totals.count).toBe(2);
    expect(totals.exVat).toEqual({ value: expect.closeTo(11623.5, 6), missing: 0 });
    expect(totals.vat).toEqual({ value: expect.closeTo(2557.17, 6), missing: 0 });
  });

  it('факт важнее плана; НДС пересчитывается, если есть ставка', () => {
    const totals = factTotals([
      row({ qtyPlanned: '10', qtyActual: '4', price: '100', vatRate: '22', vatSum: '1.00' }),
    ]);
    expect(totals.exVat.value).toBe(400);
    // 4 × 100 × 22 % = 88 — пересчитанный, а не сохранённые 1.00.
    expect(totals.vat.value).toBeCloseTo(88, 6);
  });

  it('строки без цены и без НДС считаются отдельно, не нулём', () => {
    const totals = factTotals([
      row({ qtyActual: '2', price: '10', vatSum: '4' }),
      row({ qtyActual: '3' }),
      row({ qtyActual: '5', price: '1' }),
    ]);
    expect(totals.exVat).toEqual({ value: 25, missing: 1 });
    expect(totals.vat).toEqual({ value: 4, missing: 2 });
  });

  it('ни у одной строки нет цены — суммы нет вовсе', () => {
    expect(factTotals([row({ qtyActual: '1' })]).exVat).toEqual({ value: null, missing: 1 });
    expect(factTotals([]).exVat).toEqual({ value: null, missing: 0 });
  });
});

describe('edoTotals — по итогам УПД', () => {
  it('складывает итоги без НДС и НДС, строки считает по всем УПД', () => {
    const totals = edoTotals([
      doc({ totalSum: 71691, totalExVat: 58763.11, vatSum: 12927.89 }, 3),
      doc({ totalSum: 14180.4, totalExVat: 11623.28, vatSum: 2557.12 }, 2),
    ]);
    expect(totals.count).toBe(5);
    expect(totals.exVat).toEqual({ value: expect.closeTo(70386.39, 6), missing: 0 });
    expect(totals.vat).toEqual({ value: expect.closeTo(15485.01, 6), missing: 0 });
  });

  it('у УПД без итога — пометка, а не ноль', () => {
    const totals = edoTotals([
      doc({ totalSum: 100, totalExVat: null, vatSum: 20 }),
      doc({ totalSum: 50, totalExVat: 40, vatSum: null }),
      doc(null),
    ]);
    expect(totals.exVat).toEqual({ value: 40, missing: 2 });
    expect(totals.vat).toEqual({ value: 20, missing: 2 });
  });
});

describe('formatPartialSum', () => {
  it('полная сумма — просто деньги', () => {
    expect(formatPartialSum({ value: 1614.75, missing: 0 }, 'цены', 'rows')).toBe(
      formatMoneyRu(1614.75),
    );
  });

  it('неполная — с пометкой и верным падежом', () => {
    expect(formatPartialSum({ value: 10, missing: 1 }, 'цены', 'rows')).toBe(
      `${formatMoneyRu(10)} (у 1 строки нет цены)`,
    );
    expect(formatPartialSum({ value: 10, missing: 3 }, 'цены', 'rows')).toBe(
      `${formatMoneyRu(10)} (у 3 строк нет цены)`,
    );
    expect(formatPartialSum({ value: 10, missing: 11 }, 'НДС', 'rows')).toBe(
      `${formatMoneyRu(10)} (у 11 строк нет НДС)`,
    );
    expect(formatPartialSum({ value: 10, missing: 21 }, 'НДС', 'rows')).toBe(
      `${formatMoneyRu(10)} (у 21 строки нет НДС)`,
    );
    expect(formatPartialSum({ value: 10, missing: 2 }, 'итога без НДС', 'documents')).toBe(
      `${formatMoneyRu(10)} (у 2 УПД нет итога без НДС)`,
    );
  });

  it('известного нет — «—»', () => {
    expect(formatPartialSum({ value: null, missing: 4 }, 'цены', 'rows')).toBe('—');
  });
});

describe('sharedFactTotals — факт этой приёмки и соседей с той же УПД', () => {
  it('складывает строки всех приёмок; неизвестное не становится нулём', () => {
    const total = sharedFactTotals(
      [row({ qtyActual: '2', price: '10' })],
      [
        { rows: [row({ qtyActual: '3', price: '10' })] },
        { rows: [row({ qtyActual: '1', price: null })] },
      ],
    );
    expect(total.count).toBe(3);
    expect(total.exVat).toEqual({ value: 50, missing: 1 });
  });

  it('склонение после «на N»', () => {
    expect([2, 3, 5, 11, 12, 21, 22, 25].map((n) => `${n} ${deliveriesAccusative(n)}`)).toEqual([
      '2 приёмки',
      '3 приёмки',
      '5 приёмок',
      '11 приёмок',
      '12 приёмок',
      '21 приёмку',
      '22 приёмки',
      '25 приёмок',
    ]);
  });
});

describe('edoLineSplit — разбивка по строкам: материалы и доп. услуги', () => {
  const plain = (text: string) => text.replace(/[\u00a0\u202f]/g, ' ');
  const material: EdoItem['expense'] = { key: 'p0', auto: null, mark: null, effective: null };
  const service: EdoItem['expense'] = {
    key: 'p1',
    auto: { kind: 'delivery', source: 'xml' },
    mark: null,
    effective: { kind: 'delivery', source: 'xml' },
  };
  /** Документ со строками `[сумма без НДС, доп. услуга ли]`; итог документа — по умолчанию их сумма. */
  const split = (
    lines: readonly (readonly [number | null, boolean])[],
    totalExVat?: number | null,
  ): EdoItemsResponse => {
    const base = doc(null, 0);
    const known = lines.reduce((sum, [value]) => sum + (value ?? 0), 0);
    return {
      ...base,
      totals: {
        totalSum: null,
        totalExVat: totalExVat === undefined ? known : totalExVat,
        vatSum: null,
      },
      items: lines.map(([sumExVat, isService], position) => ({
        ...doc(null, 1).items[0]!,
        position,
        sumExVat,
        expense: isService
          ? { ...service!, key: `p${position}` }
          : { ...material!, key: `p${position}` },
      })),
    };
  };

  it('приёмка 22778: материалы и доставка считаются каждая по своим строкам', () => {
    const result = edoLineSplit([
      split([
        [10650, false],
        [37800, false],
        [19800, true],
      ]),
    ])!;
    expect(result.total).toEqual({ value: 68250, missing: 0 });
    expect(result.materials).toEqual({ value: 48450, missing: 0 });
    expect(result.expenses).toEqual({ value: 19800, missing: 0 });
    expect(result.mismatch).toBeNull();
    expect(plain(lineSplitText(result))).toBe(
      'По строкам: без НДС 68 250,00 ₽ · в т. ч. материалы 48 450,00 ₽ · доп. услуги 19 800,00 ₽',
    );
    expect(lineSplitWarning(result)).toBeNull();
  });

  it('несколько УПД блока складываются; итог документов — Σ итогов', () => {
    const result = edoLineSplit([split([[100, false]]), split([[50, true]])])!;
    expect(result.total.value).toBe(150);
    expect(result.mismatch).toBeNull();
  });

  it('строка без суммы — неизвестна, а не 0: пометка у своей группы, расхождением не считается', () => {
    const result = edoLineSplit([
      split(
        [
          [100, false],
          [null, false],
          [20, true],
        ],
        500,
      ),
    ])!;
    expect(result.total).toEqual({ value: 120, missing: 1 });
    expect(result.materials).toEqual({ value: 100, missing: 1 });
    expect(result.expenses).toEqual({ value: 20, missing: 0 });
    // итог документа 500, строки неполны — сравнивать нечем
    expect(result.mismatch).toBeNull();
    expect(plain(lineSplitText(result))).toContain(
      'материалы 100,00 ₽ (у 1 строки нет суммы без НДС)',
    );
  });

  it('у группы все строки без суммы — «—», не 0', () => {
    const result = edoLineSplit([
      split([
        [100, false],
        [null, true],
      ]),
    ])!;
    expect(result.expenses).toEqual({ value: null, missing: 1 });
    expect(plain(lineSplitText(result))).toContain('доп. услуги —');
  });

  it('группа без строк — известный ноль', () => {
    const result = edoLineSplit([split([[100, false]])])!;
    expect(result.expenses).toEqual({ value: 0, missing: 0 });
    expect(plain(lineSplitText(result))).toContain('доп. услуги 0,00 ₽');
  });

  it('сумма строк не сходится с итогом документа — разница в пометке; копейка к копейке — сходится', () => {
    const off = edoLineSplit([
      split(
        [
          [100, false],
          [20, true],
        ],
        130,
      ),
    ])!;
    expect(off.mismatch).toBeCloseTo(10, 6);
    expect(plain(lineSplitWarning(off)!)).toBe(
      '⚠ сумма строк не сходится с итогом УПД без НДС: разница 10,00 ₽',
    );
    // плавающая точка: 5795.55 + 5827.73 = 11623.279999999999, итог 11623.28 — одно и то же
    const equal = edoLineSplit([
      split(
        [
          [5795.55, false],
          [5827.73, true],
        ],
        11623.28,
      ),
    ])!;
    expect(equal.mismatch).toBeNull();
  });

  it('у УПД нет итога без НДС — сравнивать нечем', () => {
    expect(edoLineSplit([split([[100, false]], null)])!.mismatch).toBeNull();
  });

  it('ни у одной строки нет суммы без НДС (ручная УПД) — разбивки нет, это шум', () => {
    expect(
      edoLineSplit([
        split([
          [null, false],
          [null, true],
        ]),
      ]),
    ).toBeNull();
    // а хоть одна известная сумма — разбивка есть, остальное помечено
    expect(
      edoLineSplit([
        split([
          [null, false],
          [10, true],
        ]),
      ])!.total,
    ).toEqual({
      value: 10,
      missing: 1,
    });
  });

  it('старый сервер (нет вида у строки) или строк нет — разбивки нет', () => {
    const old = { ...split([[100, false]]), items: [{ ...doc(null, 1).items[0]! }] };
    expect(edoLineSplit([old])).toBeNull();
    expect(edoLineSplit([split([[100, false]]), old])).toBeNull();
    expect(edoLineSplit([doc(null, 0)])).toBeNull();
    expect(edoLineSplit([])).toBeNull();
  });
});
