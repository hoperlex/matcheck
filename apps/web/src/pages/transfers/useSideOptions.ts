// Кого можно выбрать стороной перемещения на объекте: сначала те, кто на объекте есть
// (МОЛ с остатком, подрядчики по связи или остатку), ниже — остальные МОЛ: привязки МОЛ
// к объекту в базе нет.

import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { CustomerCounterparty, ResponsiblePerson, WarehouseTransferOptions } from '@matcheck/contracts';
import { api } from '../../services/api';
import { warehousesApi, warehousesKeys } from '../../services/warehouses';
import { usePermissions } from '../../shared/hooks/usePermissions';
import { CENTRAL, CENTRAL_LABEL, isMolRef, type SideRef } from './sides';

export type SideOption = {
  value: SideRef;
  label: string;
  /** Позиций числится на объекте; undefined — не известно (чужие остатки не показываются). */
  positions?: number;
  disabled?: boolean;
};
export type SideGroup = { label: string; options: SideOption[] };

export type SideOptions = { groups: SideGroup[]; loading: boolean };

const group = (label: string, options: SideOption[]): SideGroup[] => (options.length ? [{ label, options }] : []);

export function useSideOptions(
  siteId: string | undefined,
  opts: { member?: WarehouseTransferOptions; names?: Record<SideRef, string> } = {},
): SideOptions {
  const { member, names } = opts;
  const stockAllowed = usePermissions().canView('warehouses');
  const site = useQuery({
    queryKey: warehousesKeys.site(siteId ?? '', { form: true }),
    queryFn: () => warehousesApi.site(siteId!),
    enabled: !member && stockAllowed && !!siteId,
    staleTime: 30_000,
  });
  // «Склады» закрыты матрицей прав, а перемещения открыты: списки — из справочников.
  const plain = !member && !stockAllowed;
  const mols = useQuery({
    queryKey: ['responsible-persons', 'active'],
    queryFn: () => api.get<{ items: ResponsiblePerson[] }>('/responsible-persons?activeOnly=true&limit=500'),
    enabled: plain,
  });
  const contractors = useQuery({
    queryKey: ['customer-counterparties', 'all'],
    queryFn: () => api.get<{ items: CustomerCounterparty[] }>('/customer-counterparties?limit=5000'),
    enabled: plain,
  });

  const groups = useMemo<SideGroup[]>(() => {
    if (!siteId) return [];
    const central: SideGroup = { label: 'Склад объекта', options: [{ value: CENTRAL, label: CENTRAL_LABEL }] };
    let out: SideGroup[];
    if (member) {
      out = [
        central,
        ...group(
          'Подрядчики на объекте',
          member.contractors
            .filter((c) => c.siteIds.includes(siteId))
            .map((c) => ({ value: `contractor:${c.id}`, label: c.name })),
        ),
        ...group('МОЛ', member.recipients.map((r) => ({ value: `mol:${r.id}`, label: r.name }))),
      ];
    } else if (plain) {
      out = [
        central,
        ...group('МОЛ', (mols.data?.items ?? []).map((m) => ({ value: `mol:${m.id}`, label: m.fullName }))),
        ...group(
          'Подрядчики',
          (contractors.data?.items ?? []).map((c) => ({ value: `contractor:${c.id}`, label: c.name })),
        ),
      ];
    } else {
      const d = site.data;
      if (!d) return withNames([central], names);
      const total = [...d.mols, ...d.contractors].reduce((s, h) => s + h.positions, 0);
      out = [
        { label: 'Склад объекта', options: [{ value: CENTRAL, label: CENTRAL_LABEL, positions: total }] },
        ...group('МОЛ на объекте', d.mols.map((h) => ({ value: h.holder, label: h.name, positions: h.positions }))),
        ...group(
          'Подрядчики на объекте',
          // Контрагент без пары в справочнике подрядчиков стороной быть не может.
          d.contractors
            .filter((h) => h.kind === 'contractor')
            .map((h) => ({ value: h.holder, label: h.name, positions: h.positions })),
        ),
        ...group('Другие МОЛ', d.otherMols.map((m) => ({ value: `mol:${m.id}`, label: m.name }))),
      ];
    }
    return withNames(out, names);
  }, [siteId, member, plain, site.data, mols.data, contractors.data, names]);

  return { groups, loading: site.isLoading || mols.isLoading || contractors.isLoading };
}

/** Стороны заявки, которых в списках объекта нет, — отдельной группой, чтобы не показать id. */
function withNames(groups: SideGroup[], names: Record<SideRef, string> | undefined): SideGroup[] {
  const known = new Set(groups.flatMap((g) => g.options.map((o) => o.value)));
  const extra = Object.entries(names ?? {}).filter(([ref]) => !known.has(ref));
  return [...groups, ...group('Из заявки', extra.map(([value, label]) => ({ value, label })))];
}

/** Только МОЛ — для «МОЛ склада». */
export function molGroups(groups: SideGroup[], exclude: (SideRef | null)[]): SideGroup[] {
  return groups
    .map((g) => ({ ...g, options: g.options.filter((o) => isMolRef(o.value) && !exclude.includes(o.value)) }))
    .filter((g) => g.options.length > 0);
}

export function nameOfRef(groups: SideGroup[], ref: SideRef | null | undefined): string | null {
  if (!ref) return null;
  for (const g of groups) {
    const o = g.options.find((x) => x.value === ref);
    if (o) return isMolRef(ref) ? `МОЛ ${o.label}` : o.label;
  }
  return null;
}
