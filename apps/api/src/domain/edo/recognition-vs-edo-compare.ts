/**
 * Эталон распознавания по ЭДО: распознанный УПД против того же УПД из ЭДО —
 * по каждому полю шапки и каждому полю каждой строки; и два распознавания
 * одного документа (база и кандидат) между собой — относительно ЭДО.
 *
 * Зачем. Правки распознавания (промпт, модель, правило в коде) чинят одни
 * документы и ломают другие, а глазами это видно только на тех, на которые
 * смотрели. УПД из ЭДО — машиночитаемый эталон той же бумаги, поэтому ворота
 * любой правки формулируются так: ни одно поле, которое совпадало с ЭДО, не
 * должно перестать совпадать.
 *
 * Чистые функции: ни базы, ни S3. Их зовёт scripts/recognition-vs-edo.ts,
 * правила закреплены в test/recognition-vs-edo-compare.test.ts.
 *
 * Правила (внешнее ревью 24.11.2026):
 *   * строки сопоставляются один-к-одному общей функцией `matchPhotoRows`:
 *     номер позиции + ключ имени → единственное имя → номер позиции при
 *     совпавших цифрах имени. Количество и сумма в ключ НЕ входят — иначе
 *     строка с ошибочной суммой не нашлась бы вовсе. Повторяющиеся позиции
 *     различает номер строки; неоднозначные остаются несопоставленными;
 *   * количество — с допуском 0,001 и только при совпавшей единице (`unitKey`);
 *   * цена ЭДО округляется до числа знаков цены документа — не меньше двух и не
 *     больше четырёх. «Не меньше двух», потому что число теряет хвостовые нули:
 *     напечатанное «304,20» доходит сюда как 304.2, и округление ЭДО 304,17 до
 *     одного знака дало бы ложное «совпало». Так же считает сверка приёмки
 *     (`delivery-reconciliation.ts` в contracts);
 *   * стоимость строки с НДС и НДС строки — до копейки;
 *   * нет значения у документа — не ноль, а «нет в документе» (`missing`); нет
 *     значения у ЭДО — сравнивать не с чем (`na`).
 *
 * Потерянные строки делятся на «в конце» и «в середине» только по положению
 * (номер строки ЭДО после последней найденной или нет) — причину потери это
 * не называет.
 */
import { matchPhotoRows, unitKey, type PhotoRowPair, type UpdPdfParsed } from '@matcheck/contracts';
import { normalizeDocumentNumber } from '../operations/edo-match.js';

/**
 * Состояние одного поля:
 *   ok           — совпало с ЭДО;
 *   bad          — расходится;
 *   missing      — у документа значения нет, у ЭДО есть;
 *   unit_differs — количество не сравнивается: единица не совпала;
 *   lost         — строка ЭДО в документе не найдена, поле не с чем сравнить;
 *   na           — у ЭДО значения нет: эталона для поля нет.
 */
export type FieldState = 'ok' | 'bad' | 'missing' | 'unit_differs' | 'lost' | 'na';

export const ROW_FIELDS = ['found', 'qty', 'unit', 'price', 'sum', 'vatSum'] as const;
export type RowField = (typeof ROW_FIELDS)[number];
/** Поля строки, у которых есть значение (кроме самого факта «найдена»). */
export type RowValueField = Exclude<RowField, 'found'>;

export const DOC_FIELDS = [
  'docNumber',
  'docDate',
  'totalSum',
  'vatSum',
  'supplierInn',
  'buyerInn',
  'consigneeInn',
  'extraRows',
] as const;
export type DocField = (typeof DOC_FIELDS)[number];

export type FieldResult = {
  state: FieldState;
  /** Значение документа — строкой, для отчёта и для «иначе неверно». */
  doc: string | null;
  edo: string | null;
};

