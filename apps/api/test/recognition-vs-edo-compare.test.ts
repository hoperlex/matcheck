import { describe, expect, it } from 'vitest';
import type { UpdPdfParsed } from '@matcheck/contracts';
import {
  classifyTransition,
  compareBaseCandidate,
  compareDocument,
  comparePrice,
  docSideFromParsed,
  type DocRow,
  type DocSide,
  type EdoRow,
  type EdoSide,
} from '../src/domain/edo/recognition-vs-edo-compare.js';

const docRow = (i: number, over: Partial<DocRow> = {}): DocRow => ({
  rowNo: i,
  nameRaw: `Отвод 90° Ф100 №${i}`,
  qty: 10,
  unit: 'шт',
  price: 100,
  sum: 1220,
  vatSum: 220,
  ...over,
});

const edoRow = (i: number, over: Partial<EdoRow> = {}): EdoRow => ({
  lineNo: i,
  nameRaw: `Отвод 90° Ф100 №${i}`,
  qty: 10,
  unit: 'шт',
  price: 100,
  sum: 1220,
  vatSum: 220,
  ...over,
});

const docSide = (rows: DocRow[], over: Partial<DocSide> = {}): DocSide => ({
  docNumber: 'УТ-2214',
  docDate: '2026-11-10',
  totalSum: rows.reduce((acc, r) => acc + (r.sum ?? 0), 0),
  vatSum: rows.reduce((acc, r) => acc + (r.vatSum ?? 0), 0),
  supplierInn: '7707083893',
  buyerInn: '7736050003',
  consigneeInn: null,
  rows,
  ...over,
});

const edoSide = (rows: EdoRow[], over: Partial<EdoSide> = {}): EdoSide => ({
  docNumber: 'УТ-2214',
  docDate: '2026-11-10',
  totalSum: rows.reduce((acc, r) => acc + (r.sum ?? 0), 0),
  vatSum: rows.reduce((acc, r) => acc + (r.vatSum ?? 0), 0),
  sellerInns: ['7707083893'],
  buyerInns: ['7736050003'],
  consigneeInn: null,
  rows,
  ...over,
});

describe('compareDocument: сопоставление строк', () => {
  it('повторяющиеся позиции различаются номером строки', () => {
    const name = 'Кабель ВВГнг 3х2,5';
    const doc = docSide([
      docRow(1, { nameRaw: name, qty: 100, sum: 12200 }),
      docRow(2),
      docRow(3, { nameRaw: name, qty: 50, sum: 6100 }),
    ]);
    const edo = edoSide([
      edoRow(1, { nameRaw: name, qty: 100, sum: 12200 }),
      edoRow(2),
      edoRow(3, { nameRaw: name, qty: 50, sum: 6100 }),
    ]);
    const result = compareDocument(doc, edo);
    expect(result.counts).toMatchObject({ found: 3, lost: 0, extra: 0 });
    expect(result.rows.map((r) => r.docIndex)).toEqual([0, 1, 2]);
    expect(
      result.rows.every((r) => r.fields.qty.state === 'ok' && r.fields.sum.state === 'ok'),
    ).toBe(true);
  });

  it('повторяющиеся позиции без номера строки — не сопоставлены, а не угаданы', () => {
    const name = 'Кабель ВВГнг 3х2,5';
    const doc = docSide([
      docRow(1, { nameRaw: name, rowNo: null }),
      docRow(2, { nameRaw: name, rowNo: null }),
    ]);
    const edo = edoSide([edoRow(1, { nameRaw: name }), edoRow(2, { nameRaw: name })]);
    const result = compareDocument(doc, edo);
    expect(result.counts).toMatchObject({ found: 0, lost: 2, extra: 2 });
    expect(result.fields.extraRows.state).toBe('bad');
  });

  it('ошибочная сумма не мешает найти строку: строка найдена, сумма расходится', () => {
    const doc = docSide([docRow(1), docRow(2, { sum: 12200, vatSum: 2200 })]);
    const edo = edoSide([edoRow(1), edoRow(2)]);
    const result = compareDocument(doc, edo);
    expect(result.counts).toMatchObject({ found: 2, lost: 0, extra: 0 });
    expect(result.rows[1]!.fields.found.state).toBe('ok');
    expect(result.rows[1]!.fields.sum).toMatchObject({ state: 'bad', doc: '12200', edo: '1220' });
    expect(result.rows[1]!.fields.vatSum.state).toBe('bad');
    expect(result.rows[1]!.fields.qty.state).toBe('ok');
  });

  it('потерянные строки делятся на «в конце» и «в середине» по номеру строки', () => {
    const doc = docSide([docRow(1), docRow(3)]);
    const edo = edoSide([edoRow(1), edoRow(2), edoRow(3), edoRow(4), edoRow(5)]);
    const result = compareDocument(doc, edo);
    expect(result.counts).toMatchObject({ found: 2, lost: 3, lostMiddle: 1, lostEnd: 2, extra: 0 });
    expect(result.rows[1]!.lostAt).toBe('middle');
    expect(result.rows[3]!.lostAt).toBe('end');
    expect(result.rows[1]!.fields.qty.state).toBe('lost');
  });
});

