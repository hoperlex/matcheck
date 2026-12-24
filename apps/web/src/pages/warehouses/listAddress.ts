// Состояние списков «Складов» в адресе страницы: фильтры, сортировка и страница переживают
// уход к человеку и возврат («К списку», вкладка, «Назад» браузера, обновление страницы).

import type { TableProps } from 'antd';
import {
  WAREHOUSE_ONLY,
  WAREHOUSE_POSITION_SORTS,
  type WarehouseOnly,
  type WarehousePositionSort,
} from '@matcheck/contracts';
import type { ColumnToolsState } from '../../shared/ui/columnTools';
import { patchSearchParams } from '../../shared/utils/searchParams';
import { parseCsvIds } from '../../shared/utils/csvIds';
import { mskToday } from '../../services/warehouses';
import { readPeriod, readTypeFilter } from './shared';

/** undefined — не трогать, null и пусто — снять, массив — параметр повтором. */
export type AddressPatch = Record<string, string | readonly string[] | null | undefined>;

export function patchAddress(current: URLSearchParams, patch: AddressPatch): URLSearchParams {
  const single: Record<string, string | null | undefined> = {};
  const lists: [string, readonly string[]][] = [];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined || value === null || typeof value === 'string') single[key] = value;
    else lists.push([key, value]);
  }
  const next = patchSearchParams(current, single);
  for (const [key, values] of lists) {
    next.delete(key);
    for (const v of values) next.append(key, v);
  }
  return next;
}

export type Order = 'asc' | 'desc';
type Sorter<T> = Parameters<NonNullable<TableProps<T>['onChange']>>[2];

export const readOrder = (raw: string | null): Order => (raw === 'desc' ? 'desc' : 'asc');
export const antdOrder = (o: Order): 'ascend' | 'descend' => (o === 'desc' ? 'descend' : 'ascend');

/** Щелчок по заголовку: столбец и направление; третий щелчок возвращает обычный порядок. */
export function sortOf<T>(sorter: Sorter<T>): { key: string | null; order: Order | null } {
  const s = Array.isArray(sorter) ? sorter[0] : sorter;
  if (!s?.order || s.columnKey === undefined) return { key: null, order: null };
  // «По возрастанию» — значение по умолчанию, в адресе его нет.
  return { key: String(s.columnKey), order: s.order === 'descend' ? 'desc' : null };
}

// ─── Списки, которые есть целиком (люди, подрядчики, объекты) ───────────────────

const FILTER_PREFIX = 'f_';

export function readToolsState(params: URLSearchParams, defaultSort: string): ColumnToolsState {
  const filters: Record<string, string[]> = {};
  for (const key of new Set(params.keys())) {
    if (key.startsWith(FILTER_PREFIX)) filters[key.slice(FILTER_PREFIX.length)] = params.getAll(key);
  }
  return {
    sort: { key: params.get('sort') ?? defaultSort, order: antdOrder(readOrder(params.get('order'))) },
    filters,
  };
}

/** Изменение таблицы → адрес. Столбцы из `own` держат фильтр в своих параметрах. */
export function toolsPatch<T>(
  own: ReadonlySet<string>,
  ...[, filters, sorter, extra]: Parameters<NonNullable<TableProps<T>['onChange']>>
): AddressPatch {
  if (extra.action === 'paginate') return {};
  if (extra.action === 'sort') {
    const { key, order } = sortOf(sorter);
    return { sort: key, order, page: null };
  }
  const patch: AddressPatch = { page: null };
  for (const [key, value] of Object.entries(filters)) {
    if (!own.has(key)) patch[FILTER_PREFIX + key] = (value ?? []).map(String);
  }
  return patch;
}

/** Снять все воронки списка. */
export function clearToolsPatch(params: URLSearchParams): AddressPatch {
  const patch: AddressPatch = {};
  for (const key of params.keys()) if (key.startsWith(FILTER_PREFIX)) patch[key] = null;
  return patch;
}

// ─── Позиции: сортирует и фильтрует сервер ───────────────────────────────

const PERIOD_KEYS = new Set<string>(['opening', 'received', 'transferIn', 'transferOut', 'correction']);
const TODAY_KEYS = new Set<string>(['reserved', 'available']);

/**
 * Фильтры и сортировка позиций из адреса. Столбцы периода и «только на сегодня» при другом
 * режиме не показываются, поэтому их сортировка и условия тогда не действуют (и вернутся
 * вместе с режимом), а не сужают список молча.
 */
export function readPositions(params: URLSearchParams) {
  const period = readPeriod(params);
  const isPeriod = period.mode === 'period';
  const isCurrent = !isPeriod && period.date === mskToday();
  const applies = (key: string) =>
    PERIOD_KEYS.has(key) ? isPeriod : TODAY_KEYS.has(key) ? isCurrent : true;
  const only = parseCsvIds(params.get('only'));
  return {
    period,
    isPeriod,
    isCurrent,
    q: params.get('q') ?? '',
    type: readTypeFilter(params),
    unit: params.getAll('unit'),
    only: WAREHOUSE_ONLY.filter((k) => only.includes(k) && applies(k)) as WarehouseOnly[],
    sort: WAREHOUSE_POSITION_SORTS.find((k) => k === params.get('sort') && applies(k)) as
      | WarehousePositionSort
      | undefined,
    order: readOrder(params.get('order')),
  };
}
export type PositionsState = ReturnType<typeof readPositions>;

// ─── Строка, из которой ушли ────────────────────────────────────────────────

let leftRow: { tab: string; row: string } | null = null;

/** Уходим из списка к человеку: при возврате эта строка будет на экране. */
export function rememberRow(tab: string, row: string): void {
  leftRow = { tab, row };
}
export const rowToReturn = (tab: string): string | null => (leftRow?.tab === tab ? leftRow.row : null);
export function forgetRow(): void {
  leftRow = null;
}
