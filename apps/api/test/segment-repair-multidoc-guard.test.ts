/**
 * Защита автоповтора от склейки двух документов (UPD_SEGMENT_REPAIR_MULTIDOC_GUARD).
 *
 * Эталон — приёмка 25546 (16.11.2026). Файлы 1240.pdf и 1241.pdf по одной
 * странице попали в один сегмент: классификатор назвал шапку 1241
 * продолжением 1240. Первое извлечение вернуло девять строк с нумерацией
 * «1–8, 1» — восемь строк УПД 1240 и одну строку 1241 — и шапку 1241 с итогом
 * 12 542,52 ₽. Повтор вернул одну строку 1241, и арбитр принял её: якорь
 * сверки — итог шапки, а он только от 1241. Восемь строк 1240 пропали молча.
 *
 * Главные тесты:
 *   * при `off` арбитр принимает такого кандидата — это воспроизведение
 *     дефекта, и вердикт обязан остаться побайтово прежним;
 *   * при `on` кандидат отклоняется, при `shadow` — принимается, но с пометкой;
 *   * задвоение «1, 1» с тем же товаром защитой НЕ считается: починка
 *     задвоений — основная работа повтора, и она не должна сломаться.
 */
import { describe, expect, it } from 'vitest';
import type { UpdPdfParsed } from '@matcheck/contracts';
import {
  decideSegmentRepair,
  numberingRestartsWithNewLine,
} from '../src/domain/edo/segment-repair-arbiter.js';

type Line = { rowNo: number | string | null; nameRaw: string; qty: number; sum: number };

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Строка УПД со ставкой 22 %: цена и налог считаются из суммы, как в бланке. */
function item(l: Line) {
  return {
    rowNo: l.rowNo,
    nameRaw: l.nameRaw,
    qty: l.qty,
    unit: 'шт',
    price: round2(l.sum / 1.22 / l.qty),
    sum: l.sum,
    vatRate: 22,
    vatSum: round2((l.sum * 22) / 122),
    volumeM3: null,
    massKg: null,
    volumeConfidence: null,
    groupName: null,
  };
}

function doc(lines: Line[], totalSum: number): UpdPdfParsed {
  return {
    docNumber: '1241',
    docDate: '2026-11-16',
    totalSum,
    vatSum: round2((totalSum * 22) / 122),
    itemsCount: null,
    confidence: 0.95,
    supplier: { inn: '7733260098', kpp: null, name: 'ООО "Градас"' },
    recipient: null,
    consignee: null,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    items: lines.map(item) as any,
  } as UpdPdfParsed;
}

/** Восемь строк УПД 1240 — суммы и количества из первого извлечения. */
const UPD_1240: Line[] = [
  {
    rowNo: 1,
    nameRaw: 'Изделие облицовочное Gradas/КФ/GRS/Лист Al 2 мм 57 тип 1',
    qty: 3,
    sum: 34266.45,
  },
  {
    rowNo: 2,
    nameRaw: 'Изделие облицовочное Gradas/КФ/GRS/Лист Al 2 мм 57 тип 2',
    qty: 40,
    sum: 456886,
  },
  {
    rowNo: 3,
    nameRaw: 'Изделие облицовочное Gradas/КФ/GRS/Лист Al 2 мм 57 тип 3',
    qty: 29,
    sum: 347277.9,
  },
  {
    rowNo: 4,
    nameRaw: 'Изделие облицовочное Gradas/КФ/GRS/Лист Al 2 мм 57 тип 4',
    qty: 15,
    sum: 253616.25,
  },
  {
    rowNo: 5,
    nameRaw: 'Изделие облицовочное Gradas/КФ/GRS/Лист Al 2 мм 57 тип 5',
    qty: 19,
    sum: 311512.41,
  },
  {
    rowNo: 6,
    nameRaw: 'Изделие облицовочное Gradas/КФ/GRS/Лист Al 2 мм 57 тип 6',
    qty: 3,
    sum: 40035.3,
  },
  {
    rowNo: 7,
    nameRaw: 'Изделие облицовочное Gradas/КФ/GRS/Лист Al 2 мм 57 тип 7',
    qty: 1,
    sum: 18848.79,
  },
  {
    rowNo: 8,
    nameRaw: 'Изделие облицовочное Gradas/КФ/GRS/Лист Al 2 мм 57 тип 8',
    qty: 1,
    sum: 13873.02,
  },
];
/** Единственная строка УПД 1241 — её итог и стал итогом склеенного сегмента. */
const UPD_1241: Line = {
  rowNo: 1,
  nameRaw: 'Изделие облицовочное Gradas/КФ/GRS/Лист Al 2 мм 57 тип 9',
  qty: 2,
  sum: 12542.52,
};

