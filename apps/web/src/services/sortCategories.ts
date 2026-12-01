import type {
  SortCategoriesResponse,
  SortCategory,
  SortCategoryCreate,
  SortCategoryPatch,
} from '@matcheck/contracts';
import { ApiError, api } from './api';

/** Ключ запроса справочника в кэше React Query. */
export const SORT_CATEGORIES_KEY = ['admin', 'sort-categories'] as const;

const PATH = '/admin/sort-categories';

export async function fetchSortCategories(): Promise<SortCategory[]> {
  const res = await api.get<SortCategoriesResponse>(PATH);
  return res.items;
}

export const createSortCategory = (body: SortCategoryCreate) => api.post<SortCategory>(PATH, body);

export const patchSortCategory = (id: string, body: SortCategoryPatch) =>
  api.patch<SortCategory>(`${PATH}/${id}`, body);

/** Строка дерева: категория, у которой подкатегории лежат в `children` (у подкатегории поля нет). */
export type SortCategoryRow = SortCategory & { children?: SortCategoryRow[] };

/**
 * Список → дерево в два уровня. Порядок — как пришёл (сервер уже отдаёт
 * `sort_order`, затем `name`). Подкатегория, чьей категории в списке нет, не
 * теряется: показывается на верхнем уровне.
 */
export function buildSortCategoryTree(items: readonly SortCategory[]): SortCategoryRow[] {
  const ids = new Set(items.map((i) => i.id));
  const childrenOf = new Map<string, SortCategoryRow[]>();
  const roots: SortCategoryRow[] = [];
  for (const item of items) {
    if (item.parentId && ids.has(item.parentId)) {
      const list = childrenOf.get(item.parentId) ?? [];
      list.push({ ...item });
      childrenOf.set(item.parentId, list);
    } else {
      roots.push({ ...item });
    }
  }
  for (const root of roots) {
    const kids = childrenOf.get(root.id);
    // Пустой `children` antd рисовал бы как раскрывающуюся строку — ключ ставим только при детях.
    if (kids && kids.length > 0) root.children = kids;
  }
  return roots;
}

/** Понятный текст по коду ответа сервера; нет в таблице — сообщение сервера. */
const ERROR_TEXT: Record<string, string> = {
  sort_category_code_taken: 'Такой код уже занят — выберите другой.',
  invalid_code: 'Код — от 1 до 32 символов: строчные латинские буквы, цифры и «_».',
  code_immutable: 'Код после создания не меняется.',
  self_parent: 'Категория не может быть родителем самой себе.',
  parent_not_found: 'Категория-родитель не найдена — обновите страницу.',
  parent_not_top_level:
    'Родителем может быть только категория верхнего уровня: третьего уровня нет.',
  has_children: 'У категории есть подкатегории: сначала перенесите их в другую категорию.',
  sort_category_not_found: 'Запись не найдена — обновите страницу.',
};

export function sortCategoryErrorText(err: unknown): string {
  if (err instanceof ApiError && ERROR_TEXT[err.code]) return ERROR_TEXT[err.code]!;
  if (err instanceof Error && err.message) return err.message;
  return 'Не удалось сохранить. Повторите попытку.';
}
