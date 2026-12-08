/**
 * Справочник «Категории материалов» для сортировщика в два захода (план
 * `temp/material-groups/plan-two-pass.md`, ред. 3, раздел 3) и его версия.
 *
 * Два уровня:
 *  - категории — все включённые категории, в порядке справочника (варианты захода 1);
 *  - подкатегории категории — её включённые подкатегории (варианты захода 2). У категории
 *    без включённых подкатегорий список пуст: заход 2 для её строк не идёт.
 * Собирается из действующих листьев (`buildSortingCategories`): правило «у включённой
 * категории есть хоть одна включённая подкатегория» — то же, что определяет лист.
 * Отключённые подкатегории и подкатегории отключённых категорий в выбор не входят.
 *
 * Текст варианта для модели — название и, если заполнено, описание через точку.
 * Категория подкатегории в её текст не входит: её называет вопрос захода 2. Описание —
 * главный способ подсказать модели «что входит», его владелец дописывает в редакторе без
 * правки кода — на обоих уровнях.
 *
 * Версия (`directoryVersion`) — sha256 от категорий (по коду) и их включённых подкатегорий
 * (по коду): код и текст, принадлежность — вложенностью. Правка названия, описания,
 * включение или перенос меняют версию. Порядок записей и `sortOrder` версию не меняют.
 */
import { createHash } from 'node:crypto';
import { buildSortingCategories, type SortLeafSource } from '@matcheck/contracts';

export interface SortSubcategory {
  /** Код подкатегории — ключ варианта в вопросе захода 2. */
  code: string;
  name: string;
  /** Текст варианта для модели. */
  text: string;
}

export interface SortCategoryNode {
  /** Код категории — ключ варианта в вопросе захода 1. */
  code: string;
  name: string;
  /** Текст варианта для модели. */
  text: string;
  /** Включённые подкатегории в порядке справочника; пусто — заход 2 не идёт. */
  subcategories: SortSubcategory[];
}

export interface SortDirectory {
  /** Включённые категории в порядке справочника (деревом, как `activeSortLeaves`). */
  categories: SortCategoryNode[];
  categoryByCode: ReadonlyMap<string, SortCategoryNode>;
  /** Включённых подкатегорий у включённых категорий. */
  subcategoryCount: number;
  /** `sha256:<hex>`. */
  version: string;
}

export function optionText(args: { name: string; description: string | null }): string {
  const description = args.description?.trim();
  return description ? `${args.name}. ${description}` : args.name;
}

const byCode = (a: { code: string }, b: { code: string }): number =>
  a.code < b.code ? -1 : a.code > b.code ? 1 : 0;

export function directoryVersion(categories: readonly SortCategoryNode[]): string {
  const canonical = [...categories]
    .sort(byCode)
    .map((c) => [c.code, c.text, [...c.subcategories].sort(byCode).map((s) => [s.code, s.text])]);
  return `sha256:${createHash('sha256').update(JSON.stringify(canonical)).digest('hex')}`;
}

/** `catalogue` — весь справочник (как отдаёт `listSortCategories`). */
export function buildSortDirectory(catalogue: readonly SortLeafSource[]): SortDirectory {
  const categories: SortCategoryNode[] = [];
  const categoryByCode = new Map<string, SortCategoryNode>();
  const seen = new Set<string>();
  const unique = (code: string): void => {
    // Код уникален в таблице (UNIQUE), сюда можно попасть только с битым входом.
    if (seen.has(code)) throw new Error('В справочнике повторяется код');
    seen.add(code);
  };
  let subcategoryCount = 0;
  // Листья идут деревом: категория-лист на своём месте, подкатегории — подряд за своей категорией.
  for (const leaf of buildSortingCategories(catalogue)) {
    if (leaf.parent === null) {
      unique(leaf.code);
      const node: SortCategoryNode = {
        code: leaf.code,
        name: leaf.name,
        text: optionText(leaf),
        subcategories: [],
      };
      categories.push(node);
      categoryByCode.set(node.code, node);
      continue;
    }
    let node = categoryByCode.get(leaf.parent.code);
    if (!node) {
      unique(leaf.parent.code);
      node = {
        code: leaf.parent.code,
        name: leaf.parent.name,
        text: optionText(leaf.parent),
        subcategories: [],
      };
      categories.push(node);
      categoryByCode.set(node.code, node);
    }
    unique(leaf.code);
    node.subcategories.push({ code: leaf.code, name: leaf.name, text: optionText(leaf) });
    subcategoryCount += 1;
  }
  return { categories, categoryByCode, subcategoryCount, version: directoryVersion(categories) };
}
