// «Из материалов отправителя»: позиции склада МОЛ-отправителя на выбранном объекте на
// сегодня — числится, в заявках, доступно. Выбранные строки едут в форму с ключом
// позиции и признаком: у отправителя потом убывает ровно эта позиция.

import { useMemo, useState } from 'react';
import { Alert, Input, Modal, Table, Tag, Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import type { WarehousePosition } from '@matcheck/contracts';
import { qtyRu, warehousesApi, warehousesKeys } from '../../services/warehouses';
import { DELIVERY_PURPOSE_LABELS } from '../../shared/utils/deliveryPurpose';
import type { DraftItem } from './TransferFormModal';

/** Позиция склада → строка формы перемещения (количество — всё доступное). */
export function draftFromPosition(p: WarehousePosition): DraftItem {
  const available = p.available ?? p.qty;
  return {
    key: crypto.randomUUID(),
    itemKind: p.itemKind,
    nameRaw: p.name,
    unit: p.unit,
    qty: Number(available) > 0 ? available : null,
    inventoryNumber: p.inventoryNumber,
    serialNumber: null,
    comment: null,
    sourceKey: p.key,
    purpose: p.purpose,
    available,
  };
}

export function StockPickerModal({
  holder,
  siteId,
  taken,
  onClose,
  onPick,
}: {
  holder: string;
  siteId: string;
  /** Ключи, уже добавленные в форму, — второй раз не предлагаются. */
  taken: Set<string>;
  onClose: () => void;
  onPick: (items: DraftItem[]) => void;
}) {
  const [q, setQ] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const stock = useQuery({
    queryKey: warehousesKeys.holder(holder, { site: siteId, form: true }),
    queryFn: () => warehousesApi.holder(holder, { siteId: [siteId], limit: 500 }),
    staleTime: 30_000,
  });
  const needle = q.trim().toLowerCase().replace(/ё/g, 'е');
  const rows = useMemo(
    () =>
      (stock.data?.items ?? []).filter(
        (p) =>
          !taken.has(p.key) &&
          Number(p.qty) > 0 &&
          (!needle || p.name.toLowerCase().replace(/ё/g, 'е').includes(needle)),
      ),
    [stock.data, taken, needle],
  );
  const byKey = new Map(rows.map((p) => [p.key, p] as const));

  return (
    <Modal
      open
      width={960}
      title="Из материалов отправителя"
      okText={selected.length ? `Добавить (${selected.length})` : 'Добавить'}
      okButtonProps={{ disabled: selected.length === 0 }}
      cancelText="Отмена"
      onCancel={onClose}
      onOk={() => onPick(selected.map((k) => byKey.get(k)).filter((p): p is WarehousePosition => !!p).map(draftFromPosition))}
    >
      {stock.data && !stock.data.started ? (
        <Alert type="info" showIcon message="Учёт ещё не начат — материалов отправителя пока нет" />
      ) : (
        <>
          <Input.Search
            allowClear
            placeholder="Позиция"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            style={{ marginBottom: 8, width: 320 }}
          />
          <Table<WarehousePosition>
            size="small"
            rowKey="key"
            loading={stock.isLoading}
            dataSource={rows}
            pagination={false}
            scroll={{ y: 420 }}
            locale={{ emptyText: 'На этом объекте у отправителя ничего не числится' }}
            rowSelection={{
              selectedRowKeys: selected,
              onChange: (keys) => setSelected(keys as string[]),
            }}
            columns={[
              {
                title: 'Позиция',
                key: 'name',
                render: (_, p) => (
                  <div>
                    {p.name}
                    {p.inventoryNumber ? <Typography.Text type="secondary"> · инв. {p.inventoryNumber}</Typography.Text> : null}
                    {p.purpose ? <Tag style={{ marginLeft: 6 }}>{DELIVERY_PURPOSE_LABELS[p.purpose]}</Tag> : null}
                  </div>
                ),
              },
              { title: 'Ед.', key: 'unit', width: 80, render: (_, p) => p.unit },
              { title: 'Числится', key: 'qty', width: 100, align: 'right', render: (_, p) => qtyRu(p.qty) },
              {
                title: 'В заявках',
                key: 'reserved',
                width: 100,
                align: 'right',
                render: (_, p) => (Number(p.reserved) ? qtyRu(p.reserved) : '—'),
              },
              { title: 'Доступно', key: 'available', width: 100, align: 'right', render: (_, p) => qtyRu(p.available) },
            ]}
          />
        </>
      )}
    </Modal>
  );
}
