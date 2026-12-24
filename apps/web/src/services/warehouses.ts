// Склады (план temp/warehouse/plan-2026-12-17.md): остатки держателей на дату, путь
// материала, загрузки остатков. Чтение — admin, manager, monitor, наблюдатель (свои
// объекты); начало учёта и загрузки — только admin.

import type {
  WarehouseEntryKind,
  WarehouseHistoryResponse,
  WarehouseHistorySort,
  WarehouseHolderResponse,
  WarehouseHoldersResponse,
  WarehouseOnly,
  WarehousePositionSort,
  WarehousePositionsResponse,
  WarehouseSettings,
  WarehouseSiteResponse,
  WarehouseSitesResponse,
  WarehouseTrailResponse,
  WarehouseTransferOptions,
  WarehouseTypeFilter,
  WarehouseUpload,
  WarehouseUploadCreateInput,
  WarehouseUploadParseResponse,
  WarehouseUploadsResponse,
} from '@matcheck/contracts';
import { api, apiDownload, apiUploadFile, saveBlobAsFile } from './api';

export const WAREHOUSES_KEY = 'warehouses';

export type DateOrPeriod = { date?: string; from?: string; to?: string };

export type PositionsFilter = DateOrPeriod & {
  siteId?: string[];
  q?: string;
  purpose?: string;
  type?: WarehouseTypeFilter;
  /** Единицы: уходят повтором параметра — в самой единице бывает запятая. */
  unit?: string[];
  /** Условия по количеству: знак остатка, есть в заявках, есть доступное, обороты. */
  only?: WarehouseOnly[];
  sort?: WarehousePositionSort;
  order?: 'asc' | 'desc';
  includeZero?: boolean;
  limit?: number;
  offset?: number;
};

export type HistoryFilter = {
  from?: string;
  to?: string;
  siteId?: string[];
  q?: string;
  kind?: WarehouseEntryKind[];
  sort?: WarehouseHistorySort;
  order?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
};

/** Списки уходят через запятую; эти — повтором: запятая бывает внутри значения. */
const REPEATED = new Set(['unit']);

function qs(q: Record<string, unknown>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) {
    if (v === undefined || v === null || v === '' || v === false) continue;
    if (Array.isArray(v)) {
      if (REPEATED.has(k)) for (const x of v) p.append(k, String(x));
      else if (v.length) p.set(k, v.join(','));
    } else {
      p.set(k, String(v));
    }
  }
  const s = p.toString();
  return s ? `?${s}` : '';
}

export const warehousesKeys = {
  all: [WAREHOUSES_KEY] as const,
  settings: [WAREHOUSES_KEY, 'settings'] as const,
  holders: (q: object) => [WAREHOUSES_KEY, 'holders', q] as const,
  items: (q: object) => [WAREHOUSES_KEY, 'items', q] as const,
  sites: (q: object) => [WAREHOUSES_KEY, 'sites', q] as const,
  site: (id: string, q: object) => [WAREHOUSES_KEY, 'site', id, q] as const,
  holder: (holder: string, q: object) => [WAREHOUSES_KEY, 'holder', holder, q] as const,
  history: (holder: string, q: object) => [WAREHOUSES_KEY, 'history', holder, q] as const,
  trail: (holder: string, key: string) => [WAREHOUSES_KEY, 'trail', holder, key] as const,
  uploads: (holder: string) => [WAREHOUSES_KEY, 'uploads', holder] as const,
  transferOptions: [WAREHOUSES_KEY, 'me', 'transfer-options'] as const,
};

/** Держатель «Моих материалов» в ключах кэша: свой, отдельный от адресных держателей. */
export const ME_HOLDER = 'me';

export const warehousesApi = {
  settings: () => api.get<WarehouseSettings>('/warehouses/settings'),
  setStart: (startDate: string | null) => api.put<WarehouseSettings>('/warehouses/settings', { startDate }),
  holders: (q: { kind: 'mol' | 'contractor'; date?: string; siteId?: string[]; q?: string; limit?: number; offset?: number }) =>
    api.get<WarehouseHoldersResponse>(`/warehouses${qs(q)}`),
  items: (q: PositionsFilter & { holderKind?: 'mol' | 'contractor'; holder?: string[] }) =>
    api.get<WarehousePositionsResponse>(`/warehouses/items${qs(q)}`),
  /** «Объекты»: Центральный склад каждого объекта = материалы его МОЛ и подрядчиков. */
  sites: (q: { date?: string; q?: string }) => api.get<WarehouseSitesResponse>(`/warehouses/sites${qs(q)}`),
  site: (id: string, q: { date?: string } = {}) =>
    api.get<WarehouseSiteResponse>(`/warehouses/sites/${id}${qs(q)}`),
  holder: (holder: string, q: PositionsFilter) =>
    api.get<WarehouseHolderResponse>(`/warehouses/holders/${encodeURIComponent(holder)}${qs(q)}`),
  history: (holder: string, q: HistoryFilter) =>
    api.get<WarehouseHistoryResponse>(`/warehouses/holders/${encodeURIComponent(holder)}/history${qs(q)}`),
  trail: (holder: string, key: string) =>
    api.get<WarehouseTrailResponse>(`/warehouses/trail${qs({ holder, key })}`),
  uploads: (holder: string) =>
    api.get<WarehouseUploadsResponse>(`/warehouses/holders/${encodeURIComponent(holder)}/uploads`),
  parseUpload: (holder: string, file: File, q: { asOfDate: string; siteId?: string }) =>
    apiUploadFile<WarehouseUploadParseResponse>(
      `/warehouses/holders/${encodeURIComponent(holder)}/uploads/parse${qs(q)}`,
      file,
    ),
  saveUpload: (holder: string, body: WarehouseUploadCreateInput) =>
    api.post<WarehouseUpload>(`/warehouses/holders/${encodeURIComponent(holder)}/uploads`, body),
  cancelUpload: (id: string) => api.post<WarehouseUpload>(`/warehouses/uploads/${id}/cancel`, {}),
  // «Мои материалы»: держатель — из привязки учётки (сервер), в адресе его нет.
  me: (q: PositionsFilter) => api.get<WarehouseHolderResponse>(`/warehouses/me${qs(q)}`),
  meHistory: (q: HistoryFilter) =>
    api.get<WarehouseHistoryResponse>(`/warehouses/me/history${qs(q)}`),
  meTrail: (key: string) => api.get<WarehouseTrailResponse>(`/warehouses/me/trail${qs({ key })}`),
  transferOptions: () => api.get<WarehouseTransferOptions>('/warehouses/me/transfer-options'),
};

export async function downloadUploadTemplate(): Promise<void> {
  const { blob } = await apiDownload('/warehouses/uploads/template.xlsx');
  saveBlobAsFile(blob, 'Шаблон остатков.xlsx');
}

/** Сегодня по Москве — так считает сервер. */
export function mskToday(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Moscow' });
}

/** '2026-01-15' → '15.01.2026'. */
export function ruDay(day: string | null | undefined): string {
  return day ? day.split('-').reverse().join('.') : '—';
}

/** Количество для экрана: «1234.5» → «1 234,5». */
export function qtyRu(v: string | null | undefined): string {
  if (v === null || v === undefined || v === '') return '—';
  const n = Number(v);
  if (!Number.isFinite(n)) return v;
  return n.toLocaleString('ru-RU', { maximumFractionDigits: 4 });
}