const GLUED = doc([...UPD_1240, UPD_1241], 12542.52);
const ONLY_1241 = doc([UPD_1241], 12542.52);

describe('признак склейки: нумерация заново с новым товаром', () => {
  it('«1–8, 1» с другим товаром — склейка', () => {
    expect(numberingRestartsWithNewLine(GLUED)).toBe(true);
  });

  it('номер строки строкой («1») распознаётся так же', () => {
    const glued = doc([...UPD_1240, { ...UPD_1241, rowNo: '1' }], 12542.52);
    expect(numberingRestartsWithNewLine(glued)).toBe(true);
  });

  it('задвоение «1, 1» с тем же товаром — не склейка', () => {
    const dup = doc([UPD_1241, UPD_1241], 12542.52);
    expect(numberingRestartsWithNewLine(dup)).toBe(false);
  });

  it('сквозная нумерация — не склейка', () => {
    expect(numberingRestartsWithNewLine(doc(UPD_1240, 1476315.12))).toBe(false);
  });

  it('первая строка с номером 1 сама по себе — не склейка', () => {
    expect(numberingRestartsWithNewLine(ONLY_1241)).toBe(false);
  });
});

describe('автоповтор при склейке двух документов (приёмка 25546)', () => {
  it('off: кандидат с одной строкой принимается — воспроизведение дефекта, вердикт прежний', () => {
    const verdict = decideSegmentRepair(GLUED, ONLY_1241, { multiDocGuard: 'off' });
    expect(verdict.accept).toBe(true);
    expect(verdict.multiDocGuard).toBeUndefined();
    // Без опций — то же самое: по умолчанию защита выключена.
    expect(decideSegmentRepair(GLUED, ONLY_1241)).toEqual(verdict);
  });

  it('on: кандидат, потерявший строки второго документа, отклоняется', () => {
    const verdict = decideSegmentRepair(GLUED, ONLY_1241, { multiDocGuard: 'on' });
    expect(verdict.accept).toBe(false);
    expect(verdict.reasons).toHaveLength(1);
    expect(verdict.reasons[0]).toContain('два документа');
    expect(verdict.reasons[0]).toContain('9 → 1');
    expect(verdict.multiDocGuard).toMatchObject({ mode: 'on' });
  });

  it('shadow: вердикт прежний, но решение защиты записано', () => {
    const off = decideSegmentRepair(GLUED, ONLY_1241, { multiDocGuard: 'off' });
    const shadow = decideSegmentRepair(GLUED, ONLY_1241, { multiDocGuard: 'shadow' });
    expect(shadow.accept).toBe(off.accept);
    expect(shadow.reasons).toEqual(off.reasons);
    expect(shadow.multiDocGuard).toMatchObject({ mode: 'shadow' });
    expect(shadow.multiDocGuard!.reason).toContain('два документа');
  });

  it('кандидат сохранил все строки — защита не вмешивается', () => {
    // Перенумерованы подряд, итог прочитан как сумма обоих документов.
    const renumbered = doc(
      [...UPD_1240, { ...UPD_1241, rowNo: 9 }],
      round2([...UPD_1240, UPD_1241].reduce((a, l) => a + l.sum, 0)),
    );
    const off = decideSegmentRepair(GLUED, renumbered, { multiDocGuard: 'off' });
    const on = decideSegmentRepair(GLUED, renumbered, { multiDocGuard: 'on' });
    expect(on).toEqual(off);
  });
});

describe('защита не мешает починке задвоений', () => {
  it('«1, 1» с тем же товаром → одна строка: принимается и при on', () => {
    const dup = doc([UPD_1241, UPD_1241], 12542.52);
    const off = decideSegmentRepair(dup, ONLY_1241, { multiDocGuard: 'off' });
    const on = decideSegmentRepair(dup, ONLY_1241, { multiDocGuard: 'on' });
    expect(off.accept).toBe(true);
    expect(on).toEqual(off);
  });

  it('задвоение со сквозной нумерацией 1–4 → две строки: вердикт как при off', () => {
    const a: Line = { rowNo: 1, nameRaw: 'Профиль направляющий ПН 50х40', qty: 10, sum: 1220 };
    const b: Line = { rowNo: 2, nameRaw: 'Профиль стоечный ПС 50х50', qty: 20, sum: 3660 };
    const dup = doc([a, b, { ...a, rowNo: 3 }, { ...b, rowNo: 4 }], 4880);
    const fixed = doc([a, b], 4880);
    const off = decideSegmentRepair(dup, fixed, { multiDocGuard: 'off' });
    const on = decideSegmentRepair(dup, fixed, { multiDocGuard: 'on' });
    expect(on).toEqual(off);
  });
});
