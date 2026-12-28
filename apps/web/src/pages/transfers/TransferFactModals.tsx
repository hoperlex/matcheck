// Окна действий по заявке на перемещение: «Подтвердить» (на одном объекте — «Подтвердить
// передачу», сразу с количеством), «Отметить отгрузку», «Отметить прибытие», «Подтвердить
// приёмку», «Привязать существующую», «Исправить количество», причина отклонения или отмены. id операции
// создаётся при открытии окна: повтор того же запроса (двойное нажатие, обрыв связи) не заводит
// вторую отгрузку или приёмку.

import { useEffect, useMemo, useState } from 'react';
import { Alert, Button, Input, InputNumber, Modal, Space, Table, Tag, Typography, message } from 'antd';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Transfer, TransferCardPreview, TransferItem, TransferLinkCandidate } from '@matcheck/contracts';
import { transfersApi, transfersKeys } from '../../services/transfers';
import { formatDateTimeRu } from '../../shared/utils/formatRu';
import { useBreakpoint } from '../../shared/hooks/useBreakpoint';
import { useSingleRun } from '../../shared/hooks/useSingleRun';
import { CellText, PHONE_WORK_MODAL, footerWithError, topCell } from '../../shared/ui/workModal';
import { qtyRu } from '../../services/warehouses';
import { ChangesPreview, previewFailure } from './ChangesPreview';
import { SideSelect } from './SideSelect';
import { TransferRoute, holderTitle } from './sides';
import { likelyTripShipments, qtyDiff, transferNoDate } from './transferLabels';
import { molGroups, useSideOptions } from './useSideOptions';

export type FactKind = 'ship' | 'arrive' | 'receive' | 'confirm' | 'link-shipment' | 'link-delivery';

type QtyMap = Record<string, string | null>;

function errorText(err: unknown): string {
  const e = err as { message?: string; payload?: { details?: { items?: string[] } } };
  const items = e.payload?.details?.items;
  const base = e.message || 'Не удалось выполнить действие';
  return items?.length ? `${base}: ${items.join(', ')}` : base;
}

/**
 * Заявку изменили, пока окно открыто: карточка перечитывается, введённое остаётся —
 * человек видит новые данные и подтверждает ещё раз.
 */
function useCommandError(transferId: string): (err: unknown) => string {
  const qc = useQueryClient();
  return (err) => {
    if ((err as { code?: string }).code !== 'version_conflict') return errorText(err);
    void qc.invalidateQueries({ queryKey: transfersKeys.card(transferId) });
    return 'Заявку изменили, пока окно было открыто. Данные обновлены — проверьте и подтвердите ещё раз.';
  };
}

/** «Что изменится» сохранённой заявки — с тем, что выбрано в этом окне. */
function CardChanges({ transfer, body }: { transfer: Transfer; body: TransferCardPreview }) {
  const key = JSON.stringify(body);
  const [sent, setSent] = useState(key);
  useEffect(() => {
    const id = setTimeout(() => setSent(key), 300);
    return () => clearTimeout(id);
  }, [key]);
  const q = useQuery({
    queryKey: transfersKeys.cardPreview(transfer.id, transfer.version, sent),
    queryFn: () => transfersApi.cardPreview(transfer.id, JSON.parse(sent) as TransferCardPreview),
    retry: false,
    staleTime: 0,
    placeholderData: keepPreviousData,
  });
  const failure = previewFailure(q);
  const lines = q.data?.lines ?? [];
  const short = lines.filter((l) => l.status === 'not_enough');
  const absent = lines.filter((l) => l.status === 'unknown');
  const numbers = (list: typeof lines) => `${list.length > 1 ? 'строки' : 'строка'} ${list.map((l) => l.lineNo).join(', ')}`;
  return (
    <div style={{ marginTop: 16 }}>
      <Typography.Title level={5} style={{ marginTop: 0 }}>
        Что изменится
      </Typography.Title>
      {short.length ? (
        <Alert
          type={transfer.sameSite ? 'error' : 'warning'}
          showIcon
          style={{ marginBottom: 8 }}
          message={`У отправителя числится меньше, чем указано — ${
            transfer.sameSite ? 'столько передать нельзя' : 'после приёмки у него может остаться минус'
          }`}
          // Сколько именно, видит тот, кому открыты его остатки: получателю сервер число не отдаёт.
          description={
            short.every((l) => l.available === null)
              ? numbers(short)
              : short.map((l) => `строка ${l.lineNo}: доступно ${qtyRu(l.available ?? '0')}`).join('; ')
          }
        />
      ) : null}
      {absent.length ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 8 }}
          message={absent.length > 1 ? 'У отправителя эти позиции не числятся' : 'У отправителя эта позиция не числится'}
          description={numbers(absent)}
        />
      ) : null}
      <ChangesPreview
        data={q.data}
        stale={q.isPlaceholderData}
        error={failure ? errorText(failure) : null}
        siteCode={transfer.from.site.code}
      />
    </div>
  );
}