/** Строка распознанного документа (база из БД или кандидат). */
export type DocRow = {
  /** Номер позиции, напечатанный в бланке (графа 1); null — не прочитан. */
  rowNo: number | null;
  nameRaw: string;
  qty: number | null;
  unit: string | null;
  /** Цена за единицу без НДС. */
  price: number | null;
  /** Стоимость строки с НДС. */
  sum: number | null;
  vatSum: number | null;
};

/** Строка УПД из ЭДО — как её отдаёт `readExportItems`. */
export type EdoRow = {
  /** НомСтр из XML. */
  lineNo: number | null;
  nameRaw: string;
  qty: number | null;
  unit: string | null;
  price: number | null;
  sum: number | null;
  vatSum: number | null;
};

export type DocSide = {
  docNumber: string | null;
  /** YYYY-MM-DD. */
  docDate: string | null;
  totalSum: number | null;
  vatSum: number | null;
  supplierInn: string | null;
  buyerInn: string | null;
  consigneeInn: string | null;
  rows: DocRow[];
};

export type EdoSide = {
  docNumber: string | null;
  docDate: string | null;
  totalSum: number | null;
  vatSum: number | null;
  /** Все продавцы из XML: формат допускает нескольких. */
  sellerInns: string[];
  buyerInns: string[];
  consigneeInn: string | null;
  rows: EdoRow[];
};

export type LostAt = 'end' | 'middle';

export type RowComparison = {
  edoIndex: number;
  edoLineNo: number | null;
  edoName: string;
  docIndex: number | null;
  docRowNo: number | null;
  docName: string | null;
  by: PhotoRowPair['by'] | null;
  /** Только у потерянной строки: после последней найденной или между найденными. */
  lostAt: LostAt | null;
  fields: Record<RowField, FieldResult>;
};

export type DocumentComparison = {
  fields: Record<DocField, FieldResult>;
  /** По строке ЭДО — в порядке ЭДО. */
  rows: RowComparison[];
  /** Строки документа, которым нет пары в ЭДО. */
  extraRows: { docIndex: number; rowNo: number | null; name: string }[];
  counts: {
    edoRows: number;
    docRows: number;
    found: number;
    lost: number;
    lostEnd: number;
    lostMiddle: number;
    extra: number;
  };
};

const QTY_EPS = 0.001;

/**
 * Округление «от нуля» с поправкой на двоичное представление: 304.165 × 100
 * в double — 30416.499999999996, и голый Math.round дал бы 304,16.
 */
function roundScaled(value: number, digits: number): number {
  const scaled = Math.abs(value) * 10 ** digits;
  return Math.sign(value) * Math.floor(scaled + 0.5 + Math.max(1e-9, scaled * 1e-12));
}

/** Знаков после запятой у числа документа (не больше 4). */
export function decimalsOf(value: number): number {
  for (let d = 0; d <= 4; d++) {
    const scaled = value * 10 ** d;
    if (Math.abs(Math.round(scaled) - scaled) < 1e-6) return d;
  }
  return 4;
}

function text(value: number | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s === '' ? null : s;
}

function result(
  state: FieldState,
  doc: number | string | null,
  edo: number | string | null,
): FieldResult {
  return { state, doc: text(doc), edo: text(edo) };
}

/** Деньги до копейки. */
export function compareMoney(doc: number | null, edo: number | null): FieldResult {
  if (edo === null) return result('na', doc, edo);
  if (doc === null) return result('missing', doc, edo);
  return result(roundScaled(doc, 2) === roundScaled(edo, 2) ? 'ok' : 'bad', doc, edo);
}

/** Цена: ЭДО округляется до знаков цены документа, но не меньше 2 и не больше 4. */
export function comparePrice(doc: number | null, edo: number | null): FieldResult {
  if (edo === null) return result('na', doc, edo);
  if (doc === null) return result('missing', doc, edo);
  const digits = Math.min(Math.max(decimalsOf(doc), 2), 4);
  return result(roundScaled(doc, digits) === roundScaled(edo, digits) ? 'ok' : 'bad', doc, edo);
}

