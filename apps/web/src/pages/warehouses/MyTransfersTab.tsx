import { Segmented } from 'antd';
import { useQuery } from '@tanstack/react-query';
import type { TransferListItem } from '@matcheck/contracts';
import { transfersApi, transfersKeys } from '../../services/transfers';
import { useAuthStore } from '../../stores/auth';
import { useTransfersRefetchInterval } from '../../shared/hooks/useAwaitingMyApproval';
import { ResponsiveTable } from '../../shared/ui/ResponsiveTable';
import { TransferListCard, transferColumns } from '../transfers/transferColumns';
import { TransfersStrip } from '../transfers/TransfersStrip';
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

/** Сколько ожидающих показать над списком; остальные — в самом списке. */
const AWAITING_SHOWN = 10;

/**
 * «Мои материалы» → «Перемещения»: заявки своего держателя — исходящие и входящие.
 * Какие именно, решает сервер (скоуп держателя у роли member); здесь список и переход в
 * карточку. Сверху — те, что ждут подтверждения этим человеком: он получатель.
 */
export function MyTransfersTab({ bucket, onOpen }: { bucket: TransfersBucket; onOpen: (id: string) => void }) {
  const refetchInterval = useTransfersRefetchInterval();
  const isMember = useAuthStore((s) => s.user?.role) === 'member';
  const q = { bucket, limit: 200 } as const;
  const list = useQuery({
    queryKey: transfersKeys.list(q),
    queryFn: () => transfersApi.list(q),
    refetchInterval,
  });
  const awaitingQuery = { bucket: 'active', awaiting: true, limit: AWAITING_SHOWN } as const;
  const awaiting = useQuery({
    queryKey: transfersKeys.list(awaitingQuery),
    queryFn: () => transfersApi.list(awaitingQuery),
    enabled: isMember,
    refetchInterval,
  });
  const nothing = bucket === 'active' ? 'Текущих заявок нет' : 'Завершённых заявок нет';
  const columns = transferColumns();
  if (list.isError) return <LoadError what="перемещения" onRetry={() => void list.refetch()} />;
  return (
    // Отступ — чтобы липкая шапка страницы не накрывала верхний край.
    <div style={{ paddingTop: 8 }}>
      <TransfersStrip
        title="Ждут вашего подтверждения"
        rows={awaiting.data?.items ?? []}
        total={awaiting.data?.total ?? 0}
        route={(t) => (
          <>
            {t.from.site.code} · {sideTitle(t.from)} → {t.sameSite ? '' : `${t.to.site.code} · `}
            {sideTitle(t.to)}
          </>
        )}
        onOpen={(t) => onOpen(t.id)}
      />
      <ResponsiveTable<TransferListItem>
        rowKey="id"
        loading={busy(list)}
        items={list.data?.items ?? []}
        columns={columns}
        numbered
        autoColumnTools={{ total: list.data?.total ?? 0 }}
        cardRender={(r) => <TransferListCard row={r} />}
        scrollX={56 + tableWidth(columns, 210)}
        emptyText={list.data ? nothing : ' '}
        pagination={{ pageSize: 200, showSizeChanger: false, hideOnSinglePage: true }}
        onRowClick={(r) => onOpen(r.id)}
      />
    </div>
  );
}
