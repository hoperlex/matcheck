// Материалы одного держателя (МОЛ или подрядчика): карточки объектов, позиции по
// объектам на дату или за период, история движений, путь материала. Менеджер и админ
// отмечают позиции одного объекта и оформляют перемещение со склада; админ загружает
// остатки и отменяет загрузки.

import { useMemo, useState, type ReactNode } from 'react';
import {
  Alert,
  Button,
  Card,
  Drawer,
  Popconfirm,
  Select,
  Space,
  Spin,
  Table,
  Tabs,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd';
import { ArrowLeftOutlined, HistoryOutlined, SwapOutlined, UploadOutlined } from '@ant-design/icons';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import type { Transfer, WarehouseEntry, WarehousePosition } from '@matcheck/contracts';
import {
  ME_HOLDER,
  mskToday,
  qtyRu,
  ruDay,
  warehousesApi,
  warehousesKeys,
} from '../../services/warehouses';
import { transfersKeys } from '../../services/transfers';
import { useAuthStore } from '../../stores/auth';
import { usePermissions } from '../../shared/hooks/usePermissions';
import { StickyPageHeader } from '../../shared/ui/StickyPageHeader';
import { DebouncedSearch } from '../../shared/ui/DebouncedSearch';
import { patchSearchParams, type SearchParamsPatch } from '../../shared/utils/searchParams';
import { operationCardUrl } from '../../shared/listMemory';
import { DELIVERY_PURPOSE_OPTIONS } from '../../shared/utils/deliveryPurpose';
import { TransferFormModal } from '../transfers/TransferFormModal';
import type { TransferFormInitial } from '../transfers/transferForm';
import { draftFromPosition } from '../transfers/StockPickerModal';
import { MaterialTrailDrawer } from './MaterialTrailDrawer';
import { HolderUploadModal } from './HolderUploadModal';
import { MyTransfersTab } from './MyTransfersTab';
import { TransferCardModal } from '../transfers/TransferCardModal';
import {
  EntryDescription,
  HeaderHint,
  HolderTags,
  MaterialTypes,
  MaterialTypeSelect,
  PeriodControl,
  PositionMarks,
  StoredNote,
  TYPE_COLUMN_HINT,
  TYPE_COLUMN_WIDTH,
  entryQty,
  formatDateTime,
  periodPatch,
  purposeLabel,
  readPeriod,
  readTypeFilter,
  typeFilterPatch,
} from './shared';
import { ApiError } from '../../services/api';

const PAGE = 200;

type GroupRow = { kind: 'group'; rowKey: string; siteId: string; code: string; name: string; count: number; children: ItemRow[] };
type ItemRow = { kind: 'item'; rowKey: string; p: WarehousePosition };
type Row = GroupRow | ItemRow;

/**
 * Материалы держателя. `me` — «Мои материалы» (склады Э5): держатель берёт сервер из
 * привязки учётки, загрузок и ссылок на операции нет, заявки открываются здесь же
 * (у «Пользователя» нет «Операций»).
 */
export default function HolderMaterialsPage({ me = false }: { me?: boolean } = {}) {
  const { holder: holderParam = '' } = useParams();
  const holder = me ? ME_HOLDER : holderParam;
  const navigate = useNavigate();
  const qc = useQueryClient();
  const role = useAuthStore((s) => s.user?.role);
  const isAdmin = role === 'admin' && !me;
  const isMember = role === 'member';
  const perms = usePermissions();
  const [params, setParams] = useSearchParams();
  const update = (patch: SearchParamsPatch) => setParams(patchSearchParams(params, patch), { replace: true });
  const period = readPeriod(params);
  const tabParam = params.get('tab');
  const tab: 'materials' | 'history' | 'transfers' =
    tabParam === 'history' ? 'history' : tabParam === 'transfers' && me ? 'transfers' : 'materials';
  const siteId = params.get('site');
  const q = params.get('q') ?? '';
  const purpose = params.get('purpose') ?? undefined;
  const type = readTypeFilter(params);
  const page = Math.max(1, Number(params.get('page') ?? '1') || 1);
  const [selected, setSelected] = useState<string[]>([]);
  const [trail, setTrail] = useState<{ holder: string; key: string; name: string } | null>(null);
  const [form, setForm] = useState<TransferFormInitial | null>(null);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadsOpen, setUploadsOpen] = useState(false);
  // «Мои материалы»: карточка заявки и правка — здесь же, без перехода в «Операции».
  const [cardId, setCardId] = useState<string | null>(null);
  const [editing, setEditing] = useState<Transfer | null>(null);
  // Группы объектов раскрыты, пока их не свернули: defaultExpandAllRows срабатывает только
  // на первой отрисовке, а данные приходят позже.
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  const filter = {
    ...(period.mode === 'date' ? { date: period.date } : { from: period.from, to: period.to }),
    siteId: siteId ? [siteId] : undefined,
    q: q || undefined,
    purpose,
    type,
    limit: PAGE,
    offset: (page - 1) * PAGE,
  };
  const fetchHolder = (f: Parameters<typeof warehousesApi.me>[0]) =>
    me ? warehousesApi.me(f) : warehousesApi.holder(holder, f);
  const data = useQuery({
    queryKey: warehousesKeys.holder(holder, filter),
    queryFn: () => fetchHolder(filter),
    placeholderData: keepPreviousData,
    enabled: tab === 'materials',
  });
  // Шапке нужны держатель и карточки объектов и во вкладке «История».
  const head = useQuery({
    queryKey: warehousesKeys.holder(holder, { head: true, date: period.mode === 'date' ? period.date : period.to }),
    queryFn: () => fetchHolder({ date: period.mode === 'date' ? period.date : period.to, limit: 1 }),
    enabled: tab !== 'materials',
  });
  const info = tab === 'materials' ? data.data : head.data;
  // Привязки нет (сервер ответил not_bound): ни имени держателя, ни «учёт не начат».
  const notBound = me && [data.error, head.error].some((e) => e instanceof ApiError && e.code === 'not_bound');

  const today = mskToday();
  const isCurrent = period.mode === 'date' && period.date === today;
  // Варианты формы «Пользователя»: общие справочники ему закрыты.
  const memberOptions = useQuery({
    queryKey: warehousesKeys.transferOptions,
    queryFn: () => warehousesApi.transferOptions(),
    enabled: me && isMember,
    staleTime: 60_000,
  });
  // Контрагент без пары в справочнике подрядчиков стороной перемещения быть не может.
  const canMove =
    isCurrent &&
    !!info?.started &&
    (info.holder.kind === 'mol' || info.holder.kind === 'contractor') &&
    (me && isMember ? !!memberOptions.data : perms.can('operations.transfers', 'create'));

  const rows: Row[] = useMemo(() => {
    const items = data.data?.items ?? [];
    if (siteId) return items.map((p) => ({ kind: 'item', rowKey: rowKeyOf(p), p }) as ItemRow);
    const groups = new Map<string, GroupRow>();
    for (const p of items) {
      if (!groups.has(p.site.id)) {
        groups.set(p.site.id, { kind: 'group', rowKey: `g:${p.site.id}`, siteId: p.site.id, code: p.site.code, name: p.site.name, count: 0, children: [] });
      }
      const g = groups.get(p.site.id)!;
      g.children.push({ kind: 'item', rowKey: rowKeyOf(p), p });
      g.count += 1;
    }
    return [...groups.values()];
  }, [data.data, siteId]);
  const byKey = useMemo(() => new Map((data.data?.items ?? []).map((p) => [rowKeyOf(p), p] as const)), [data.data]);
  const selectedPositions = selected.map((k) => byKey.get(k)).filter((p): p is WarehousePosition => !!p);
  const selectedSites = new Set(selectedPositions.map((p) => p.site.id));
  const moveBlocked =
    selectedPositions.length === 0
      ? 'Отметьте позиции'
      : selectedSites.size > 1
        ? 'Одна заявка — один объект «откуда»: отметьте позиции одного объекта'
        : null;

  const openTransfer = (id: string) =>
    me ? setCardId(id) : navigate(`/operations?type=transfer&transfer=${id}`);
  const openDelivery = (id: string) => navigate(operationCardUrl('delivery', id, 'warehouses'));

  const startMove = () => {
    if (moveBlocked || !info) return;
    setForm({
      fromSiteId: selectedPositions[0]!.site.id,
      from: info.holder.holder,
      items: selectedPositions.map((p) => draftFromPosition(p)),
    });
  };

  const isPeriod = period.mode === 'period';
  const showPurpose = (data.data?.items ?? []).some((p) => p.purpose);
  const num = (v: string | null) => qtyRu(v);
  const itemCell = (render: (p: WarehousePosition) => ReactNode) => (_: unknown, r: Row) =>
    r.kind === 'item' ? render(r.p) : null;

  const columns = [
    {
      title: 'Позиция',
      key: 'name',
      render: (_: unknown, r: Row) =>
        r.kind === 'group' ? (
          <Typography.Text strong>
            {r.code} · {r.name} <Typography.Text type="secondary">({r.count})</Typography.Text>
          </Typography.Text>
        ) : (
          // Рядом с отступом дерева (15 + 17 + 8 px у antd): без ограничения длинное
          // название уходило целиком на следующую строку, оставляя первую пустой.
          <div style={{ display: 'inline-block', verticalAlign: 'top', maxWidth: 'calc(100% - 44px)' }}>
            <a onClick={() => setTrail({ holder, key: r.p.key, name: r.p.name })}>{r.p.name}</a>
            {r.p.inventoryNumber ? <Typography.Text type="secondary"> · инв. {r.p.inventoryNumber}</Typography.Text> : null}
            {siteId ? <Typography.Text type="secondary"> · {r.p.site.code}</Typography.Text> : null}
            <PositionMarks p={r.p} onOpenTransfer={openTransfer} />
          </div>
        ),
    },
    {
      title: <HeaderHint title="Тип" hint={TYPE_COLUMN_HINT} />,
      key: 'type',
      width: TYPE_COLUMN_WIDTH,
      render: itemCell((p) => <MaterialTypes types={p.types} />),
    },
    { title: 'Ед.', key: 'unit', width: 80, render: itemCell((p) => p.unit) },
    ...(showPurpose
      ? [{ title: 'Признак', key: 'purpose', width: 170, render: itemCell((p) => (p.purpose ? <Tag>{purposeLabel(p.purpose)}</Tag> : '—')) }]
      : []),
    ...(isPeriod
      ? [
          { title: 'На начало', key: 'opening', width: 95, align: 'right' as const, render: itemCell((p) => num(p.opening)) },
          { title: 'Поступило', key: 'received', width: 95, align: 'right' as const, render: itemCell((p) => num(p.received)) },
          { title: 'Получено', key: 'in', width: 95, align: 'right' as const, render: itemCell((p) => num(p.transferIn)) },
          { title: 'Передано', key: 'out', width: 95, align: 'right' as const, render: itemCell((p) => num(p.transferOut)) },
          {
            title: 'Корр. загрузкой',
            key: 'corr',
            width: 110,
            align: 'right' as const,
            render: itemCell((p) => (Number(p.correction) ? num(p.correction) : '—')),
          },
        ]
      : []),
    {
      title: (
        <HeaderHint
          title={isPeriod ? 'На конец' : 'Числится'}
          hint="Сколько числится на конец дня, в том числе груз в пути: до подтверждения приёмки он остаётся за отправителем."
        />
      ),
      key: 'qty',
      width: 130,
      align: 'right' as const,
      render: itemCell((p) => (
        <Typography.Text strong type={Number(p.qty) < 0 ? 'danger' : undefined}>
          {num(p.qty)}
          {Number(p.qty) < 0 ? (
            <Tooltip title="Передано больше, чем числится: позиция в заявке не совпала с остатком или остаток не загружен">
              {' '}
              ⚠
            </Tooltip>
          ) : null}
          <StoredNote p={p} />
        </Typography.Text>
      )),
    },
    ...(isCurrent
      ? [
          {
            title: <HeaderHint title="В заявках" hint="Уже в заявках на перемещение, ещё не отгружено." />,
            key: 'reserved',
            width: 120,
            align: 'right' as const,
            render: itemCell((p) => (Number(p.reserved) ? num(p.reserved) : '—')),
          },
          {
            title: (
              <HeaderHint title="Доступно" hint="Можно переместить сейчас: числится − в пути − в заявках − на хранении на Центральном складе." />
            ),
            key: 'available',
            width: 120,
            align: 'right' as const,
            render: itemCell((p) => num(p.free.available)),
          },
        ]
      : []),
  ];

  const history = useQuery({
    queryKey: warehousesKeys.history(holder, { to: period.mode === 'date' ? period.date : period.to, from: period.mode === 'period' ? period.from : undefined, siteId, q, page }),
    queryFn: () =>
      (me ? warehousesApi.meHistory : (q: Parameters<typeof warehousesApi.meHistory>[0]) => warehousesApi.history(holder, q))({
        to: period.mode === 'date' ? period.date : period.to,
        from: period.mode === 'period' ? period.from : undefined,
        siteId: siteId ? [siteId] : undefined,
        q: q || undefined,
        limit: PAGE,
        offset: (page - 1) * PAGE,
      }),
    enabled: tab === 'history',
    placeholderData: keepPreviousData,
  });

  return (
    <StickyPageHeader
      header={
        <Space wrap style={{ justifyContent: 'space-between', width: '100%' }}>
          <Space wrap>
            {me ? null : (
              <Link to="/warehouses">
                <ArrowLeftOutlined /> Склады
              </Link>
            )}
            <Typography.Title level={3} style={{ margin: 0 }}>
              {info?.holder.name ?? (notBound ? 'Мои материалы' : '…')}
            </Typography.Title>
            {info ? <HolderTags holder={info.holder} /> : null}
          </Space>
          <Space wrap>
            {!me && info?.holder.kind !== 'contractor_op' ? (
              <Button icon={<HistoryOutlined />} onClick={() => setUploadsOpen(true)}>
                История загрузок
              </Button>
            ) : null}
            {isAdmin && info?.started && info.holder.kind !== 'contractor_op' ? (
              <Button icon={<UploadOutlined />} onClick={() => setUploadOpen(true)}>
                Загрузить остатки
              </Button>
            ) : null}
          </Space>
        </Space>
      }
    >
      {notBound ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message="Учётка не привязана к МОЛ или подрядчику — обратитесь к администратору."
        />
      ) : null}
      {info && !info.started ? (
        <Alert type="info" showIcon style={{ marginBottom: 12 }} message="Учёт ещё не начат — дату начала задаёт администратор в «Складах»." />
      ) : null}
      {info?.started ? (
        <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 8 }}>
          {'anchor' in info && info.anchor
            ? `Остатки загружены на начало ${ruDay(info.anchor.asOfDate)}; дальше — приёмки и перемещения.`
            : `Загрузок нет: остаток считается с начала учёта (${ruDay(info.startDate)}).`}
        </Typography.Text>
      ) : null}
      <Space wrap style={{ marginBottom: 12 }}>
        <Card
          size="small"
          hoverable
          onClick={() => update({ site: null, page: null })}
          style={{ minWidth: 140, borderColor: !siteId ? '#1677ff' : undefined }}
        >
          <Typography.Text strong>Все объекты</Typography.Text>
          <div>{(info?.sites ?? []).reduce((s, x) => s + x.positions, 0)} поз.</div>
        </Card>
        {(info?.sites ?? []).map((s) => (
          <Card
            key={s.id}
            size="small"
            hoverable
            onClick={() => update({ site: siteId === s.id ? null : s.id, page: null })}
            style={{ minWidth: 160, borderColor: siteId === s.id ? '#1677ff' : undefined }}
          >
            <Typography.Text strong>{s.code}</Typography.Text>{' '}
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {s.name}
            </Typography.Text>
            <div>{s.positions} поз.</div>
          </Card>
        ))}
      </Space>
      {(info?.unmatched ?? []).length ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message={
            <span>
              Строки приёмки не сопоставлены с заявкой — по ним остаток не перенесён:{' '}
              {info!.unmatched.map((u) => (
                <a key={u.transferId} style={{ marginRight: 8 }} onClick={() => openTransfer(u.transferId)}>
                  П-{u.displayId}
                </a>
              ))}
            </span>
          }
        />
      ) : null}
      <Tabs
        activeKey={tab}
        onChange={(k) => update({ tab: k === 'materials' ? null : k, page: null })}
        items={[
          { key: 'materials', label: 'Материалы' },
          ...(me ? [{ key: 'transfers', label: 'Перемещения' }] : []),
          { key: 'history', label: 'История' },
        ]}
      />
      {tab === 'transfers' ? <MyTransfersTab onOpen={setCardId} /> : null}
      <Space wrap style={{ marginBottom: 12, display: tab === 'transfers' ? 'none' : undefined }}>
        <PeriodControl value={period} minDate={info?.startDate} onChange={(v) => update({ ...periodPatch(v), page: null })} />
        <DebouncedSearch placeholder="Позиция" value={q} onChange={(v) => update({ q: v || null, page: null })} style={{ width: 240 }} />
        {tab === 'materials' ? (
          <>
            <Select
              allowClear
              style={{ width: 220 }}
              placeholder="Признак: все"
              value={purpose}
              onChange={(v?: string) => update({ purpose: v ?? null, page: null })}
              options={DELIVERY_PURPOSE_OPTIONS.map((o) => ({ value: o.key, label: o.label }))}
            />
            <MaterialTypeSelect value={type} counts={data.data?.typeCounts} onChange={(v) => update(typeFilterPatch(v))} />
          </>
        ) : null}
        {tab === 'materials' && canMove ? (
          <Tooltip title={moveBlocked}>
            <Button type="primary" icon={<SwapOutlined />} disabled={!!moveBlocked} onClick={startMove}>
              Переместить выбранное{selectedPositions.length ? ` (${selectedPositions.length})` : ''}
            </Button>
          </Tooltip>
        ) : null}
      </Space>

      {tab === 'transfers' ? null : tab === 'materials' ? (
        <Table<Row>
          size="small"
          rowKey="rowKey"
          loading={data.isLoading}
          dataSource={rows}
          columns={columns}
          // На узком экране таблица прокручивается, а не сжимает название в столбик.
          scroll={{ x: isPeriod ? 1400 : 1115 }}
          expandable={{
            expandedRowKeys: rows.filter((r) => r.kind === 'group' && !collapsed.has(r.rowKey)).map((r) => r.rowKey),
            onExpand: (open, r) =>
              setCollapsed((prev) => {
                const next = new Set(prev);
                if (open) next.delete(r.rowKey);
                else next.add(r.rowKey);
                return next;
              }),
          }}
          rowSelection={
            canMove
              ? {
                  selectedRowKeys: selected,
                  checkStrictly: true,
                  // «Выбрать всё» смешало бы объекты, а одна заявка — один объект «откуда».
                  hideSelectAll: true,
                  onChange: (keys) => setSelected((keys as string[]).filter((k) => !k.startsWith('g:'))),
                  getCheckboxProps: (r) => ({
                    disabled: r.kind === 'group' || Number(r.p.free.available ?? r.p.free.qty) <= 0,
                    style: r.kind === 'group' ? { display: 'none' } : undefined,
                  }),
                }
              : undefined
          }
          locale={{ emptyText: notBound ? 'Нет привязки к МОЛ или подрядчику' : info?.started ? 'Ничего не числится' : 'Учёт ещё не начат' }}
          pagination={{
            current: page,
            pageSize: PAGE,
            total: data.data?.total ?? 0,
            showSizeChanger: false,
            showTotal: (t) => `Позиций: ${t}`,
            hideOnSinglePage: true,
          }}
          onChange={(p) => update({ page: p.current && p.current > 1 ? String(p.current) : null })}
        />
      ) : (
        <Table<WarehouseEntry>
          size="small"
          loading={history.isLoading}
          rowKey={(e) => `${e.at}|${e.kind}|${e.site.id}|${e.key}|${e.transferId ?? ''}|${e.deliveryId ?? ''}|${e.uploadId ?? ''}`}
          dataSource={history.data?.items ?? []}
          locale={{ emptyText: 'Движений нет' }}
          pagination={{
            current: page,
            pageSize: PAGE,
            total: history.data?.total ?? 0,
            showSizeChanger: false,
            hideOnSinglePage: true,
          }}
          onChange={(p) => update({ page: p.current && p.current > 1 ? String(p.current) : null })}
          columns={[
            { title: 'Когда', key: 'at', width: 120, render: (_, e) => formatDateTime(e.at) },
            { title: 'Объект', key: 'site', width: 90, render: (_, e) => e.site.code },
            {
              title: 'Позиция',
              key: 'name',
              render: (_, e) => (
                <a onClick={() => setTrail({ holder, key: e.key, name: e.name })}>
                  {e.name}
                  {e.purpose ? ` · ${purposeLabel(e.purpose)}` : ''}
                </a>
              ),
            },
            {
              title: 'Что',
              key: 'what',
              width: 320,
              render: (_, e) => <EntryDescription e={e} onOpenTransfer={openTransfer} onOpenDelivery={openDelivery} />,
            },
            {
              title: 'Кол-во',
              key: 'qty',
              width: 110,
              align: 'right',
              render: (_, e) => (
                <Typography.Text type={e.kind === 'shipped' ? 'warning' : e.kind !== 'storage' && Number(e.qty) < 0 ? 'danger' : undefined}>
                  {entryQty(e)} {e.unit}
                </Typography.Text>
              ),
            },
          ]}
        />
      )}
      <Typography.Text type="secondary" style={{ display: 'block', marginTop: 8, fontSize: 12 }}>
        Вывоз с объекта и расход на работы остаток не уменьшают: МОЛ в них не указывается. Пока груз в пути, он числится
        здесь; у получателя появляется после подтверждения приёмки.
      </Typography.Text>

      <MaterialTrailDrawer target={trail} onClose={() => setTrail(null)} />
      {cardId ? (
        <TransferCardModal
          transferId={cardId}
          onClose={() => setCardId(null)}
          onEdit={(card) => {
            setCardId(null);
            setEditing(card);
          }}
          onRepeat={(next) => {
            setCardId(null);
            setForm(next);
          }}
        />
      ) : null}
      {editing ? (
        <TransferFormModal
          editing={editing}
          member={me && isMember ? memberOptions.data : undefined}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void qc.invalidateQueries({ queryKey: warehousesKeys.all });
            void qc.invalidateQueries({ queryKey: transfersKeys.all });
          }}
        />
      ) : null}
      {form ? (
        <TransferFormModal
          editing={null}
          initial={form}
          // Отмеченные позиции — этого держателя; копия закрытой заявки объект не фиксирует.
          lockFrom={!form.to}
          member={me && isMember ? memberOptions.data : undefined}
          onClose={() => setForm(null)}
          onSaved={(card: Transfer) => {
            setForm(null);
            setSelected([]);
            void qc.invalidateQueries({ queryKey: warehousesKeys.all });
            void qc.invalidateQueries({ queryKey: transfersKeys.all });
            message.success(
              <span>
                Заявка П-{card.displayId} отправлена на согласование · <a onClick={() => openTransfer(card.id)}>открыть</a>
              </span>,
            );
          }}
        />
      ) : null}
      {uploadOpen && info ? (
        <HolderUploadModal
          holder={info.holder}
          startDate={info.startDate!}
          onClose={() => setUploadOpen(false)}
          onSaved={() => {
            setUploadOpen(false);
            void qc.invalidateQueries({ queryKey: warehousesKeys.all });
          }}
        />
      ) : null}
      {uploadsOpen && info ? (
        <UploadsDrawer holder={info.holder.holder} canCancel={isAdmin} onClose={() => setUploadsOpen(false)} />
      ) : null}
    </StickyPageHeader>
  );
}

