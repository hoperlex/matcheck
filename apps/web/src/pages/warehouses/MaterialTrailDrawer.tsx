// «Путь материала»: где и когда позиция была — загрузка, приёмки, отгрузка в путь,
// приёмка у получателя; где числится сейчас.

import { Alert, Drawer, Empty, Space, Spin, Table, Tag, Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import type { WarehouseTrailResponse } from '@matcheck/contracts';
import { ME_HOLDER, warehousesApi, warehousesKeys, qtyRu } from '../../services/warehouses';
import { operationCardUrl } from '../../shared/listMemory';
import { EntryDescription, entryQty, formatDateTime, purposeLabel } from './shared';

type TrailEntry = WarehouseTrailResponse['entries'][number];

export function MaterialTrailDrawer({
  target,
  onClose,
}: {
  target: { holder: string; key: string; name: string } | null;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const trail = useQuery({
    queryKey: target ? warehousesKeys.trail(target.holder, target.key) : ['warehouses', 'trail', 'none'],
    // «Мои материалы»: путь своей позиции — держатель берёт сервер из учётки.
    queryFn: () =>
      target!.holder === ME_HOLDER
        ? warehousesApi.meTrail(target!.key)
        : warehousesApi.trail(target!.holder, target!.key),
    enabled: !!target,
  });
  const data = trail.data;
  const openTransfer = (id: string) => navigate(`/operations?type=transfer&transfer=${id}`);
  const openDelivery = (id: string) => navigate(operationCardUrl('delivery', id, 'warehouses'));

  return (
    <Drawer open={!!target} onClose={onClose} width={860} title="Путь материала" destroyOnClose>
      {!target ? null : trail.isLoading ? (
        <Spin />
      ) : trail.isError ? (
        <Alert type="error" showIcon message="Не удалось загрузить путь материала" />
      ) : data ? (
        <Space direction="vertical" size={16} style={{ width: '100%' }}>
          <div>
            <Typography.Title level={5} style={{ margin: 0 }}>
              {data.name || target.name} · {data.unit}
            </Typography.Title>
            {data.purpose ? <Tag style={{ marginTop: 4 }}>{purposeLabel(data.purpose)}</Tag> : null}
          </div>
          <div>
            <Typography.Text type="secondary">Сейчас: </Typography.Text>
            {data.now.length ? (
              data.now.map((n) => (
                <Tag key={`${n.holder.holder}|${n.site.id}`} color="blue">
                  {n.holder.name} · {n.site.code} — {qtyRu(n.qty)}
                </Tag>
              ))
            ) : (
              <Typography.Text type="secondary">нигде не числится</Typography.Text>
            )}
          </div>
          {data.entries.length === 0 ? (
            <Empty description="Движений нет" />
          ) : (
            <Table<TrailEntry>
              size="small"
              pagination={false}
              rowKey={(e) => `${e.at}|${e.kind}|${e.holder.holder}|${e.site.id}|${e.transferId ?? ''}|${e.deliveryId ?? ''}|${e.uploadId ?? ''}`}
              dataSource={data.entries}
              columns={[
                { title: 'Когда', key: 'at', width: 120, render: (_, e) => formatDateTime(e.at) },
                {
                  title: 'Что',
                  key: 'what',
                  render: (_, e) => (
                    <EntryDescription e={e} onOpenTransfer={openTransfer} onOpenDelivery={openDelivery} />
                  ),
                },
                {
                  title: 'Кто · объект',
                  key: 'who',
                  width: 220,
                  render: (_, e) => `${e.holder.name} · ${e.site.code}`,
                },
                {
                  title: 'Кол-во',
                  key: 'qty',
                  width: 90,
                  align: 'right',
                  render: (_, e) => (
                    <Typography.Text type={e.kind === 'shipped' ? 'warning' : undefined}>{entryQty(e)}</Typography.Text>
                  ),
                },
                {
                  title: 'Остаток',
                  key: 'after',
                  width: 90,
                  align: 'right',
                  render: (_, e) => (e.balanceAfter === null ? '—' : qtyRu(e.balanceAfter)),
                },
              ]}
            />
          )}
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            Пока груз в пути, он числится на отправителе; у получателя появляется после подтверждения приёмки.
            Загрузка остатков заменяет остаток человека целиком.
          </Typography.Text>
        </Space>
      ) : null}
    </Drawer>
  );
}
