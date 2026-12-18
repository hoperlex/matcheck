import { useState } from 'react';
import { Alert, Segmented, Table, Tag, Typography } from 'antd';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { TransferListItem } from '@matcheck/contracts';
import { transfersApi, transfersKeys } from '../../services/transfers';
import { stateLabel, transferNo } from '../transfers/transferLabels';
import { transferErrorText } from '../transfers/TransferFactModals';
import { formatDateRu } from '../../shared/utils/formatRu';

/**
 * «Мои материалы» → «Перемещения»: заявки своего держателя — исходящие и входящие.
 * Какие именно, решает сервер (скоуп держателя у роли member); здесь только список и
 * переход в карточку.
 */
export function MyTransfersTab({ onOpen }: { onOpen: (id: string) => void }) {
  const [bucket, setBucket] = useState<'active' | 'closed'>('active');
  const q = { bucket, limit: 200 } as const;
  const list = useQuery({
    queryKey: transfersKeys.list(q),
    queryFn: () => transfersApi.list(q),
    placeholderData: keepPreviousData,
  });

  return (
    <>
      <Segmented
        style={{ marginBottom: 12 }}
        value={bucket}
        onChange={(v) => setBucket(v as 'active' | 'closed')}
        options={[
          { value: 'active', label: 'Текущие' },
          { value: 'closed', label: 'Завершённые' },
        ]}
      />
      {list.isError ? (
        <Alert type="error" showIcon message={transferErrorText(list.error)} style={{ marginBottom: 12 }} />
      ) : null}
      <Table<TransferListItem>
        rowKey="id"
        size="small"
        loading={list.isLoading}
        dataSource={list.data?.items ?? []}
        pagination={false}
        locale={{ emptyText: bucket === 'active' ? 'Текущих заявок нет' : 'Завершённых заявок нет' }}
        onRow={(r) => ({ onClick: () => onOpen(r.id), style: { cursor: 'pointer' } })}
        columns={[
          {
            title: '№',
            key: 'no',
            width: 90,
            render: (_: unknown, r) => <a onClick={() => onOpen(r.id)}>{transferNo(r.displayId)}</a>,
          },
          {
            title: 'Состояние',
            key: 'state',
            width: 150,
            render: (_: unknown, r) => {
              const s = stateLabel(r.state);
              return <Tag color={s.color}>{s.label}</Tag>;
            },
          },
          {
            title: 'Откуда → куда',
            key: 'route',
            render: (_: unknown, r) => (
              <span>
                {r.fromSite.code} → {r.toSite.code}
                <Typography.Text type="secondary">
                  {r.fromMol || r.toMol ? ` · ${r.fromMol?.name ?? '—'} → ${r.toMol?.name ?? '—'}` : ''}
                  {r.contractor ? ` · ${r.contractor.name}` : ''}
                </Typography.Text>
              </span>
            ),
          },
          {
            title: 'Создана',
            key: 'createdAt',
            width: 110,
            render: (_: unknown, r) => formatDateRu(r.createdAt),
          },
        ]}
      />
    </>
  );
}
