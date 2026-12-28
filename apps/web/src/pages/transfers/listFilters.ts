// Фильтры списка «Перемещения» в адресе страницы. Свои ключи с префиксом t — чтобы не
// смешиваться с фильтрами приёмки и отгрузки. Панель над таблицей и воронки столбцов
// читают и пишут одни и те же параметры.

import {
  TRANSFER_ACTIVE_STATES,
  TransferStateSchema,
  WAREHOUSE_TYPE_FILTERS,
  type TransferListQuery,
  type TransferState,
} from '@matcheck/contracts';

/** Статус — свой у каждой подвкладки: при её смене снимается, как и страница. */
export const TRANSFER_TAB_KEYS = ['tstate', 'tpage'] as const;

/** Всё, что относится к списку; при уходе с «Перемещений» снимается целиком. */
export const TRANSFER_FILTER_KEYS = [
  'tsite',
  'tdir',
  'tholder',
  'titem',
  'tkind',
  'tvia',
  'tq',
  'tno',
  'tfrom',
  'tto',
  ...TRANSFER_TAB_KEYS,
] as const;

const UUID = /^[0-9a-f-]{36}$/i;

export function statesOf(bucket: 'active' | 'closed'): TransferState[] {
  const active = new Set<string>(TRANSFER_ACTIVE_STATES);
  return TransferStateSchema.options.filter((s) => active.has(s) === (bucket === 'active'));
}

/** Фильтры из адреса. Непонятное значение не действует: сервер ответил бы ошибкой вместо списка. */
export function readTransferFilters(p: URLSearchParams, bucket: 'active' | 'closed') {
  const uuid = (key: string) => (UUID.test(p.get(key) ?? '') ? p.get(key)! : undefined);
  const text = (key: string) => p.get(key)?.trim() || undefined;
  const dir = p.get('tdir');
  const holder = p.get('tholder') ?? '';
  const no = p.get('tno') ?? '';
  const siteId = uuid('tsite');
  const direction: TransferListQuery['direction'] =
    siteId && (dir === 'incoming' || dir === 'outgoing') ? dir : 'any';
  return {
    siteId,
    direction,
    holder: /^(mol|contractor):[0-9a-f-]{36}$/i.test(holder) ? holder : undefined,
    item: text('titem'),
    type: WAREHOUSE_TYPE_FILTERS.find((t) => t === p.get('tkind')),
    viaCentral: p.get('tvia') === '1' ? true : undefined,
    q: text('tq'),
    number: /^[1-9]\d{0,8}$/.test(no) ? Number(no) : undefined,
    fromSiteId: uuid('tfrom'),
    toSiteId: uuid('tto'),
    state: statesOf(bucket).find((s) => s === p.get('tstate')),
  };
}