/** Держатель не известен только у МОЛ склада, которого автор оставил выбрать подтверждающему. */
const needsMol = (t: Transfer) => t.movements.some((m) => m.to.holder === null || m.from.holder === null);

function WarehouseMolField({
  transfer: t,
  value,
  onChange,
}: {
  transfer: Transfer;
  value: string | null;
  onChange: (molId: string | null) => void;
}) {
  const site = t.to.site;
  const options = useSideOptions(site.id);
  const exclude = [t.from.mol && t.from.site.id === site.id ? `mol:${t.from.mol.id}` : null];
  return (
    <div style={{ marginBottom: 8 }}>
      <Typography.Text strong>МОЛ склада {site.code}</Typography.Text>
      <SideSelect
        ariaLabel="МОЛ склада"
        placeholder="Кто принимает материал на склад"
        style={{ maxWidth: 520, marginTop: 4, display: 'block' }}
        value={value ? `mol:${value}` : null}
        groups={molGroups(options.groups, exclude)}
        loading={options.loading}
        failed={options.failed}
        onChange={(ref) => onChange(ref ? ref.slice(4) : null)}
      />
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        Автор оставил выбор вам: на этого МОЛ запишется материал, пришедший на склад.
      </Typography.Text>
    </div>
  );
}

/**
 * «Подтвердить» между объектами: видно, что изменится и за кем останется материал; дальше —
 * отгрузка и приёмка. Если автор оставил выбор МОЛ склада — без него подтвердить нельзя.
 */
