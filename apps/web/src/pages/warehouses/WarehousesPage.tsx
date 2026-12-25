// «Склады»: у кого и что числится на дату (или за период). Вкладки: люди (МОЛ),
// подрядчики, объекты (Центральный склад каждого), все позиции. Клик по держателю — его материалы; по позиции — путь.

import { useEffect, useMemo, useState } from 'react';
import { Alert, Button, DatePicker, Modal, Select, Space, Tag, Tooltip, Typography, message } from 'antd';
import dayjs from 'dayjs';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { MATERIAL_TYPE_LABELS } from '@matcheck/contracts';
import type {
  CustomerCounterparty,
  Site,
  WarehouseHolderAccounts,
  WarehouseHolderRow,
  WarehousePosition,
} from '@matcheck/contracts';
import { api } from '../../services/api';
import { mskToday, qtyRu, warehousesApi, warehousesKeys } from '../../services/warehouses';
import { useAuthStore } from '../../stores/auth';
import { ResponsiveTable } from '../../shared/ui/ResponsiveTable';
import { StickyPageHeader } from '../../shared/ui/StickyPageHeader';
import { FilterSelect } from '../../shared/ui/FilterSelect';
import { DebouncedSearch } from '../../shared/ui/DebouncedSearch';
import { ResetFiltersButton } from '../../shared/ui/ResetFiltersButton';
import { ActiveFilterChips, type ActiveFilterChip } from '../../shared/ui/ActiveFilterChips';
import { externalColumnFilter } from '../../shared/ui/ColumnFilterWindow';
import type { ToolColumn } from '../../shared/ui/columnTools';
import { warehouseTabUrl } from '../../shared/listMemory';
import { useBreakpoint } from '../../shared/hooks/useBreakpoint';
import { ResponsiblePersonSelect } from '../../components/ResponsiblePersonSelect';
import { roleLabel } from '../../shared/constants/roleLabels';
import { parseCsvIds, toCsvIds } from '../../shared/utils/csvIds';
import { usePermissions } from '../../shared/hooks/usePermissions';
import { transfersKeys } from '../../services/transfers';
import { TransferFormModal } from '../transfers/TransferFormModal';
import type { TransferFormInitial } from '../transfers/transferForm';
import { MaterialTrailDrawer } from './MaterialTrailDrawer';
import { SITE_FILTER_TITLE, WarehouseSitesTab } from './WarehouseSitesTab';
import { WarehouseTabs, WarehousesHeader, readTab } from './WarehousesHeader';
import {
  clearToolsPatch,
  forgetRow,
  patchAddress,
  readPositions,
  readToolsState,
  rememberRow,
  rowToReturn,
  sortOf,
  toolsPatch,
  type AddressPatch,
} from './listAddress';
import { POSITION_FILTERS_OFF, PositionName, positionChips, positionColumns, positionsFiltered, tableWidth } from './positionsTable';
import {
  HeaderHint,
  HolderTags,
  LoadError,
  MOVE_KIND_LABEL,
  MaterialTypeSelect,
  NOTHING_FOUND,
  PeriodControl,
  TransitCell,
  busy,
  countRu,
  keepWhen,
  periodPatch,
  plural,
  typeFilterPatch,
} from './shared';
import { mskDate } from '../../shared/utils/formatRu';
import { transferNo } from '../transfers/transferLabels';

/** Позиции — страницами с сервера; людей и подрядчиков десятки, они приходят целиком. */
const PAGE = 100;
const HOLDERS_LIMIT = 500;
/** Меток объектов в ячейке; остальные — в подсказке, иначе строка на пол-экрана. */
const SITE_TAGS = 6;

/**
 * «Учётная запись» держателя (Э5c): активные — роль одной записи или их число, не включённые —
 * отдельно серым. Нет поля (веб новее API) или учёток — null.
 */
