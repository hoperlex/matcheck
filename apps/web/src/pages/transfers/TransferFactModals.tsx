// Окна действий по заявке на перемещение: «Отметить отгрузку», «Отметить
// прибытие», «Подтвердить приёмку», «Привязать существующую», причина отклонения
// или отмены. id операции создаётся при открытии окна: повтор того же запроса
// (двойное нажатие, обрыв связи) не заводит вторую отгрузку или приёмку.

import { useMemo, useState } from 'react';
import { Alert, Button, Input, InputNumber, Modal, Space, Table, Tag, Typography, message } from 'antd';
import { useQuery } from '@tanstack/react-query';
import type { Transfer, TransferItem, TransferLinkCandidate } from '@matcheck/contracts';
import { transfersApi, transfersKeys } from '../../services/transfers';
import { formatDateTimeRu } from '../../shared/utils/formatRu';
import { qtyDiff } from './transferLabels';

export type FactKind = 'ship' | 'arrive' | 'receive' | 'link-shipment' | 'link-delivery';

type QtyMap = Record<string, string | null>;

function errorText(err: unknown): string {
  const e = err as { message?: string; payload?: { details?: { items?: string[] } } };
  const items = e.payload?.details?.items;
  const base = e.message || 'Не удалось выполнить действие';
  return items?.length ? `${base}: ${items.join(', ')}` : base;
}

/** Таблица количества по строкам заявки: пусто — не сверено, 0 — позиции нет. */
function QtyTable({
  items,
  qty,
  onChange,
  reference,
  referenceTitle,
}: {
  items: TransferItem[];
  qty: QtyMap;
  onChange: (next: QtyMap) => void;
  reference?: (i: TransferItem) => string | null;
  referenceTitle?: string;
}) {
  return (
    <Table<TransferItem>
      rowKey="id"
      size="small"
      pagination={false}
      dataSource={items}
      columns={[
        { title: '#', dataIndex: 'lineNo', width: 40 },
        {
          title: 'Позиция',
          key: 'name',
          render: (_, i) => (
            <span>
              {i.nameRaw}
              {i.itemKind === 'asset' ? (
                <Tag style={{ marginLeft: 6 }}>ОС{i.inventoryNumber ? ` ${i.inventoryNumber}` : ''}</Tag>
              ) : null}
            </span>
          ),
        },
        { title: 'Ед.', dataIndex: 'unit', width: 60 },
        { title: 'Заявлено', dataIndex: 'qty', width: 90 },
        ...(reference
          ? [{ title: referenceTitle ?? 'Отгружено', key: 'ref', width: 100, render: (_: unknown, i: TransferItem) => reference(i) ?? '—' }]
          : []),
        {
          title: 'Факт',
          key: 'fact',
          width: 130,
          render: (_, i) =>
            i.itemKind === 'asset' ? (
              <Space size={4}>
                <Button size="small" type={qty[i.id] === '1' ? 'primary' : 'default'} onClick={() => onChange({ ...qty, [i.id]: '1' })}>
                  Есть
                </Button>
                <Button size="small" danger={qty[i.id] === '0'} type={qty[i.id] === '0' ? 'primary' : 'default'} onClick={() => onChange({ ...qty, [i.id]: '0' })}>
                  Нет
                </Button>
              </Space>
            ) : (
              <InputNumber
                min={0}
                step={1}
                decimalSeparator=","
                placeholder="не сверено"
                style={{ width: '100%' }}
                value={qty[i.id] === null || qty[i.id] === undefined ? null : Number(qty[i.id])}
                onChange={(v) => onChange({ ...qty, [i.id]: v === null || v === undefined ? null : String(v) })}
              />
            ),
        },
      ]}
    />
  );
}

function linesOf(items: TransferItem[], qty: QtyMap) {
  return items
    .filter((i) => qty[i.id] !== null && qty[i.id] !== undefined)
    .map((i) => ({ transferItemId: i.id, qty: String(qty[i.id]) }));
}

