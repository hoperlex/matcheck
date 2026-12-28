// Материалы одного держателя (МОЛ или подрядчика): выбор объекта, позиции по
// объектам на дату или за период, история движений, путь материала. Менеджер и админ
// отмечают позиции одного объекта и оформляют перемещение со склада; админ загружает
// остатки и отменяет загрузки.

import { useEffect, useMemo, useState } from 'react';
import { Alert, Button, Drawer, Popconfirm, Select, Space, Spin, Table, Tabs, Tag, Tooltip, Typography, message } from 'antd';
import {
  ArrowLeftOutlined,
  CaretDownOutlined,
  CaretRightOutlined,
  HistoryOutlined,
  SwapOutlined,
  UploadOutlined,
} from '@ant-design/icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  WAREHOUSE_HISTORY_SORTS,
  WarehouseEntryKindSchema,
  type DeliveryPurpose,
  type Transfer,
  type WarehouseEntry,
  type WarehousePosition,
} from '@matcheck/contracts';
import { ME_HOLDER, mskToday, ruDay, warehousesApi, warehousesKeys } from '../../services/warehouses';
import { transfersKeys } from '../../services/transfers';
import { useAuthStore } from '../../stores/auth';
import { useBreakpoint } from '../../shared/hooks/useBreakpoint';
import { usePermissions } from '../../shared/hooks/usePermissions';
import { StickyPageHeader } from '../../shared/ui/StickyPageHeader';
import { useAwaitingMyApproval } from '../../shared/hooks/useAwaitingMyApproval';
import { ClampText, ResponsiveTable } from '../../shared/ui/ResponsiveTable';
import { PhoneScale } from '../../shared/ui/PhoneScale';
import { ResetFiltersButton } from '../../shared/ui/ResetFiltersButton';
import { ActiveFilterChips, type ActiveFilterChip } from '../../shared/ui/ActiveFilterChips';
import { externalColumnFilter } from '../../shared/ui/ColumnFilterWindow';
import type { ToolColumn } from '../../shared/ui/columnTools';
import { DebouncedSearch } from '../../shared/ui/DebouncedSearch';
import { operationCardUrl, pageUrl, warehouseTabUrl } from '../../shared/listMemory';
import { DELIVERY_PURPOSE_OPTIONS } from '../../shared/utils/deliveryPurpose';
import { parseCsvIds, toCsvIds } from '../../shared/utils/csvIds';
import { TransferFormModal } from '../transfers/TransferFormModal';
import type { TransferFormInitial } from '../transfers/transferForm';
import { transferNo } from '../transfers/transferLabels';
import { draftFromPosition } from '../transfers/StockPickerModal';
import { MaterialTrailDrawer } from './MaterialTrailDrawer';
import { HolderUploadModal } from './HolderUploadModal';
import { PhoneHistory, PhoneMaterials, PhoneMoveBar, PhoneToolbar, canTake, type MaterialRow as Row } from './MyMaterialsPhone';
import { MyTransfersBucket, MyTransfersTab, type TransfersBucket } from './MyTransfersTab';
import { TransferCardModal } from '../transfers/TransferCardModal';
import { HowCounted, WarehouseTabs, WarehousesHeader, readTab, type WarehouseTab } from './WarehousesHeader';
import { antdOrder, patchAddress, readOrder, readPositions, sortOf, type AddressPatch } from './listAddress';
import { POSITION_FILTERS_OFF, PositionName, positionChips, positionColumns, positionsFiltered, tableWidth } from './positionsTable';
import {
  ENTRY_LABEL,
  EntryDescription,
  HolderTags,
  LoadError,
  MaterialTypeSelect,
  NOTHING_FOUND,
  PeriodControl,
  busy,
  countRu,
  entryQty,
  formatDateTime,
  keepWhen,
  periodPatch,
  plural,
  purposeLabel,
  typeFilterPatch,
} from './shared';
import { ApiError } from '../../services/api';