function rowKeyOf(p: WarehousePosition): string {
  return `${p.site.id}|${p.key}`;
}

function UploadsDrawer({ holder, canCancel, onClose }: { holder: string; canCancel: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: warehousesKeys.uploads(holder), queryFn: () => warehousesApi.uploads(holder) });
  const cancel = async (id: string) => {
    await warehousesApi.cancelUpload(id);
    message.success('Загрузка отменена: снова действует предыдущая');
    await qc.invalidateQueries({ queryKey: warehousesKeys.all });
  };
  return (
    <Drawer open onClose={onClose} width={720} title="История загрузок">
      {list.isLoading ? (
        <Spin />
      ) : (
        <Table
          size="small"
          rowKey="id"
          pagination={false}
          dataSource={list.data?.items ?? []}
          locale={{ emptyText: 'Загрузок не было' }}
          columns={[
            { title: 'Остатки на', key: 'asOf', width: 110, render: (_, u) => ruDay(u.asOfDate) },
            {
              title: 'Что',
              key: 'what',
              render: (_, u) => (
                <div>
                  <div>
                    {u.rowsCount ? `${u.rowsCount} строк` : 'пустая (обнуление)'}
                    {u.fileName ? ` · ${u.fileName}` : ''}
                  </div>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {u.sites.map((s) => `${s.code}: ${s.rows}`).join(', ')}
                  </Typography.Text>
                </div>
              ),
            },
            {
              title: 'Кто, когда',
              key: 'who',
              width: 170,
              render: (_, u) => (
                <div style={{ fontSize: 12 }}>
                  {u.uploadedBy?.name ?? '—'}
                  <div>{formatDateTime(u.createdAt)}</div>
                </div>
              ),
            },
            {
              title: 'Статус',
              key: 'state',
              width: 150,
              render: (_, u) =>
                u.cancelledAt ? (
                  <Tag>отменена</Tag>
                ) : u.active ? (
                  <Tag color="green">действует</Tag>
                ) : (
                  <Tag color="default">заменена</Tag>
                ),
            },
            ...(canCancel
              ? [
                  {
                    key: 'cancel',
                    width: 90,
                    render: (_: unknown, u: { id: string; cancelledAt: string | null }) =>
                      u.cancelledAt ? null : (
                        <Popconfirm
                          title="Отменить загрузку?"
                          description="Снова будет действовать предыдущая загрузка (или ноль)."
                          okText="Отменить загрузку"
                          cancelText="Нет"
                          onConfirm={() => cancel(u.id)}
                        >
                          <Button size="small" danger>
                            Отменить
                          </Button>
                        </Popconfirm>
                      ),
                  },
                ]
              : []),
          ]}
        />
      )}
    </Drawer>
  );
}