describe('compareDocument: поля строки', () => {
  it('разные единицы: количество не сравнивается, единица расходится', () => {
    const doc = docSide([docRow(1, { unit: 'кг', qty: 2000 })]);
    const edo = edoSide([edoRow(1, { unit: 'т', qty: 2 })]);
    const row = compareDocument(doc, edo).rows[0]!;
    expect(row.fields.unit.state).toBe('bad');
    expect(row.fields.qty.state).toBe('unit_differs');
  });

  it('«пог. м» и «Пог.м» — одна единица, количество сравнивается', () => {
    const doc = docSide([docRow(1, { unit: 'пог. м', qty: 204 })]);
    const edo = edoSide([edoRow(1, { unit: 'Пог.м', qty: 204.0004 })]);
    const row = compareDocument(doc, edo).rows[0]!;
    expect(row.fields.unit.state).toBe('ok');
    expect(row.fields.qty.state).toBe('ok');
  });

  it('количество: допуск 0,001, не больше', () => {
    const doc = docSide([docRow(1, { qty: 29 })]);
    const edo = edoSide([edoRow(1, { qty: 29.002 })]);
    expect(compareDocument(doc, edo).rows[0]!.fields.qty.state).toBe('bad');
  });

  it('цена 304,17 против 304,1700 — совпала; ЭДО 304,1667 округляется до знаков документа', () => {
    // В БД numeric(18,4): '304.1700' → 304.17.
    expect(comparePrice(Number('304.1700'), 304.17).state).toBe('ok');
    expect(comparePrice(304.17, Number('304.1700')).state).toBe('ok');
    expect(comparePrice(304.17, 304.16666667).state).toBe('ok');
    expect(comparePrice(304.17, 304.165).state).toBe('ok');
    expect(comparePrice(304.1667, 304.16666667).state).toBe('ok');
    expect(comparePrice(304.16, 304.16666667).state).toBe('bad');
  });

  it('цена: «304,20» доходит как 304.2 и не сходится с ЭДО 304,17', () => {
    expect(comparePrice(304.2, 304.17).state).toBe('bad');
    expect(comparePrice(304, 304.0).state).toBe('ok');
  });

  it('нет значения у документа — «нет в документе», а не ноль; нет у ЭДО — сравнивать не с чем', () => {
    const doc = docSide([docRow(1, { price: null, vatSum: null })]);
    const edo = edoSide([edoRow(1, { sum: null })]);
    const fields = compareDocument(doc, edo).rows[0]!.fields;
    expect(fields.price.state).toBe('missing');
    expect(fields.vatSum.state).toBe('missing');
    expect(fields.sum.state).toBe('na');
  });
});

describe('compareDocument: поля документа', () => {
  it('итог до копейки, ИНН по любому из продавцов, номер без учёта двойников букв', () => {
    const rows = [docRow(1)];
    const doc = docSide(rows, {
      docNumber: 'YT-2214',
      totalSum: 1220.004,
      supplierInn: '7707083893',
    });
    const edo = edoSide([edoRow(1)], { sellerInns: ['5012093506', '7707083893'] });
    const fields = compareDocument(doc, edo).fields;
    expect(fields.docNumber.state).toBe('ok');
    expect(fields.totalSum.state).toBe('ok');
    expect(fields.supplierInn.state).toBe('ok');
    expect(fields.consigneeInn.state).toBe('na');
  });

  it('ИНН покупателя не прочитан — «нет в документе»', () => {
    const doc = docSide([docRow(1)], { buyerInn: null, totalSum: 1220.02 });
    const fields = compareDocument(doc, edoSide([edoRow(1)])).fields;
    expect(fields.buyerInn.state).toBe('missing');
    expect(fields.totalSum.state).toBe('bad');
  });
});

