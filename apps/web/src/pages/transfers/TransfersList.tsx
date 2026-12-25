import { useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Alert, Checkbox, Input, Select, Space, Tag, Typography } from 'antd';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  WAREHOUSE_TYPE_FILTERS,
  type CustomerCounterparty,
  type ResponsiblePerson,
  type Site,
  type TransferListItem,
} from '@matcheck/contracts';
import { api } from '../../services/api';
import { transfersApi, transfersKeys } from '../../services/transfers';
import { formatDateTimeRu, mskDate } from '../../shared/utils/formatRu';
import { DebouncedSearch } from '../../shared/ui/DebouncedSearch';
import { ResponsiveTable } from '../../shared/ui/ResponsiveTable';
import { StickyPageHeader } from '../../shared/ui/StickyPageHeader';
import type { ToolColumn } from '../../shared/ui/columnTools';
import { tableWidth } from '../warehouses/positionsTable';
import { MaterialTypeSelect } from '../warehouses/shared';
import { TransferRoute } from './sides';
import { eventText, flagLabels, stateLabel } from './transferLabels';

const PAGE_SIZE = 50;

/**
 * Список заявок «Операции → Перемещения». Подвкладка (В работе / Завершённые) —
 * параметр tab страницы; свои фильтры — с префиксом t (tsite, tdir, tholder, titem,
 * tkind, tvia, tq, tpage), чтобы не смешиваться с фильтрами приёмки и отгрузки.
 * «Кто» находит и по держателю строки: материал МОЛ, выданный со склада объекта.
 */
