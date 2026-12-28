import { Button, Card, Empty, Segmented, Spin, Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import type { TransferListItem } from '@matcheck/contracts';
import { transfersApi, transfersKeys } from '../../services/transfers';
import { useAuthStore } from '../../stores/auth';
import { useTransfersRefetchInterval } from '../../shared/hooks/useAwaitingMyApproval';
import { useBreakpoint } from '../../shared/hooks/useBreakpoint';
import { ResponsiveTable } from '../../shared/ui/ResponsiveTable';
import { TransferListCard, transferColumns } from '../transfers/transferColumns';
import { TransfersStrip } from '../transfers/TransfersStrip';
import { sideTitle } from '../transfers/sides';
import { tableWidth } from './positionsTable';
import { transferNo } from '../transfers/transferLabels';
import { LoadError, busy, plural } from './shared';

export type TransfersBucket = 'active' | 'closed';

/** «Текущие / Завершённые» — над таблицей, вместе с остальной шапкой страницы. */
export function MyTransfersBucket({
  value,
  onChange,
  block = false,
}: {
  value: TransfersBucket;
  onChange: (v: TransfersBucket) => void;
  block?: boolean;
}) {
  return (
    <Segmented<TransfersBucket>
      block={block}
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
  const phone = useBreakpoint() === 'mobile';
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
  if (phone) {
    const waiting = awaiting.data?.items ?? [];
    // Ждущие показаны сверху с кнопкой: второй раз в списке их не повторяем.
    const shown = new Set(bucket === 'active' ? waiting.map((t) => t.id) : []);
    const rest = (list.data?.items ?? []).filter((t) => !shown.has(t.id));
    return (
      <Spin {...busy(list)}>
        <div style={{ paddingTop: 12 }}>
          {bucket === 'active' && waiting.length ? (
            <>
              <Typography.Title level={5} style={{ margin: '0 0 8px' }}>
                Ждут вашего подтверждения: {awaiting.data!.total}
              </Typography.Title>
              {waiting.map((t) => (
                <AwaitingCard key={t.id} t={t} onOpen={() => onOpen(t.id)} />
              ))}
              {rest.length ? (
                <Typography.Title level={5} style={{ margin: '16px 0 8px' }}>
                  Остальные
                </Typography.Title>
              ) : null}
            </>
          ) : null}
          {rest.map((t) => (
            <div
              key={t.id}
              role="button"
              tabIndex={0}
              style={{ marginBottom: 8, cursor: 'pointer' }}
              onClick={() => onOpen(t.id)}
              onKeyDown={(e) => e.key === 'Enter' && onOpen(t.id)}
            >
              <TransferListCard row={t} />
            </div>
          ))}
          {list.data && !rest.length && !shown.size ? <Empty style={{ padding: '32px 0' }} description={nothing} /> : null}
        </div>
      </Spin>
    );
  }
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

/** Заявка, которую ждут от этого человека: от кого, куда и кнопка. Подтверждает он в карточке, увидев материалы. */
function AwaitingCard({ t, onOpen }: { t: TransferListItem; onOpen: () => void }) {
  return (
    <Card size="small" style={{ marginBottom: 8, borderColor: '#87e8de' }}>
      <Typography.Text type="secondary">
        {transferNo(t.displayId)} · {t.itemsCount} {plural(t.itemsCount, 'позиция', 'позиции', 'позиций')}
      </Typography.Text>
      <div style={{ margin: '2px 0 10px' }}>
        <div>
          От кого: <b>{sideTitle(t.from)}</b>
        </div>
        <div>
          Кому: <b>{sideTitle(t.to)}</b>
        </div>
        <div>{t.sameSite ? `Объект ${t.from.site.code}, без вывоза` : `${t.from.site.code} → ${t.to.site.code}`}</div>
      </div>
      <Button type="primary" block aria-label={`Посмотреть и подтвердить ${transferNo(t.displayId)}`} onClick={onOpen}>
        Посмотреть и подтвердить
      </Button>
    </Card>
  );
}
