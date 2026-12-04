import { describe, expect, it } from 'vitest';
import {
  reconcileDocument,
  type ReconDocRow,
  type ReconEdoRow,
  type ReconFactRow,
  type ReconInput,
} from '@matcheck/contracts';

const DOC = 'doc-1';

const docRow = (i: number, over: Partial<ReconDocRow> = {}): ReconDocRow => ({
  id: `item-${i}`,
  rowNo: i,
  nameRaw: `Отвод 90° Ф100 №${i}`,
  qty: 10,
  unit: 'шт',
  price: 100,
  sum: 1220,
  ...over,
});

const edoRow = (i: number, over: Partial<ReconEdoRow> = {}): ReconEdoRow => ({
  rowNo: i,
  nameRaw: `Отвод 90° Ф100 №${i}`,
  qty: 10,
  unit: 'шт',
  price: 100,
  sum: 1220,
  ...over,
});

const fact = (i: number, qty: number | null, over: Partial<ReconFactRow> = {}): ReconFactRow => ({
  key: `f-${i}`,
  sourceDocumentId: DOC,
  sourceDocumentItemId: `item-${i}`,
  nameRaw: `Отвод 90° Ф100 №${i}`,
  qtyActual: qty,
  unit: 'шт',
  ...over,
});

function run(over: Partial<ReconInput>) {
  return reconcileDocument({
    documentId: DOC,
    docRows: [docRow(1)],
    factRows: [fact(1, 10)],
    confirmed: true,
    ...over,
  });
}

describe('reconcileDocument — документ ↔ факт ↔ ЭДО', () => {
  it('всё совпало', () => {
    const r = run({ edo: { identity: 'confirmed', rows: [edoRow(1)], shared: null } });
    const l = r.lines[0]!;
    expect(l.docVsEdo?.status).toBe('match');
    expect(l.factVsEdo).toEqual({ status: 'match', factEqualsDoc: true, diff: 0 });
    expect(r.summary.docVsEdoDiffers + r.summary.factVsEdoDiffers + r.summary.missingInDoc).toBe(0);
  });

  it('распознано 16, в ЭДО 29, факт не менялся → ошибка документа и «факт скопирован»', () => {
    const r = run({
      docRows: [docRow(1, { qty: 16 })],
      factRows: [fact(1, 16)],
      edo: { identity: 'confirmed', rows: [edoRow(1, { qty: 29 })], shared: null },
    });
    const l = r.lines[0]!;
    expect(l.docVsEdo).toEqual({ status: 'differs', fields: ['qty'] });
    expect(l.factVsEdo).toEqual({ status: 'less', factEqualsDoc: true, diff: -13 });
    expect(r.summary.factCopiedFromDoc).toBe(1);
  });

  it('документ 16, факт 25 (изменён), ЭДО 29 → обе отметки независимо', () => {
    const r = run({
      docRows: [docRow(1, { qty: 16 })],
      factRows: [fact(1, 25)],
      edo: { identity: 'confirmed', rows: [edoRow(1, { qty: 29 })], shared: null },
    });
    const l = r.lines[0]!;
    expect(l.docVsEdo?.status).toBe('differs');
    expect(l.factVsEdo).toEqual({ status: 'less', factEqualsDoc: false, diff: -4 });
    expect(r.summary.factCopiedFromDoc).toBe(0);
  });

  it('факт пуст → «empty», без «меньше»', () => {
    const r = run({
      factRows: [fact(1, null)],
      edo: { identity: 'confirmed', rows: [edoRow(1)], shared: null },
    });
    expect(r.lines[0]!.factVsEdo?.status).toBe('empty');
  });

  it('несохранённая правка формы меняет вывод', () => {
    const edo = { identity: 'confirmed' as const, rows: [edoRow(1)], shared: null };
    expect(run({ factRows: [fact(1, 10)], edo }).lines[0]!.factVsEdo?.status).toBe('match');
    expect(run({ factRows: [fact(1, 7)], edo }).lines[0]!.factVsEdo?.status).toBe('less');
  });

  it('одна УПД на 2 машины: 40 + 60 из 100 — без ложного «меньше»', () => {
    const r = run({
      docRows: [docRow(1, { qty: 40 })],
      factRows: [fact(1, 40)],
      edo: {
        identity: 'confirmed',
        rows: [edoRow(1, { qty: 100 })],
        shared: {
          deliveries: 1,
          factRows: [fact(9, 60, { sourceDocumentItemId: 'other', nameRaw: 'Отвод 90° Ф100 №1' })],
        },
      },
    });
    expect(r.lines[0]!.factVsEdo?.status).toBe('match');
  });

  it('общая УПД, факт другой приёмки не сопоставить → «частично», без «меньше»', () => {
    const r = run({
      docRows: [docRow(1, { qty: 40 })],
      factRows: [fact(1, 40)],
      edo: {
        identity: 'confirmed',
        rows: [edoRow(1, { qty: 100 })],
        shared: {
          deliveries: 1,
          factRows: [fact(9, 60, { sourceDocumentItemId: 'other', nameRaw: 'Совсем другое' })],
        },
      },
    });
    expect(r.lines[0]!.factVsEdo?.status).toBe('partial');
    expect(r.summary.partial).toBe(true);
  });

  it('пара с ЭДО не подтверждена → никаких выводов по ЭДО', () => {
    const r = run({
      edo: { identity: 'unconfirmed', rows: [edoRow(1, { qty: 29 })], shared: null },
    });
    expect(r.edoPairUnconfirmed).toBe(true);
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]!.docVsEdo).toBeNull();
    expect(r.lines[0]!.factVsEdo).toBeNull();
  });

  it('строка ЭДО, которой нет в документе: серая строка; если позиция внесена вручную — отмечено', () => {
    const edo = { identity: 'confirmed' as const, rows: [edoRow(1), edoRow(2)], shared: null };
    const missing = run({ edo }).lines.find((l) => l.missingInDoc)!;
    expect(missing.missingInDoc).toEqual({ source: 'edo', presentInDelivery: null });

    const manual = run({
      edo,
      factRows: [fact(1, 10), fact(2, 10, { sourceDocumentId: null, sourceDocumentItemId: null })],
    }).lines.find((l) => l.missingInDoc)!;
    expect(manual.missingInDoc?.presentInDelivery).toBe('manual');

    const detached = run({
      edo,
      factRows: [fact(1, 10), fact(2, 10, { sourceDocumentItemId: null })],
    }).lines.find((l) => l.missingInDoc)!;
    expect(detached.missingInDoc?.presentInDelivery).toBe('detached');
  });

  it('разные единицы → количество не сравнивается', () => {
    const r = run({
      edo: { identity: 'confirmed', rows: [edoRow(1, { unit: 'м2', qty: 3 })], shared: null },
    });
    expect(r.lines[0]!.docVsEdo?.status).toBe('unit_differs');
    expect(r.lines[0]!.factVsEdo?.status).toBe('unit_differs');
  });

  it('точность: цена 304,17 против 304,1700 — совпадает; копейка в сумме — расхождение', () => {
    const r = run({
      docRows: [docRow(1, { price: 304.17, sum: 371.09 })],
      edo: {
        identity: 'confirmed',
        rows: [edoRow(1, { price: 304.1699, sum: 371.1 })],
        shared: null,
      },
    });
    expect(r.lines[0]!.docVsEdo).toEqual({ status: 'differs', fields: ['sum'] });
  });

  it('повторяющиеся позиции с одинаковым именем сопоставляются по номеру строки', () => {
    const same = 'Труба 20';
    const r = run({
      docRows: [docRow(1, { nameRaw: same, qty: 5 }), docRow(2, { nameRaw: same, qty: 7 })],
      factRows: [fact(1, 5), fact(2, 7)],
      edo: {
        identity: 'confirmed',
        rows: [edoRow(1, { nameRaw: same, qty: 5 }), edoRow(2, { nameRaw: same, qty: 7 })],
        shared: null,
      },
    });
    expect(r.lines.map((l) => l.docVsEdo?.status)).toEqual(['match', 'match']);
  });
});

