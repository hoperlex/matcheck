/**
 * Заготовка «На сортировку»: тело запроса к будущему сортировщику строк
 * таблиц, распознанных RD, и формат его ответа. Сортировщик не подключён:
 * `POST /api/v1/admin/sorting/run` разбирает тело этой схемой и отвечает 501.
 * Рядом со схемой — функции: «действующие листья» справочника категорий
 * (`activeSortLeaves`) и сборка тела запроса (`buildSortingRequest` из
 * `buildSortingCategories` и `buildSortingRows`). Окно и
 * будущий сортировщик берут тело отсюда, а не собирают его сами.
 *
 * Ячейки идут МАССИВОМ по порядку, а не объектом «шапка → значение»: шапки
 * таблиц повторяются и бывают пустыми.
 */
import { z } from 'zod';
import type { SortCategory } from './sort-categories.js';

/**
 * Внешний сервис из переключателя в «Настройках». В теле запроса это поле для
 * превью; боевой выбор сервиса — `resolveExternalService()` на сервере, а не
 * значение из тела.
 */
export const SortingServiceSchema = z.enum(['openrouter', 'rd']);
export type SortingService = z.infer<typeof SortingServiceSchema>;

/** Категория верхнего уровня, под которой лежит лист-подкатегория: контекст для сортировщика. */
export const SortingCategoryParentSchema = z.object({
  code: z.string(),
  name: z.string(),
  /** Описание категории — подсказка сортировщику, как и у листа. */
  description: z.string().nullable(),
});
export type SortingCategoryParent = z.infer<typeof SortingCategoryParentSchema>;

/**
 * Действующий лист справочника — то, к чему сортировщик вправе отнести строку.
 * Категории-родители отдельными записями в список не входят.
 */
export const SortingCategorySchema = z.object({
  code: z.string(),
  name: z.string(),
  /** Описание — подсказка сортировщику. */
  description: z.string().nullable(),
  /** Категория, под которой лежит подкатегория-лист; у листа-категории — null. */
  parent: SortingCategoryParentSchema.nullable(),
});
export type SortingCategory = z.infer<typeof SortingCategorySchema>;

export const SortingCellSchema = z.object({
  /** Позиция ячейки в строке, с 0. */
  index: z.number().int().min(0),
  /** Заголовок колонки; шапка пустая или короче строки — null. */
  column: z.string().nullable(),
  value: z.string(),
});
export type SortingCell = z.infer<typeof SortingCellSchema>;

export const SortingRowSchema = z.object({
  /** `<номер таблицы>:<номер строки>` (с 0) — по нему сопоставляется ответ. */
  rowKey: z.string().regex(/^\d+:\d+$/),
  table: z.object({
    name: z.string().nullable(),
    /** Лист документа (сквозной `page_index` RD); null — RD номер не прислал. */
    pageIndex: z.number().int().min(0).nullable(),
  }),
  cells: z.array(SortingCellSchema),
});
export type SortingRow = z.infer<typeof SortingRowSchema>;

export const SortingRequestSchema = z
  .object({
    service: SortingServiceSchema,
    /** Пустой список схема допускает: «нет действующих категорий» решает окно, не маршрут. */
    categories: z.array(SortingCategorySchema),
    rows: z.array(SortingRowSchema).min(1),
  })
  .superRefine((req, ctx) => {
    // Ответ сортировщика сопоставляется со строкой по `rowKey`: повтор сделал бы это неоднозначным.
    const seen = new Set<string>();
    req.rows.forEach((row, i) => {
      if (seen.has(row.rowKey)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['rows', i, 'rowKey'],
          message: 'rowKey повторяется',
        });
      }
      seen.add(row.rowKey);
    });
  });
export type SortingRequest = z.infer<typeof SortingRequestSchema>;

/** Ответ сортировщика на одну строку. */
export const SortingResultItemSchema = z.object({
  rowKey: z.string(),
  /** Код действующего листа справочника или null — «не определено». */
  categoryCode: z.string().nullable(),
  confidence: z.number().min(0).max(1).optional(),
  comment: z.string().nullable(),
});
export type SortingResultItem = z.infer<typeof SortingResultItemSchema>;

export const SortingResponseSchema = z.object({
  items: z.array(SortingResultItemSchema),
});
export type SortingResponse = z.infer<typeof SortingResponseSchema>;

// ───────────────────────────── действующие листья ─────────────────────────────

/** Поля записи справочника, которых хватает для выбора листьев и сборки запроса. */
export type SortLeafSource = Pick<
  SortCategory,
  'id' | 'parentId' | 'code' | 'name' | 'description' | 'sortOrder' | 'isActive'
>;

/** Порядок внутри уровня: `sortOrder`, затем `name`, затем `code` (чтобы порядок был однозначным). */
function bySortOrder(a: SortLeafSource, b: SortLeafSource): number {
  return (
    a.sortOrder - b.sortOrder || a.name.localeCompare(b.name, 'ru') || a.code.localeCompare(b.code)
  );
}

/**
 * Действующие листья справочника — то, во что сортировщик вправе отнести строку:
 *  - активная подкатегория активной категории;
 *  - активная категория, у которой нет ни одной активной подкатегории (все
 *    выключены или их вообще нет) — она сама становится листом.
 * Выключенная категория — не лист, и её подкатегории тоже не листья, даже если
 * сами включены. Подкатегория, чьей категории нет в списке, не лист: включена
 * ли категория, неизвестно.
 *
 * Считается по `isActive` и `parentId`, а не по `effectiveActive` с сервера:
 * функция работает и по записям, пришедшим без производного поля.
 *
 * Порядок — деревом: категории по `sortOrder`, затем `name`; лист-категория
 * стоит на месте категории, подкатегории — вслед за ней в своём порядке.
 */