function accountsText(a: WarehouseHolderAccounts | undefined): { main: string | null; off: string | null } | null {
  if (!a || (a.active === 0 && a.inactive === 0)) return null;
  const main =
    a.active === 0
      ? null
      : a.active === 1 && a.role
        ? roleLabel(a.role)
        : `${a.active} ${plural(a.active, 'запись', 'записи', 'записей')}`;
  const n = a.inactive;
  const off =
    n === 0
      ? null
      : n === 1 && !main
        ? 'не включена'
        : `${main ? '+' : ''}${n} не ${plural(n, 'включена', 'включены', 'включено')}`;
  return { main, off };
}

const ACCOUNT_OFF_HINT = 'Учётная запись есть, но не включена — включает администратор в «Пользователях».';

/** Не включённые — второй строкой: в узкой колонке строка через «·» обрезалась бы. */
function AccountsCell({ accounts, inline = false }: { accounts: WarehouseHolderAccounts | undefined; inline?: boolean }) {
  const t = accountsText(accounts);
  if (!t) return <>—</>;
  const off = t.off ? (
    <Tooltip title={ACCOUNT_OFF_HINT}>
      <Typography.Text type="secondary" style={inline || !t.main ? undefined : { fontSize: 13 }}>
        {inline && t.main ? ' · ' : ''}
        {t.off}
      </Typography.Text>
    </Tooltip>
  ) : null;
  if (inline) {
    return (
      <span>
        {t.main}
        {off}
      </span>
    );
  }
  return (
    <div>
      {t.main ? <div>{t.main}</div> : null}
      {off ? <div>{off}</div> : null}
    </div>
  );
}

/** Столбцы людей, у которых фильтр общий с полем над таблицей (в своих параметрах адреса). */
const HOLDER_OWN_FILTERS = new Set(['name', 'sites']);
const HOLDER_FILTER_TITLE: Record<string, string> = {
  out: 'В пути: отправлено',
  in: 'В пути: к получению',
  last: 'Последняя операция',
  accounts: 'Учётная запись',
};
const yesNo = (n: number) => (n ? 'Есть' : 'Нет');

function SiteTags({ sites }: { sites: WarehouseHolderRow['sites'] }) {
  if (!sites.length) return <>—</>;
  const shown = sites.length > SITE_TAGS + 1 ? sites.slice(0, SITE_TAGS) : sites;
  const rest = sites.slice(shown.length);
  return (
    <Space size={[4, 4]} wrap>
      {shown.map((s) => (
        <Tag key={s.id} title={s.name} style={{ marginInlineEnd: 0 }}>
          {s.code} · {countRu(s.positions)}
        </Tag>
      ))}
      {rest.length ? (
        <Tooltip title={rest.map((s) => `${s.code} · ${countRu(s.positions)}`).join(', ')}>
          <span className="mc-wh-note">ещё {rest.length}</span>
        </Tooltip>
      ) : null}
    </Space>
  );
}