describe('reconcileDocument — фото и полная загрузка', () => {
  it('фото расходится с документом → docVsPhoto «differs»', () => {
    const r = run({ photos: [[{ rowNo: 1, nameRaw: 'Отвод 90° Ф100 №1', qty: 29, unit: 'шт' }]] });
    expect(r.lines[0]!.photo?.qty).toBe(29);
    expect(r.lines[0]!.docVsPhoto?.status).toBe('differs');
  });

  it('два снимка одной страницы — одна строка; разные числа — conflict', () => {
    const shot = (qty: number) => [{ rowNo: 1, nameRaw: 'Отвод 90° Ф100 №1', qty, unit: 'шт' }];
    expect(run({ photos: [shot(10), shot(10)] }).lines[0]!.photo).toEqual({
      qty: 10,
      unit: 'шт',
      conflict: false,
    });
    expect(run({ photos: [shot(10), shot(12)] }).lines[0]!.photo?.conflict).toBe(true);
  });

  it('строка фото за последней позицией документа — «нет в распознанном документе»', () => {
    const r = run({
      photos: [
        [
          { rowNo: 1, nameRaw: 'Отвод 90° Ф100 №1', qty: 10, unit: 'шт' },
          { rowNo: 2, nameRaw: 'Отвод 90° Ф100 №2', qty: 105, unit: 'шт' },
        ],
      ],
    });
    const missing = r.lines.find((l) => l.missingInDoc)!;
    expect(missing.missingInDoc?.source).toBe('photo');
    expect(missing.photo?.qty).toBe(105);
  });

  it('24688: полная загрузка того же УПД даёт недостающую строку 7', () => {
    const docRows = Array.from({ length: 6 }, (_, i) => docRow(i + 1));
    const fullerRows = [...docRows, docRow(7, { id: 'full-7', qty: 105 })];
    const r = run({
      docRows,
      factRows: docRows.map((_, i) => fact(i + 1, 10)),
      fuller: { label: 'PDF поставщика', rows: fullerRows },
    });
    const missing = r.lines.filter((l) => l.missingInDoc);
    expect(missing).toHaveLength(1);
    expect(missing[0]!.missingInDoc?.source).toBe('fuller');
    expect(missing[0]!.fuller?.qty).toBe(105);
    expect(r.summary.missingInDoc).toBe(1);
  });

  it('до подтверждения МОЛ — предварительно', () => {
    expect(run({ confirmed: false }).preliminary).toBe(true);
  });
});