export function activeSortLeaves<T extends SortLeafSource>(categories: readonly T[]): T[] {
  return leafEntries(categories).map((e) => e.leaf);
}

/** Лист вместе с категорией, под которой он лежит (у листа-категории — null). */
function leafEntries<T extends SortLeafSource>(
  categories: readonly T[],
): { leaf: T; parent: T | null }[] {
  const tops = categories.filter((c) => c.parentId === null).sort(bySortOrder);
  const childrenOf = new Map<string, T[]>();
  for (const c of categories) {
    if (c.parentId === null) continue;
    const list = childrenOf.get(c.parentId) ?? [];
    list.push(c);
    childrenOf.set(c.parentId, list);
  }
  const entries: { leaf: T; parent: T | null }[] = [];
  for (const top of tops) {
    if (!top.isActive) continue;
    const activeKids = (childrenOf.get(top.id) ?? []).filter((c) => c.isActive).sort(bySortOrder);
    if (activeKids.length === 0) entries.push({ leaf: top, parent: null });
    else for (const kid of activeKids) entries.push({ leaf: kid, parent: top });
  }
  return entries;
}

// ───────────────────────────── сборка тела запроса ─────────────────────────────

/**
 * Выбранная строка таблицы результата RD (форма совпадает с `RdSelectedRow`
 * окна). Окно передаёт строки по номеру таблицы, затем по номеру строки.
 */
export interface SortingSelectedRow {
  /** Номер таблицы в `tables[]` результата, с 0. */
  tableIndex: number;
  /** Номер строки в таблице, с 0. */
  rowIndex: number;
  table: { name: string | null; pageIndex: number | null };
  /** Шапка как пришла: может повторяться, быть пустой и короче или длиннее строки. */
  columns: readonly string[];
  row: readonly string[];
}

/** Ключ строки в запросе и ответе: зависит только от номеров таблицы и строки. */
export function sortingRowKey(tableIndex: number, rowIndex: number): string {
  return `${tableIndex}:${rowIndex}`;
}

/**
 * Ячейки строки МАССИВОМ по порядку. Подпись колонки берётся из шапки по
 * индексу; шапка пустая (или из одних пробелов), короче строки — `column: null`.
 * Ячеек ровно столько, сколько в строке: шапка длиннее строки лишних не рождает.
 */
export function buildSortingCells(
  columns: readonly string[],
  row: readonly string[],
): SortingCell[] {
  return row.map((value, index) => {
    const header = columns[index];
    return {
      index,
      column: header !== undefined && header.trim() !== '' ? header : null,
      value,
    };
  });
}

/**
 * Действующие листья справочника в виде записей запроса. `catalogue` — ВЕСЬ
 * справочник (как отдаёт `GET /admin/sort-categories`): в список попадают только
 * `activeSortLeaves`, а у подкатегории — её категория в поле `parent` (код,
 * название, описание). Категории-родители с активными подкатегориями отдельными
 * записями не идут: сортировщик не должен отнести строку к «общей» категории.
 */
export function buildSortingCategories(catalogue: readonly SortLeafSource[]): SortingCategory[] {
  return leafEntries(catalogue).map(({ leaf, parent }) => ({
    code: leaf.code,
    name: leaf.name,
    description: leaf.description,
    parent: parent && { code: parent.code, name: parent.name, description: parent.description },
  }));
}

/**
 * Строки запроса из выбора: `rowKey`, ячейки массивом, таблица. Порядок —
 * как передан (окно: по таблице, затем по строке), функция его не меняет. Повтор
 * той же строки (тот же `tableIndex` и `rowIndex`) отбрасывается: ответ
 * сопоставляется по `rowKey`, дубль сделал бы сопоставление неоднозначным.
 * Номер листа не целый или отрицательный (окно разбирает ответ RD терпимо, схема
 * строгая) заменяется на null — «RD номер не прислал».
 */
export function buildSortingRows(selection: readonly SortingSelectedRow[]): SortingRow[] {
  const seen = new Set<string>();
  const rows: SortingRow[] = [];
  for (const s of selection) {
    const rowKey = sortingRowKey(s.tableIndex, s.rowIndex);
    if (seen.has(rowKey)) continue;
    seen.add(rowKey);
    const page = s.table.pageIndex;
    rows.push({
      rowKey,
      table: {
        name: s.table.name,
        pageIndex: page !== null && Number.isInteger(page) && page >= 0 ? page : null,
      },
      cells: buildSortingCells(s.columns, s.row),
    });
  }
  return rows;
}

/**
 * Тело `POST /api/v1/admin/sorting/run`: `buildSortingCategories` +
 * `buildSortingRows` + сервис. Пустой выбор даёт `rows: []`, который схема
 * отклонит (`min(1)`): не отправлять.
 */
export function buildSortingRequest(args: {
  service: SortingService;
  categories: readonly SortLeafSource[];
  selection: readonly SortingSelectedRow[];
}): SortingRequest {
  return {
    service: args.service,
    categories: buildSortingCategories(args.categories),
    rows: buildSortingRows(args.selection),
  };
}
