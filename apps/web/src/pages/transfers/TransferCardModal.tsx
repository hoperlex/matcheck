// Карточка заявки на перемещение (?transfer=<id> в «Операциях»): маршрут, статус и
// признаки, позиции «Заявлено / Отгружено / Принято / Разница», повторные
// оформления для сверки, документы, история. Основная кнопка — следующее действие,
// доступное этому пользователю; остальное — в меню «Ещё».

import { useState } from 'react';
import {
  Alert,
  Button,
  Descriptions,
  Dropdown,
  Empty,
  Modal,
  Popconfirm,
  Space,
  Spin,
  Table,
  Tag,
  Typography,
  Upload,
  message,
} from 'antd';
import { DeleteOutlined, MoreOutlined, PaperClipOutlined } from '@ant-design/icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  TRANSFER_ATTACHMENT_EXTENSIONS,
  TRANSFER_ATTACHMENT_MAX_BYTES,
  type Transfer,
  type TransferItem,
} from '@matcheck/contracts';
import { useAuthStore } from '../../stores/auth';
import { usePermissions } from '../../shared/hooks/usePermissions';
import { operationCardUrl } from '../../shared/listMemory';
import { formatDateTimeRu } from '../../shared/utils/formatRu';
import { openTransferAttachment, transfersApi, transfersKeys } from '../../services/transfers';
import { ReasonModal, TransferFactModal, transferErrorText, type FactKind } from './TransferFactModals';
import { SOURCE_LABELS, eventText, flagLabels, opStatusLabel, qtyDiff, stateLabel, transferNo } from './transferLabels';

const ACCEPT = TRANSFER_ATTACHMENT_EXTENSIONS.map((e) => `.${e}`).join(',');

function OpLink({ kind, op, auto }: { kind: 'shipment' | 'delivery'; op: { id: string; displayId: number }; auto?: boolean }) {
  // «Пользователю» операции не открыты: номер — подписью, без ссылки.
  const isMember = useAuthStore((s) => s.user?.role === 'member');
  if (isMember) {
    return (
      <span>
        {kind === 'shipment' ? 'отгрузка' : 'приёмка'} №{op.displayId}
        {auto ? ' (по приёмке)' : ''}
      </span>
    );
  }
  return (
    <a href={operationCardUrl(kind, op.id, 'transfer')} target="_blank" rel="noreferrer">
      {kind === 'shipment' ? 'отгрузка' : 'приёмка'} №{op.displayId}
      {auto ? ' (по приёмке)' : ''}
    </a>
  );
}

