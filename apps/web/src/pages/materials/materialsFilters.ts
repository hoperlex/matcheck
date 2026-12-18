/**
 * Фильтры «Истории поступлений» в адресе страницы.
 *
 * Раньше они жили в useState: открыл приёмку из строки, закрыл — История
 * открывалась с нуля, а «Назад» браузера фильтров тоже не возвращал. Теперь
 * адрес — единственный источник, а память списков (shared/listMemory) отдаёт
 * его при возврате.
 */
import { parseCsvIds, toCsvIds } from '../../shared/utils/csvIds';
import type { SearchParamsPatch } from '../../shared/utils/searchParams';

/**
 * Вид строки журнала — значение фильтра «Тип» (1c): поступление и отгрузка без
 * перемещений и перемещения каждой стороны отдельно.
 */
export type MovementType = 'intake' | 'intake_transfer' | 'shipment' | 'shipment_transfer';

const ALL_TYPES: MovementType[] = ['intake', 'intake_transfer', 'shipment', 'shipment_transfer'];

/**
 * По умолчанию — всё поступившее на объект: «Поступление» и «Перемещение ·
 * поступление» (раньше — один «Поступление», куда входили и перемещения).
 */
export const DEFAULT_MOVEMENT_TYPES: MovementType[] = ['intake', 'intake_transfer'];

/** Значение `type`, когда в воронке не выбрано ничего (= показать всё). */
const NO_TYPES = 'all';

export type DayRange = { from: string | null; to: string | null };

export type MaterialsFilters<S extends string = string> = {
  siteIds: string[];
  contractorIds: string[];
  /** МОЛ строки (склады, 0173): получатель поступления, МОЛ откуда/куда у перемещения. */
  molIds: string[];
  q: string;
  types: MovementType[];
  dateRange: DayRange;
  docDateRange: DayRange;
  sort: S | null;
  order: 'asc' | 'desc';
  page: number;
};

/** Ключи, которые снимает «Сбросить». Сортировка остаётся: это не фильтр. */
export const MATERIALS_FILTER_KEYS = [
  'site',
  'contractor',
  'mol',
  'q',
  'type',
  'dfrom',
  'dto',
  'docFrom',
  'docTo',
] as const;

const DAY = /^\d{4}-\d{2}-\d{2}$/;

// День из адреса уходит на сервер как `${day}T00:00:00.000Z`: мусор из
// подправленной руками ссылки дал бы 400 вместо таблицы.
function day(raw: string | null): string | null {
  return raw && DAY.test(raw) ? raw : null;
}

/**
 * Значения `type` в адресе. intake / shipment — вся сторона вместе с
 * перемещениями (так было до 1c: старые ссылки и память списков не меняют
 * смысла); *_plain — сторона без перемещений; *_transfer — только перемещения.
 */
const URL_TOKENS: Record<string, MovementType[]> = {
  intake: ['intake', 'intake_transfer'],
  intake_plain: ['intake'],
  intake_transfer: ['intake_transfer'],
  shipment: ['shipment', 'shipment_transfer'],
  shipment_plain: ['shipment'],
  shipment_transfer: ['shipment_transfer'],
};

function ordered(types: Iterable<MovementType>): MovementType[] {
  const set = new Set(types);
  return ALL_TYPES.filter((t) => set.has(t));
}

function parseTypes(raw: string | null): MovementType[] {
  if (raw === NO_TYPES) return [];
  const parsed = ordered(parseCsvIds(raw).flatMap((t) => URL_TOKENS[t] ?? []));
  return parsed.length ? parsed : DEFAULT_MOVEMENT_TYPES;
}

function sideToken(types: MovementType[], side: 'intake' | 'shipment'): string | null {
  const plain = types.includes(side);
  const transfer = types.includes(`${side}_transfer`);
  if (plain && transfer) return side;
  if (plain) return `${side}_plain`;
  if (transfer) return `${side}_transfer`;
  return null;
}

/** Значение `type` для адреса; null — значение по умолчанию (параметр снимается). */
export function typesParam(types: MovementType[]): string | null {
  const t = ordered(types);
  if (t.length === 0) return NO_TYPES;
  if (t.join(',') === DEFAULT_MOVEMENT_TYPES.join(',')) return null;
  return [sideToken(t, 'intake'), sideToken(t, 'shipment')].filter(Boolean).join(',');
}

/**
 * Параметры запроса /reports/movements. Целая сторона — прежним `type` (запрос
 * тот же, что до 1c), всё или ничего — без параметра, любое другое сочетание —
 * `kinds`.
 */
export function movementTypeQuery(types: MovementType[]): { type?: 'intake' | 'shipment'; kinds?: string } {
  const t = ordered(types);
  if (t.length === 0 || t.length === ALL_TYPES.length) return {};
  const key = t.join(',');
  if (key === 'intake,intake_transfer') return { type: 'intake' };
  if (key === 'shipment,shipment_transfer') return { type: 'shipment' };
  return { kinds: key };
}

export function readMaterialsFilters<S extends string>(
  params: URLSearchParams,
  asSort: (key: unknown) => S | null,
): MaterialsFilters<S> {
  const page = Number.parseInt(params.get('page') ?? '', 10);
  const sort = asSort(params.get('sort'));
  return {
    siteIds: parseCsvIds(params.get('site')),
    contractorIds: parseCsvIds(params.get('contractor')),
    molIds: parseCsvIds(params.get('mol')),
    q: params.get('q') ?? '',
    types: parseTypes(params.get('type')),
    dateRange: { from: day(params.get('dfrom')), to: day(params.get('dto')) },
    docDateRange: { from: day(params.get('docFrom')), to: day(params.get('docTo')) },
    sort,
    order: sort && params.get('order') === 'asc' ? 'asc' : 'desc',
    page: Number.isFinite(page) && page > 1 ? page : 1,
  };
}

/** Патч адреса для панели фильтров: любая смена — с первой страницы. */
export function panelPatch(patch: {
  siteIds?: string[];
  contractorIds?: string[];
  molIds?: string[];
  q?: string;
}): SearchParamsPatch {
  return {
    site: 'siteIds' in patch ? toCsvIds(patch.siteIds) : undefined,
    contractor: 'contractorIds' in patch ? toCsvIds(patch.contractorIds) : undefined,
    mol: 'molIds' in patch ? toCsvIds(patch.molIds) : undefined,
    q: 'q' in patch ? patch.q : undefined,
    page: null,
  };
}

export function resetPatch(): SearchParamsPatch {
  const patch: SearchParamsPatch = { page: null };
  for (const key of MATERIALS_FILTER_KEYS) patch[key] = null;
  return patch;
}

export function hasMaterialsFilters(params: URLSearchParams): boolean {
  return MATERIALS_FILTER_KEYS.some((key) => params.has(key));
}