export function TransferFactModal({
  kind,
  transfer,
  onClose,
  onDone,
}: {
  kind: FactKind;
  transfer: Transfer;
  onClose: () => void;
  onDone: (card: Transfer) => void;
}) {
  const opId = useMemo(() => crypto.randomUUID(), []);
  const [qty, setQty] = useState<QtyMap>({});
  const [plate, setPlate] = useState('');
  const [driver, setDriver] = useState('');
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);

  const linkSide = kind === 'link-shipment' ? 'shipment' : kind === 'link-delivery' ? 'delivery' : null;
  const candidates = useQuery({
    queryKey: transfersKeys.candidates(transfer.id, linkSide ?? 'shipment'),
    queryFn: () => transfersApi.candidates(transfer.id, linkSide!),
    enabled: linkSide !== null,
  });

  const header = { vehiclePlate: plate || null, driverName: driver || null, comment: comment || null };
  const shippedOf = (i: TransferItem) => i.shippedQty;

  const changes = useMemo(
    () =>
      transfer.items
        .map((i) => ({ i, diff: qtyDiff(i.qty, qty[i.id] ?? null) }))
        .filter((x) => x.diff !== null && x.diff !== '0'),
    [transfer.items, qty],
  );

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      let card: Transfer;
      if (kind === 'ship') {
        card = await transfersApi.ship(transfer.id, { shipmentId: opId, ...header, items: linesOf(transfer.items, qty) });
      } else if (kind === 'arrive') {
        card = await transfersApi.arrive(transfer.id, { deliveryId: opId, ...header });
      } else if (kind === 'receive') {
        card = await transfersApi.receive(transfer.id, { deliveryId: opId, ...header, items: linesOf(transfer.items, qty) });
      } else {
        if (!picked) {
          setError('Выберите операцию');
          setBusy(false);
          return;
        }
        card = await transfersApi.link(transfer.id, { side: linkSide!, operationId: picked });
      }
      message.success('Сохранено');
      onDone(card);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const title = {
    ship: 'Отметить отгрузку',
    arrive: 'Отметить прибытие',
    receive: 'Подтвердить приёмку',
    'link-shipment': 'Привязать оформленную отгрузку',
    'link-delivery': 'Привязать оформленную приёмку',
  }[kind];

  const allByRequest = () => setQty(Object.fromEntries(transfer.items.map((i) => [i.id, i.qty])));
  const allByShipment = () =>
    setQty(Object.fromEntries(transfer.items.map((i) => [i.id, i.shippedQty ?? null])));

  return (
    <Modal
      open
      title={title}
      width={kind === 'arrive' ? 560 : 900}
      onCancel={onClose}
      okText={kind === 'receive' ? 'Подтвердить' : kind.startsWith('link') ? 'Привязать' : 'Сохранить'}
      cancelText="Отмена"
      confirmLoading={busy}
      onOk={() => void submit()}
      maskClosable={false}
      destroyOnClose
    >
      {error ? <Alert type="error" showIcon message={error} style={{ marginBottom: 12 }} /> : null}
      {linkSide ? (
        <>
          <Typography.Paragraph type="secondary">
            Операции объекта {linkSide === 'shipment' ? transfer.fromSite.code : transfer.toSite.code} за 7 дней без
            заявки; совпадение госномера — сверху. Фото, документы и количества операции сохраняются.
          </Typography.Paragraph>
          <Table<TransferLinkCandidate>
            rowKey="id"
            size="small"
            loading={candidates.isLoading}
            pagination={false}
            dataSource={candidates.data?.items ?? []}
            rowSelection={{ type: 'radio', selectedRowKeys: picked ? [picked] : [], onChange: (keys) => setPicked(String(keys[0])) }}
            onRow={(r) => ({ onClick: () => setPicked(r.id) })}
            locale={{ emptyText: 'Подходящих операций нет' }}
            columns={[
              { title: '№', dataIndex: 'displayId', width: 80 },
              { title: 'Время', dataIndex: 'at', render: (v: string) => formatDateTimeRu(v) },
              {
                title: 'Госномер',
                key: 'plate',
                render: (_, r) => (
                  <span>
                    {r.vehiclePlate ?? '—'} {r.sameVehicle ? <Tag color="green">совпадает</Tag> : null}
                  </span>
                ),
              },
              { title: 'Тип', dataIndex: 'purpose', render: (v: string | null) => v ?? '—' },
              { title: 'Строк', dataIndex: 'itemsCount', width: 70 },
            ]}
          />
        </>
      ) : (
        <>
          <Space wrap style={{ marginBottom: 12 }}>
            <Input placeholder="Госномер" value={plate} onChange={(e) => setPlate(e.target.value)} style={{ width: 160 }} maxLength={16} />
            <Input placeholder="Водитель" value={driver} onChange={(e) => setDriver(e.target.value)} style={{ width: 220 }} maxLength={200} />
          </Space>
          <Input.TextArea
            placeholder="Комментарий"
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            autoSize={{ minRows: 1, maxRows: 3 }}
            maxLength={1000}
            style={{ marginBottom: 12 }}
          />
          {kind !== 'arrive' ? (
            <>
              <Space style={{ marginBottom: 8 }}>
                <Button size="small" onClick={allByRequest}>
                  Всё по заявке
                </Button>
                {kind === 'receive' && transfer.items.some((i) => i.shippedQty !== null) ? (
                  <Button size="small" onClick={allByShipment}>
                    Всё по отгрузке
                  </Button>
                ) : null}
                <Typography.Text type="secondary">
                  Пусто — не сверено{kind === 'receive' ? ' (подтвердить нельзя)' : ''}, 0 — позиции нет
                </Typography.Text>
              </Space>
              <QtyTable
                items={transfer.items}
                qty={qty}
                onChange={setQty}
                reference={kind === 'receive' ? shippedOf : undefined}
              />
              {kind === 'receive' && changes.length ? (
                <Alert
                  type="warning"
                  showIcon
                  style={{ marginTop: 12 }}
                  message="Отличается от заявки"
                  description={changes.map(({ i, diff }) => `${i.nameRaw}: ${i.qty} → ${qty[i.id]} (${diff})`).join('; ')}
                />
              ) : null}
            </>
          ) : (
            <Typography.Text type="secondary">
              Приёмка встанет на 1 этап; количество сверяют при подтверждении.
            </Typography.Text>
          )}
        </>
      )}
    </Modal>
  );
}

