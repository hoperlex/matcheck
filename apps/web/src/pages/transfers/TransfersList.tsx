import { useSearchParams } from 'react-router-dom';
import { Alert, Checkbox, Select, Space } from 'antd';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import type {
  CustomerCounterparty,
  ResponsiblePerson,
  Site,
  TransferListItem,
} from '@matcheck/contracts';
import { api } from '../../services/api';
import { transfersApi, transfersKeys } from '../../services/transfers';
import { useTransfersRefetchInterval } from '../../shared/hooks/useAwaitingMyApproval';
import { externalColumnFilter } from '../../shared/ui/ColumnFilterWindow';
import { DebouncedSearch } from '../../shared/ui/DebouncedSearch';
import { ResetFiltersButton } from '../../shared/ui/ResetFiltersButton';
import { ResponsiveTable } from '../../shared/ui/ResponsiveTable';
import { StickyPageHeader } from '../../shared/ui/StickyPageHeader';
import { tableWidth } from '../warehouses/positionsTable';
import { MaterialTypeSelect } from '../warehouses/shared';
import { TRANSFER_FILTER_KEYS, readTransferFilters, statesOf } from './listFilters';
import { TransferListCard, transferColumns } from './transferColumns';
import { stateLabel } from './transferLabels';

const PAGE_SIZE = 50;

/**
 * Список заявок «Операции → Перемещения». Подвкладка (В работе / Завершённые) —
 * параметр tab страницы; свои фильтры — в адресе с префиксом t (listFilters.ts).
 * Панель и воронки столбцов пишут в одни и те же параметры, отбирает сервер.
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
  const f = useMemo(() => readTransferFilters(params, bucket), [params, bucket]);
  const page = Math.max(1, Number(params.get('tpage') ?? '1') || 1);

  const set = (patch: Record<string, string | null | undefined>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    if (!('tpage' in patch)) next.delete('tpage');
    setParams(next, { replace: true });
  };
  const hasFilters = TRANSFER_FILTER_KEYS.some((k) => k !== 'tpage' && params.has(k));
  const reset = () => set(Object.fromEntries(TRANSFER_FILTER_KEYS.map((k) => [k, null])));

  const query = useMemo(
    () => ({ bucket, ...f, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE }),
    [bucket, f, page],
  );
  const refetchInterval = useTransfersRefetchInterval();
  const list = useQuery({
    queryKey: transfersKeys.list(query),
    queryFn: () => transfersApi.list(query),
    placeholderData: keepPreviousData,
    refetchInterval,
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
  const siteOptions = (sites.data?.items ?? []).map((s) => ({ value: s.id, label: `${s.code} · ${s.name}` }));

  // Одно значение, как принимает сервер; пусто — фильтр снят.
  const siteFunnel = (title: string, key: 'tfrom' | 'tto', value: string | undefined) =>
    externalColumnFilter<TransferListItem>({
      kind: 'values',
      title,
      hint: 'По объекту',
      single: true,
      options: siteOptions,
      loading: sites.isLoading,
      value: value ? [value] : [],
      onApply: (v) => set({ [key]: v[0] }),
    });
  const columns = transferColumns({
    no: externalColumnFilter<TransferListItem>({
      kind: 'text',
      title: 'Номер',
      hint: 'Номер заявки целиком',
      value: f.number ? String(f.number) : '',
      sanitize: (raw) => raw.replace(/\D/g, '').replace(/^0+/, '').slice(0, 9),
      onApply: (v) => set({ tno: v }),
    }),
    kind: externalColumnFilter<TransferListItem>({
      kind: 'values',
      title: 'Вид',
      options: [{ value: '1', label: 'Через Центральный склад' }],
      value: f.viaCentral ? ['1'] : [],
      onApply: (v) => set({ tvia: v[0] }),
    }),
    from: siteFunnel('От кого', 'tfrom', f.fromSiteId),
    to: siteFunnel('Кому', 'tto', f.toSiteId),
    state: externalColumnFilter<TransferListItem>({
      kind: 'values',
      title: 'Статус',
      single: true,
      // «Принято» между объектами и «Передано» на одном — один статус сервера.
      options: statesOf(bucket).map((s) => ({
        value: s,
        label: s === 'received' ? 'Принято / Передано' : stateLabel(s).label,
      })),
      value: f.state ? [f.state] : [],
      onApply: (v) => set({ tstate: v[0] }),
    }),
  });

  return (
    <div>
      {/* Фильтры — в своём липком блоке, как в «Приёмке» и «Отгрузке»: просто под шапкой
          раздела она накрывала бы их верхний край, а при прокрутке они уезжали бы. */}
      <StickyPageHeader
        header={
          <Space wrap size={[8, 8]}>
            <Select
              allowClear
              showSearch
              aria-label="Объект"
              placeholder="Все объекты"
              style={{ width: 200 }}
              popupMatchSelectWidth={320}
              value={f.siteId}
              onChange={(v) => set({ tsite: v })}
              optionFilterProp="label"
              loading={sites.isLoading}
              options={siteOptions}
            />
            <Select
              aria-label="Направление"
              style={{ width: 160 }}
              value={f.direction}
              disabled={!f.siteId}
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
              style={{ width: 200 }}
              popupMatchSelectWidth={380}
              value={f.holder}
              onChange={(v) => set({ tholder: v })}
              optionFilterProp="label"
              loading={mols.isLoading || contractors.isLoading}
              options={holderOptions}
            />
            <DebouncedSearch
              placeholder="Материал"
              value={f.item ?? ''}
              onChange={(v) => set({ titem: v.trim() })}
              style={{ width: 150 }}
            />
            <MaterialTypeSelect value={f.type} counts={undefined} width={190} onChange={(v) => set({ tkind: v })} />
            <Checkbox checked={!!f.viaCentral} onChange={(e) => set({ tvia: e.target.checked ? '1' : null })}>
              Через склад
            </Checkbox>
            <DebouncedSearch
              placeholder="Номер, объект, кто"
              value={f.q ?? ''}
              onChange={(v) => set({ tq: v.trim() })}
              style={{ width: 190 }}
            />
            <ResetFiltersButton onReset={reset} disabled={!hasFilters} />
            {filtersExtra}
          </Space>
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
          numbered
          // «№» — номер строки страницы: сортировать по нему список с сервера нечего.
          numberedSortable={false}
          numberedOffset={(page - 1) * PAGE_SIZE}
          scrollX={56 + tableWidth(columns, 210)}
          cardRender={(r) => <TransferListCard row={r} />}
          onRowClick={(r) => onOpen(r.id)}
          emptyText={
            hasFilters
              ? 'По этим условиям ничего не нашлось'
              : bucket === 'active' ? 'Перемещений в работе нет' : 'Завершённых перемещений нет'
          }
          pagination={{
            current: page,
            pageSize: PAGE_SIZE,
            total: list.data?.total ?? 0,
            showSizeChanger: false,
            showTotal: (total) => `Всего: ${total}`,
            onChange: (p) => set({ tpage: p > 1 ? String(p) : null }),
          }}
        />
      </StickyPageHeader>
    </div>
  );
}
