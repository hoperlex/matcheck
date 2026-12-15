import { useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Alert, Input, Select, Space, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { Site, TransferListItem } from '@matcheck/contracts';
import { api } from '../../services/api';
import { transfersApi, transfersKeys } from '../../services/transfers';
import { formatDateTimeRu } from '../../shared/utils/formatRu';
import { eventText, flagLabels, stateLabel, transferNo } from './transferLabels';

const PAGE_SIZE = 50;

function route(r: TransferListItem) {
  const side = (code: string, mol: { name: string } | null) => (
    <span>
      <b>{code}</b>
      {mol ? <Typography.Text type="secondary"> · {mol.name}</Typography.Text> : null}
    </span>
  );
  return (
    <span>
      {side(r.fromSite.code, r.fromMol)} → {side(r.toSite.code, r.toMol)}
    </span>
  );
}

/**
 * Список заявок «Операции → Перемещения». Подвкладка (В работе / Завершённые) —
 * параметр tab страницы; свои фильтры — с префиксом t (tsite, tdir, tq, tpage),
 * чтобы не смешиваться с фильтрами приёмки и отгрузки.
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
      q,
      limit: PAGE_SIZE,
      offset: (page - 1) * PAGE_SIZE,
    }),
    [bucket, siteId, direction, q, page],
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

  const columns: ColumnsType<TransferListItem> = [
    {
      title: '№',
      dataIndex: 'displayId',
      width: 90,
      render: (v: number) => <b>{transferNo(v)}</b>,
    },
    { title: 'Маршрут', key: 'route', render: (_, r) => route(r) },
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
      render: (_, r) => {
        const s = stateLabel(r.state);
        return (
          <Space size={4} wrap>
            <Tag color={s.color}>{s.label}</Tag>
            {flagLabels(r.flags).map((f) => (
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
      render: (_, r) =>
        r.lastEvent ? (
          <span>
            {formatDateTimeRu(r.lastEvent.at)}{' '}
            {r.lastEvent.actor ? `${r.lastEvent.actor.name} — ` : ''}
            {eventText({ event: r.lastEvent.event, details: {}, source: 'portal' })}
          </span>
        ) : (
          '—'
        ),
    },
  ];

  return (
    <div>
      <Space wrap style={{ marginBottom: 12, width: '100%', justifyContent: 'space-between' }}>
        <Space wrap>
          <Select
            allowClear
            showSearch
            placeholder="Все объекты"
            style={{ width: 260 }}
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
          <Input.Search
            allowClear
            placeholder="Номер, объект, МОЛ"
            style={{ width: 240 }}
            defaultValue={q}
            onSearch={(v) => set({ tq: v.trim() || null })}
          />
        </Space>
        {filtersExtra}
      </Space>
      {list.isError ? (
        <Alert type="error" showIcon message={(list.error as Error).message} style={{ marginBottom: 12 }} />
      ) : null}
      <Table<TransferListItem>
        rowKey="id"
        size="middle"
        loading={list.isFetching && !list.data}
        dataSource={list.data?.items ?? []}
        columns={columns}
        onRow={(r) => ({ onClick: () => onOpen(r.id), style: { cursor: 'pointer' } })}
        locale={{ emptyText: bucket === 'active' ? 'Перемещений в работе нет' : 'Завершённых перемещений нет' }}
        pagination={{
          current: page,
          pageSize: PAGE_SIZE,
          total: list.data?.total ?? 0,
          showSizeChanger: false,
          onChange: (p) => set({ tpage: p > 1 ? String(p) : null }),
        }}
      />
    </div>
  );
}