/** Причина отклонения (обязательна) или отмены (необязательна). */
export function ReasonModal({
  kind,
  onClose,
  onSubmit,
}: {
  kind: 'reject' | 'cancel';
  onClose: () => void;
  onSubmit: (reason: string) => Promise<void>;
}) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Modal
      open
      title={kind === 'reject' ? 'Отклонить заявку' : 'Отменить заявку'}
      okText={kind === 'reject' ? 'Отклонить' : 'Отменить заявку'}
      okButtonProps={{ danger: true, disabled: kind === 'reject' && !reason.trim() }}
      cancelText="Назад"
      confirmLoading={busy}
      onCancel={onClose}
      onOk={async () => {
        setBusy(true);
        setError(null);
        try {
          await onSubmit(reason.trim());
        } catch (err) {
          setError(errorText(err));
        } finally {
          setBusy(false);
        }
      }}
      destroyOnClose
    >
      {error ? <Alert type="error" showIcon message={error} style={{ marginBottom: 12 }} /> : null}
      <Input.TextArea
        autoFocus
        placeholder={kind === 'reject' ? 'Причина (обязательно)' : 'Причина (необязательно)'}
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        autoSize={{ minRows: 2, maxRows: 5 }}
        maxLength={1000}
      />
    </Modal>
  );
}

export { errorText as transferErrorText };
