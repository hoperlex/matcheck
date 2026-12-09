/**
 * Сортировка строк по справочнику «Категории материалов» (план
 * `temp/material-groups/plan.md`, ред. 7, разделы 7–8; два захода — `plan-two-pass.md`,
 * ред. 3): тело и ответ `POST /api/v1/sorting/run`, флаги `classify` / `debug` маршрутов
 * чтения и «действующие листья» справочника (`activeSortLeaves`, `buildSortingCategories`).
 * Листья задают оба уровня сортировщика: лист-категория — категория без подкатегорий
 * (заход 2 не идёт), лист-подкатегория — вариант захода 2 своей категории.
 *
 * Справочник берёт сервер: категории от клиента не принимаются. Результат —
 * блок `classification` (`sorting-classification.ts`), ничего не сохраняется.
 */
import { z } from 'zod';
import { ClassificationSchema } from './sorting-classification.js';
import type { SortCategory } from './sort-categories.js';

/** Категория верхнего уровня, под которой лежит лист-подкатегория. */
export const SortingCategoryParentSchema = z.object({
  code: z.string(),
  name: z.string(),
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
  description: z.string().nullable(),
  /** Категория, под которой лежит подкатегория-лист; у листа-категории — null. */
  parent: SortingCategoryParentSchema.nullable(),
});
export type SortingCategory = z.infer<typeof SortingCategorySchema>;

// ───────────────────────────── запрос и ответ ─────────────────────────────

/** Строк в одном запросе не больше: 20 частей по 25 строк, до 40 вызовов Decisions (два захода на часть). */
export const SORTING_MAX_ROWS = 500;

/** Строка на сортировку, переданная клиентом (окно RD — выбранные позиции). */
export const SortingInputRowSchema = z
  .object({
    /** Ключ строки у клиента — по нему сопоставляется ответ; в запросе не повторяется. */
    rowKey: z.string().min(1).max(100),
    name: z.string().max(2000),
    unit: z.string().max(64).nullable(),
  })
  .strict();
export type SortingInputRow = z.infer<typeof SortingInputRowSchema>;

/**
 * Что сортировать, если строки берёт сервер:
 *  - `source_document` — позиции распознанного документа (`sdi:<id>`, по номеру строки);
 *  - `rd_run` — позиции извлечения OpenRouter в окне RD (`rd:<попытка>:<номер с 0>`):
 *    указанная попытка или последняя завершённая с результатом.
 */
export const SortingTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('source_document'), id: z.string().uuid() }).strict(),
  z
    .object({
      kind: z.literal('rd_run'),
      id: z.string().uuid(),
      attemptNo: z.number().int().min(1).optional(),
    })
    .strict(),
]);
export type SortingTarget = z.infer<typeof SortingTargetSchema>;

/** Тело `POST /api/v1/sorting/run`: `target` ИЛИ `rows`. */
export const SortingRunRequestSchema = z.union([
  z.object({ target: SortingTargetSchema }).strict(),
  z
    .object({ rows: z.array(SortingInputRowSchema).min(1).max(SORTING_MAX_ROWS) })
    .strict()
    .superRefine((req, ctx) => {
      // Ответ сопоставляется со строкой по `rowKey`: повтор сделал бы это неоднозначным.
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
    }),
]);
export type SortingRunRequest = z.infer<typeof SortingRunRequestSchema>;

/** Флаг строки запроса: `1` — включён, `0` или нет — выключен. */
const QueryFlagSchema = z.enum(['0', '1']).optional();

/** Query `POST /api/v1/sorting/run`: `debug=1` — сырые вызовы OpenRouter (только admin). */
export const SortingRunQuerySchema = z.object({ debug: QueryFlagSchema });
export type SortingRunQuery = z.infer<typeof SortingRunQuerySchema>;

/**
 * Query маршрутов чтения (`GET /source-documents/:id`, `GET /admin/rd/runs/:id/result`):
 * `classify=1` добавляет к ответу блок `classification` (только admin, сортировка включена;
 * у остальных ролей, включая manager, блока нет), `debug=1` — его поле `debug` (тоже только
 * admin). Без флагов ответ не меняется.
 * Прочие параметры строки запроса не отклоняются — как и до флагов.
 */
export const SortingReadQuerySchema = z
  .object({ classify: QueryFlagSchema, debug: QueryFlagSchema })
  .passthrough();
export type SortingReadQuery = z.infer<typeof SortingReadQuerySchema>;

export const SortingRunResponseSchema = z.object({ classification: ClassificationSchema });
export type SortingRunResponse = z.infer<typeof SortingRunResponseSchema>;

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
 *  - активная подкатегория активной категории (вариант захода 2);
 *  - активная категория, у которой нет ни одной активной подкатегории (все
 *    выключены или их вообще нет) — она сама становится листом, заход 2 не идёт.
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

/**
 * Действующие листья справочника с категорией-родителем. `catalogue` — ВЕСЬ
 * справочник (как отдаёт `GET /admin/sort-categories`): в список попадают только
 * `activeSortLeaves`, а у подкатегории — её категория в поле `parent` (код,
 * название, описание). Категории-родители с активными подкатегориями отдельными
 * записями не идут — сортировщик собирает их из поля `parent` (`directory.ts`).
 */
export function buildSortingCategories(catalogue: readonly SortLeafSource[]): SortingCategory[] {
  return leafEntries(catalogue).map(({ leaf, parent }) => ({
    code: leaf.code,
    name: leaf.name,
    description: leaf.description,
    parent: parent && { code: parent.code, name: parent.name, description: parent.description },
  }));
}