export default function WarehousesPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const wide = useBreakpoint() === 'desktop';
  const isAdmin = useAuthStore((s) => s.user?.role === 'admin');
  const [params, setParams] = useSearchParams();
  const update = (patch: AddressPatch) => setParams(patchAddress(params, patch), { replace: true });
  const tab = readTab(params.get('tab'));
  const st = readPositions(params);
  const { period, q } = st;
  const siteIds = parseCsvIds(params.get('site'));
  // «Все позиции»: чьи — МОЛ (СУ-10) или подрядчиков; и за кем именно.
  const holderKind = (['mol', 'contractor'] as const).find((k) => k === params.get('hkind'));
  const holderRefs = parseCsvIds(params.get('holder'));
  const canCreate = usePermissions().can('operations.transfers', 'create');
  const page = Math.max(1, Number(params.get('page') ?? '1') || 1);
  const [trail, setTrail] = useState<{ holder: string; key: string; name: string } | null>(null);
  const [startOpen, setStartOpen] = useState(false);
  const [form, setForm] = useState<TransferFormInitial | null>(null);
  const [holderMenu, setHolderMenu] = useState(false);
  // Вернулись от человека — его строка снова на экране.
  const [returned] = useState(() => rowToReturn(tab));
  useEffect(() => forgetRow(), []);

  const settings = useQuery({ queryKey: warehousesKeys.settings, queryFn: warehousesApi.settings });
  const startDate = settings.data?.startDate ?? null;
  const sites = useQuery({
    queryKey: ['sites', { limit: 500 }],
    queryFn: () => api.get<{ items: Site[]; total: number }>('/sites?limit=500'),
  });
  const contractors = useQuery({
    queryKey: ['customer-counterparties', 'all'],
    queryFn: () => api.get<{ items: CustomerCounterparty[]; total: number }>('/customer-counterparties?limit=5000'),
    enabled: tab === 'contractor',
  });

  // Держателям — только «на дату»: период для списка людей не нужен.
  const holderDate = period.mode === 'date' ? period.date! : period.to!;
  const isContractorTab = tab === 'contractor';
  const isHoldersTab = tab === 'mol' || isContractorTab;
  const holders = useQuery({
    queryKey: warehousesKeys.holders({ tab, holderDate, siteIds, q }),
    queryFn: () =>
      warehousesApi.holders({
        kind: isContractorTab ? 'contractor' : 'mol',
        date: holderDate,
        siteId: siteIds,
        q: q || undefined,
        limit: HOLDERS_LIMIT,
      }),
    enabled: isHoldersTab && !!startDate,
    placeholderData: keepWhen((key) => (key[2] as { tab?: string }).tab === tab),
  });
  const items = useQuery({
    queryKey: warehousesKeys.items({ period, siteIds, q, type: st.type, holderKind, holderRefs, unit: st.unit, only: st.only, sort: st.sort, order: st.order, page }),
    queryFn: () =>
      warehousesApi.items({
        ...(period.mode === 'date' ? { date: period.date } : { from: period.from, to: period.to }),
        siteId: siteIds,
        q: q || undefined,
        type: st.type,
        holderKind,
        holder: holderRefs,
        unit: st.unit,
        only: st.only,
        ...(st.sort ? { sort: st.sort, order: st.order } : {}),
        limit: PAGE,
        offset: (page - 1) * PAGE,
      }),
    enabled: tab === 'items' && !!startDate,
    placeholderData: keepPreviousData,
  });
  // Имена для воронки «За кем числится» — когда окно открыли или фильтр уже стоит.
  const holderNames = useQuery({
    queryKey: warehousesKeys.holders({ names: true, holderDate }),
    queryFn: async () => {
      const [mols, cons] = await Promise.all(
        (['mol', 'contractor'] as const).map((kind) => warehousesApi.holders({ kind, date: holderDate, limit: HOLDERS_LIMIT })),
      );
      return [...mols!.items, ...cons!.items];
    },
    enabled: tab === 'items' && !!startDate && (holderMenu || holderRefs.length > 0),
    staleTime: 60_000,
  });
  // Запомненной страницы могло не стать: строк стало меньше.
  const lost = tab === 'items' && page > 1 && !items.isPlaceholderData && items.data?.items.length === 0;
  useEffect(() => {
    if (lost) setParams((prev) => patchAddress(prev, { page: null }), { replace: true });
  }, [lost, setParams]);

  const siteOptions = useMemo(
    () => (sites.data?.items ?? []).map((s) => ({ value: s.id, label: `${s.code} · ${s.name}` })),
    [sites.data],
  );
  const holderUrl = (holder: string, siteId?: string) => {
    const qs = new URLSearchParams();
    if (siteId) qs.set('site', siteId);
    if (period.mode === 'date' && period.date !== mskToday()) qs.set('date', period.date!);
    if (period.mode === 'period') {
      qs.set('from', period.from!);
      qs.set('to', period.to!);
    }
    return `/warehouses/${holder}${qs.size ? `?${qs}` : ''}`;
  };
  const openHolder = (holder: string, siteId?: string, row: string = holder) => {
    rememberRow(tab, row);
    navigate(holderUrl(holder, siteId));
  };
  const openTransfer = (id: string) => navigate(`/operations?type=transfer&transfer=${id}`);

  const setStart = async (day: string) => {
    await warehousesApi.setStart(day);
    await qc.invalidateQueries({ queryKey: warehousesKeys.all });
    setStartOpen(false);
  };

  const tools = readToolsState(params, tab === 'sites' ? 'site' : 'name');
  const setSites = (ids: string[]) => update({ site: toCsvIds(ids), page: null });
  const setQ = (v: string) => update({ q: v || null, page: null });
  const siteFilter = <T,>() =>
    externalColumnFilter<T>({
      kind: 'values',
      title: 'Объект',
      options: siteOptions,
      value: siteIds,
      loading: sites.isLoading,
      onApply: setSites,
    });

  const holderColumns: ToolColumn<WarehouseHolderRow>[] = [
    {
      title: isContractorTab ? 'Подрядчик' : 'ФИО',
      key: 'name',
      width: 240,
      fixed: 'left',
      ellipsis: false,
      tools: { text: (r) => r.name },
      ...externalColumnFilter<WarehouseHolderRow>({
        kind: 'text',
        title: isContractorTab ? 'Подрядчик' : 'ФИО',
        placeholder: isContractorTab ? 'Часть названия…' : 'Фамилия или имя…',
        value: q,
        onApply: setQ,
      }),
      render: (_: unknown, r) => (
        <div>
          <Link
            to={holderUrl(r.holder)}
            style={{ fontWeight: 600 }}
            onClick={(e) => {
              e.stopPropagation();
              rememberRow(tab, r.holder);
            }}
          >
            {r.name}
          </Link>
          {r.flag ? <HolderTags holder={r} /> : null}
        </div>
      ),
    },
    {
      title: (
        <HeaderHint
          title="Позиций по объектам"
          hint={`Объекты, где за ${isContractorTab ? 'подрядчиком' : 'ответственным'} что-то числится, и сколько разных позиций на каждом.`}
        />
      ),
      key: 'sites',
      ellipsis: false,
      tools: { text: (r) => r.sites.map((s) => s.code) },
      ...siteFilter<WarehouseHolderRow>(),
      render: (_: unknown, r) => <SiteTags sites={r.sites} />,
    },
    {
      title: (
        <HeaderHint
          title="Всего позиций"
          hint="Сколько разных позиций числится на выбранную дату — это не количество материала."
        />
      ),
      key: 'positions',
      width: 130,
      align: 'right',
      sortDirections: ['descend', 'ascend'],
      tools: { text: (r) => String(r.positions), sortValue: (r) => r.positions, filter: false },
      render: (_: unknown, r) => <Typography.Text strong>{countRu(r.positions)}</Typography.Text>,
    },
    ...(['out', 'in'] as const).map((dir): ToolColumn<WarehouseHolderRow> => {
      const list = (r: WarehouseHolderRow) => (dir === 'out' ? r.inTransitOut : r.inTransitIn);
      return {
        title: (
          <HeaderHint
            title={HOLDER_FILTER_TITLE[dir]!}
            hint={
              dir === 'out'
                ? 'Перемещения от него: груз отгружен, получатель ещё не подтвердил приёмку. Пока груз в пути, он числится за отправителем.'
                : 'Перемещения к нему: груз отгружен, но ещё не принят. До подтверждения приёмки он числится за отправителем.'
            }
          />
        ),
        key: dir,
        width: 165,
        sortDirections: ['descend', 'ascend'],
        tools: { label: HOLDER_FILTER_TITLE[dir], text: (r) => yesNo(list(r).length), sortValue: (r) => list(r).length },
        render: (_: unknown, r) => <TransitCell list={list(r)} direction={dir} onOpenTransfer={openTransfer} />,
      };
    }),
    {
      title: (
        <HeaderHint
          title="Последняя операция"
          hint="Дата и вид последней записи на выбранную дату: приёмка, получено или передано по перемещению, загрузка остатков из 1С."
        />
      ),
      key: 'last',
      width: 180,
      ellipsis: false,
      sortDirections: ['descend', 'ascend'],
      tools: {
        label: HOLDER_FILTER_TITLE.last,
        text: (r) => (r.lastMovementKind ? MOVE_KIND_LABEL[r.lastMovementKind] : null),
        sortValue: (r) => r.lastMovementAt,
      },
      render: (_: unknown, r) =>
        r.lastMovementAt ? (
          <span>
            {mskDate(r.lastMovementAt)}
            {r.lastMovementKind ? (
              <Typography.Text type="secondary"> · {MOVE_KIND_LABEL[r.lastMovementKind]}</Typography.Text>
            ) : null}
          </span>
        ) : (
          '—'
        ),
    },
    {
      title: (
        <HeaderHint
          title="Учётная запись"
          hint={`Есть ли ${isContractorTab ? 'у сотрудников подрядчика учётные записи' : 'у ответственного своя учётная запись'} на портале: тогда ${isContractorTab ? 'они сами видят' : 'он сам видит'} «Мои материалы» и ${isContractorTab ? 'оформляют' : 'оформляет'} перемещения. Включает её администратор в «Пользователях».`}
        />
      ),
      key: 'accounts',
      width: 140,
      ellipsis: false,
      sortDirections: ['descend', 'ascend'],
      tools: {
        label: HOLDER_FILTER_TITLE.accounts,
        text: (r) => (r.accounts?.active ? 'Включена' : r.accounts?.inactive ? 'Не включена' : 'Нет'),
        sortValue: (r) => (r.accounts?.active ?? 0) * 1000 + (r.accounts?.inactive ?? 0),
      },
      render: (_: unknown, r) => <AccountsCell accounts={r.accounts} />,
    },
  ];

  const itemsData = items.data;
  const col = positionColumns<WarehousePosition>({
    st,
    counts: itemsData,
    update,
    pick: (r) => r,
    defaultSort: 'site',
    today: false,
  });
  const itemRowKey = (r: WarehousePosition) => `${r.holder.holder}|${r.site.id}|${r.key}`;
  const holderFilter = externalColumnFilter<WarehousePosition>({
    kind: 'values',
    title: 'За кем числится',
    options: (holderNames.data ?? [])
      .filter((h) => !holderKind || (h.kind === 'mol') === (holderKind === 'mol'))
      .map((h) => ({ value: h.holder, label: h.name })),
    value: holderRefs,
    loading: holderNames.isFetching && !holderNames.data,
    onApply: (v) => update({ holder: toCsvIds(v), page: null }),
  });
  const itemColumns: ToolColumn<WarehousePosition>[] = [
    {
      ...col.name,
      fixed: 'left',
      render: (_: unknown, r) => (
        <PositionName
          p={r}
          purpose
          onOpen={() => setTrail({ holder: r.holder.holder, key: r.key, name: r.name })}
          onOpenTransfer={openTransfer}
        />
      ),
    },
    {
      title: 'За кем числится',
      width: 220,
      ellipsis: false,
      ...col.sort('holder'),
      ...holderFilter,
      filterDropdownProps: { ...holderFilter.filterDropdownProps, onOpenChange: setHolderMenu },
      render: (_: unknown, r) => (
        <Link to={holderUrl(r.holder.holder)} onClick={() => rememberRow(tab, itemRowKey(r))}>
          {r.holder.name}
        </Link>
      ),
    },
    {
      title: 'Объект',
      width: 125,
      ...col.sort('site'),
      ...siteFilter<WarehousePosition>(),
      render: (_: unknown, r) => <span title={r.site.name}>{r.site.code}</span>,
    },
    col.type,
    col.unit,
    ...col.quantities,
  ];

  const unmatched = itemsData?.unmatched ?? [];

  // ── что сужает список ─────────────────────────────────────────────────────
  const listFilters = Object.entries(tools.filters).filter(([, v]) => v.length);
  const chips: ActiveFilterChip[] =
    tab === 'items'
      ? [
          ...(holderRefs.length
            ? [
                {
                  key: 'holder',
                  label: `За кем числится: ${holderRefs.map((h) => holderNames.data?.find((n) => n.holder === h)?.name ?? '…').join(', ')}`,
                  onClear: () => update({ holder: null, page: null }),
                },
              ]
            : []),
          ...positionChips(st, update),
        ]
      : listFilters.map(([key, values]) => ({
          key,
          label: `${HOLDER_FILTER_TITLE[key] ?? SITE_FILTER_TITLE[key] ?? key}: ${values.join(', ').toLowerCase()}`,
          onClear: () => update({ [`f_${key}`]: null, page: null }),
        }));
  const filtered =
    siteIds.length > 0 || !!q || chips.length > 0 || (tab === 'items' && (positionsFiltered(st) || !!holderKind));
  const reset = () => update({ ...POSITION_FILTERS_OFF, ...clearToolsPatch(params), site: null, hkind: null, holder: null });
  const emptyText = (nothing: string, loaded: boolean) =>
    !settings.isSuccess || (startDate && !loaded) ? ' ' : !startDate ? 'Учёт ещё не начат' : filtered ? NOTHING_FOUND : nothing;

  const controls = (
    <>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: wide ? 6 : 0, marginBottom: wide ? 0 : 12 }}>
        <PeriodControl
          value={period}
          allowPeriod={tab === 'items'}
          minDate={startDate}
          onChange={(v) => update({ ...periodPatch(v), page: null })}
        />
        <FilterSelect
          mode="multiple"
          width={200}
          popupWidth={300}
          placeholder="Все объекты"
          value={siteIds}
          onChange={setSites}
          loading={sites.isLoading}
          options={siteOptions}
        />
        <DebouncedSearch
          placeholder={{ items: 'Наименование', contractor: 'Подрядчик', sites: 'Код или название', mol: 'ФИО' }[tab]}
          value={q}
          onChange={setQ}
          style={{ width: 200 }}
        />
        {tab === 'items' ? (
          <>
            <Select
              allowClear
              aria-label="Чьи позиции"
              style={{ width: 150 }}
              placeholder="Чьи: все"
              value={holderKind}
              onChange={(v?: 'mol' | 'contractor') => update({ hkind: v ?? null, holder: null, page: null })}
              options={[
                { value: 'mol', label: 'МОЛ (СУ-10)' },
                { value: 'contractor', label: 'Подрядчики' },
              ]}
            />
            <MaterialTypeSelect value={st.type} counts={itemsData?.typeCounts} onChange={(v) => update(typeFilterPatch(v))} width={200} />
          </>
        ) : null}
        <ResetFiltersButton onReset={reset} disabled={!filtered && !params.get('sort')} />
        {isHoldersTab ? (
          <div style={{ width: 330, marginInlineStart: wide ? 'auto' : undefined }}>
            {isContractorTab ? (
              <Select
                showSearch
                style={{ width: '100%' }}
                placeholder="Открыть подрядчика, которого нет в списке"
                optionFilterProp="label"
                value={null}
                loading={contractors.isLoading}
                onChange={(id: string) => id && openHolder(`contractor:${id}`)}
                options={(contractors.data?.items ?? []).map((c) => ({ value: c.id, label: c.name }))}
              />
            ) : (
              <ResponsiblePersonSelect
                value={null}
                onChange={(id) => id && openHolder(`mol:${id}`)}
                placeholder="Открыть МОЛ, которого нет в списке"
              />
            )}
          </div>
        ) : null}
      </div>
      <ActiveFilterChips items={chips} />
      {settings.isSuccess && !startDate ? (
        <Alert
          type="info"
          showIcon
          style={{ marginTop: 8, marginBottom: wide ? 0 : 12 }}
          message="Учёт ещё не начат"
          description={
            isAdmin
              ? 'Задайте дату начала учёта: с неё у всех ноль, затем загружаются остатки людям и подрядчикам, а приёмки и перемещения меняют их сами.'
              : 'Дату начала учёта задаёт администратор.'
          }
          action={
            isAdmin ? (
              <Button type="primary" onClick={() => setStartOpen(true)}>
                Начать учёт с даты
              </Button>
            ) : null
          }
        />
      ) : null}
      {tab === 'items' && unmatched.length ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginTop: 8, marginBottom: wide ? 0 : 12 }}
          message={
            <span>
              В приёмках перемещений есть строки, не сопоставленные с заявкой — по ним остатки не перенесены:{' '}
              {unmatched.map((u) => (
                <a key={u.transferId} style={{ marginRight: 8 }} onClick={() => openTransfer(u.transferId)}>
                  {transferNo(u.displayId)} ({u.lines})
                </a>
              ))}
            </span>
          }
        />
      ) : null}
    </>
  );

  // Объект и дата переходят на другую вкладку, остальное у каждой своё.
  const openTab = (next: typeof tab) => {
    if (next !== tab) navigate(warehouseTabUrl(next));
  };
  const setPage = (p: number) => update({ page: p > 1 ? String(p) : null });

  return (
    <div className="mc-wh">
      <StickyPageHeader
        header={
          <>
            <WarehousesHeader
              active={tab}
              onTab={openTab}
              startDate={startDate}
              startAction={
                isAdmin && startDate ? (
                  <Button size="small" type="link" style={{ paddingInline: 0 }} onClick={() => setStartOpen(true)}>
                    изменить
                  </Button>
                ) : null
              }
            />
            {wide ? controls : null}
          </>
        }
      >
        {wide ? null : (
          <>
            <WarehouseTabs active={tab} onTab={openTab} />
            <div style={{ height: 12 }} />
            {controls}
          </>
        )}
        {settings.isError ? (
          <LoadError what="настройки учёта" onRetry={() => void settings.refetch()} />
        ) : tab === 'sites' ? (
          <WarehouseSitesTab
            date={holderDate}
            q={q}
            siteIds={siteIds}
            started={!!startDate}
            emptyText={emptyText}
            siteFilter={siteFilter()}
            tools={tools}
            onTools={(...args) => update(toolsPatch(new Set(['site']), ...args))}
            open={params.get('open')}
            onOpen={(open) => update({ open })}
            returned={returned}
            canMove={canCreate && holderDate === mskToday()}
            onMove={(siteId, from) => setForm({ fromSiteId: siteId, from })}
            onOpenMaterials={(siteId, holder) =>
              holder
                ? openHolder(holder, siteId, siteId)
                : navigate(`/warehouses?${patchAddress(new URLSearchParams(), { tab: 'items', site: siteId, date: params.get('date') })}`)
            }
          />
        ) : tab === 'items' ? (
          items.isError ? (
            <LoadError what="позиции" onRetry={() => void items.refetch()} />
          ) : (
            <ResponsiveTable<WarehousePosition>
              items={itemsData?.items ?? []}
              loading={busy(items)}
              rowKey={itemRowKey}
              columns={itemColumns}
              scrollX={tableWidth(itemColumns, 300)}
              scrollToRow={returned}
              rowClassName={(r) => (itemRowKey(r) === returned ? 'mc-wh-returned' : '')}
              emptyText={emptyText('Нет позиций', !!itemsData)}
              pagination={{
                current: page,
                pageSize: PAGE,
                total: itemsData?.total ?? 0,
                showSizeChanger: false,
                showTotal: (t) => `Позиций: ${countRu(t)}`,
                onChange: setPage,
              }}
              onChange={(_p, _f, sorter, extra) => {
                if (extra.action !== 'sort') return;
                const { key, order } = sortOf(sorter);
                update({ sort: key, order, page: null });
              }}
              cardRender={(r) => (
                <div>
                  <Typography.Text strong>{r.name}</Typography.Text> — {qtyRu(r.qty)} {r.unit}
                  <div>
                    {r.holder.name} · {r.site.code}
                  </div>
                  {r.types.length ? <div>{r.types.map((t) => MATERIAL_TYPE_LABELS[t]).join(', ')}</div> : null}
                </div>
              )}
            />
          )
        ) : holders.isError ? (
          <LoadError what={isContractorTab ? 'подрядчиков' : 'ответственных'} onRetry={() => void holders.refetch()} />
        ) : (
          <ResponsiveTable<WarehouseHolderRow>
            // У каждой вкладки своя таблица: прокрутка подрядчиков не начинается с места МОЛ.
            key={tab}
            items={holders.data?.items ?? []}
            loading={busy(holders)}
            rowKey="holder"
            columns={holderColumns}
            autoColumnTools={{ total: holders.data?.total ?? 0, state: tools }}
            scrollX={tableWidth(holderColumns, 210)}
            scrollToRow={returned}
            rowClassName={(r) => (r.holder === returned ? 'mc-wh-returned' : '')}
            onRowClick={(r) => openHolder(r.holder)}
            emptyText={emptyText('Ни у кого ничего не числится', !!holders.data)}
            pagination={{
              current: page,
              pageSize: PAGE,
              showSizeChanger: false,
              showTotal: (t) => `${isContractorTab ? 'Подрядчиков' : 'Ответственных'}: ${countRu(t)}`,
              onChange: setPage,
            }}
            onChange={(...args) => {
              if (args[3].action !== 'paginate') update(toolsPatch(HOLDER_OWN_FILTERS, ...args));
            }}
            cardRender={(r) => (
              <div>
                <Typography.Text strong>{r.name}</Typography.Text>
                <div>
                  {r.positions} {plural(r.positions, 'позиция', 'позиции', 'позиций')} на учёте ·{' '}
                  {r.sites.map((s) => s.code).join(', ') || '—'}
                </div>
                {r.inTransitOut.length ? <div>В пути, отправлено: {r.inTransitOut.map((t) => transferNo(t.displayId)).join(', ')}</div> : null}
                {r.inTransitIn.length ? <div>В пути, к получению: {r.inTransitIn.map((t) => transferNo(t.displayId)).join(', ')}</div> : null}
                {accountsText(r.accounts) ? (
                  <div>
                    Учётная запись: <AccountsCell accounts={r.accounts} inline />
                  </div>
                ) : null}
              </div>
            )}
          />
        )}
        <MaterialTrailDrawer target={trail} onClose={() => setTrail(null)} />
        {form ? (
          <TransferFormModal
            editing={null}
            initial={form}
            onClose={() => setForm(null)}
            onSaved={(card) => {
              setForm(null);
              void qc.invalidateQueries({ queryKey: warehousesKeys.all });
              void qc.invalidateQueries({ queryKey: transfersKeys.all });
              message.success(
                <span>
                  Заявка {transferNo(card.displayId)} отправлена на согласование · <a onClick={() => openTransfer(card.id)}>открыть</a>
                </span>,
              );
            }}
          />
        ) : null}
        {startOpen ? (
          <StartDateModal current={startDate} onCancel={() => setStartOpen(false)} onOk={(d) => setStart(d)} />
        ) : null}
      </StickyPageHeader>
    </div>
  );
}

