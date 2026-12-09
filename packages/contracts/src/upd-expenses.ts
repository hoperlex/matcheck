/**
 * Доп. расходы в юридических УПД приёмки: доставка, погрузка, покраска, резка…
 * Строка УПД остаётся строкой документа; вид расхода — отдельный признак
 * MatCheck поверх юридического `ПрТовРаб` (план temp/upd-additional-expenses).
 *
 * Правило (api: domain/expenses/line-expense.ts) ставит вид автоматически,
 * диспетчер может его сменить или вернуть строке «материал».
 */
import { z } from 'zod';

/** Виды доп. расхода. Порядок — порядок в выпадающем списке. */
export const EXPENSE_KINDS = [
  'delivery',
  'loading',
  'painting',
  'processing',
  'packaging',
  'other',
] as const;
export const ExpenseKindSchema = z.enum(EXPENSE_KINDS);
export type ExpenseKind = z.infer<typeof ExpenseKindSchema>;

export const EXPENSE_KIND_LABELS: Record<ExpenseKind, string> = {
  delivery: 'Доставка',
  loading: 'Погрузка / разгрузка',
  painting: 'Покраска',
  processing: 'Резка и обработка',
  packaging: 'Упаковка и тара',
  other: 'Прочая услуга',
};

/** Ручная правка диспетчера: вид расхода или «это материал». */
export const EXPENSE_MARKS = [...EXPENSE_KINDS, 'material'] as const;
export const ExpenseMarkSchema = z.enum(EXPENSE_MARKS);
export type ExpenseMark = z.infer<typeof ExpenseMarkSchema>;

/**
 * Откуда вид: `xml` — продавец пометил строку работой или услугой (ПрТовРаб 2/3),
 * `rule` — по началу названия, `manual` — правка диспетчера.
 */
export const EXPENSE_SOURCES = ['xml', 'rule', 'manual'] as const;
export const ExpenseSourceSchema = z.enum(EXPENSE_SOURCES);
export type ExpenseSource = z.infer<typeof ExpenseSourceSchema>;
