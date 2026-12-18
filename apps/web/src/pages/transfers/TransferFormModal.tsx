// «Новое перемещение» и правка заявки. id заявки создаётся при открытии формы —
// повтор сохранения (двойное нажатие, обрыв связи) не заводит вторую заявку.
// Позиции — вручную, из Excel по шаблону или со склада отправителя («Из материалов
// отправителя», «Переместить выбранное» в «Складах»): строка со склада несёт ключ
// позиции и признак, и у отправителя убывает ровно она. Строки с ошибками подсвечены,
// пока они есть, сохранить нельзя. Документы к новой заявке загружаются сразу после
// её создания; у существующей — в карточке.

import { useMemo, useState } from 'react';
import {
  Alert,
  Button,
  Col,
  Input,
  InputNumber,
  Modal,
  Row,
  Select,
  Space,
  Table,
  Tag,
  Tooltip,
  Typography,
  Upload,
  message,
} from 'antd';
import { DeleteOutlined, DownloadOutlined, PaperClipOutlined, PlusOutlined, UploadOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import {
  TRANSFER_ATTACHMENT_EXTENSIONS,
  TRANSFER_ATTACHMENT_MAX_BYTES,
  type DeliveryPurpose,
  type Site,
  type Transfer,
  type WarehouseTransferOptions,
  type TransferItemInput,
} from '@matcheck/contracts';
import { api } from '../../services/api';
import { downloadItemsTemplate, transfersApi } from '../../services/transfers';
import { ResponsiblePersonSelect } from '../../components/ResponsiblePersonSelect';
import { UnitSelect } from '../../shared/ui/UnitSelect';
import { usePermissions } from '../../shared/hooks/usePermissions';
import { DELIVERY_PURPOSE_LABELS } from '../../shared/utils/deliveryPurpose';
import { warehousesApi, warehousesKeys } from '../../services/warehouses';
import { StockPickerModal } from './StockPickerModal';
import { transferErrorText } from './TransferFactModals';

export type DraftItem = {
  key: string;
  id?: string;
  itemKind: 'material' | 'asset';
  nameRaw: string;
  unit: string | null;
  qty: string | null;
  inventoryNumber: string | null;
  serialNumber: string | null;
  comment: string | null;
  materialId?: string | null;
  assetId?: string | null;
  importErrors?: string[];
  /** Ключ позиции склада отправителя, из которой строка выбрана; нет — строка вручную. */
  sourceKey?: string | null;
  purpose?: DeliveryPurpose | null;
  /** Доступно на складе в момент выбора — для предупреждения «больше доступного». */
  available?: string | null;
};

export type TransferFormInitial = {
  fromSiteId?: string;
  toSiteId?: string;
  fromMolId?: string | null;
  toMolId?: string | null;
  comment?: string | null;
  items?: DraftItem[];
};

const blankItem = (): DraftItem => ({
  key: crypto.randomUUID(),
  itemKind: 'material',
  nameRaw: '',
  unit: null,
  qty: null,
  inventoryNumber: null,
  serialNumber: null,
  comment: null,
});

/** Ошибки строки на клиенте — те же правила, что проверит сервер. */
export function draftItemErrors(i: DraftItem): string[] {
  const out: string[] = [];
  if (!i.nameRaw.trim()) out.push('Нет наименования');
  if (!i.unit) out.push('Нет единицы');
  const q = i.qty === null ? NaN : Number(i.qty);
  if (!(q > 0)) out.push('Количество больше нуля');
  if (i.itemKind === 'asset' && i.qty !== null && q !== 1) out.push('ОС — количество 1');
  return out;
}

/** Нетронутая строка: в ней ничего не введено — не ошибка и при сохранении отбрасывается. */
export function isBlankDraft(i: DraftItem): boolean {
  return (
    !i.importErrors?.length &&
    !i.nameRaw.trim() &&
    !i.unit &&
    (i.qty === null || i.qty === '') &&
    !i.inventoryNumber?.trim() &&
    !i.serialNumber?.trim() &&
    !i.comment?.trim()
  );
}

export function itemsFromCard(card: Transfer): DraftItem[] {
  return card.items.map((i) => ({
    key: i.id,
    id: i.id,
    itemKind: i.itemKind,
    nameRaw: i.nameRaw,
    unit: i.unit,
    qty: i.qty,
    inventoryNumber: i.inventoryNumber,
    serialNumber: i.serialNumber,
    comment: i.comment,
    materialId: i.materialId,
    assetId: i.assetId,
    sourceKey: i.sourceKey,
    purpose: i.purpose,
  }));
}

/** Довоз: недостача по строкам (заявлено − принято > 0) новой заявкой того же маршрута. */
export function shortageInitial(card: Transfer): TransferFormInitial {
  const items = card.items
    .map((i) => ({ i, short: Number(i.qty) - Number(i.receivedQty ?? '0') }))
    .filter((x) => x.short > 0)
    .map(({ i, short }) => ({
      ...itemsFromCard({ ...card, items: [i] })[0]!,
      key: crypto.randomUUID(),
      id: undefined,
      qty: String(Math.round(short * 10000) / 10000),
    }));
  return {
    fromSiteId: card.fromSite.id,
    toSiteId: card.toSite.id,
    fromMolId: card.fromMol?.id ?? null,
    toMolId: card.toMol?.id ?? null,
    comment: `Довоз по П-${card.displayId}`,
    items,
  };
}

function toInput(i: DraftItem): TransferItemInput {
  return {
    ...(i.id ? { id: i.id } : {}),
    itemKind: i.itemKind,
    nameRaw: i.nameRaw.trim(),
    unit: i.unit!,
    qty: i.qty!,
    inventoryNumber: i.inventoryNumber?.trim() || null,
    serialNumber: i.serialNumber?.trim() || null,
    comment: i.comment?.trim() || null,
    materialId: i.materialId ?? null,
    assetId: i.assetId ?? null,
    ...(i.sourceKey ? { sourceKey: i.sourceKey, purpose: i.purpose ?? null } : {}),
  };
}

const ACCEPT = TRANSFER_ATTACHMENT_EXTENSIONS.map((e) => `.${e}`).join(',');

export function TransferFormModal({
  editing,
  initial,
  lockFrom = false,
  onClose,
  onSaved,
  member,
}: {
  editing: Transfer | null;
  initial?: TransferFormInitial;
  /** «Откуда» зафиксировано: форма открыта со склада держателя. */
  lockFrom?: boolean;
  /**
   * Режим «Пользователя» (склады): отправитель — он сам (МОЛ или его подрядчик), списки
   * объектов, получателей и единиц — из GET /warehouses/me/transfer-options. Общие
   * справочники (/sites, /responsible-persons, /units) ему закрыты и не запрашиваются.
   */
  member?: WarehouseTransferOptions;
  onClose: () => void;
  onSaved: (card: Transfer) => void;
}) {
  const transferId = useMemo(() => editing?.id ?? crypto.randomUUID(), [editing]);
  const [fromSiteId, setFromSiteId] = useState<string | undefined>(editing?.fromSite.id ?? initial?.fromSiteId);
  const [toSiteId, setToSiteId] = useState<string | undefined>(editing?.toSite.id ?? initial?.toSiteId);
  const memberHolder = member?.holder;
  // Пользователь-подрядчик перемещает материалы подрядчика: заявка подрядчика, без МОЛ.
  const asContractor = memberHolder?.kind === 'contractor';
  const [fromMolId, setFromMolId] = useState<string | null>(
    memberHolder?.kind === 'mol'
      ? memberHolder.id
      : asContractor
        ? null
        : (editing?.fromMol?.id ?? initial?.fromMolId ?? null),
  );
  const [toMolId, setToMolId] = useState<string | null>(editing?.toMol?.id ?? initial?.toMolId ?? null);
  const [comment, setComment] = useState<string>(editing?.comment ?? initial?.comment ?? '');
  const [items, setItems] = useState<DraftItem[]>(
    editing ? itemsFromCard(editing) : initial?.items?.length ? initial.items : [blankItem()],
  );
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const perms = usePermissions();
  const stockAllowed = perms.canView('warehouses');
  // Склад отправителя на сегодня: есть ли что выбирать и что помечать «не со склада».
  const senderStock = useQuery({
    queryKey: warehousesKeys.holder(`mol:${fromMolId}`, { site: fromSiteId, form: true }),
    queryFn: () => warehousesApi.holder(`mol:${fromMolId}`, { siteId: [fromSiteId!], limit: 500 }),
    enabled: stockAllowed && !!fromMolId && !!fromSiteId,
    staleTime: 30_000,
  });
  const stockReady = !!senderStock.data?.started && (senderStock.data?.items.length ?? 0) > 0;

  const sites = useQuery({
    queryKey: ['sites', { activeOnly: true, limit: 200 }],
    queryFn: () => api.get<{ items: Site[]; total: number }>('/sites?activeOnly=true&limit=200'),
    enabled: !member,
  });
  const siteLabel = (s: { id: string; code: string; name: string }) => ({ value: s.id, label: `${s.code} · ${s.name}` });
  const siteOptions = (sites.data?.items ?? []).map(siteLabel);
  // Пользователю — только допустимые объекты: «откуда» — где у него числится, «куда» — из вариантов.
  const fromOptions = member ? member.fromSites.map(siteLabel) : siteOptions;
  const toOptions = member ? member.toSites.map(siteLabel) : siteOptions;

  const patch = (key: string, p: Partial<DraftItem>) =>
    setItems((prev) =>
      prev.map((i) => {
        if (i.key !== key) return i;
        const next = { ...i, ...p, importErrors: undefined };
        if (p.itemKind === 'asset' && (next.qty === null || next.qty === '')) next.qty = '1';
        return next;
      }),
    );

  const rowErrors = items.map((i) =>
    isBlankDraft(i) ? [] : i.importErrors?.length ? i.importErrors : draftItemErrors(i),
  );
  const invalidRows = rowErrors.filter((e) => e.length > 0).length;
  const filled = items.filter((i) => !isBlankDraft(i));
  const headerError = !fromSiteId || !toSiteId
    ? 'Выберите объекты «Откуда» и «Куда»'
    : fromSiteId === toSiteId
      ? 'Объекты «Откуда» и «Куда» совпадают'
      : !asContractor && (!fromMolId || !toMolId)
        ? 'Выберите МОЛ отправителя и получателя'
        : null;

  const importExcel = async (file: File) => {
    setImporting(true);
    setError(null);
    try {
      const res = await transfersApi.importItems(file);
      const imported: DraftItem[] = res.rows.map((r) => ({
        key: crypto.randomUUID(),
        itemKind: r.itemKind,
        nameRaw: r.nameRaw,
        unit: r.unit,
        qty: r.qty,
        inventoryNumber: r.inventoryNumber,
        serialNumber: r.serialNumber,
        comment: r.comment,
        importErrors: r.errors.length ? r.errors.map((e) => `Строка ${r.rowNo}: ${e}`) : undefined,
      }));
      setItems((prev) => [...prev.filter((i) => !isBlankDraft(i)), ...imported]);
      if (res.withErrors) {
        message.warning(`Загружено строк: ${res.rows.length}, с ошибками: ${res.withErrors} — исправьте их или удалите`);
      } else {
        message.success(`Загружено строк: ${res.rows.length}`);
      }
    } catch (err) {
      setError(transferErrorText(err));
    } finally {
      setImporting(false);
    }
    return false;
  };

  const save = async () => {
    if (headerError || invalidRows > 0 || filled.length === 0) return;
    setBusy(true);
    setError(null);
    const body = {
      ownerKind: asContractor ? ('contractor' as const) : ('mol' as const),
      fromSiteId: fromSiteId!,
      toSiteId: toSiteId!,
      fromMolId: asContractor ? null : fromMolId,
      toMolId: asContractor ? null : toMolId,
      ...(asContractor ? { contractorCustomerId: memberHolder!.id } : {}),
      comment: comment.trim() || null,
      items: filled.map(toInput),
    };
    try {
      let card = editing
        ? await transfersApi.update(editing.id, { ...body, baseVersion: editing.version })
        : await transfersApi.create({ id: transferId, ...body });
      for (const f of files) {
        try {
          card = await transfersApi.addAttachment(card.id, f);
        } catch (err) {
          message.error(`Файл «${f.name}» не загружен: ${transferErrorText(err)}. Приложите его в карточке.`);
        }
      }
      message.success(editing ? 'Заявка сохранена' : 'Заявка создана и отправлена на согласование');
      onSaved(card);
    } catch (err) {
      setError(transferErrorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      width={1100}
      title={editing ? `Правка заявки П-${editing.displayId}` : 'Новое перемещение'}
      onCancel={onClose}
      maskClosable={false}
      destroyOnClose
      footer={
        <Space>
          {invalidRows > 0 ? <Typography.Text type="danger">Строк с ошибками: {invalidRows}</Typography.Text> : null}
          <Button onClick={onClose}>Отмена</Button>
          <Tooltip
            title={
              headerError ??
              (invalidRows
                ? 'Исправьте или удалите строки с ошибками'
                : filled.length === 0
                  ? 'Добавьте хотя бы одну позицию'
                  : null)
            }
          >
            <Button
              type="primary"
              loading={busy}
              disabled={!!headerError || invalidRows > 0 || filled.length === 0}
              onClick={() => void save()}
            >
              {editing
                ? editing.approvedAt
                  ? 'Сохранить и отправить на повторное согласование'
                  : 'Сохранить'
                : 'Отправить на согласование'}
            </Button>
          </Tooltip>
        </Space>
      }
    >
      {error ? <Alert type="error" showIcon message={error} style={{ marginBottom: 12 }} /> : null}
      <Row gutter={16}>
        <Col span={12}>
          <Typography.Text strong>Откуда</Typography.Text>
          <Select
            showSearch
            placeholder="Объект-отправитель"
            style={{ width: '100%', margin: '4px 0 8px' }}
            value={fromSiteId}
            onChange={setFromSiteId}
            options={fromOptions}
            optionFilterProp="label"
            loading={!member && sites.isLoading}
            disabled={lockFrom}
          />
          {memberHolder ? (
            <Typography.Text type="secondary">
              {asContractor ? `Подрядчик: ${memberHolder.name}` : `МОЛ-отправитель: ${memberHolder.name} (вы)`}
            </Typography.Text>
          ) : lockFrom ? (
            <Typography.Text type="secondary">МОЛ-отправитель зафиксирован: позиции выбраны с его склада</Typography.Text>
          ) : (
            <ResponsiblePersonSelect value={fromMolId} onChange={setFromMolId} placeholder="МОЛ-отправитель" />
          )}
        </Col>
        <Col span={12}>
          <Typography.Text strong>Куда</Typography.Text>
          <Select
            showSearch
            placeholder="Объект-получатель"
            style={{ width: '100%', margin: '4px 0 8px' }}
            value={toSiteId}
            onChange={setToSiteId}
            options={toOptions}
            optionFilterProp="label"
            loading={!member && sites.isLoading}
          />
          {asContractor ? null : member ? (
            <Select
              showSearch
              allowClear
              placeholder="МОЛ-получатель"
              style={{ width: '100%' }}
              value={toMolId ?? undefined}
              onChange={(v) => setToMolId(v ?? null)}
              optionFilterProp="label"
              options={member.recipients.map((r) => ({ value: r.id, label: r.name }))}
            />
          ) : (
            <ResponsiblePersonSelect value={toMolId} onChange={setToMolId} placeholder="МОЛ-получатель" />
          )}
        </Col>
      </Row>
      <Input.TextArea
        placeholder="Комментарий к заявке"
        value={comment}
        onChange={(e) => setComment(e.target.value)}
        autoSize={{ minRows: 1, maxRows: 3 }}
        maxLength={2000}
        style={{ margin: '12px 0' }}
      />

      <Space style={{ marginBottom: 8 }} wrap>
        <Typography.Text strong>Позиции</Typography.Text>
        <Button size="small" icon={<PlusOutlined />} onClick={() => setItems((p) => [...p, blankItem()])}>
          Строка
        </Button>
        {stockAllowed ? (
          <Tooltip title={!fromMolId || !fromSiteId ? 'Сначала выберите объект и МОЛ-отправителя' : null}>
            <Button size="small" icon={<PlusOutlined />} disabled={!fromMolId || !fromSiteId} onClick={() => setPickerOpen(true)}>
              Из материалов отправителя
            </Button>
          </Tooltip>
        ) : null}
        <Upload accept=".xlsx" showUploadList={false} beforeUpload={(f) => importExcel(f)} disabled={importing}>
          <Button size="small" icon={<UploadOutlined />} loading={importing}>
            Загрузить из Excel
          </Button>
        </Upload>
        <Button size="small" type="link" icon={<DownloadOutlined />} onClick={() => void downloadItemsTemplate()}>
          Скачать шаблон
        </Button>
      </Space>
      <Table<DraftItem>
        rowKey="key"
        size="small"
        pagination={false}
        dataSource={items}
        scroll={{ y: 360 }}
        rowClassName={(_, idx) => (rowErrors[idx]?.length ? 'matcheck-transfer-row-error' : '')}
        columns={[
          { title: '#', key: 'n', width: 40, render: (_, __, idx) => idx + 1 },
          {
            title: 'Наименование',
            key: 'name',
            render: (_, i, idx) => (
              <div>
                {i.sourceKey ? (
                  <div>
                    <Typography.Text>{i.nameRaw}</Typography.Text>{' '}
                    <Tag color="blue" style={{ marginInlineEnd: 0 }}>
                      со склада
                    </Tag>
                    {i.purpose ? <Tag style={{ marginLeft: 4 }}>{DELIVERY_PURPOSE_LABELS[i.purpose]}</Tag> : null}
                  </div>
                ) : (
                  <Input value={i.nameRaw} onChange={(e) => patch(i.key, { nameRaw: e.target.value })} maxLength={500} />
                )}
                {rowErrors[idx]?.length ? (
                  <Typography.Text type="danger" style={{ fontSize: 12 }}>
                    {rowErrors[idx]!.join('; ')}
                  </Typography.Text>
                ) : i.sourceKey && i.available != null && Number(i.qty) > Number(i.available) ? (
                  <Typography.Text type="warning" style={{ fontSize: 12 }}>
                    Больше доступного на складе ({i.available}) — сохранить можно, но остаток уйдёт в минус
                  </Typography.Text>
                ) : !i.sourceKey && stockReady && !isBlankDraft(i) ? (
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    Нет в материалах отправителя — остаток по этой строке не уменьшится
                  </Typography.Text>
                ) : null}
              </div>
            ),
          },
          {
            title: 'Ед.',
            key: 'unit',
            width: 110,
            render: (_, i) =>
              i.sourceKey ? (
                <Typography.Text>{i.unit}</Typography.Text>
              ) : (
                <UnitSelect
                  value={i.unit}
                  onChange={(v) => patch(i.key, { unit: v })}
                  style={{ width: '100%' }}
                  units={member?.units}
                />
              ),
          },
          {
            title: 'Кол-во',
            key: 'qty',
            width: 110,
            render: (_, i) => (
              <InputNumber
                min={0}
                decimalSeparator=","
                style={{ width: '100%' }}
                disabled={i.itemKind === 'asset'}
                value={i.qty === null ? null : Number(i.qty)}
                onChange={(v) => patch(i.key, { qty: v === null || v === undefined ? null : String(v) })}
              />
            ),
          },
          {
            title: 'Тип',
            key: 'kind',
            width: 140,
            render: (_, i) => (
              <Select
                style={{ width: '100%' }}
                value={i.itemKind}
                onChange={(v) => patch(i.key, { itemKind: v, ...(v === 'asset' ? { qty: '1' } : {}) })}
                options={[
                  { value: 'material', label: 'Материал' },
                  { value: 'asset', label: 'ОС' },
                ]}
              />
            ),
          },
          {
            title: 'Инв. № / Сер. №',
            key: 'numbers',
            width: 200,
            render: (_, i) =>
              i.itemKind === 'asset' ? (
                <Space.Compact style={{ width: '100%' }}>
                  <Input placeholder="Инв." value={i.inventoryNumber ?? ''} onChange={(e) => patch(i.key, { inventoryNumber: e.target.value })} />
                  <Input placeholder="Сер." value={i.serialNumber ?? ''} onChange={(e) => patch(i.key, { serialNumber: e.target.value })} />
                </Space.Compact>
              ) : (
                <Typography.Text type="secondary">—</Typography.Text>
              ),
          },
          {
            title: 'Комментарий',
            key: 'comment',
            width: 160,
            render: (_, i) => <Input value={i.comment ?? ''} onChange={(e) => patch(i.key, { comment: e.target.value })} maxLength={1000} />,
          },
          {
            key: 'del',
            width: 40,
            render: (_, i) => (
              <Button
                size="small"
                type="text"
                danger
                icon={<DeleteOutlined />}
                aria-label="Удалить строку"
                onClick={() => setItems((p) => p.filter((x) => x.key !== i.key))}
              />
            ),
          },
        ]}
      />
      <style>{`.matcheck-transfer-row-error > td { background: #fff1f0 !important; }`}</style>

      {!editing ? (
        <div style={{ marginTop: 12 }}>
          <Space wrap>
            <Typography.Text strong>Документы</Typography.Text>
            <Upload
              accept={ACCEPT}
              multiple
              showUploadList={false}
              beforeUpload={(f) => {
                if (f.size > TRANSFER_ATTACHMENT_MAX_BYTES) message.error(`«${f.name}» больше 20 МБ`);
                else setFiles((p) => [...p, f]);
                return false;
              }}
            >
              <Button size="small" icon={<PaperClipOutlined />}>
                Приложить файл
              </Button>
            </Upload>
            <Typography.Text type="secondary">необязательно: накладная, ОС-2, ведомость (PDF, фото, Excel)</Typography.Text>
          </Space>
          {files.map((f, idx) => (
            <div key={`${f.name}-${idx}`}>
              <PaperClipOutlined /> {f.name}{' '}
              <Button size="small" type="link" danger onClick={() => setFiles((p) => p.filter((_, j) => j !== idx))}>
                убрать
              </Button>
            </div>
          ))}
        </div>
      ) : null}
      {pickerOpen && fromMolId && fromSiteId ? (
        <StockPickerModal
          holder={`mol:${fromMolId}`}
          siteId={fromSiteId}
          taken={new Set(items.map((i) => i.sourceKey).filter((k): k is string => !!k))}
          onClose={() => setPickerOpen(false)}
          onPick={(picked) => {
            setItems((prev) => [...prev.filter((i) => !isBlankDraft(i)), ...picked]);
            setPickerOpen(false);
          }}
        />
      ) : null}
    </Modal>
  );
}
