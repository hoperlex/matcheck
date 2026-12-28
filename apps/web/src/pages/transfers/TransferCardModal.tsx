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
import { DeleteOutlined, MoreOutlined, PaperClipOutlined, PrinterOutlined } from '@ant-design/icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  TRANSFER_ATTACHMENT_EXTENSIONS,
  TRANSFER_ATTACHMENT_MAX_BYTES,
  type Transfer,
  type TransferEvent,
  type TransferItem,
  type UserDto,
} from '@matcheck/contracts';
import { useAuthStore } from '../../stores/auth';
import { usePermissions } from '../../shared/hooks/usePermissions';
import { operationCardUrl } from '../../shared/listMemory';
import { formatDateTimeRu } from '../../shared/utils/formatRu';
import { openTransferAttachment, openTransferWaybill, transfersApi, transfersKeys } from '../../services/transfers';
import { warehousesKeys } from '../../services/warehouses';
import { useBreakpoint } from '../../shared/hooks/useBreakpoint';
import { PhoneScale } from '../../shared/ui/PhoneScale';
import { PHONE_WORK_MODAL } from '../../shared/ui/workModal';
import { DELIVERY_PURPOSE_LABELS } from '../../shared/utils/deliveryPurpose';
import { MaterialTypes } from '../warehouses/shared';
import {
  ApproveModal,
  CorrectModal,
  ReasonModal,
  TransferFactModal,
  custodyText,
  transferErrorText,
  type FactKind,
  type ReasonKind,
} from './TransferFactModals';
import { PhoneHistory, PhoneItems, PhoneRoute } from './TransferCardPhone';
import { TransferRoute, holderTitle, sideTitle } from './sides';
import { copyInitial, shortageInitial, type TransferFormInitial } from './transferForm';
import {
  SOURCE_LABELS,
  eventText,
  flagLabels,
  isSelfApproved,
  visibleEvents,
  opStatusLabel,
  qtyDiff,
  stateLabel,
  transferNoDate,
  whoConfirms,
} from './transferLabels';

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

/**
 * Заявка видна целиком. «Пользователь» — держатель отдельной строки склада видит только
 * её, и накладную сервер ему не отдаёт.
 */
function seesWhole(t: Transfer, user: UserDto | null): boolean {
  if (user?.role !== 'member') return true;
  const own = [user.responsiblePersonId, user.contractorCustomerId].filter(Boolean);
  return [t.from.mol, t.from.contractor, t.to.mol, t.to.contractor, t.viaMol].some((s) => s && own.includes(s.id));
}

export function TransferCardModal(props: Parameters<typeof CardWindow>[0]) {
  return (
    <PhoneScale>
      <CardWindow {...props} />
    </PhoneScale>
  );
}