const PAGE = 200;
/** Объектов кнопками; больше — одним полем с поиском, иначе кнопки займут пол-экрана. */
const SITE_BUTTONS = 8;
/** Столько объектов помещаются в строку вместе с названием, дальше — кодом. */
const SITE_NAMES = 3;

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
  const wide = useBreakpoint() === 'desktop';
  // Свои материалы с телефона — отдельный вид: карточки, крупные кнопки, фильтры в шторке.
  const phone = me && !wide;
  const role = useAuthStore((s) => s.user?.role);
  const isAdmin = role === 'admin' && !me;
  const isMember = role === 'member';
  const perms = usePermissions();
  const [params, setParams] = useSearchParams();
  const update = (patch: AddressPatch) => setParams(patchAddress(params, patch), { replace: true });
  const st = readPositions(params);
  const { period, q, type, isCurrent } = st;
  const tabParam = params.get('tab');
  const tab: 'materials' | 'history' | 'transfers' =
    tabParam === 'history' ? 'history' : tabParam === 'transfers' && me ? 'transfers' : 'materials';
  const siteId = params.get('site');
  const purpose = DELIVERY_PURPOSE_OPTIONS.find((o) => o.key === params.get('purpose'))?.key;
  // У «Истории» свои сортировка и операция: столбцы другие.
  const historySort = WAREHOUSE_HISTORY_SORTS.find((k) => k === params.get('hsort'));
  const historyOrder = readOrder(params.get('horder'));
  const historyKinds = WarehouseEntryKindSchema.options.filter((k) => parseCsvIds(params.get('kind')).includes(k));
  const page = Math.max(1, Number(params.get('page') ?? '1') || 1);
  // Отмеченные позиции помнятся целиком: при поиске, сортировке и на другой странице их
  // строк на экране нет, а отметка остаётся.
  const [selected, setSelected] = useState<ReadonlyMap<string, WarehousePosition>>(new Map());
  const [trail, setTrail] = useState<{ holder: string; key: string; name: string } | null>(null);
  const [form, setForm] = useState<TransferFormInitial | null>(null);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadsOpen, setUploadsOpen] = useState(false);
  // «Мои материалы»: карточка заявки и правка — здесь же, без перехода в «Операции».
  const [cardId, setCardId] = useState<string | null>(null);
  const [editing, setEditing] = useState<Transfer | null>(null);
  const [bucket, setBucket] = useState<TransfersBucket>('active');
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    setSelected(new Map());
    setCollapsed(new Set());
  }, [holder]);

  const day = period.mode === 'date' ? period.date : period.to;
  const filter = {
    ...(period.mode === 'date' ? { date: period.date } : { from: period.from, to: period.to }),
    siteId: siteId ? [siteId] : undefined,
    q: q || undefined,
    purpose,
    type,
    unit: st.unit,
    only: st.only,
    ...(st.sort ? { sort: st.sort, order: st.order } : {}),
    limit: PAGE,
    offset: (page - 1) * PAGE,
  };
  const fetchHolder = (f: Parameters<typeof warehousesApi.me>[0]) =>
    me ? warehousesApi.me(f) : warehousesApi.holder(holder, f);
  const sameHolder = keepWhen((key) => key[2] === holder);
  const data = useQuery({
    queryKey: warehousesKeys.holder(holder, filter),
    queryFn: () => fetchHolder(filter),
    placeholderData: sameHolder,
    enabled: tab === 'materials',
  });
  // Держатель и его объекты — отдельным запросом без фильтров: при выбранном объекте список
  // отвечает только по нему, и остальные объекты пропадали бы с экрана.
  const head = useQuery({
    queryKey: warehousesKeys.holder(holder, { head: true, day }),
    queryFn: () => fetchHolder({ date: day, limit: 1 }),
    placeholderData: sameHolder,
  });
  const historyFilter = {
    to: day,
    from: period.mode === 'period' ? period.from : undefined,
    siteId: siteId ? [siteId] : undefined,
    q: q || undefined,
    kind: historyKinds,
    ...(historySort ? { sort: historySort, order: historyOrder } : {}),
    limit: PAGE,
    offset: (page - 1) * PAGE,
  };
  const history = useQuery({
    queryKey: warehousesKeys.history(holder, historyFilter),
    queryFn: () => (me ? warehousesApi.meHistory(historyFilter) : warehousesApi.history(holder, historyFilter)),
    enabled: tab === 'history',
    placeholderData: sameHolder,
  });
  const info = head.data ?? (tab === 'materials' ? data.data : undefined);
  // Привязки нет (сервер ответил not_bound): ни имени держателя, ни «учёт не начат».
  // Ждут подтверждения этим человеком: он получатель. Число — и в меню.
  const awaiting = useAwaitingMyApproval(me && isMember);
  const notBound = me && [data.error, head.error].some((e) => e instanceof ApiError && e.code === 'not_bound');
  // Запомненной страницы могло не стать: строк стало меньше.
  const list = tab === 'materials' ? data : history;
  const lost = tab !== 'transfers' && page > 1 && !list.isPlaceholderData && list.data?.items.length === 0;
  useEffect(() => {
    if (lost) setParams((prev) => patchAddress(prev, { page: null }), { replace: true });
  }, [lost, setParams]);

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
    const out: Row[] = [];
    let group: string | null = null;
    for (const p of items) {
      if (!siteId && p.site.id !== group) {
        group = p.site.id;
        const count = data.data?.siteTotals?.find((s) => s.siteId === p.site.id)?.positions ?? 0;
        out.push({ kind: 'group', rowKey: `g:${p.site.id}`, code: p.site.code, name: p.site.name, count });
      }
      if (siteId || !collapsed.has(`g:${p.site.id}`)) out.push({ kind: 'item', rowKey: rowKeyOf(p), p });
    }
    return out;
  }, [data.data, siteId, collapsed]);
  const byKey = useMemo(() => new Map((data.data?.items ?? []).map((p) => [rowKeyOf(p), p] as const)), [data.data]);
  // Строка на экране — свежая; ушедшая с экрана — какой была при отметке (остаток перед
  // заявкой всё равно проверяет сервер).
  const selectedPositions = [...selected].map(([k, p]) => byKey.get(k) ?? p);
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
  const setPage = (p: number) => update({ page: p > 1 ? String(p) : null });
  const setPurpose = (v: string | undefined) => update({ purpose: v ?? null, page: null });

  const col = positionColumns<Row>({
    st,
    counts: data.data,
    update,
    pick: (r) => (r.kind === 'item' ? r.p : null),
    defaultSort: 'name',
    today: isCurrent,
  });
  // Столбец не исчезает вместе со строками, когда по нему фильтруют или сортируют.
  const showPurpose =
    !!purpose ||
    st.sort === 'purpose' ||
    info?.holder.kind === 'contractor' ||
    (data.data?.items ?? []).some((p) => p.purpose);
  const purposeColumn: ToolColumn<Row> = {
    title: 'Признак',
    width: 235,
    ...col.sort('purpose'),
    ...externalColumnFilter<Row>({
      kind: 'values',
      title: 'Признак',
      single: true,
      options: DELIVERY_PURPOSE_OPTIONS.map((o) => ({ value: o.key, label: o.label })),
      value: purpose ? [purpose] : [],
      onApply: (v) => setPurpose(v[0]),
    }),
    render: (_: unknown, r) => (r.kind === 'group' ? null : r.p.purpose ? <Tag>{purposeLabel(r.p.purpose)}</Tag> : '—'),
  };
  const plain: ToolColumn<Row>[] = [
    {
      ...col.name,
      fixed: 'left',
      render: (_: unknown, r) =>
        r.kind === 'group' ? (
          <span className="mc-wh-group-label">
            <Button
              type="text"
              size="small"
              aria-label={collapsed.has(r.rowKey) ? `Развернуть ${r.code}` : `Свернуть ${r.code}`}
              icon={collapsed.has(r.rowKey) ? <CaretRightOutlined /> : <CaretDownOutlined />}
            />
            <b>
              {r.code} · {r.name}
            </b>
            <Typography.Text type="secondary">
              {countRu(r.count)} {plural(r.count, 'позиция', 'позиции', 'позиций')}
            </Typography.Text>
          </span>
        ) : (
          <PositionName
            p={r.p}
            onOpen={() => setTrail({ holder, key: r.p.key, name: r.p.name })}
            onOpenTransfer={openTransfer}
          />
        ),
    },
    col.type,
    col.unit,
    ...(showPurpose ? [purposeColumn] : []),
    ...col.quantities,
  ];
  // Строка объекта — одной ячейкой на всю ширину.
  const columns = plain.map(
    (c, i): ToolColumn<Row> => ({
      ...c,
      onCell: (r) => (r.kind === 'group' ? { colSpan: i === 0 ? plain.length : 0 } : {}),
    }),
  );
  const toggleGroup = (key: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  const siteList = info?.sites ?? [];
  const setSite = (id: string | null) => update({ site: id, page: null });
  const historySorter = (key: (typeof WAREHOUSE_HISTORY_SORTS)[number]) => ({
    key,
    sorter: true as const,
    sortOrder:
      historySort === key ? antdOrder(historyOrder) : !historySort && key === 'at' ? ('descend' as const) : null,
  });
  const historyColumns: ToolColumn<WarehouseEntry>[] = [
    {
      title: 'Дата и время',
      width: 165,
      sortDirections: ['descend', 'ascend'],
      ...historySorter('at'),
      ...externalColumnFilter<WarehouseEntry>({
        kind: 'dates',
        title: 'Дата операции',
        hint: 'То же, что период над таблицей',
        from: period.mode === 'period' ? period.from! : null,
        to: period.mode === 'period' || !isCurrent ? day! : null,
        onApply: ({ from, to }) =>
          update({
            ...periodPatch(from ? { mode: 'period', from, to: to ?? mskToday() } : { mode: 'date', date: to ?? mskToday() }),
            page: null,
          }),
      }),
      render: (_: unknown, e) => formatDateTime(e.at),
    },
    {
      title: 'Объект',
      width: 130,
      ...historySorter('site'),
      ...externalColumnFilter<WarehouseEntry>({
        kind: 'values',
        title: 'Объект',
        single: true,
        options: siteList.map((s) => ({ value: s.id, label: `${s.code} · ${s.name}` })),
        value: siteId ? [siteId] : [],
        onApply: (v) => setSite(v[0] ?? null),
      }),
      render: (_: unknown, e) => <span title={e.site.name}>{e.site.code}</span>,
    },
    {
      title: 'Наименование',
      ellipsis: false,
      ...historySorter('name'),
      ...externalColumnFilter<WarehouseEntry>({
        kind: 'text',
        title: 'Наименование',
        placeholder: 'Часть названия…',
        value: q,
        onApply: (v) => update({ q: v, page: null }),
      }),
      render: (_: unknown, e) => (
        <div>
          <a onClick={() => setTrail({ holder, key: e.key, name: e.name })}>
            <ClampText text={e.name} />
          </a>
          {e.purpose ? <div className="mc-wh-note">{purposeLabel(e.purpose)}</div> : null}
        </div>
      ),
    },
    {
      title: 'Операция',
      width: 340,
      ellipsis: false,
      ...historySorter('kind'),
      ...externalColumnFilter<WarehouseEntry>({
        kind: 'values',
        title: 'Операция',
        options: WarehouseEntryKindSchema.options.map((k) => ({ value: k, label: ENTRY_LABEL[k] })),
        value: historyKinds,
        onApply: (v) => update({ kind: toCsvIds(v), page: null }),
      }),
      render: (_: unknown, e) => <EntryDescription e={e} onOpenTransfer={openTransfer} onOpenDelivery={openDelivery} />,
    },
    {
      title: 'Количество',
      width: 160,
      align: 'right',
      sortDirections: ['descend', 'ascend'],
      ...historySorter('qty'),
      render: (_: unknown, e) => (
        <Typography.Text type={e.kind === 'shipped' ? 'warning' : e.kind !== 'storage' && Number(e.qty) < 0 ? 'danger' : undefined}>
          {entryQty(e)} {e.unit}
        </Typography.Text>
      ),
    },
  ];

  const chips: ActiveFilterChip[] =
    tab === 'materials'
      ? positionChips(st, update)
      : tab === 'history' && historyKinds.length
        ? [
            {
              key: 'kind',
              label: `Операция: ${historyKinds.map((k) => ENTRY_LABEL[k].toLowerCase()).join(', ')}`,
              onClear: () => update({ kind: null, page: null }),
            },
          ]
        : [];
  const filtered = tab === 'materials' ? positionsFiltered(st) || !!purpose : !!q || historyKinds.length > 0;
  const sorted = tab === 'materials' ? !!st.sort : !!historySort;
  const reset = () =>
    update(
      tab === 'materials'
        ? { ...POSITION_FILTERS_OFF, purpose: null }
        : { q: null, kind: null, hsort: null, horder: null, page: null },
    );
  const emptyText = (nothing: string, loaded: boolean) =>
    notBound
      ? 'Нет привязки к МОЛ или подрядчику'
      : !loaded
        ? ' '
        : !info?.started
          ? 'Учёт ещё не начат'
          : filtered
            ? NOTHING_FOUND
            : nothing;

  // Вернуться можно тремя путями — «К списку», вкладка, «Назад» браузера: список тот же.
  const remembered = pageUrl('/warehouses');
  const fallbackTab: WarehouseTab = info?.holder.kind === 'mol' || !info ? 'mol' : 'contractor';
  const backUrl = remembered === '/warehouses' && fallbackTab !== 'mol' ? warehouseTabUrl(fallbackTab) : remembered;
  const activeTab = readTab(new URLSearchParams(backUrl.split('?')[1] ?? '').get('tab'));
  const openTab = (next: WarehouseTab) => navigate(next === activeTab ? backUrl : warehouseTabUrl(next));

  const failed = info ? null : head.isError && !notBound;
  const title = info?.holder.name ?? (notBound ? 'Мои материалы' : failed ? 'Материалы' : '…');

  const nameRow = (
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px 12px', marginTop: me ? 0 : 6 }}>
      {me ? null : (
        <Tooltip title="Тот же список: фильтры, сортировка и место в нём сохранились">
          <Link to={backUrl} style={{ whiteSpace: 'nowrap' }}>
            <ArrowLeftOutlined /> К списку
          </Link>
        </Tooltip>
      )}
      <Typography.Title level={4} style={{ margin: 0 }}>
        {title}
      </Typography.Title>
      {info ? <HolderTags holder={info.holder} /> : null}
      {info?.started ? (
        <Tooltip
          title={
            info.anchor
              ? `Остатки загружены на начало ${ruDay(info.anchor.asOfDate)}; дальше — приёмки и перемещения.`
              : `Загрузок нет: остаток считается с начала учёта (${ruDay(info.startDate)}).`
          }
        >
          <span className="mc-wh-note" style={{ cursor: 'help' }}>
            {info.anchor ? `Остатки из 1С на ${ruDay(info.anchor.asOfDate)}` : 'Остатки из 1С не загружались'}
          </span>
        </Tooltip>
      ) : null}
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginInlineStart: 'auto' }}>
        {me ? <HowCounted /> : null}
        {!me && info && info.holder.kind !== 'contractor_op' ? (
          <Button icon={<HistoryOutlined />} onClick={() => setUploadsOpen(true)}>
            История загрузок
          </Button>
        ) : null}
        {isAdmin && info?.started && info.holder.kind !== 'contractor_op' ? (
          <Button icon={<UploadOutlined />} onClick={() => setUploadOpen(true)}>
            Загрузить остатки
          </Button>
        ) : null}
        {tab === 'materials' && canMove ? (
          <>
            {selected.size ? (
              <Button type="link" style={{ paddingInline: 4 }} onClick={() => setSelected(new Map())}>
                Снять отметки
              </Button>
            ) : null}
            <Tooltip title={moveBlocked}>
              <Button type="primary" icon={<SwapOutlined />} disabled={!!moveBlocked} onClick={startMove}>
                Переместить выбранное{selected.size ? ` (${selected.size})` : ''}
              </Button>
            </Tooltip>
          </>
        ) : null}
      </div>
    </div>
  );

  const allCount = siteList.reduce((s, x) => s + x.positions, 0);
  const sitePicker =
    siteList.length > SITE_BUTTONS ? (
      <Select
        showSearch
        aria-label="Объект"
        style={{ width: 340 }}
        optionFilterProp="label"
        value={siteId ?? ''}
        onChange={(v: string) => setSite(v || null)}
        options={[
          { value: '', label: `Все объекты (${siteList.length}) — ${countRu(allCount)}` },
          ...siteList.map((s) => ({ value: s.id, label: `${s.code} · ${s.name} — ${countRu(s.positions)}` })),
        ]}
      />
    ) : (
      <Space size={[6, 6]} wrap>
        <SiteButton active={!siteId} label="Все объекты" count={allCount} onClick={() => setSite(null)} />
        {siteList.map((s) => (
          <SiteButton
            key={s.id}
            active={siteId === s.id}
            label={siteList.length > SITE_NAMES ? s.code : `${s.code} · ${s.name}`}
            title={s.name}
            count={s.positions}
            onClick={() => setSite(siteId === s.id ? null : s.id)}
          />
        ))}
        {/* По ссылке открыт объект, где остатка уже нет: выбор виден, и его можно снять. */}
        {siteId && !siteList.some((s) => s.id === siteId) ? (
          <SiteButton active label="Объект без остатка" count={0} onClick={() => setSite(null)} />
        ) : null}
      </Space>
    );

  const tabItems = [
    { key: 'materials', label: 'Материалы' },
    ...(me ? [{ key: 'transfers', label: awaiting > 0 ? `Перемещения (${awaiting})` : 'Перемещения' }] : []),
    { key: 'history', label: 'История' },
  ];
  const openTabHere = (k: string) => update({ tab: k === 'materials' ? null : k, page: null });

  const purposeSelect = (width: number | string) => (
    <Select<DeliveryPurpose>
      allowClear
      aria-label="Признак"
      style={{ width }}
      popupMatchSelectWidth={false}
      placeholder="Признак: все"
      value={purpose}
      onChange={setPurpose}
      options={DELIVERY_PURPOSE_OPTIONS.map((o) => ({ value: o.key, label: o.label }))}
    />
  );

  const alerts = (
    <>
      {notBound ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginTop: 8 }}
          message="Учётная запись не привязана к МОЛ или подрядчику — обратитесь к администратору."
        />
      ) : null}
      {info && !info.started ? (
        <Alert type="info" showIcon style={{ marginTop: 8 }} message="Учёт ещё не начат — дату начала задаёт администратор в «Складах»." />
      ) : null}
      {(info?.unmatched ?? []).length ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginTop: 8 }}
          message={
            <span>
              Строки приёмки не сопоставлены с заявкой — по ним остаток не перенесён:{' '}
              {info!.unmatched.map((u) => (
                <a key={u.transferId} style={{ marginRight: 8 }} onClick={() => openTransfer(u.transferId)}>
                  {transferNo(u.displayId)}
                </a>
              ))}
            </span>
          }
        />
      ) : null}
    </>
  );

  const controls = (
    <>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px 24px', marginTop: 4 }}>
        <Tabs
          className="mc-wh-tabs"
          activeKey={tab}
          onChange={openTabHere}
          items={tabItems}
        />
        {tab === 'transfers' ? <MyTransfersBucket value={bucket} onChange={setBucket} /> : siteList.length > 1 || siteId ? sitePicker : null}
      </div>
      {tab === 'transfers' ? null : (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 6 }}>
          <PeriodControl value={period} minDate={info?.startDate} onChange={(v) => update({ ...periodPatch(v), page: null })} />
          <DebouncedSearch placeholder="Наименование" value={q} onChange={(v) => update({ q: v || null, page: null })} style={{ width: 200 }} />
          {tab === 'materials' ? (
            <>
              {purposeSelect(170)}
              <MaterialTypeSelect value={type} counts={data.data?.typeCounts} onChange={(v) => update(typeFilterPatch(v))} width={200} />
            </>
          ) : null}
          <ResetFiltersButton onReset={reset} disabled={!filtered && !sorted} />
        </div>
      )}
      <ActiveFilterChips items={chips} />
      {alerts}
    </>
  );

  const entryKey = (e: WarehouseEntry) =>
    `${e.at}|${e.kind}|${e.site.id}|${e.key}|${e.transferId ?? ''}|${e.deliveryId ?? ''}|${e.uploadId ?? ''}`;

  const phonePage = (total: number | undefined) => ({ current: page, pageSize: PAGE, total: total ?? 0, onChange: setPage });
  const phoneFilters =
    (isCurrent && period.mode === 'date' ? 0 : 1) +
    (tab === 'materials' ? [purpose, type, ...st.unit, ...st.only].filter(Boolean).length : historyKinds.length);
  const phoneView = () => (
    <>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, justifyContent: 'space-between' }}>
        <Typography.Title level={5} style={{ margin: 0 }}>
          {title}
        </Typography.Title>
        {tab === 'materials' ? <HowCounted /> : null}
      </div>
      {tab !== 'transfers' && info?.started ? (
        <Typography.Text type="secondary" style={{ fontSize: 13 }}>
          {info.anchor ? `Остатки из 1С на ${ruDay(info.anchor.asOfDate)}, дальше — приёмки и перемещения` : 'Остатки из 1С не загружались'}
        </Typography.Text>
      ) : null}
      {/* У «Пользователя» эти вкладки — внизу экрана (MemberTabs). */}
      {isMember ? null : <Tabs activeKey={tab} onChange={openTabHere} items={tabItems} />}
      {alerts}
      {tab === 'transfers' ? (
        <div style={{ display: 'grid', gap: 12, marginTop: 8 }}>
          {isMember && memberOptions.data && info?.started ? (
            <Button type="primary" icon={<SwapOutlined />} block onClick={() => setForm({ from: info.holder.holder })}>
              Новое перемещение
            </Button>
          ) : null}
          <MyTransfersBucket value={bucket} onChange={setBucket} block />
        </div>
      ) : (
        <>
          <PhoneToolbar
            q={q}
            onSearch={(v) => update({ q: v || null, page: null })}
            active={phoneFilters}
            onReset={() => update({ ...POSITION_FILTERS_OFF, q, purpose: null, kind: null, date: null, from: null, to: null })}
            site={
              siteList.length > 1 || siteId ? (
                <Select
                  aria-label="Объект"
                  style={{ width: '100%' }}
                  value={siteId ?? ''}
                  onChange={(v: string) => setSite(v || null)}
                  options={[
                    { value: '', label: `Все объекты — ${countRu(allCount)}` },
                    ...siteList.map((s) => ({ value: s.id, label: `${s.code} · ${s.name} — ${countRu(s.positions)}` })),
                    ...(siteId && !siteList.some((s) => s.id === siteId) ? [{ value: siteId, label: 'Объект без остатка' }] : []),
                  ]}
                />
              ) : null
            }
            filters={
              <>
                <PeriodControl value={period} minDate={info?.startDate} onChange={(v) => update({ ...periodPatch(v), page: null })} />
                {tab === 'materials' ? (
                  <>
                    <MaterialTypeSelect value={type} counts={data.data?.typeCounts} onChange={(v) => update(typeFilterPatch(v))} width="100%" />
                    {purposeSelect('100%')}
                  </>
                ) : null}
              </>
            }
          />
          <ActiveFilterChips items={chips} />
          {tab === 'materials' && canMove && !selected.size && rows.length ? (
            <Typography.Paragraph type="secondary" style={{ margin: '4px 0 8px' }}>
              Отметьте материалы, которые передаёте.
            </Typography.Paragraph>
          ) : null}
        </>
      )}
      {tab === 'transfers' ? (
        <MyTransfersTab bucket={bucket} onOpen={setCardId} />
      ) : list.isError && !notBound ? (
        <LoadError what={tab === 'materials' ? 'материалы' : 'историю'} onRetry={() => void Promise.all([list.refetch(), head.refetch()])} />
      ) : tab === 'materials' ? (
        <>
          <PhoneMaterials
            rows={rows}
            loading={data.isLoading || data.isPlaceholderData}
            emptyText={emptyText('Ничего не числится', !!data.data)}
            selected={selected}
            onSelect={
              canMove
                ? (key, p, on) =>
                    setSelected((prev) => {
                      const next = new Map(prev);
                      if (on) next.set(key, p);
                      else next.delete(key);
                      return next;
                    })
                : undefined
            }
            collapsed={collapsed}
            onToggleGroup={toggleGroup}
            onOpen={(p) => setTrail({ holder, key: p.key, name: p.name })}
            onOpenTransfer={openTransfer}
            page={phonePage(data.data?.total)}
          />
          {canMove ? (
            <PhoneMoveBar
              count={selected.size}
              fixed={!isMember}
              blocked={selectedSites.size > 1 ? 'Отмечены позиции разных объектов. В одной заявке — материалы одного объекта.' : null}
              onClear={() => setSelected(new Map())}
              onMove={startMove}
            />
          ) : null}
        </>
      ) : (
        <PhoneHistory
          items={history.data?.items ?? []}
          loading={history.isLoading || history.isPlaceholderData}
          emptyText={emptyText('Операций нет', !!history.data)}
          rowKey={entryKey}
          onOpen={(e) => setTrail({ holder, key: e.key, name: e.name })}
          onOpenTransfer={openTransfer}
          onOpenDelivery={openDelivery}
          page={phonePage(history.data?.total)}
        />
      )}
    </>
  );

  const windows = (
    <>
      <MaterialTrailDrawer
        target={trail}
        onClose={() => setTrail(null)}
        onOpenTransfer={
          me
            ? (id) => {
                setTrail(null);
                openTransfer(id);
              }
            : undefined
        }
      />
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
          onSaved={(_card, text) => {
            setEditing(null);
            message.success(text);
            void qc.invalidateQueries({ queryKey: warehousesKeys.all });
            void qc.invalidateQueries({ queryKey: transfersKeys.all });
          }}
        />
      ) : null}
      {form ? (
        <TransferFormModal
          editing={null}
          initial={form}
          // Отмеченные позиции — этого держателя; копия закрытой заявки и пустая форма объект не фиксируют.
          lockFrom={!form.to && !!form.fromSiteId}
          member={me && isMember ? memberOptions.data : undefined}
          onClose={() => setForm(null)}
          onSaved={(card: Transfer, text) => {
            setForm(null);
            setSelected(new Map());
            void qc.invalidateQueries({ queryKey: warehousesKeys.all });
            void qc.invalidateQueries({ queryKey: transfersKeys.all });
            message.success(
              <span>
                {text} · <a onClick={() => openTransfer(card.id)}>открыть</a>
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
    </>
  );

  if (phone) {
    return (
      <PhoneScale>
        <div className="mc-wh">
          {phoneView()}
          {windows}
        </div>
      </PhoneScale>
    );
  }
  return (
    <div className="mc-wh">
      <StickyPageHeader
        header={
          <>
            {me ? null : <WarehousesHeader active={activeTab} onTab={openTab} startDate={info?.startDate} />}
            {nameRow}
            {wide ? controls : null}
          </>
        }
      >
        {wide ? null : (
          <div style={{ marginBottom: 12 }}>
            {me ? null : <WarehouseTabs active={activeTab} onTab={openTab} />}
            {controls}
          </div>
        )}
        {tab === 'transfers' ? (
          <MyTransfersTab bucket={bucket} onOpen={setCardId} />
        ) : list.isError && !notBound ? (
          <LoadError what={tab === 'materials' ? 'материалы' : 'историю'} onRetry={() => void Promise.all([list.refetch(), head.refetch()])} />
        ) : tab === 'materials' ? (
          <ResponsiveTable<Row>
            key="materials"
            rowKey="rowKey"
            items={rows}
            loading={busy(data)}
            columns={columns}
            mobileTable
            cardRender={() => null}
            // Строк больше размера страницы: к позициям добавлены строки объектов.
            externalPagination
            pagination={{
              current: page,
              pageSize: PAGE,
              total: data.data?.total ?? 0,
              showTotal: (t) => `Позиций: ${countRu(t)}`,
              onChange: setPage,
            }}
            onChange={(_p, _f, sorter, extra) => {
              if (extra.action !== 'sort') return;
              const { key, order } = sortOf(sorter);
              update({ sort: key, order, page: null });
            }}
            scrollX={(canMove ? 40 : 0) + tableWidth(plain, 310)}
            rowClassName={(r) => (r.kind === 'group' ? 'mc-wh-group' : '')}
            onRowClick={(r) => (r.kind === 'group' ? toggleGroup(r.rowKey) : undefined)}
            rowSelection={
              canMove
                ? {
                    fixed: true,
                    columnWidth: 40,
                    selectedRowKeys: [...selected.keys()],
                    preserveSelectedRowKeys: true,
                    // «Выбрать всё» смешало бы объекты, а одна заявка — один объект «откуда».
                    hideSelectAll: true,
                    onChange: (keys) =>
                      setSelected(
                        new Map(
                          keys.map(String).flatMap((k) => {
                            const p = byKey.get(k) ?? selected.get(k);
                            return p ? [[k, p] as const] : [];
                          }),
                        ),
                      ),
                    getCheckboxProps: (r) => ({
                      disabled: r.kind === 'group' || !canTake(r.p),
                      style: r.kind === 'group' ? { display: 'none' } : undefined,
                    }),
                  }
                : undefined
            }
            emptyText={emptyText('Ничего не числится', !!data.data)}
          />
        ) : (
          <ResponsiveTable<WarehouseEntry>
            key="history"
            loading={busy(history)}
            rowKey={entryKey}
            items={history.data?.items ?? []}
            columns={historyColumns}
            mobileTable
            cardRender={() => null}
            scrollX={tableWidth(historyColumns, 320)}
            emptyText={emptyText('Операций нет', !!history.data)}
            pagination={{
              current: page,
              pageSize: PAGE,
              total: history.data?.total ?? 0,
              showSizeChanger: false,
              showTotal: (t) => `Записей: ${countRu(t)}`,
              onChange: setPage,
            }}
            onChange={(_p, _f, sorter, extra) => {
              if (extra.action !== 'sort') return;
              const { key, order } = sortOf(sorter);
              update({ hsort: key, horder: order, page: null });
            }}
          />
        )}

        {windows}
      </StickyPageHeader>
    </div>
  );
}

/** Объект держателя кнопкой: код, название и сколько позиций. */
function SiteButton({
  active,
  label,
  title,
  count,
  onClick,
}: {
  active: boolean;
  label: string;
  title?: string;
  count: number;
  onClick: () => void;
}) {
  return (
    <Button title={title} aria-pressed={active} type={active ? 'primary' : 'default'} ghost={active} onClick={onClick}>
      {label} <b>{countRu(count)}</b>
    </Button>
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
    <Drawer open onClose={onClose} width={860} title="История загрузок" rootClassName="mc-wh">
      {list.isLoading ? (
        <Spin />
      ) : list.isError ? (
        <LoadError what="историю загрузок" onRetry={() => void list.refetch()} />
      ) : (
        <Table
          size="small"
          rowKey="id"
          pagination={false}
          dataSource={list.data?.items ?? []}
          locale={{ emptyText: 'Загрузок не было' }}
          columns={[
            { title: 'На дату', key: 'asOf', width: 115, render: (_, u) => ruDay(u.asOfDate) },
            {
              title: 'Состав загрузки',
              key: 'what',
              render: (_, u) => (
                <div>
                  <div>
                    {u.rowsCount
                      ? `${countRu(u.rowsCount)} ${plural(u.rowsCount, 'строка', 'строки', 'строк')}`
                      : 'пустая (обнуление)'}
                    {u.fileName ? ` · ${u.fileName}` : ''}
                  </div>
                  <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                    {u.sites.map((s) => `${s.code}: ${countRu(s.rows)}`).join(', ')}
                  </Typography.Text>
                </div>
              ),
            },
            {
              title: 'Кто и когда загрузил',
              key: 'who',
              width: 195,
              render: (_, u) => (
                <div style={{ fontSize: 13 }}>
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