export function TransferCardModal({
  transferId,
  onClose,
  onEdit,
  onRepeat,
}: {
  transferId: string;
  onClose: () => void;
  onEdit: (card: Transfer) => void;
  onRepeat: (card: Transfer) => void;
}) {
  const qc = useQueryClient();
  const user = useAuthStore((s) => s.user);
  const { can } = usePermissions();
  const [fact, setFact] = useState<FactKind | null>(null);
  // Отгрузка, отмеченная при переходе из подсказки «сначала привяжите отгрузку».
  const [factPicked, setFactPicked] = useState<string | null>(null);
  const closeFact = () => {
    setFact(null);
    setFactPicked(null);
  };
  const [reason, setReason] = useState<'reject' | 'cancel' | null>(null);
  const [busy, setBusy] = useState(false);

  const card = useQuery({
    queryKey: transfersKeys.card(transferId),
    queryFn: () => transfersApi.card(transferId),
  });
  const t = card.data;

  const apply = (next: Transfer) => {
    qc.setQueryData(transfersKeys.card(transferId), next);
    void qc.invalidateQueries({ queryKey: [...transfersKeys.all, 'list'] });
    void qc.invalidateQueries({ queryKey: ['deliveries'] });
    void qc.invalidateQueries({ queryKey: ['shipments'] });
  };
  const run = async (fn: () => Promise<Transfer>, ok: string) => {
    setBusy(true);
    try {
      apply(await fn());
      message.success(ok);
    } catch (err) {
      message.error(transferErrorText(err));
    } finally {
      setBusy(false);
    }
  };

  if (!t) {
    return (
      <Modal open onCancel={onClose} footer={null} width={1100} title="Перемещение">
        {card.isError ? (
          <Alert type="error" showIcon message={transferErrorText(card.error)} />
        ) : (
          <div style={{ display: 'flex', justifyContent: 'center', padding: 48 }}>
            <Spin size="large" />
          </div>
        )}
      </Modal>
    );
  }

  const isInspector = user?.role === 'inspector_kpp';
  const onFrom = !isInspector || user?.siteId === t.fromSite.id;
  const onTo = !isInspector || user?.siteId === t.toSite.id;
  const closed = t.state === 'rejected' || t.state === 'cancelled';
  const canShip = can('operations.shipments', 'create') && onFrom;
  const canReceive = can('operations.deliveries', 'create') && onTo;
  const isMember = user?.role === 'member';
  // «Пользователь» вне матрицы: файлы прикладывает автор заявки (сервер сверяет сам).
  const canManageFiles =
    !closed &&
    (isMember
      ? t.createdBy?.id === user?.id
      : can('operations.transfers', 'edit') &&
        (t.createdBy?.id === user?.id || ['admin', 'manager'].includes(user?.role ?? '')));
  const shipmentPending = !t.shipment || t.shipment.auto;
  const canLinkShipment =
    !closed && t.state !== 'received' && can('operations.shipments', 'edit') && onFrom && !t.shipment;

  const actions: { key: string; label: string; primary?: boolean; danger?: boolean; onClick: () => void }[] = [];
  if (t.allowedActions.approve) {
    actions.push({ key: 'approve', label: 'Согласовать', onClick: () => void run(() => transfersApi.approve(t.id), 'Заявка согласована') });
  }
  if (!closed && t.state !== 'received') {
    if (canReceive && t.state !== 'requested' && t.state !== 'approved') {
      actions.push({ key: 'receive', label: 'Подтвердить приёмку', onClick: () => setFact('receive') });
    }
    if (canReceive && !t.delivery) {
      actions.push({ key: 'arrive', label: 'Отметить прибытие', onClick: () => setFact('arrive') });
      if (t.state === 'requested' || t.state === 'approved') {
        actions.push({ key: 'receive', label: 'Принять сразу', onClick: () => setFact('receive') });
      }
    }
    if (canLinkShipment) {
      actions.push({ key: 'link-shipment', label: 'Привязать оформленную отгрузку', onClick: () => setFact('link-shipment') });
    }
    if (can('operations.deliveries', 'edit') && onTo && !t.delivery) {
      actions.push({ key: 'link-delivery', label: 'Привязать оформленную приёмку', onClick: () => setFact('link-delivery') });
    }
  }
  // Отгрузку отмечает отправитель; оформленную системой по приёмке — уточняет (та же
  // отгрузка: количество, госномер), в том числе после приёмки. До прибытия это
  // следующий шаг рейса — первой кнопкой, после — в меню.
  if (!closed && canShip && shipmentPending) {
    const ship = {
      key: 'ship',
      label: t.shipment?.auto ? 'Уточнить отгрузку' : 'Отметить отгрузку',
      onClick: () => setFact('ship'),
    };
    if (t.delivery) actions.push(ship);
    else actions.splice(t.allowedActions.approve ? 1 : 0, 0, ship);
  }
  if (t.state === 'received' && t.flags.discrepancy && can('operations.transfers', 'create')) {
    actions.push({ key: 'repeat', label: 'Оформить довоз', onClick: () => onRepeat(t) });
  }
  if (t.allowedActions.edit) actions.push({ key: 'edit', label: 'Править', onClick: () => onEdit(t) });
  if (t.allowedActions.reject) actions.push({ key: 'reject', label: 'Отклонить', danger: true, onClick: () => setReason('reject') });
  if (t.allowedActions.cancel) actions.push({ key: 'cancel', label: 'Отменить заявку', danger: true, onClick: () => setReason('cancel') });
  const [main, ...rest] = actions;

  const s = stateLabel(t.state);
  const hasDup = t.duplicates.length > 0;
  const itemColumns = [
    { title: '#', dataIndex: 'lineNo', width: 40 },
    {
      title: 'Позиция',
      key: 'name',
      render: (_: unknown, i: TransferItem) => (
        <span>
          {i.nameRaw}
          {i.itemKind === 'asset' ? (
            <Tag style={{ marginLeft: 6 }}>
              ОС{i.inventoryNumber ? ` инв. ${i.inventoryNumber}` : ''}
              {i.serialNumber ? ` сер. ${i.serialNumber}` : ''}
            </Tag>
          ) : null}
          {i.comment ? <Typography.Text type="secondary"> · {i.comment}</Typography.Text> : null}
        </span>
      ),
    },
    { title: 'Ед.', dataIndex: 'unit', width: 60 },
    { title: 'Заявлено', dataIndex: 'qty', width: 90 },
    {
      title: 'Отгружено',
      key: 'shipped',
      width: 120,
      render: (_: unknown, i: TransferItem) =>
        i.shippedQty === null ? '—' : `${i.shippedQty}${t.shipment?.auto ? ' (по приёмке)' : ''}`,
    },
    { title: 'Принято', key: 'received', width: 90, render: (_: unknown, i: TransferItem) => i.receivedQty ?? '—' },
    ...t.duplicates.map((d) => ({
      title: `Повтор: ${d.side === 'delivery' ? 'приёмка' : 'отгрузка'} №${d.displayId}`,
      key: `dup-${d.id}`,
      width: 130,
      render: (_: unknown, i: TransferItem) => d.qty[i.id] ?? '—',
    })),
    {
      title: 'Разница к заявке',
      key: 'diff',
      width: 120,
      render: (_: unknown, i: TransferItem) => {
        const d = qtyDiff(i.qty, i.receivedQty);
        if (d === null) return '—';
        return d === '0' ? '0' : <Typography.Text type="danger">{d}</Typography.Text>;
      },
    },
  ];

  return (
    <Modal
      open
      onCancel={onClose}
      width={1150}
      footer={null}
      destroyOnClose
      title={
        <Space wrap>
          <span>
            {transferNo(t.displayId)} · {t.fromSite.code} → {t.toSite.code}
          </span>
          <Tag color={s.color}>{s.label}</Tag>
          {flagLabels(t.flags).map((f) => (
            <Tag key={f.key} color={f.color}>
              {f.label}
            </Tag>
          ))}
        </Space>
      }
    >
      <Space style={{ width: '100%', justifyContent: 'flex-end', marginBottom: 12 }}>
        {main ? (
          <Button type="primary" danger={main.danger} loading={busy} onClick={main.onClick}>
            {main.label}
          </Button>
        ) : null}
        {rest.length ? (
          <Dropdown
            trigger={['click']}
            menu={{
              items: rest.map((a) => ({ key: a.key, label: a.label, danger: a.danger })),
              onClick: ({ key }) => rest.find((a) => a.key === key)?.onClick(),
            }}
          >
            <Button icon={<MoreOutlined />}>Ещё</Button>
          </Dropdown>
        ) : null}
      </Space>

      <Descriptions size="small" column={2} bordered>
        <Descriptions.Item label="Откуда">
          {t.fromSite.code} · {t.fromSite.name}
          {t.fromMol ? ` · МОЛ ${t.fromMol.name}` : ''}
        </Descriptions.Item>
        <Descriptions.Item label="Куда">
          {t.toSite.code} · {t.toSite.name}
          {t.toMol ? ` · МОЛ ${t.toMol.name}` : ''}
        </Descriptions.Item>
        <Descriptions.Item label="Создал">
          {t.createdBy?.name ?? '—'}, {formatDateTimeRu(t.createdAt)}
        </Descriptions.Item>
        <Descriptions.Item label="Решение">
          {t.approvedAt
            ? `Согласовал ${t.approvedBy?.name ?? '—'}, ${formatDateTimeRu(t.approvedAt)}`
            : t.rejectedAt
              ? `Отклонил ${t.rejectedBy?.name ?? '—'}: ${t.rejectedReason ?? ''}`
              : t.cancelledAt
                ? `Отменил ${t.cancelledBy?.name ?? '—'}${t.cancelledReason ? `: ${t.cancelledReason}` : ''}`
                : 'ждёт согласования (согласует не автор)'}
        </Descriptions.Item>
        <Descriptions.Item label="Операции" span={2}>
          <Space split="·">
            {t.shipment ? <OpLink kind="shipment" op={t.shipment} auto={t.shipment.auto} /> : <span>отгрузки нет</span>}
            {t.delivery ? <OpLink kind="delivery" op={t.delivery} /> : <span>приёмки нет</span>}
          </Space>
        </Descriptions.Item>
        {t.comment ? (
          <Descriptions.Item label="Комментарий" span={2}>
            {t.comment}
          </Descriptions.Item>
        ) : null}
      </Descriptions>

      <Typography.Title level={5} style={{ marginTop: 16 }}>
        Позиции
      </Typography.Title>
      <Table<TransferItem> rowKey="id" size="small" pagination={false} dataSource={t.items} columns={itemColumns} scroll={{ x: true }} />

      {hasDup ? (
        <>
          <Typography.Title level={5} style={{ marginTop: 16 }}>
            Повторное оформление — для сверки
          </Typography.Title>
          <Typography.Paragraph type="secondary">
            В учёт идёт только основная операция. Если правильная — повторная, сделайте её основной; лишнюю потом
            можно пометить на удаление.
          </Typography.Paragraph>
          {t.duplicates.map((d) => {
            const allowed =
              d.side === 'delivery'
                ? can('operations.deliveries', 'edit') && onTo
                : can('operations.shipments', 'edit') && onFrom;
            return (
              <Space key={d.id} style={{ display: 'flex', marginBottom: 6 }}>
                <OpLink kind={d.side} op={d} />
                <Tag>{opStatusLabel(d.statusCode)}</Tag>
                {allowed ? (
                  <Popconfirm
                    title="Сделать основной?"
                    description="Текущая основная станет повторным оформлением; отгрузка по приёмке пересчитается."
                    okText="Сделать основной"
                    cancelText="Отмена"
                    onConfirm={() =>
                      run(() => transfersApi.makePrimary(t.id, { side: d.side, operationId: d.id }), 'Основная операция изменена')
                    }
                  >
                    <Button size="small">Сделать основной</Button>
                  </Popconfirm>
                ) : null}
              </Space>
            );
          })}
        </>
      ) : null}

      <Space style={{ marginTop: 16 }} align="center">
        <Typography.Title level={5} style={{ margin: 0 }}>
          Документы
        </Typography.Title>
        {canManageFiles ? (
          <Upload
            accept={ACCEPT}
            multiple
            showUploadList={false}
            beforeUpload={(f) => {
              if (f.size > TRANSFER_ATTACHMENT_MAX_BYTES) {
                message.error(`«${f.name}» больше 20 МБ`);
                return false;
              }
              void run(() => transfersApi.addAttachment(t.id, f), `Файл «${f.name}» приложен`);
              return false;
            }}
          >
            <Button size="small" icon={<PaperClipOutlined />} loading={busy}>
              Приложить
            </Button>
          </Upload>
        ) : null}
      </Space>
      {t.attachments.length ? (
        <div style={{ marginTop: 6 }}>
          {t.attachments.map((a) => (
            <div key={a.id}>
              <PaperClipOutlined />{' '}
              <a
                onClick={() =>
                  void openTransferAttachment(t.id, a).catch((err) => message.error(transferErrorText(err)))
                }
              >
                {a.fileName}
              </a>{' '}
              <Typography.Text type="secondary">
                {Math.max(1, Math.round(a.sizeBytes / 1024))} КБ · {a.uploadedBy?.name ?? '—'}, {formatDateTimeRu(a.uploadedAt)}
              </Typography.Text>
              {canManageFiles ? (
                <Popconfirm
                  title="Удалить файл из заявки?"
                  okText="Удалить"
                  cancelText="Отмена"
                  onConfirm={() => run(() => transfersApi.removeAttachment(t.id, a.id), 'Файл удалён')}
                >
                  <Button size="small" type="text" danger icon={<DeleteOutlined />} aria-label="Удалить файл" />
                </Popconfirm>
              ) : null}
            </div>
          ))}
        </div>
      ) : (
        <Typography.Paragraph type="secondary" style={{ marginTop: 6 }}>
          Документов нет
        </Typography.Paragraph>
      )}

      <Typography.Title level={5} style={{ marginTop: 16 }}>
        История
      </Typography.Title>
      {t.events.length ? (
        <Table
          rowKey="id"
          size="small"
          pagination={false}
          dataSource={[...t.events].reverse()}
          columns={[
            {
              title: 'Что',
              key: 'what',
              render: (_, e) => (
                <span>
                  {e.actor ? <b>{e.actor.name}</b> : e.source === 'system' ? <b>Система</b> : null}
                  {e.actor || e.source === 'system' ? ' — ' : ''}
                  {eventText(e)}
                  {e.mol ? <Typography.Text type="secondary"> · МОЛ по заявке: {e.mol.name}</Typography.Text> : null}
                </span>
              ),
            },
            { title: 'Факт', key: 'at', width: 140, render: (_, e) => formatDateTimeRu(e.occurredAt) },
            {
              title: 'Записано',
              key: 'rec',
              width: 140,
              render: (_, e) => (e.recordedAt.slice(0, 16) === e.occurredAt.slice(0, 16) ? '' : formatDateTimeRu(e.recordedAt)),
            },
            { title: 'Источник', key: 'src', width: 100, render: (_, e) => SOURCE_LABELS[e.source] ?? e.source },
          ]}
        />
      ) : (
        <Empty description="Событий нет" />
      )}

      {fact ? (
        <TransferFactModal
          // Новое окно на каждое действие: переход из приёмки к привязке отгрузки
          // не должен унести введённое количество и id операции прошлого окна.
          key={`${fact}:${factPicked ?? ''}`}
          kind={fact}
          transfer={t}
          initialPicked={fact === 'link-shipment' ? factPicked : null}
          onLinkShipment={
            canLinkShipment
              ? (shipmentId) => {
                  setFactPicked(shipmentId);
                  setFact('link-shipment');
                }
              : undefined
          }
          onClose={closeFact}
          onDone={(next) => {
            apply(next);
            closeFact();
          }}
        />
      ) : null}
      {reason ? (
        <ReasonModal
          kind={reason}
          onClose={() => setReason(null)}
          onSubmit={async (text) => {
            const next = reason === 'reject' ? await transfersApi.reject(t.id, text) : await transfersApi.cancel(t.id, text);
            apply(next);
            setReason(null);
            message.success(reason === 'reject' ? 'Заявка отклонена' : 'Заявка отменена');
          }}
        />
      ) : null}
    </Modal>
  );
}