function StartDateModal({
  current,
  onCancel,
  onOk,
}: {
  current: string | null;
  onCancel: () => void;
  onOk: (day: string) => Promise<void>;
}) {
  const [day, setDay] = useState(current ?? mskToday());
  const [busy, setBusy] = useState(false);
  return (
    <Modal
      open
      title={current ? 'Изменить дату начала учёта' : 'Начать учёт'}
      okText="Сохранить"
      cancelText="Отмена"
      confirmLoading={busy}
      onCancel={onCancel}
      onOk={async () => {
        setBusy(true);
        try {
          await onOk(day);
        } finally {
          setBusy(false);
        }
      }}
    >
      <Space direction="vertical" style={{ width: '100%' }}>
        <Typography.Text>
          С этой даты у всех ноль; приёмки на МОЛ и подрядчиков, перемещения и загрузки остатков после неё меняют
          остатки. Данные до неё в остатки не входят.
        </Typography.Text>
        <DatePicker
          allowClear={false}
          format="DD.MM.YYYY"
          value={dayjs(day)}
          disabledDate={(d) => d.isAfter(dayjs(mskToday()), 'day')}
          onChange={(d) => d && setDay(d.format('YYYY-MM-DD'))}
        />
        {current ? (
          <Alert
            type="warning"
            showIcon
            message="Остатки пересчитаются от новой даты; загрузки раньше неё перестанут учитываться."
          />
        ) : null}
      </Space>
    </Modal>
  );
}
