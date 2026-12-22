import { formatMoneyRu } from '../../shared/utils/formatRu';
import { computeVatSum, toNum } from './itemMoney';
import type { EdoItemsResponse } from './useDeliveryEdoItems';

/**
 * Сводки блока с УПД из ЭДО: «ЭДО: …» и «Факт: …».
 *
 * Без вердикта «совпало/расходится»: цена со скана округлена до копеек, и на
 * больших количествах разница в рублях — не улика. Две суммы стоят рядом, а
 * неизвестное видно явно — не считается нулём и не прячется в итоге.
 */

/** Сумма по известным слагаемым и число неизвестных. value null — известных нет. */
export type PartialSum = { value: number | null; missing: number };

function add(total: PartialSum, part: number | null): PartialSum {
  if (part === null) return { ...total, missing: total.missing + 1 };
  return { value: (total.value ?? 0) + part, missing: total.missing };
}

const EMPTY: PartialSum = { value: null, missing: 0 };

export type FactRow = {
  qtyActual: string | null;
  qtyPlanned: string | null;
  price: string | null;
  vatRate: string | null;
  vatSum: string | null;
};

/**
 * Факт приёмки. Правило то же, что у сохранения (`buildPatch` в KppPage): без
 * НДС — Σ qty × price, НДС — пересчитанный, а если пересчитать нечем — тот,
 * что лежит в строке.
 */
export function factTotals(rows: readonly FactRow[]): {
  count: number;
  exVat: PartialSum;
  vat: PartialSum;
} {
  let exVat = EMPTY;
  let vat = EMPTY;
  for (const row of rows) {
    const qty = toNum(row.qtyActual) ?? toNum(row.qtyPlanned);
    const price = toNum(row.price);
    exVat = add(exVat, qty !== null && price !== null ? qty * price : null);
    vat = add(vat, computeVatSum(row) ?? toNum(row.vatSum));
  }
  return { count: rows.length, exVat, vat };
}

/** УПД из ЭДО блока — по итогам документов, только готовые. */
export function edoTotals(documents: readonly EdoItemsResponse[]): {
  count: number;
  exVat: PartialSum;
  vat: PartialSum;
} {
  let exVat = EMPTY;
  let vat = EMPTY;
  let count = 0;
  for (const document of documents) {
    count += document.items.length;
    exVat = add(exVat, document.totals?.totalExVat ?? null);
    vat = add(vat, document.totals?.vatSum ?? null);
  }
  return { count, exVat, vat };
}

/**
 * Разбивка строк УПД на материалы и доп. услуги (по `expense.effective`), без НДС — та же база,
 * что у «ЭДО: …». Итог документа остаётся рядом как был; здесь — сумма по строкам.
 */
export type LineSplit = {
  /** Все строки. */
  total: PartialSum;
  materials: PartialSum;
  expenses: PartialSum;
  /**
   * Итог документов без НДС минус сумма строк, ₽. null — сходится или сравнить нечем (у какой-то
   * строки или УПД суммы нет: неизвестное нулём не считаем и расхождением не объявляем).
   */
  mismatch: number | null;
};

const cents = (value: number) => Math.round(value * 100);

/**
 * Разбивка по строкам готовых УПД блока. null — разбивать нечем: строк нет, сервер (старый)
 * не прислал вид хотя бы одной строки или ни у одной строки нет суммы без НДС. Строка без суммы —
 * «неизвестно», не 0.
 */
export function edoLineSplit(documents: readonly EdoItemsResponse[]): LineSplit | null {
  let total = EMPTY;
  let materials = EMPTY;
  let expenses = EMPTY;
  let materialLines = 0;
  let expenseLines = 0;
  for (const document of documents) {
    for (const item of document.items) {
      if (!item.expense) return null;
      total = add(total, item.sumExVat);
      if (item.expense.effective) {
        expenseLines += 1;
        expenses = add(expenses, item.sumExVat);
      } else {
        materialLines += 1;
        materials = add(materials, item.sumExVat);
      }
    }
  }
  if (materialLines + expenseLines === 0) return null;
  // Ни у одной строки нет суммы без НДС (ручная УПД: распознавание сумм без НДС не отдаёт) —
  // разбивать нечего, строка «По строкам: без НДС — …» была бы шумом.
  if (total.value === null) return null;
  // Группа без строк — известный ноль, а не «неизвестно».
  const known = (sum: PartialSum, lines: number): PartialSum =>
    lines === 0 ? { value: 0, missing: 0 } : sum;
  const documentTotals = documents.map((document) => document.totals?.totalExVat ?? null);
  const documentTotal = documentTotals.every((sum): sum is number => sum !== null)
    ? documentTotals.reduce((a, b) => a + b, 0)
    : null;
  const mismatch =
    documentTotal !== null && total.value !== null && total.missing === 0
      ? cents(documentTotal) !== cents(total.value)
        ? documentTotal - total.value
        : null
      : null;
  return {
    total,
    materials: known(materials, materialLines),
    expenses: known(expenses, expenseLines),
    mismatch,
  };
}

/** «По строкам: без НДС 68 250,00 ₽ · в т. ч. материалы 48 450,00 ₽ · доп. услуги 19 800,00 ₽». */
export function lineSplitText(split: LineSplit): string {
  const what = 'суммы без НДС';
  return [
    `По строкам: без НДС ${formatPartialSum(split.total, what, 'rows')}`,
    `в т. ч. материалы ${formatPartialSum(split.materials, what, 'rows')}`,
    `доп. услуги ${formatPartialSum(split.expenses, what, 'rows')}`,
  ].join(' · ');
}

/** Пометка, когда сумма строк не сходится с итогом УПД; null — сходится или сравнить нечем. */
export function lineSplitWarning(split: LineSplit): string | null {
  if (split.mismatch === null) return null;
  return `⚠ сумма строк не сходится с итогом УПД без НДС: разница ${formatMoneyRu(Math.abs(split.mismatch))}`;
}

/** «у 1 строки», «у 3 строк», «у 21 строки». */
function rowsGenitive(n: number): string {
  return n % 10 === 1 && n % 100 !== 11 ? 'строки' : 'строк';
}

/**
 * «58 763,11 ₽», «58 763,11 ₽ (у 2 строк нет цены)» или «—».
 * `what` — чего не хватает: «цены», «НДС», «итога без НДС».
 */
export function formatPartialSum(sum: PartialSum, what: string, of: 'rows' | 'documents'): string {
  if (sum.value === null) return '—';
  const money = formatMoneyRu(sum.value);
  if (sum.missing === 0) return money;
  const whom = of === 'rows' ? `${sum.missing} ${rowsGenitive(sum.missing)}` : `${sum.missing} УПД`;
  return `${money} (у ${whom} нет ${what})`;
}

/**
 * Факт этой приёмки и других приёмок с той же УПД — одной суммой. Правило то
 * же, что у `factTotals`: неизвестное не становится нулём.
 */
export function sharedFactTotals(
  current: readonly FactRow[],
  others: readonly { rows: readonly FactRow[] }[],
): ReturnType<typeof factTotals> {
  return factTotals([...current, ...others.flatMap((delivery) => delivery.rows)]);
}

/** «на 2 приёмки», «на 5 приёмок», «на 21 приёмку» — общая с шапкой и списком. */
export { deliveriesAccusative } from '../../shared/utils/edoSummaryView';
