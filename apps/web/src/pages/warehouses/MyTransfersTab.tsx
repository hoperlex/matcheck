import { Segmented, Tag } from 'antd';
import { useQuery } from '@tanstack/react-query';
import type { TransferListItem } from '@matcheck/contracts';
import { transfersApi, transfersKeys } from '../../services/transfers';
import { TransferRoute } from '../transfers/sides';
import { stateLabel, transferNo } from '../transfers/transferLabels';
import { formatDateRu } from '../../shared/utils/formatRu';
import { ResponsiveTable } from '../../shared/ui/ResponsiveTable';
import type { ToolColumn } from '../../shared/ui/columnTools';
import { sideTitle } from '../transfers/sides';
import { tableWidth } from './positionsTable';
import { LoadError, busy } from './shared';

export type TransfersBucket = 'active' | 'closed';

/** «Текущие / Завершённые» — над таблицей, вместе с остальной шапкой страницы. */
export function MyTransfersBucket({ value, onChange }: { value: TransfersBucket; onChange: (v: TransfersBucket) => void }) {
  return (
    <Segmented<TransfersBucket>
      value={value}
      onChange={onChange}
      options={[
        { value: 'active', label: 'Текущие' },
        { value: 'closed', label: 'Завершённые' },
      ]}
    />
  );
}

/**
 * «Мои материалы» → «Перемещения»: заявки своего держателя — исходящие и входящие.
 * Какие именно, решает сервер (скоуп держателя у роли member); здесь только список и
 * переход в карточку.
 */
export function MyTransfersTab({ bucket, onOpen }: { bucket: TransfersBucket; onOpen: (id: string) => void }) {
  const q = { bucket, limit: 200 } as const;
  const list = useQuery({
    queryKey: transfersKeys.list(q),
    queryFn: () => transfersApi.list(q),
  });
  const nothing = bucket === 'active' ? 'Текущих заявок нет' : 'Завершённых заявок нет';
  const columns: ToolColumn<TransferListItem>[] = [
    {
      title: '№',
      key: 'no',
      width: 110,
      tools: { text: (r) => transferNo(r.displayId), sortValue: (r) => r.displayId, filter: false },
      render: (_: unknown, r) => <a onClick={() => onOpen(r.id)}>{transferNo(r.displayId)}</a>,
    },
    {
      title: 'Состояние',
      key: 'state',
      width: 190,
      tools: { text: (r) => stateLabel(r.state, r.sameSite).label },
      render: (_: unknown, r) => {
        const s = stateLabel(r.state, r.sameSite);
        return <Tag color={s.color}>{s.label}</Tag>;
      },
    },
    {
      title: 'От кого → кому',
      key: 'route',
      ellipsis: false,
      tools: { text: (r) => [sideTitle(r.from), sideTitle(r.to)] },
      render: (_: unknown, r) => <TransferRoute t={r} />,
    },
    {
      title: 'Создана',
      key: 'createdAt',
      width: 140,
      tools: { date: (r) => r.createdAt, sortValue: (r) => r.createdAt },
      render: (_: unknown, r) => formatDateRu(r.createdAt),
    },
  ];
  if (list.isError) return <LoadError what="перемещения" onRetry={() => void list.refetch()} />;
  return (
    <ResponsiveTable<TransferListItem>
      rowKey="id"
      loading={busy(list)}
      items={list.data?.items ?? []}
      columns={columns}
      autoColumnTools={{ total: list.data?.total ?? 0 }}
      mobileTable
      cardRender={() => null}
      scrollX={tableWidth(columns, 280)}
      emptyText={list.data ? nothing : ' '}
      pagination={{ pageSize: 200, showSizeChanger: false, hideOnSinglePage: true }}
      onRowClick={(r) => onOpen(r.id)}
    />
  );
}
