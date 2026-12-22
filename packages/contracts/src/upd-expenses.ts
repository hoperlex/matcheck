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

/**
 * Тип УПД по итоговому виду строк (решение владельца 09.12): «УПД с
 * материалами» / «Материалы + доп. услуги» / «УПД с доп. услугами». `empty` —
 * строк нет; `unknown` — строки не прочитаны (тип не показывается).
 */
export const DOCUMENT_COMPOSITIONS = [
  'materials',
  'mixed',
  'expenses_only',
  'empty',
  'unknown',
] as const;
export const DocumentCompositionSchema = z.enum(DOCUMENT_COMPOSITIONS);
export type DocumentComposition = z.infer<typeof DocumentCompositionSchema>;

export const DOCUMENT_COMPOSITION_LABELS: Record<'materials' | 'mixed' | 'expenses_only', string> =
  {
    materials: 'УПД с материалами',
    mixed: 'Материалы + доп. услуги',
    expenses_only: 'УПД с доп. услугами',
  };

/**
 * Вид строки УПД в трёх слоях: `auto` — правило, `mark` — действующая правка
 * диспетчера (`material` — «это материал»), `effective` — итог (null — материал).
 * `key` — ключ строки для записи правки.
 */
export const LineExpenseSchema = z.object({
  key: z.string(),
  auto: z.object({ kind: ExpenseKindSchema, source: z.enum(['xml', 'rule']) }).nullable(),
  mark: z.object({ mark: ExpenseMarkSchema, by: z.string().nullable(), at: z.string() }).nullable(),
  effective: z.object({ kind: ExpenseKindSchema, source: ExpenseSourceSchema }).nullable(),
});
export type LineExpense = z.infer<typeof LineExpenseSchema>;

/**
 * Правка строки. `documentVersion` — версия, которую видел диспетчер: документ
 * изменился (перераспознан, позиции правили) — 409 `document_changed`.
 * `mark: null` — снять правку («Как определено автоматически»).
 */
export const SetLineExpenseRequestSchema = z.object({
  documentVersion: z.string().min(1),
  mark: ExpenseMarkSchema.nullable(),
});

/**
 * Действие для всей УПД: `expenses` — строкам, которые сейчас не доп. услуга,
 * вид `kind` (по умолчанию «Доставка»; строки-услуги свой вид сохраняют);
 * `materials` — всем строкам «материал»; `auto` — снять все правки документа.
 */
export const SetDocumentExpenseRequestSchema = z.object({
  documentVersion: z.string().min(1),
  action: z.enum(['expenses', 'materials', 'auto']),
  kind: ExpenseKindSchema.optional(),
});

/** Ответ записи правки: новый вид всех строк документа и его тип. */
export const DocumentExpensesResponseSchema = z.object({
  documentVersion: z.string(),
  composition: DocumentCompositionSchema,
  lines: z.array(LineExpenseSchema),
  /** Версия правок документа после записи — как `marksVersion` у GET строк и у состояния ②. */
  marksVersion: z.string(),
});
export type DocumentExpensesResponse = z.infer<typeof DocumentExpensesResponseSchema>;