export function compareUnit(doc: string | null, edo: string | null): FieldResult {
  if (!edo || !unitKey(edo)) return result('na', doc, edo);
  if (!doc || !unitKey(doc)) return result('missing', doc, edo);
  return result(unitKey(doc) === unitKey(edo) ? 'ok' : 'bad', doc, edo);
}

/** Количество — только при совпавшей единице: «2 т» и «2000 кг» числом не сравнить. */
export function compareQty(doc: DocRow, edo: EdoRow, unit: FieldResult): FieldResult {
  if (edo.qty === null) return result('na', doc.qty, edo.qty);
  if (unit.state !== 'ok') return result('unit_differs', doc.qty, edo.qty);
  if (doc.qty === null) return result('missing', doc.qty, edo.qty);
  return result(Math.abs(doc.qty - edo.qty) <= QTY_EPS + 1e-9 ? 'ok' : 'bad', doc.qty, edo.qty);
}

const digitsOnly = (value: string | null | undefined): string => (value ?? '').replace(/\D/g, '');

/** ИНН стороны: совпал ли прочитанный с одним из ИНН этой стороны в XML. Только цифры, без проверки контрольных. */
export function compareInn(doc: string | null, edo: readonly (string | null)[]): FieldResult {
  const edoInns = [...new Set(edo.map(digitsOnly).filter(Boolean))];
  const edoText = edoInns.length ? edoInns.join('/') : null;
  if (!edoInns.length) return result('na', doc, edoText);
  if (!digitsOnly(doc)) return result('missing', doc, edoText);
  return result(edoInns.includes(digitsOnly(doc)) ? 'ok' : 'bad', doc, edoText);
}

export function compareNumber(doc: string | null, edo: string | null): FieldResult {
  if (!normalizeDocumentNumber(edo)) return result('na', doc, edo);
  if (!normalizeDocumentNumber(doc)) return result('missing', doc, edo);
  return result(
    normalizeDocumentNumber(doc) === normalizeDocumentNumber(edo) ? 'ok' : 'bad',
    doc,
    edo,
  );
}

/** Дата: YYYY-MM-DD (в начале строки) или DD.MM.YYYY → YYYY-MM-DD. */
export function isoDateOf(value: string | null | undefined): string | null {
  const s = (value ?? '').trim();
  const iso = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  if (iso) return iso[1]!;
  const ru = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(s);
  return ru ? `${ru[3]}-${ru[2]}-${ru[1]}` : null;
}

export function compareDate(doc: string | null, edo: string | null): FieldResult {
  const d = isoDateOf(doc);
  const e = isoDateOf(edo);
  if (!e) return result('na', doc, edo);
  if (!d) return result('missing', doc, edo);
  return result(d === e ? 'ok' : 'bad', d, e);
}

/** Поля одной сопоставленной строки. */
export function compareRowFields(doc: DocRow, edo: EdoRow): Record<RowValueField, FieldResult> {
  const unit = compareUnit(doc.unit, edo.unit);
  return {
    qty: compareQty(doc, edo, unit),
    unit,
    price: comparePrice(doc.price, edo.price),
    sum: compareMoney(doc.sum, edo.sum),
    vatSum: compareMoney(doc.vatSum, edo.vatSum),
  };
}

/**
 * Пары «строка документа ↔ строка ЭДО». Документ опознан (пара с ЭДО уже
 * установлена), поэтому третий шаг — номер позиции при совпавших цифрах имени —
 * включён: так проходит имя, прочитанное с опечаткой.
 */
export function matchRows(docRows: readonly DocRow[], edoRows: readonly EdoRow[]): PhotoRowPair[] {
  return matchPhotoRows(
    docRows.map((r) => ({ rowNo: r.rowNo, nameRaw: r.nameRaw })),
    edoRows.map((r) => ({ rowNo: r.lineNo, nameRaw: r.nameRaw })),
    { byNumber: true },
  );
}