describe('compareBaseCandidate', () => {
  const edo = edoSide([edoRow(1, { qty: 29 }), edoRow(2), edoRow(3)]);

  it('регресс «было верно → стало неверно» обнаруживается', () => {
    const base = compareDocument(docSide([docRow(1, { qty: 29 }), docRow(2), docRow(3)]), edo);
    const candidate = compareDocument(docSide([docRow(1, { qty: 16 }), docRow(2), docRow(3)]), edo);
    const diff = compareBaseCandidate(base, candidate);
    expect(diff.total).toEqual({ regression: 1, fix: 0, changedWrong: 0 });
    expect(diff.diffs[0]).toMatchObject({ field: 'qty', edoIndex: 0, transition: 'regression' });
  });

  it('потерянная у кандидата строка — регресс и строки, и её полей', () => {
    const base = compareDocument(docSide([docRow(1, { qty: 29 }), docRow(2), docRow(3)]), edo);
    const candidate = compareDocument(docSide([docRow(1, { qty: 29 }), docRow(2)]), edo);
    const diff = compareBaseCandidate(base, candidate);
    expect(diff.byField.found.regression).toBe(1);
    expect(diff.byField.qty.regression).toBe(1);
    expect(diff.total.fix).toBe(0);
  });

  it('«неверно → иначе неверно» не считается починкой', () => {
    const base = compareDocument(docSide([docRow(1, { qty: 16 }), docRow(2), docRow(3)]), edo);
    const candidate = compareDocument(
      docSide([docRow(1, { qty: 240 }), docRow(2), docRow(3)]),
      edo,
    );
    const diff = compareBaseCandidate(base, candidate);
    expect(diff.total).toEqual({ regression: 0, fix: 0, changedWrong: 1 });
    expect(diff.diffs[0]!.transition).toBe('changed_wrong');
  });

  it('«неверно → верно» — починка; одинаково неверно — без перехода', () => {
    const base = compareDocument(
      docSide([docRow(1, { qty: 16 }), docRow(2, { price: 99 }), docRow(3)]),
      edo,
    );
    const candidate = compareDocument(
      docSide([docRow(1, { qty: 29 }), docRow(2, { price: 99 }), docRow(3)]),
      edo,
    );
    const diff = compareBaseCandidate(base, candidate);
    expect(diff.total).toEqual({ regression: 0, fix: 1, changedWrong: 0 });
  });

  it('classifyTransition: нет эталона — перехода нет', () => {
    expect(
      classifyTransition(
        { state: 'na', doc: '1', edo: null },
        { state: 'na', doc: '2', edo: null },
      ),
    ).toBe('same');
    expect(
      classifyTransition(
        { state: 'lost', doc: null, edo: '29' },
        { state: 'bad', doc: '16', edo: '29' },
      ),
    ).toBe('changed_wrong');
  });
});

describe('docSideFromParsed', () => {
  it('кандидат: количество null → 0 (как пишет воркер), покупатель — recipient', () => {
    const parsed = {
      docNumber: 'УТ-2214',
      docDate: '10.11.2026',
      totalSum: 1220,
      vatSum: 220,
      supplier: { inn: '7707083893' },
      recipient: { inn: '7736050003' },
      consignee: null,
      items: [
        {
          nameRaw: 'Доставка',
          rowNo: 1,
          qty: null,
          unit: 'шт',
          price: null,
          sum: 1220,
          vatSum: 220,
        },
      ],
      confidence: 0.9,
    } as UpdPdfParsed;
    const side = docSideFromParsed(parsed);
    expect(side.docDate).toBe('2026-11-10');
    expect(side.buyerInn).toBe('7736050003');
    expect(side.rows[0]!.qty).toBe(0);
    const fields = compareDocument(
      side,
      edoSide([edoRow(1, { nameRaw: 'Доставка', qty: 0, price: null })]),
    ).rows[0]!.fields;
    expect(fields.qty.state).toBe('ok');
  });
});