function CardWindow({
  transferId,
  onClose,
  onEdit,
  onRepeat,
}: {
  transferId: string;
  onClose: () => void;
  onEdit: (card: Transfer) => void;
  /** Новая заявка по этой: довоз недостачи или «Создать заново». */
  onRepeat: (initial: TransferFormInitial) => void;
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
  const [reason, setReason] = useState<ReasonKind | null>(null);
  const [approving, setApproving] = useState(false);
  const [correcting, setCorrecting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [printing, setPrinting] = useState(false);
  const phone = useBreakpoint() === 'mobile';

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
    // Остатки, резерв и «в пути» в «Складах» считаются от перемещений.
    void qc.invalidateQueries({ queryKey: warehousesKeys.all });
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
      // Та же рамка, что у готовой карточки: после загрузки окно не вырастает.
      <Modal open {...PHONE_WORK_MODAL} onCancel={onClose} footer={null} destroyOnClose title="Перемещение">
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
  // На одном объекте рейса нет: согласование и передача — одно действие «Подтвердить передачу».
  if (t.sameSite) {
    if (t.allowedActions.confirm) {
      actions.push({ key: 'confirm', label: 'Подтвердить передачу', onClick: () => setFact('confirm') });
    } else if (!closed && t.state === 'approved' && canReceive) {
      // Заявку согласовали ещё двумя шагами; решать здесь не может, а принять — вправе.
      actions.push({ key: 'receive', label: 'Подтвердить передачу', onClick: () => setFact('receive') });
    }
  } else if (t.allowedActions.approve) {
    actions.push({ key: 'approve', label: 'Подтвердить', onClick: () => setApproving(true) });
  }
  if (!t.sameSite && !closed && t.state !== 'received') {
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
  if (!t.sameSite && !closed && canShip && shipmentPending) {
    const ship = {
      key: 'ship',
      label: t.shipment?.auto ? 'Уточнить отгрузку' : 'Отметить отгрузку',
      onClick: () => setFact('ship'),
    };
    if (t.delivery) actions.push(ship);
    else actions.splice(t.allowedActions.approve ? 1 : 0, 0, ship);
  }
  const canCreate = isMember || can('operations.transfers', 'create');
  if (!t.sameSite && t.state === 'received' && t.flags.discrepancy && canCreate) {
    actions.push({ key: 'repeat', label: 'Оформить довоз', onClick: () => onRepeat(shortageInitial(t)) });
  }
  if (t.allowedActions.correct) {
    actions.push({ key: 'correct', label: 'Исправить количество', onClick: () => setCorrecting(true) });
  }
  if (t.allowedActions.edit) actions.push({ key: 'edit', label: 'Править', onClick: () => onEdit(t) });
  if (t.allowedActions.reject) actions.push({ key: 'reject', label: 'Отклонить', danger: true, onClick: () => setReason('reject') });
  if (t.allowedActions.cancel) actions.push({ key: 'cancel', label: 'Отменить заявку', danger: true, onClick: () => setReason('cancel') });
  if (t.allowedActions.revoke) {
    actions.push({ key: 'revoke', label: 'Отменить передачу', danger: true, onClick: () => setReason('revoke') });
  }
  if (closed && canCreate) {
    actions.push({ key: 'copy', label: 'Создать заново', onClick: () => onRepeat(copyInitial(t)) });
  }
  // Подтверждённую передачу правят редко: оба действия — в меню, крупной кнопки нет.
  const menuOnly = t.sameSite && t.state === 'received';
  // Пока заявка ждёт подтверждения, рейс ещё не начинают: крупная кнопка — «Подтвердить», автору —
  // «Править». Отгрузка, прибытие и приёмка остаются в «Ещё»: машина могла уехать раньше решения.
  const next =
    t.state === 'requested'
      ? (actions.find((a) => a.key === 'approve' || a.key === 'confirm') ?? actions.find((a) => a.key === 'edit'))
      : actions[0];
  const main = menuOnly ? undefined : next;
  const rest = actions.filter((a) => a !== main);

  const print = () => {
    setPrinting(true);
    openTransferWaybill(t)
      .catch((err: unknown) => message.error(transferErrorText(err)))
      .finally(() => setPrinting(false));
  };

  const canPrint = !closed && seesWhole(t, user);
  const more = (list: typeof actions) => (
    <Dropdown
      trigger={['click']}
      menu={{
        items: list.map((a) => ({ key: a.key, label: a.label, danger: a.danger })),
        onClick: ({ key }) => list.find((a) => a.key === key)?.onClick(),
      }}
    >
      <Button icon={<MoreOutlined />}>Ещё</Button>
    </Dropdown>
  );
  const mainButton = main ? (
    <Button type="primary" danger={main.danger} loading={busy} onClick={main.onClick}>
      {main.label}
    </Button>
  ) : null;
  // На телефоне действия — внизу, под большим пальцем: решение («Подтвердить» и «Отклонить») видно
  // сразу, остальное и печать — в «Ещё».
  const reject = phone && (main?.key === 'approve' || main?.key === 'confirm') ? rest.find((a) => a.key === 'reject') : undefined;
  const phoneMore = [
    ...rest.filter((a) => a !== reject),
    ...(canPrint ? [{ key: 'print', label: 'Печать накладной', onClick: print }] : []),
  ];
  const phoneFooter =
    main || phoneMore.length ? (
      <>
        {mainButton ? <div style={{ flex: '1 0 100%', display: 'grid' }}>{mainButton}</div> : null}
        {reject ? (
          <Button danger onClick={reject.onClick}>
            {reject.label}
          </Button>
        ) : null}
        {phoneMore.length ? more(phoneMore) : null}
      </>
    ) : null;

  const s = stateLabel(t.state, t.sameSite);
  const events = visibleEvents(t.events, t.sameSite);
  const eventLine = (e: TransferEvent) => {
    // «Самому себе» согласовала система, хотя запись сделана от имени автора.
    const bySystem = e.event === 'approved' && e.details?.auto === true;
    const who = (bySystem ? null : e.actor?.name) ?? (e.source === 'system' ? 'Система' : null);
    return (
      <span>
        {who ? <><b>{who}</b> — </> : null}
        {eventText(e, t.sameSite)}
        {e.mol ? <Typography.Text type="secondary"> · МОЛ по заявке: {e.mol.name}</Typography.Text> : null}
      </span>
    );
  };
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
          {i.purpose ? <Tag style={{ marginLeft: 6 }}>{DELIVERY_PURPOSE_LABELS[i.purpose]}</Tag> : null}
          {i.comment ? <Typography.Text type="secondary"> · {i.comment}</Typography.Text> : null}
        </span>
      ),
    },
    ...(t.from.kind === 'central'
      ? [
          {
            title: 'Чья позиция',
            key: 'holder',
            width: 220,
            render: (_: unknown, i: TransferItem) =>
              i.holder ? (
                <span>
                  {holderTitle(i.holder)}
                  {i.fromStorage ? (
                    <Tag color="cyan" style={{ marginLeft: 6 }}>
                      с хранения
                    </Tag>
                  ) : null}
                </span>
              ) : (
                '—'
              ),
          },
        ]
      : []),
    {
      title: 'Тип',
      key: 'types',
      width: 170,
      render: (_: unknown, i: TransferItem) => <MaterialTypes types={i.types} />,
    },
    { title: 'Ед.', dataIndex: 'unit', width: 60 },
    { title: 'Заявлено', dataIndex: 'qty', width: 90 },
    ...(t.sameSite
      ? []
      : [
          {
            title: 'Отгружено',
            key: 'shipped',
            width: 120,
            render: (_: unknown, i: TransferItem) =>
              i.shippedQty === null ? '—' : `${i.shippedQty}${t.shipment?.auto ? ' (по приёмке)' : ''}`,
          },
        ]),
    { title: t.sameSite ? 'Передано' : 'Принято', key: 'received', width: 90, render: (_: unknown, i: TransferItem) => i.receivedQty ?? '—' },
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
      {...PHONE_WORK_MODAL}
      onCancel={onClose}
      footer={phone ? phoneFooter : null}
      destroyOnClose
      title={
        <Space wrap style={{ paddingInlineEnd: 24 }}>
          <span>
            Перемещение {transferNoDate(t)}
            {phone ? null : (
              <>
                {' · '}
                <TransferRoute t={t} tags={false} />
              </>
            )}
          </span>
          <Tag color={s.color}>{s.label}</Tag>
          {flagLabels(t.flags, t.sameSite).map((f) => (
            <Tag key={f.key} color={f.color}>
              {f.label}
            </Tag>
          ))}
        </Space>
      }
    >
      {phone ? (
        <>
          <PhoneRoute t={t} />
          <Typography.Title level={5} style={{ margin: '12px 0 8px' }}>
            Материалы
          </Typography.Title>
          <PhoneItems t={t} />
        </>
      ) : (
        <Space style={{ width: '100%', justifyContent: 'flex-end', marginBottom: 12 }}>
          {mainButton}
          {canPrint ? (
            <Button icon={<PrinterOutlined />} loading={printing} onClick={print}>
              Печать
            </Button>
          ) : null}
          {rest.length ? more(rest) : null}
        </Space>
      )}

      <Descriptions size="small" style={phone ? { marginTop: 12 } : undefined} column={{ xs: 1, sm: 1, md: 2, lg: 2, xl: 2, xxl: 2 }} bordered>
        {phone ? null : (
        <Descriptions.Item label="От кого">
          {t.from.site.code} · {t.from.site.name}
          <div>
            <b>{sideTitle(t.from)}</b>
          </div>
        </Descriptions.Item>
        )}
        {phone ? null : (
        <Descriptions.Item label="Кому">
          {t.to.site.code} · {t.to.site.name}
          <div>
            <b>{sideTitle(t.to)}</b>
            {t.to.kind === 'central' && t.to.mol ? ` · принимает МОЛ ${t.to.mol.name}` : ''}
          </div>
        </Descriptions.Item>
        )}
        {(t.sameSite && !phone) || t.viaCentral || t.centralCustody ? (
          <Descriptions.Item label="Как" span="filled">
            {t.sameSite && !phone ? <div>Переход на объекте {t.from.site.code}, по документам, без вывоза</div> : null}
            {t.viaCentral ? (
              <div>
                Через Центральный склад {t.viaSite?.code ?? ''}
                {t.viaMol ? ` · МОЛ ${t.viaMol.name}` : ''}
              </div>
            ) : null}
            {t.centralCustody ? <div>{custodyText(t)}</div> : null}
            {t.movements.some((m) => m.to.holder === null) ? (
              <Typography.Text type="warning">МОЛ склада выберет тот, кто подтвердит</Typography.Text>
            ) : null}
          </Descriptions.Item>
        ) : null}
        {/* На телефоне это первая строка «Истории» — второй раз не повторяем. */}
        {phone ? null : (
        <Descriptions.Item label="Создал">
          {t.createdBy?.name ?? '—'}, {formatDateTimeRu(t.createdAt)}
        </Descriptions.Item>
        )}
        <Descriptions.Item label="Решение">
          {isSelfApproved(t)
            ? 'Подтверждение не требуется — перемещает сам себе'
            : t.approvedAt
            ? `Согласовал ${t.approvedBy?.name ?? '—'}, ${formatDateTimeRu(t.approvedAt)}`
            : t.rejectedAt
              ? `Отклонил ${t.rejectedBy?.name ?? '—'}: ${t.rejectedReason ?? ''}`
              : t.cancelledAt
                ? `Отменил ${t.cancelledBy?.name ?? '—'}${t.cancelledReason ? `: ${t.cancelledReason}` : ''}`
                : phone && (t.allowedActions.approve || t.allowedActions.confirm)
                  ? 'Ждёт вашего подтверждения'
                  : `Ждёт подтверждения: ${whoConfirms(t)}`}
        </Descriptions.Item>
        {t.sameSite ? null : (
          <Descriptions.Item label="Операции" span="filled">
            <Space split="·">
              {t.shipment ? <OpLink kind="shipment" op={t.shipment} auto={t.shipment.auto} /> : <span>отгрузки нет</span>}
              {t.delivery ? <OpLink kind="delivery" op={t.delivery} /> : <span>приёмки нет</span>}
            </Space>
          </Descriptions.Item>
        )}
        {t.comment ? (
          <Descriptions.Item label="Комментарий" span="filled">
            {t.comment}
          </Descriptions.Item>
        ) : null}
      </Descriptions>

      {phone ? null : (
        <>
          <Typography.Title level={5} style={{ marginTop: 16 }}>
            Позиции
          </Typography.Title>
          <Table<TransferItem> rowKey="id" size="small" pagination={false} dataSource={t.items} columns={itemColumns} scroll={{ x: true }} />
        </>
      )}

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
      {events.length && phone ? (
        <PhoneHistory events={[...events].reverse()} text={eventLine} />
      ) : events.length ? (
        <Table
          rowKey="id"
          size="small"
          pagination={false}
          dataSource={[...events].reverse()}
          columns={[
            {
              title: 'Что',
              key: 'what',
              render: (_, e) => eventLine(e),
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
      {approving ? (
        <ApproveModal
          transfer={t}
          onClose={() => setApproving(false)}
          onDone={(next) => {
            apply(next);
            setApproving(false);
          }}
        />
      ) : null}
      {correcting ? (
        <CorrectModal
          transfer={t}
          onClose={() => setCorrecting(false)}
          onDone={(next) => {
            apply(next);
            setCorrecting(false);
          }}
        />
      ) : null}
      {reason ? (
        <ReasonModal
          kind={reason}
          transferId={t.id}
          onClose={() => setReason(null)}
          onSubmit={async (text) => {
            const next =
              reason === 'reject'
                ? await transfersApi.reject(t.id, text)
                : reason === 'revoke'
                  ? await transfersApi.revoke(t.id, { version: t.version, reason: text })
                  : await transfersApi.cancel(t.id, text);
            apply(next);
            setReason(null);
            message.success(
              reason === 'reject' ? 'Заявка отклонена' : reason === 'revoke' ? 'Передача отменена' : 'Заявка отменена',
            );
          }}
        />
      ) : null}
    </Modal>
  );
}