export function compareDocument(doc: DocSide, edo: EdoSide): DocumentComparison {
  const pairs = matchRows(doc.rows, edo.rows);
  const byEdo = new Map(pairs.map((p) => [p.docIndex, p]));
  const pairedDoc = new Set(pairs.map((p) => p.photoIndex));
  // Положение строки ЭДО — напечатанный номер, а без него порядок в файле.
  const position = (j: number) => edo.rows[j]!.lineNo ?? j + 1;
  const lastFound = pairs.length ? Math.max(...pairs.map((p) => position(p.docIndex))) : -Infinity;

  const rows: RowComparison[] = edo.rows.map((edoRow, j) => {
    const pair = byEdo.get(j);
    if (!pair) {
      const lost = (value: number | string | null): FieldResult => result('lost', null, value);
      return {
        edoIndex: j,
        edoLineNo: edoRow.lineNo,
        edoName: edoRow.nameRaw,
        docIndex: null,
        docRowNo: null,
        docName: null,
        by: null,
        lostAt: position(j) > lastFound ? 'end' : 'middle',
        fields: {
          found: lost(edoRow.nameRaw),
          qty: lost(edoRow.qty),
          unit: lost(edoRow.unit),
          price: lost(edoRow.price),
          sum: lost(edoRow.sum),
          vatSum: lost(edoRow.vatSum),
        },
      };
    }
    const docRow = doc.rows[pair.photoIndex]!;
    return {
      edoIndex: j,
      edoLineNo: edoRow.lineNo,
      edoName: edoRow.nameRaw,
      docIndex: pair.photoIndex,
      docRowNo: docRow.rowNo,
      docName: docRow.nameRaw,
      by: pair.by,
      lostAt: null,
      fields: {
        found: result('ok', docRow.nameRaw, edoRow.nameRaw),
        ...compareRowFields(docRow, edoRow),
      },
    };
  });

  const extraRows = doc.rows
    .map((row, i) => ({ docIndex: i, rowNo: row.rowNo, name: row.nameRaw }))
    .filter((row) => !pairedDoc.has(row.docIndex));
  const lostRows = rows.filter((row) => row.lostAt !== null);

  return {
    fields: {
      docNumber: compareNumber(doc.docNumber, edo.docNumber),
      docDate: compareDate(doc.docDate, edo.docDate),
      totalSum: compareMoney(doc.totalSum, edo.totalSum),
      vatSum: compareMoney(doc.vatSum, edo.vatSum),
      supplierInn: compareInn(doc.supplierInn, edo.sellerInns),
      buyerInn: compareInn(doc.buyerInn, edo.buyerInns),
      consigneeInn: compareInn(doc.consigneeInn, [edo.consigneeInn]),
      // Лишняя строка — расхождение документа целиком: у неё нет строки ЭДО,
      // к которой её можно было бы привязать.
      extraRows: result(extraRows.length === 0 ? 'ok' : 'bad', extraRows.length, 0),
    },
    rows,
    extraRows,
    counts: {
      edoRows: edo.rows.length,
      docRows: doc.rows.length,
      found: pairs.length,
      lost: lostRows.length,
      lostEnd: lostRows.filter((row) => row.lostAt === 'end').length,
      lostMiddle: lostRows.filter((row) => row.lostAt === 'middle').length,
      extra: extraRows.length,
    },
  };
}

/**
 * Переход поля от базы к кандидату:
 *   regression    — было верно, стало неверно (в том числе строка потерялась
 *                   или единица разошлась и количество уже не сверить);
 *   fix           — было неверно, стало верно;
 *   changed_wrong — было неверно и осталось неверно, но иначе (другое значение
 *                   или другое состояние). Не починка;
 *   same          — без изменений.
 */
export type Transition = 'regression' | 'fix' | 'changed_wrong' | 'same';

export function classifyTransition(base: FieldResult, candidate: FieldResult): Transition {
  if (base.state === 'ok') return candidate.state === 'ok' ? 'same' : 'regression';
  if (candidate.state === 'ok') return 'fix';
  // Эталона нет — нечего и сравнивать (ЭДО у базы и кандидата одна и та же).
  if (base.state === 'na' || candidate.state === 'na') return 'same';
  return base.state !== candidate.state || base.doc !== candidate.doc ? 'changed_wrong' : 'same';
}