export function TransfersList({
  bucket,
  onOpen,
  filtersExtra,
}: {
  bucket: 'active' | 'closed';
  onOpen: (id: string) => void;
  filtersExtra?: React.ReactNode;
}) {
  const [params, setParams] = useSearchParams();
  const siteId = params.get('tsite') ?? undefined;
  const rawDir = params.get('tdir');
  const direction: 'incoming' | 'outgoing' | 'any' =
    rawDir === 'incoming' || rawDir === 'outgoing' ? rawDir : 'any';
  const rawHolder = params.get('tholder');
  const holder =
    /^(mol|contractor):[0-9a-f-]{36}$/i.test(rawHolder ?? '') ? rawHolder! : undefined;
  const item = params.get('titem') ?? undefined;
  const type = WAREHOUSE_TYPE_FILTERS.find((t) => t === params.get('tkind'));
  const via = params.get('tvia') === '1';
  const q = params.get('tq') ?? undefined;
  const page = Math.max(1, Number(params.get('tpage') ?? '1') || 1);

  const set = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) {
      if (v === null || v === '') next.delete(k);
      else next.set(k, v);
    }
    if (!('tpage' in patch)) next.delete('tpage');
    setParams(next, { replace: true });
  };

  const query = useMemo(
    () => ({
      bucket,
      siteId,
      direction: siteId ? direction : ('any' as const),
      holder,
      item,
      type,
      viaCentral: via ? true : undefined,
      q,
      limit: PAGE_SIZE,
      offset: (page - 1) * PAGE_SIZE,
    }),
    [bucket, siteId, direction, holder, item, type, via, q, page],
  );
  const list = useQuery({
    queryKey: transfersKeys.list(query),
    queryFn: () => transfersApi.list(query),
    placeholderData: keepPreviousData,
  });
  const sites = useQuery({
    queryKey: ['sites', { activeOnly: true, limit: 200 }],
    queryFn: () => api.get<{ items: Site[]; total: number }>('/sites?activeOnly=true&limit=200'),
  });

  const mols = useQuery({
    queryKey: ['responsible-persons', 'active'],
    queryFn: () => api.get<{ items: ResponsiblePerson[]; total: number }>('/responsible-persons?activeOnly=true&limit=500'),
  });
  const contractors = useQuery({
    queryKey: ['customer-counterparties', 'all'],
    queryFn: () => api.get<{ items: CustomerCounterparty[]; total: number }>('/customer-counterparties?limit=5000'),
  });
  const holderOptions = useMemo(
    () => [
      {
        label: 'МОЛ',
        options: (mols.data?.items ?? []).map((m) => ({ value: `mol:${m.id}`, label: m.fullName })),
      },
      {
        label: 'Подрядчики',
        options: (contractors.data?.items ?? []).map((c) => ({ value: `contractor:${c.id}`, label: c.name })),
      },
    ],
    [mols.data, contractors.data],
  );
  const filtered = !!(siteId || holder || item || type || via || q);

  const columns: ToolColumn<TransferListItem>[] = [
    {
      title: '№',
      key: 'no',
      width: 120,
      ellipsis: false,
      render: (_, r) => (
        <>
          <b>{r.displayId}</b>
          <div>
            <Typography.Text type="secondary" style={{ fontSize: 12, whiteSpace: 'nowrap' }}>
              от {mskDate(r.createdAt)}
            </Typography.Text>
          </div>
        </>
      ),
    },
    { title: 'От кого → кому', key: 'route', ellipsis: false, render: (_, r) => <TransferRoute t={r} /> },
    {
      title: 'Позиций',
      key: 'items',
      width: 110,
      render: (_, r) =>
        r.assetsCount > 0 ? `${r.itemsCount} (ОС ${r.assetsCount})` : String(r.itemsCount),
    },
    {
      title: 'Статус',
      key: 'state',
      width: 260,
      ellipsis: false,
      render: (_, r) => {
        const s = stateLabel(r.state, r.sameSite);
        return (
          <Space size={4} wrap>
            <Tag color={s.color}>{s.label}</Tag>
            {flagLabels(r.flags, r.sameSite).map((f) => (
              <Tag key={f.key} color={f.color}>
                {f.label}
              </Tag>
            ))}
          </Space>
        );
      },
    },
    {
      title: 'Последнее действие',
      key: 'last',
      width: 320,
      ellipsis: false,
      render: (_, r) =>
        r.lastEvent ? (
          <span>
            {formatDateTimeRu(r.lastEvent.at)}{' '}
            {r.lastEvent.actor ? `${r.lastEvent.actor.name} — ` : ''}
            {eventText({ event: r.lastEvent.event, details: {}, source: 'portal' }, r.sameSite)}
          </span>
        ) : (
          '—'
        ),
    },
  ];

  return (
    <div>
      {/* Фильтры — в своём липком блоке, как в «Приёмке» и «Отгрузке»: просто под шапкой
          раздела она накрывала бы их верхний край, а при прокрутке они уезжали бы. */}
      <StickyPageHeader
        header={
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
            <Space wrap style={{ flex: '1 1 320px', minWidth: 0 }}>
              <Select
                allowClear
                showSearch
                placeholder="Все объекты"
                style={{ width: 220 }}
                value={siteId}
                onChange={(v) => set({ tsite: v ?? null })}
                optionFilterProp="label"
                loading={sites.isLoading}
                options={(sites.data?.items ?? []).map((s) => ({ value: s.id, label: `${s.code} · ${s.name}` }))}
              />
              <Select
                style={{ width: 170 }}
                value={direction}
                disabled={!siteId}
                onChange={(v) => set({ tdir: v === 'any' ? null : v })}
                options={[
                  { value: 'any', label: 'Все направления' },
                  { value: 'incoming', label: 'Входящие' },
                  { value: 'outgoing', label: 'Исходящие' },
                ]}
              />
              <Select
                allowClear
                showSearch
                aria-label="Кто"
                placeholder="Кто: МОЛ, подрядчик"
                style={{ width: 240 }}
                popupMatchSelectWidth={380}
                value={holder}
                onChange={(v) => set({ tholder: v ?? null })}
                optionFilterProp="label"
                loading={mols.isLoading || contractors.isLoading}
                options={holderOptions}
              />
              <DebouncedSearch
                placeholder="Материал"
                value={item ?? ''}
                onChange={(v) => set({ titem: v.trim() || null })}
                style={{ width: 170 }}
              />
              <MaterialTypeSelect
                value={type}
                counts={undefined}
                width={210}
                onChange={(v) => set({ tkind: v ?? null })}
              />
              <Checkbox checked={via} onChange={(e) => set({ tvia: e.target.checked ? '1' : null })}>
                Через склад
              </Checkbox>
              <Input.Search
                allowClear
                placeholder="Номер, объект, кто"
                style={{ width: 210 }}
                defaultValue={q}
                onSearch={(v) => set({ tq: v.trim() || null })}
              />
            </Space>
            <div style={{ flex: 'none' }}>{filtersExtra}</div>
          </div>
        }
      >
        {list.isError ? (
          <Alert type="error" showIcon message={(list.error as Error).message} style={{ marginBottom: 12 }} />
        ) : null}
        <ResponsiveTable<TransferListItem>
          rowKey="id"
          loading={list.isFetching && !list.data}
          items={list.data?.items ?? []}
          columns={columns}
          scrollX={tableWidth(columns, 280)}
          mobileTable
          cardRender={() => null}
          onRowClick={(r) => onOpen(r.id)}
          emptyText={
            filtered
              ? 'По этим условиям ничего не нашлось'
              : bucket === 'active' ? 'Перемещений в работе нет' : 'Завершённых перемещений нет'
          }
          pagination={{
            current: page,
            pageSize: PAGE_SIZE,
            total: list.data?.total ?? 0,
            showSizeChanger: false,
            onChange: (p) => set({ tpage: p > 1 ? String(p) : null }),
          }}
        />
      </StickyPageHeader>
    </div>
  );
}