export function ApproveModal({
  transfer: t,
  onClose,
  onDone,
}: {
  transfer: Transfer;
  onClose: () => void;
  onDone: (card: Transfer) => void;
}) {
  const [molId, setMolId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const once = useSingleRun();
  const [error, setError] = useState<string | null>(null);
  const commandError = useCommandError(t.id);
  const needMol = needsMol(t);
  const choice = molId ? { toMolId: molId } : {};

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      onDone(await transfersApi.approve(t.id, { ...choice, version: t.version }));
      message.success('Подтверждено — заявка согласована');
    } catch (err) {
      setError(commandError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      {...PHONE_WORK_MODAL}
      title={`Подтвердить перемещение ${transferNoDate(t)}`}
      footer={footerWithError(error)}
      okText="Подтвердить"
      okButtonProps={{ disabled: needMol && !molId }}
      cancelText="Отмена"
      confirmLoading={busy}
      onCancel={onClose}
      onOk={() => void once(submit)}
      maskClosable={false}
      destroyOnClose
    >
      <Typography.Paragraph style={{ marginBottom: 8 }}>
        <TransferRoute t={t} />
      </Typography.Paragraph>
      {t.centralCustody ? (
        <Typography.Paragraph style={{ marginBottom: 8 }}>{custodyText(t)}</Typography.Paragraph>
      ) : null}
      {needMol ? <WarehouseMolField transfer={t} value={molId} onChange={setMolId} /> : null}
      <CardChanges transfer={t} body={choice} />
    </Modal>
  );
}

/** «Остаётся за ООО "КС"…» / «Передаётся СУ-10…» — в карточке и окне подтверждения. */
export function custodyText(t: Transfer): string {
  const owners = [
    ...new Set(
      (t.from.contractor ? [t.from.contractor.name] : t.items.flatMap((i) => (i.holder?.kind === 'contractor' ? [i.holder.name] : []))),
    ),
  ];
  const who = owners.length ? owners.join(', ') : 'подрядчиком';
  if (t.centralCustody === 'su10') {
    const mol = t.viaCentral ? t.viaMol : t.to.mol;
    return `Материал подрядчика (${who}) передаётся СУ-10${mol ? ` — на МОЛ ${mol.name}` : ''}`;
  }
  return `Материал на складе остаётся за: ${who}`;
}

/** «Исправить количество» подтверждённой передачи на одном объекте. */
export function CorrectModal({
  transfer: t,
  onClose,
  onDone,
}: {
  transfer: Transfer;
  onClose: () => void;
  onDone: (card: Transfer) => void;
}) {
  const [qty, setQty] = useState<QtyMap>(() => Object.fromEntries(t.items.map((i) => [i.id, i.receivedQty])));
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const once = useSingleRun();
  const [error, setError] = useState<string | null>(null);
  const commandError = useCommandError(t.id);
  const changed = t.items.some((i) => Number(qty[i.id] ?? NaN) !== Number(i.receivedQty ?? NaN));
  const missing = t.items.some((i) => qty[i.id] == null);
  const allZero = !missing && t.items.every((i) => Number(qty[i.id]) === 0);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      onDone(
        await transfersApi.correct(t.id, { version: t.version, reason: reason.trim(), items: linesOf(t.items, qty) }),
      );
      message.success('Количество исправлено');
    } catch (err) {
      setError(commandError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      {...PHONE_WORK_MODAL}
      title={`Исправить количество · перемещение ${transferNoDate(t)}`}
      footer={footerWithError(error)}
      okText="Исправить"
      okButtonProps={{ disabled: !changed || missing || allZero || !reason.trim() }}
      cancelText="Отмена"
      confirmLoading={busy}
      onCancel={onClose}
      onOk={() => void once(submit)}
      maskClosable={false}
      destroyOnClose
    >
      <Typography.Paragraph type="secondary">
        Остатки обеих сторон пересчитаются. Больше заявленного передать нельзя.
        {allZero ? ' Чтобы ничего не передавать, нажмите «Отменить передачу».' : ''}
      </Typography.Paragraph>
      <QtyTable items={t.items} qty={qty} onChange={setQty} factTitle="Передано" capped />
      <Input.TextArea
        aria-label="Причина"
        placeholder="Причина (обязательно) — видна в истории"
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        autoSize={{ minRows: 2, maxRows: 5 }}
        maxLength={1000}
        style={{ marginTop: 12 }}
      />
    </Modal>
  );
}

/**
 * Таблица количества по строкам заявки: пусто — не сверено, 0 — позиции нет.
 * На телефоне два столбца: заявленное и отгруженное — под наименованием, поле количества
 * видно без прокрутки вбок (иначе подтверждают, не увидев, сколько передают).
 */
function QtyTable({
  items,
  qty,
  onChange,
  reference,
  factTitle = 'Факт',
  capped = false,
}: {
  items: TransferItem[];
  qty: QtyMap;
  onChange: (next: QtyMap) => void;
  reference?: (i: TransferItem) => string | null;
  factTitle?: string;
  /** Не больше заявленного: на одном объекте просили именно столько. */
  capped?: boolean;
}) {
  const phone = useBreakpoint() === 'mobile';
  const refText = (i: TransferItem) => {
    const v = reference?.(i) ?? null;
    return v === null ? '—' : qtyRu(v);
  };
  return (
    <Table<TransferItem>
      rowKey="id"
      size="small"
      tableLayout="fixed"
      scroll={phone ? undefined : { x: 640 }}
      pagination={false}
      dataSource={items}
      columns={[
        ...(phone
          ? []
          : [{ title: '#', key: 'no', width: 44, onCell: topCell, render: (_: unknown, i: TransferItem) => <CellText>{i.lineNo}</CellText> }]),
        {
          title: 'Позиция',
          key: 'name',
          onCell: topCell,
          render: (_, i) => (
            <CellText>
              <span style={{ overflowWrap: 'anywhere' }}>{i.nameRaw}</span>
              {i.itemKind === 'asset' ? (
                <Tag style={{ marginLeft: 6 }}>ОС{i.inventoryNumber ? ` ${i.inventoryNumber}` : ''}</Tag>
              ) : null}
              {i.holder ? (
                <div>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {holderTitle(i.holder)}
                    {i.fromStorage ? ' · с хранения' : ''}
                  </Typography.Text>
                </div>
              ) : null}
              {phone ? (
                <div>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {`№ ${i.lineNo} · заявлено ${qtyRu(i.qty)} ${i.unit}`}
                    {reference ? ` · отгружено ${refText(i)}` : ''}
                  </Typography.Text>
                </div>
              ) : null}
            </CellText>
          ),
        },
        ...(phone
          ? []
          : [
              { title: 'Ед.', key: 'unit', width: 80, onCell: topCell, render: (_: unknown, i: TransferItem) => <CellText>{i.unit}</CellText> },
              { title: 'Заявлено', key: 'qty', width: 120, onCell: topCell, render: (_: unknown, i: TransferItem) => <CellText>{qtyRu(i.qty)}</CellText> },
            ]),
        ...(reference && !phone
          ? [
              {
                title: 'Отгружено',
                key: 'ref',
                width: 120,
                onCell: topCell,
                render: (_: unknown, i: TransferItem) => <CellText>{refText(i)}</CellText>,
              },
            ]
          : []),
        {
          title: factTitle,
          key: 'fact',
          width: phone ? 124 : 160,
          onCell: topCell,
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
                aria-label={`${factTitle}: ${i.nameRaw}`}
                min={0}
                max={capped ? Number(i.qty) : undefined}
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
  initialPicked,
  onLinkShipment,
}: {
  kind: FactKind;
  transfer: Transfer;
  onClose: () => void;
  onDone: (card: Transfer) => void;
  /** Привязка: операция, отмеченная при открытии (переход из подсказки). */
  initialPicked?: string | null;
  /**
   * Перейти к привязке отгрузки с планшета. Нет — у пользователя нет права
   * привязать отгрузку объекта-отправителя: подсказка без кнопки.
   */
  onLinkShipment?: (shipmentId: string | null) => void;
}) {
  const phone = useBreakpoint() === 'mobile';
  const opId = useMemo(() => crypto.randomUUID(), []);
  // На одном объекте передают то, что заявлено, — количество уже подставлено.
  const handover = kind === 'confirm' || (kind === 'receive' && transfer.sameSite);
  const needMol = kind === 'confirm' && needsMol(transfer);
  const [molId, setMolId] = useState<string | null>(null);
  const choice = molId ? { toMolId: molId } : {};
  const [qty, setQty] = useState<QtyMap>(() =>
    handover ? Object.fromEntries(transfer.items.map((i) => [i.id, i.qty])) : {},
  );
  const commandError = useCommandError(transfer.id);
  const [plate, setPlate] = useState('');
  const [driver, setDriver] = useState('');
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const once = useSingleRun();
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(initialPicked ?? null);

  const linkSide = kind === 'link-shipment' ? 'shipment' : kind === 'link-delivery' ? 'delivery' : null;
  const candidates = useQuery({
    queryKey: transfersKeys.candidates(transfer.id, linkSide ?? 'shipment'),
    queryFn: () => transfersApi.candidates(transfer.id, linkSide!),
    enabled: linkSide !== null,
  });

  // Переходный период (планшеты до 1.0.43): отгрузка с планшета к заявке не
  // привязана. Приёмка заявки без отгрузки заставит сервер оформить отгрузку по
  // приёмке — и рейс, отгруженный с планшета, задвоится. Подсказываем сначала
  // привязать отгрузку; действие не запрещаем — отгрузка может быть и не этим рейсом.
  const guardShipment = !transfer.sameSite && (kind === 'receive' || kind === 'link-delivery') && !transfer.shipment;
  const shipmentCandidates = useQuery({
    queryKey: transfersKeys.candidates(transfer.id, 'shipment'),
    queryFn: () => transfersApi.candidates(transfer.id, 'shipment'),
    enabled: guardShipment,
    retry: false,
  });
  const tripShipments = guardShipment ? likelyTripShipments(shipmentCandidates.data?.items ?? []) : [];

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
      } else if (kind === 'confirm') {
        card = await transfersApi.confirm(transfer.id, {
          deliveryId: opId,
          version: transfer.version,
          ...choice,
          comment: header.comment,
          items: linesOf(transfer.items, qty),
        });
      } else if (kind === 'receive') {
        card = await transfersApi.receive(transfer.id, {
          deliveryId: opId,
          version: transfer.version,
          ...header,
          items: linesOf(transfer.items, qty),
        });
      } else {
        if (!picked) {
          setError('Выберите операцию');
          setBusy(false);
          return;
        }
        card = await transfersApi.link(transfer.id, { side: linkSide!, operationId: picked });
      }
      message.success(handover ? 'Передача подтверждена' : 'Сохранено');
      onDone(card);
    } catch (err) {
      setError(commandError(err));
    } finally {
      setBusy(false);
    }
  };

  const title = {
    ship: 'Отметить отгрузку',
    arrive: 'Отметить прибытие',
    receive: handover ? 'Подтвердить передачу' : 'Подтвердить приёмку',
    confirm: 'Подтвердить передачу',
    'link-shipment': 'Привязать оформленную отгрузку',
    'link-delivery': 'Привязать оформленную приёмку',
  }[kind];

  const receiving = kind === 'receive' || kind === 'confirm';
  const unchecked = transfer.items.some((i) => qty[i.id] == null);
  const nothing = !unchecked && transfer.items.every((i) => Number(qty[i.id]) === 0);

  // Одной строкой; на узком экране поля переносятся.
  const fields = (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
      {handover ? null : (
        <>
          <Input placeholder="Госномер" value={plate} onChange={(e) => setPlate(e.target.value)} style={{ flex: '0 1 160px' }} maxLength={16} />
          <Input placeholder="Водитель" value={driver} onChange={(e) => setDriver(e.target.value)} style={{ flex: '0 1 260px' }} maxLength={200} />
        </>
      )}
      <Input.TextArea
        placeholder="Комментарий"
        value={comment}
        onChange={(e) => setComment(e.target.value)}
        autoSize={{ minRows: 1, maxRows: 3 }}
        maxLength={1000}
        style={{ flex: '1 1 240px' }}
      />
    </div>
  );

  const allByRequest = () => setQty(Object.fromEntries(transfer.items.map((i) => [i.id, i.qty])));
  const allByShipment = () =>
    setQty(Object.fromEntries(transfer.items.map((i) => [i.id, i.shippedQty ?? null])));

  return (
    <Modal
      open
      {...(kind === 'arrive' ? { width: 560 } : PHONE_WORK_MODAL)}
      // Сама карточка — под окном: на телефоне номер в заголовке только занимал бы вторую строку.
      title={phone ? title : `${title} · перемещение ${transferNoDate(transfer)}`}
      footer={footerWithError(
        error,
        // Подсказка приходит с задержкой — у кнопок она не сдвигает поля и видна перед подтверждением.
        tripShipments.length ? (
          <TripShipmentHint
            fromCode={transfer.fromSite.code}
            shipments={tripShipments}
            onLinkShipment={onLinkShipment}
          />
        ) : null,
      )}
      onCancel={onClose}
      okButtonProps={{ disabled: handover && (unchecked || nothing || (needMol && !molId)) }}
      okText={receiving ? 'Подтвердить' : kind.startsWith('link') ? 'Привязать' : 'Сохранить'}
      cancelText="Отмена"
      confirmLoading={busy}
      onOk={() => void once(submit)}
      maskClosable={false}
      destroyOnClose
    >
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
          {handover ? (
            <Typography.Paragraph style={{ marginBottom: 8 }}>
              <TransferRoute t={transfer} />
            </Typography.Paragraph>
          ) : null}
          {kind === 'confirm' && transfer.centralCustody ? (
            <Typography.Paragraph style={{ marginBottom: 8 }}>{custodyText(transfer)}</Typography.Paragraph>
          ) : null}
          {needMol ? <WarehouseMolField transfer={transfer} value={molId} onChange={setMolId} /> : null}
          {phone && handover ? null : fields}
          {kind !== 'arrive' ? (
            <>
              <Space wrap style={{ marginBottom: 8 }}>
                {/* Количество уже подставлено — на телефоне лишняя кнопка только отвлекает. */}
                {phone && handover ? null : (
                  <Button size="small" onClick={allByRequest}>
                    Всё по заявке
                  </Button>
                )}
                {kind === 'receive' && transfer.items.some((i) => i.shippedQty !== null) ? (
                  <Button size="small" onClick={allByShipment}>
                    Всё по отгрузке
                  </Button>
                ) : null}
                <Typography.Text type="secondary">
                  {nothing && handover
                    ? `Чтобы ничего не принимать, ${kind === 'confirm' ? 'закройте окно и нажмите «Отклонить»' : 'отмените заявку'}`
                    : handover
                    ? 'Передали меньше — исправьте количество: остаток снова будет доступен отправителю'
                    : `Пусто — не сверено${kind === 'receive' ? ' (подтвердить нельзя)' : ''}, 0 — позиции нет`}
                </Typography.Text>
              </Space>
              <QtyTable
                items={transfer.items}
                qty={qty}
                onChange={setQty}
                reference={kind === 'receive' && !handover ? shippedOf : undefined}
                factTitle={handover ? 'Передать' : undefined}
                capped={handover}
              />
              {receiving && changes.length ? (
                <Alert
                  type="warning"
                  showIcon
                  style={{ marginTop: 12 }}
                  message="Отличается от заявки"
                  description={changes.map(({ i, diff }) => `${i.nameRaw}: ${i.qty} → ${qty[i.id]} (${diff})`).join('; ')}
                />
              ) : null}
              {receiving ? (
                <CardChanges transfer={transfer} body={{ ...choice, items: linesOf(transfer.items, qty) }} />
              ) : null}
              {phone && handover ? <div style={{ marginTop: 16 }}>{fields}</div> : null}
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

const HINT_LIST_LIMIT = 3;

/** «Сначала привяжите отгрузку с планшета» — у кнопок окна приёмки заявки без отгрузки. */
function TripShipmentHint({
  fromCode,
  shipments,
  onLinkShipment,
}: {
  fromCode: string;
  shipments: TransferLinkCandidate[];
  onLinkShipment?: (shipmentId: string | null) => void;
}) {
  const one = shipments.length === 1;
  const listed = shipments
    .slice(0, HINT_LIST_LIMIT)
    .map(
      (c) =>
        `№${c.displayId} от ${formatDateTimeRu(c.at)}${c.purpose ? ` «${c.purpose}»` : ''}${c.sameVehicle ? ', госномер совпадает' : ''}`,
    )
    .join('; ');
  const more = shipments.length > HINT_LIST_LIMIT ? ` и ещё ${shipments.length - HINT_LIST_LIMIT}` : '';
  return (
    <Alert
      type="warning"
      showIcon
      style={{ marginBottom: 12, textAlign: 'left' }}
      message={
        one
          ? `У ${fromCode} есть отгрузка с планшета, не привязанная к заявке`
          : `У ${fromCode} есть отгрузки с планшета, не привязанные к заявке`
      }
      description={
        <>
          <div>
            {listed}
            {more}. Если это этот рейс — сначала привяжите {one ? 'её' : 'отгрузку'}, иначе система оформит вторую
            отгрузку.
          </div>
          <div style={{ marginTop: 8 }}>
            {onLinkShipment ? (
              <Button size="small" onClick={() => onLinkShipment(one ? shipments[0]!.id : null)}>
                {one ? `Привязать отгрузку №${shipments[0]!.displayId}` : 'Выбрать отгрузку для привязки'}
              </Button>
            ) : (
              <Typography.Text type="secondary">
                Попросите менеджера или КПП {fromCode} привязать {one ? 'её' : 'отгрузку'}.
              </Typography.Text>
            )}
          </div>
        </>
      }
    />
  );
}

export type ReasonKind = 'reject' | 'cancel' | 'revoke';

const REASON: Record<ReasonKind, { title: string; ok: string; required: boolean; note?: string }> = {
  reject: { title: 'Отклонить заявку', ok: 'Отклонить', required: true },
  cancel: { title: 'Отменить заявку', ok: 'Отменить заявку', required: false },
  revoke: {
    title: 'Отменить передачу',
    ok: 'Отменить передачу',
    required: true,
    note: 'Материал вернётся отправителю, заявка станет «Отменена». Если его уже передали дальше, сначала отмените следующую передачу.',
  },
};

/** Причина: отклонения и отмены передачи — обязательна, отмены заявки — нет. */
export function ReasonModal({
  kind,
  transferId,
  onClose,
  onSubmit,
}: {
  kind: ReasonKind;
  transferId: string;
  onClose: () => void;
  onSubmit: (reason: string) => Promise<void>;
}) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const once = useSingleRun();
  const [error, setError] = useState<string | null>(null);
  const commandError = useCommandError(transferId);
  const r = REASON[kind];
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await onSubmit(reason.trim());
    } catch (err) {
      setError(commandError(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open
      title={r.title}
      okText={r.ok}
      okButtonProps={{ danger: true, disabled: r.required && !reason.trim() }}
      cancelText="Назад"
      confirmLoading={busy}
      onCancel={onClose}
      onOk={() => void once(submit)}
      destroyOnClose
    >
      {error ? <Alert type="error" showIcon message={error} style={{ marginBottom: 12 }} /> : null}
      {r.note ? <Typography.Paragraph type="secondary">{r.note}</Typography.Paragraph> : null}
      <Input.TextArea
        autoFocus
        placeholder={r.required ? 'Причина (обязательно)' : 'Причина (необязательно)'}
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        autoSize={{ minRows: 2, maxRows: 5 }}
        maxLength={1000}
      />
    </Modal>
  );
}

export { errorText as transferErrorText };