export type SlotDiff = {
  /** null — поле документа; иначе индекс строки ЭДО. */
  edoIndex: number | null;
  edoLineNo: number | null;
  edoName: string | null;
  field: DocField | RowField;
  transition: Exclude<Transition, 'same'>;
  base: FieldResult;
  candidate: FieldResult;
};

export type TransitionCounts = { regression: number; fix: number; changedWrong: number };

export type BaseCandidateComparison = {
  diffs: SlotDiff[];
  total: TransitionCounts;
  byField: Record<DocField | RowField, TransitionCounts>;
};

const zeroCounts = (): TransitionCounts => ({ regression: 0, fix: 0, changedWrong: 0 });

/**
 * База против кандидата по каждому полю. Оба сравнения обязаны быть сделаны с
 * ОДНОЙ И ТОЙ ЖЕ ЭДО: строки сопоставляются по индексу строки ЭДО.
 */
export function compareBaseCandidate(
  base: DocumentComparison,
  candidate: DocumentComparison,
): BaseCandidateComparison {
  if (base.rows.length !== candidate.rows.length) {
    throw new Error('База и кандидат сравнены с разными ЭДО: число строк ЭДО различается');
  }
  const byField = Object.fromEntries(
    [...DOC_FIELDS, ...ROW_FIELDS].map((field) => [field, zeroCounts()]),
  ) as Record<DocField | RowField, TransitionCounts>;
  const total = zeroCounts();
  const diffs: SlotDiff[] = [];
  const add = (slot: Omit<SlotDiff, 'transition'>, transition: Transition) => {
    if (transition === 'same') return;
    diffs.push({ ...slot, transition });
    const key = transition === 'changed_wrong' ? 'changedWrong' : transition;
    byField[slot.field][key] += 1;
    total[key] += 1;
  };

  for (const field of DOC_FIELDS) {
    const b = base.fields[field];
    const c = candidate.fields[field];
    add(
      { edoIndex: null, edoLineNo: null, edoName: null, field, base: b, candidate: c },
      classifyTransition(b, c),
    );
  }
  base.rows.forEach((row, j) => {
    const other = candidate.rows[j]!;
    for (const field of ROW_FIELDS) {
      const b = row.fields[field];
      const c = other.fields[field];
      add(
        {
          edoIndex: j,
          edoLineNo: row.edoLineNo,
          edoName: row.edoName,
          field,
          base: b,
          candidate: c,
        },
        classifyTransition(b, c),
      );
    }
  });
  return { diffs, total, byField };
}

/**
 * Разбор кандидата (ответ модели после правил) → сторона документа.
 *
 * Количество null → 0: ровно так строку пишет воркер (колонка qty NOT NULL,
 * строка-услуга без количества хранится нулём), иначе база и кандидат
 * расходились бы на пустом месте. Единица уже приведена схемой к «шт».
 */
export function docSideFromParsed(parsed: UpdPdfParsed): DocSide {
  return {
    docNumber: parsed.docNumber ?? null,
    docDate: isoDateOf(parsed.docDate),
    totalSum: parsed.totalSum ?? null,
    vatSum: parsed.vatSum ?? null,
    supplierInn: parsed.supplier?.inn ?? null,
    // В ответе модели покупатель (графа 6) — `recipient`: так его пишет воркер
    // в buyer_inn_raw.
    buyerInn: parsed.recipient?.inn ?? null,
    consigneeInn: parsed.consignee?.inn ?? null,
    rows: parsed.items.map((item) => ({
      rowNo: item.rowNo ?? null,
      nameRaw: item.nameRaw,
      qty: item.qty ?? 0,
      unit: item.unit ?? null,
      price: item.price ?? null,
      sum: item.sum ?? null,
      vatSum: item.vatSum ?? null,
    })),
  };
}
