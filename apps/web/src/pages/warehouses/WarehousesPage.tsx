// «Склады»: у кого и что числится на дату (или за период). Вкладки: люди (МОЛ),
// подрядчики, объекты (Центральный склад каждого), все позиции. Клик по держателю — его материалы; по позиции — путь.

import { useMemo, useState } from 'react';
import { Alert, Button, DatePicker, Modal, Select, Space, Tabs, Tag, Tooltip, Typography, message } from 'antd';
import dayjs from 'dayjs';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { MATERIAL_TYPE_LABELS } from '@matcheck/contracts';
import type {
  CustomerCounterparty,
  Site,
  WarehouseHolderAccounts,
  WarehouseHolderRow,
  WarehousePosition,
} from '@matcheck/contracts';
import { api } from '../../services/api';
import {
  mskToday,
  qtyRu,
  ruDay,
  warehousesApi,
  warehousesKeys,
} from '../../services/warehouses';
import { useAuthStore } from '../../stores/auth';
import { ResponsiveTable } from '../../shared/ui/ResponsiveTable';
import { StickyPageHeader } from '../../shared/ui/StickyPageHeader';
import { FilterSelect } from '../../shared/ui/FilterSelect';
import { DebouncedSearch } from '../../shared/ui/DebouncedSearch';
import { ResponsiblePersonSelect } from '../../components/ResponsiblePersonSelect';
import { roleLabel } from '../../shared/constants/roleLabels';
import { patchSearchParams, type SearchParamsPatch } from '../../shared/utils/searchParams';
import { parseCsvIds, toCsvIds } from '../../shared/utils/csvIds';
import { usePermissions } from '../../shared/hooks/usePermissions';
import { transfersKeys } from '../../services/transfers';
import { TransferFormModal } from '../transfers/TransferFormModal';
import type { TransferFormInitial } from '../transfers/transferForm';
import { MaterialTrailDrawer } from './MaterialTrailDrawer';
import { WarehouseSitesTab } from './WarehouseSitesTab';
import {
  HeaderHint,
  HolderTags,
  MOVE_KIND_LABEL,
  MaterialTypes,
  MaterialTypeSelect,
  PeriodControl,
  PositionMarks,
  StoredNote,
  TYPE_COLUMN_HINT,
  TYPE_COLUMN_WIDTH,
  TransitCell,
  mskDate,
  periodPatch,
  plural,
  purposeLabel,
  readPeriod,
  readTypeFilter,
  typeFilterPatch,
} from './shared';

type Tab = 'mol' | 'contractor' | 'sites' | 'items';
const TABS: Tab[] = ['mol', 'contractor', 'sites', 'items'];
const PAGE = 100;

/**
 * «Учётка» держателя (Э5c): активные — роль одной учётки или их число, не включённые —
 * отдельно серым. Нет поля (веб новее API) или учёток — null.
 */
function accountsText(a: WarehouseHolderAccounts | undefined): { main: string | null; off: string | null } | null {
  if (!a || (a.active === 0 && a.inactive === 0)) return null;
  const main =
    a.active === 0
      ? null
      : a.active === 1 && a.role
        ? roleLabel(a.role)
        : `${a.active} ${plural(a.active, 'учётка', 'учётки', 'учёток')}`;
  const n = a.inactive;
  const off =
    n === 0
      ? null
      : n === 1 && !main
        ? 'не включена'
        : `${main ? '+' : ''}${n} не ${plural(n, 'включена', 'включены', 'включено')}`;
  return { main, off };
}

const ACCOUNT_OFF_HINT = 'Учётка есть, но не включена — включает администратор в «Пользователях».';

/** Не включённые — второй строкой: в узкой колонке строка через «·» обрезалась бы. */
function AccountsCell({ accounts, inline = false }: { accounts: WarehouseHolderAccounts | undefined; inline?: boolean }) {
  const t = accountsText(accounts);
  if (!t) return <>—</>;
  const off = t.off ? (
    <Tooltip title={ACCOUNT_OFF_HINT}>
      <Typography.Text type="secondary" style={inline || !t.main ? undefined : { fontSize: 12 }}>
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

/**
 * Ширины колонок держателей. Таблица с фиксированной раскладкой: колонка без ширины
 * получает остаток, и на экране с меню ФИО сжималось бы первым. Поэтому у ФИО своя
 * ширина, а если экран меньше суммы ширин, таблица прокручивается (scrollX), как «Пользователи».
 */
const HOLDER_COL = { name: 260, sites: 260, positions: 185, out: 190, in: 190, last: 250, accounts: 140 };
const HOLDERS_MIN_WIDTH = Object.values(HOLDER_COL).reduce((a, b) => a + b, 0);

export default function WarehousesPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const isAdmin = useAuthStore((s) => s.user?.role === 'admin');
  const [params, setParams] = useSearchParams();
  const update = (patch: SearchParamsPatch) => setParams(patchSearchParams(params, patch), { replace: true });
  const tab: Tab = TABS.find((t) => t === params.get('tab')) ?? 'mol';
  const period = readPeriod(params);
  const siteIds = parseCsvIds(params.get('site'));
  const q = params.get('q') ?? '';
  const type = readTypeFilter(params);
  // «Все позиции»: чьи — МОЛ (СУ-10) или подрядчиков.
  const holderKind = (['mol', 'contractor'] as const).find((k) => k === params.get('hkind'));
  const canCreate = usePermissions().can('operations.transfers', 'create');
  const page = Math.max(1, Number(params.get('page') ?? '1') || 1);
  const [trail, setTrail] = useState<{ holder: string; key: string; name: string } | null>(null);
  const [startOpen, setStartOpen] = useState(false);
  const [form, setForm] = useState<TransferFormInitial | null>(null);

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
  const holders = useQuery({
    queryKey: warehousesKeys.holders({ tab, holderDate, siteIds, q, page }),
    queryFn: () =>
      warehousesApi.holders({
        kind: tab === 'contractor' ? 'contractor' : 'mol',
        date: holderDate,
        siteId: siteIds,
        q: q || undefined,
        limit: PAGE,
        offset: (page - 1) * PAGE,
      }),
    enabled: (tab === 'mol' || tab === 'contractor') && !!startDate,
    placeholderData: keepPreviousData,
  });
  const items = useQuery({
    queryKey: warehousesKeys.items({ period, siteIds, q, type, holderKind, page }),
    queryFn: () =>
      warehousesApi.items({
        ...(period.mode === 'date' ? { date: period.date } : { from: period.from, to: period.to }),
        siteId: siteIds,
        q: q || undefined,
        type,
        holderKind,
        limit: PAGE,
        offset: (page - 1) * PAGE,
      }),
    enabled: tab === 'items' && !!startDate,
    placeholderData: keepPreviousData,
  });

  const siteOptions = useMemo(
    () => (sites.data?.items ?? []).map((s) => ({ value: s.id, label: `${s.code} · ${s.name}` })),
    [sites.data],
  );
  const openHolder = (holder: string, siteId?: string) => {
    const qs = new URLSearchParams();
    if (siteId) qs.set('site', siteId);
    if (period.mode === 'date' && period.date !== mskToday()) qs.set('date', period.date!);
    if (period.mode === 'period') {
      qs.set('from', period.from!);
      qs.set('to', period.to!);
    }
    navigate(`/warehouses/${holder}${qs.size ? `?${qs}` : ''}`);
  };
  const openTransfer = (id: string) => navigate(`/operations?type=transfer&transfer=${id}`);

  const setStart = async (day: string) => {
    await warehousesApi.setStart(day);
    await qc.invalidateQueries({ queryKey: warehousesKeys.all });
    setStartOpen(false);
  };

  const isContractorTab = tab === 'contractor';
  const holderColumns = [
    {
      title: isContractorTab ? 'Подрядчик' : 'Ответственный (МОЛ)',
      key: 'name',
      width: HOLDER_COL.name,
      render: (_: unknown, r: WarehouseHolderRow) => (
        <Space direction="vertical" size={0}>
          <Typography.Text strong>{r.name}</Typography.Text>
          {r.flag ? <HolderTags holder={r} /> : null}
        </Space>
      ),
    },
    {
      title: (
        <HeaderHint
          title="Объекты"
          hint={`Объекты, где за ${isContractorTab ? 'подрядчиком' : 'ответственным'} что-то числится, и сколько позиций на каждом.`}
        />
      ),
      key: 'sites',
      width: HOLDER_COL.sites,
      render: (_: unknown, r: WarehouseHolderRow) =>
        r.sites.length ? (
          <Space size={4} wrap>
            {r.sites.map((s) => (
              <Tag key={s.id} title={s.name}>
                {s.code} · {s.positions}
              </Tag>
            ))}
          </Space>
        ) : (
          '—'
        ),
    },
    {
      title: (
        <HeaderHint
          title="Позиций на учёте"
          hint="Сколько разных позиций числится на выбранную дату — это не количество материала. Нажмите на число, чтобы открыть список материалов."
        />
      ),
      key: 'positions',
      width: HOLDER_COL.positions,
      align: 'right' as const,
      render: (_: unknown, r: WarehouseHolderRow) =>
        r.positions ? (
          <a
            onClick={(e) => {
              e.stopPropagation();
              openHolder(r.holder);
            }}
          >
            {r.positions}
          </a>
        ) : (
          0
        ),
    },
    {
      title: (
        <HeaderHint
          title="Отправлено (в пути)"
          hint="Перемещения от него: груз отгружен, получатель ещё не подтвердил приёмку. Пока груз в пути, он числится за отправителем."
        />
      ),
      key: 'out',
      width: HOLDER_COL.out,
      render: (_: unknown, r: WarehouseHolderRow) => (
        <TransitCell list={r.inTransitOut} direction="out" onOpenTransfer={openTransfer} />
      ),
    },
    {
      title: (
        <HeaderHint
          title="Ожидается (в пути)"
          hint="Перемещения к нему: груз отгружен, но ещё не принят. До подтверждения приёмки он числится за отправителем."
        />
      ),
      key: 'in',
      width: HOLDER_COL.in,
      render: (_: unknown, r: WarehouseHolderRow) => (
        <TransitCell list={r.inTransitIn} direction="in" onOpenTransfer={openTransfer} />
      ),
    },
    {
      title: (
        <HeaderHint
          title="Последняя операция"
          hint="Дата и вид последней записи на выбранную дату: приёмка, получено или передано по перемещению, загрузка остатков."
        />
      ),
      key: 'last',
      width: HOLDER_COL.last,
      render: (_: unknown, r: WarehouseHolderRow) =>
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
          title="Учётка"
          hint={`Есть ли ${isContractorTab ? 'у сотрудников подрядчика учётки' : 'у ответственного своя учётка'} на портале: тогда ${isContractorTab ? 'они сами видят' : 'он сам видит'} «Мои материалы» и ${isContractorTab ? 'оформляют' : 'оформляет'} перемещения. Включает учётку администратор в «Пользователях».`}
        />
      ),
      key: 'accounts',
      width: HOLDER_COL.accounts,
      render: (_: unknown, r: WarehouseHolderRow) => <AccountsCell accounts={r.accounts} />,
    },
  ];

  const isPeriod = period.mode === 'period';
  const itemColumns = [
    {
      title: 'Ответственный',
      key: 'holder',
      width: 220,
      render: (_: unknown, r: WarehousePosition) => (
        <a
          onClick={(e) => {
            e.stopPropagation();
            openHolder(r.holder.holder);
          }}
        >
          {r.holder.name}
        </a>
      ),
    },
    { title: 'Объект', key: 'site', width: 110, render: (_: unknown, r: WarehousePosition) => <span title={r.site.name}>{r.site.code}</span> },
    {
      title: 'Позиция',
      key: 'name',
      render: (_: unknown, r: WarehousePosition) => (
        <div>
          <a onClick={() => setTrail({ holder: r.holder.holder, key: r.key, name: r.name })}>{r.name}</a>
          {r.inventoryNumber ? <Typography.Text type="secondary"> · инв. {r.inventoryNumber}</Typography.Text> : null}
          {r.purpose ? <Tag style={{ marginLeft: 6 }}>{purposeLabel(r.purpose)}</Tag> : null}
          <PositionMarks p={r} onOpenTransfer={openTransfer} />
        </div>
      ),
    },
    {
      title: <HeaderHint title="Тип" hint={TYPE_COLUMN_HINT} />,
      key: 'type',
      width: TYPE_COLUMN_WIDTH,
      render: (_: unknown, r: WarehousePosition) => <MaterialTypes types={r.types} />,
    },
    { title: 'Ед.', key: 'unit', width: 80, render: (_: unknown, r: WarehousePosition) => r.unit },
    ...(isPeriod
      ? [
          { title: 'На начало', key: 'opening', width: 100, align: 'right' as const, render: (_: unknown, r: WarehousePosition) => qtyRu(r.opening) },
          { title: 'Поступило', key: 'received', width: 100, align: 'right' as const, render: (_: unknown, r: WarehousePosition) => qtyRu(r.received) },
          { title: 'Получено', key: 'in', width: 100, align: 'right' as const, render: (_: unknown, r: WarehousePosition) => qtyRu(r.transferIn) },
          { title: 'Передано', key: 'out', width: 100, align: 'right' as const, render: (_: unknown, r: WarehousePosition) => qtyRu(r.transferOut) },
          {
            title: 'Корр. загрузкой',
            key: 'corr',
            width: 110,
            align: 'right' as const,
            render: (_: unknown, r: WarehousePosition) => (Number(r.correction) ? qtyRu(r.correction) : '—'),
          },
        ]
      : []),
    {
      title: isPeriod ? 'На конец' : 'Числится',
      key: 'qty',
      width: 110,
      align: 'right' as const,
      render: (_: unknown, r: WarehousePosition) => (
        <Typography.Text strong type={Number(r.qty) < 0 ? 'danger' : undefined}>
          {qtyRu(r.qty)}
          <StoredNote p={r} />
        </Typography.Text>
      ),
    },
  ];

  const holdersData = holders.data;
  const itemsData = items.data;
  const unmatched = itemsData?.unmatched ?? [];

  return (
    <StickyPageHeader
      header={
        <Space wrap style={{ justifyContent: 'space-between', width: '100%' }}>
          <Typography.Title level={3} style={{ margin: 0 }}>
            Склады
          </Typography.Title>
          {startDate ? (
            <Space>
              <Typography.Text type="secondary">Учёт ведётся с {ruDay(startDate)}</Typography.Text>
              {isAdmin ? (
                <Button size="small" type="link" onClick={() => setStartOpen(true)}>
                  изменить
                </Button>
              ) : null}
            </Space>
          ) : null}
        </Space>
      }
    >
      {settings.isSuccess && !startDate ? (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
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
      <Tabs
        activeKey={tab}
        onChange={(k) => update({ tab: k === 'mol' ? null : k, q: null, page: null })}
        items={[
          { key: 'mol', label: 'Ответственные (МОЛ)' },
          { key: 'contractor', label: 'Подрядчики' },
          { key: 'sites', label: 'Объекты' },
          { key: 'items', label: 'Все позиции' },
        ]}
      />
      <Space wrap style={{ marginBottom: 12 }}>
        <PeriodControl
          value={period}
          allowPeriod={tab === 'items'}
          minDate={startDate}
          onChange={(v) => update({ ...periodPatch(v), page: null })}
        />
        <FilterSelect
          mode="multiple"
          width={240}
          placeholder="Все объекты"
          value={siteIds}
          onChange={(ids) => update({ site: toCsvIds(ids), page: null })}
          loading={sites.isLoading}
          options={siteOptions}
        />
        <DebouncedSearch
          placeholder={{ items: 'Позиция', contractor: 'Подрядчик', sites: 'Код или название', mol: 'ФИО' }[tab]}
          value={q}
          onChange={(v) => update({ q: v || null, page: null })}
          style={{ width: 260 }}
        />
        {tab === 'mol' ? (
          <div style={{ width: 280 }}>
            <ResponsiblePersonSelect
              value={null}
              onChange={(id) => id && openHolder(`mol:${id}`)}
              placeholder="Открыть материалы МОЛ…"
            />
          </div>
        ) : tab === 'contractor' ? (
          <Select
            showSearch
            style={{ width: 280 }}
            placeholder="Открыть материалы подрядчика…"
            optionFilterProp="label"
            value={null}
            loading={contractors.isLoading}
            onChange={(id: string) => id && openHolder(`contractor:${id}`)}
            options={(contractors.data?.items ?? []).map((c) => ({ value: c.id, label: c.name }))}
          />
        ) : tab === 'items' ? (
          <>
            <Select
              allowClear
              aria-label="Чьи позиции"
              style={{ width: 210 }}
              placeholder="Чьи: все"
              value={holderKind}
              onChange={(v?: 'mol' | 'contractor') => update({ hkind: v ?? null, page: null })}
              options={[
                { value: 'mol', label: 'МОЛ (СУ-10)' },
                { value: 'contractor', label: 'Подрядчики' },
              ]}
            />
            <MaterialTypeSelect value={type} counts={itemsData?.typeCounts} onChange={(v) => update(typeFilterPatch(v))} />
          </>
        ) : null}
      </Space>
      {unmatched.length ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message={
            <span>
              В приёмках перемещений есть строки, не сопоставленные с заявкой — по ним остатки не перенесены:{' '}
              {unmatched.map((u) => (
                <a key={u.transferId} style={{ marginRight: 8 }} onClick={() => openTransfer(u.transferId)}>
                  П-{u.displayId} ({u.lines})
                </a>
              ))}
            </span>
          }
        />
      ) : null}
      {tab === 'sites' ? (
        <WarehouseSitesTab
          date={holderDate}
          q={q}
          siteIds={siteIds}
          started={!!startDate}
          canMove={canCreate && holderDate === mskToday()}
          onMove={(siteId, from) => setForm({ fromSiteId: siteId, from })}
          onOpenMaterials={(siteId, holder) =>
            holder ? openHolder(holder, siteId) : update({ tab: 'items', site: siteId, q: null, hkind: null, page: null })
          }
        />
      ) : tab === 'items' ? (
        <ResponsiveTable<WarehousePosition>
          items={itemsData?.items ?? []}
          loading={items.isLoading}
          rowKey={(r) => `${r.holder.holder}|${r.site.id}|${r.key}`}
          columns={itemColumns}
          scrollX={isPeriod ? 1550 : 1035}
          emptyText={startDate ? 'Нет позиций' : 'Учёт ещё не начат'}
          pagination={{
            current: page,
            pageSize: PAGE,
            total: itemsData?.total ?? 0,
            showSizeChanger: false,
            showTotal: (t) => `Позиций: ${t}`,
          }}
          onChange={(p) => update({ page: p.current && p.current > 1 ? String(p.current) : null })}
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
      ) : (
        <ResponsiveTable<WarehouseHolderRow>
          items={holdersData?.items ?? []}
          loading={holders.isLoading}
          rowKey="holder"
          columns={holderColumns}
          scrollX={HOLDERS_MIN_WIDTH}
          onRowClick={(r) => openHolder(r.holder)}
          emptyText={startDate ? 'Ни у кого ничего не числится' : 'Учёт ещё не начат'}
          pagination={{
            current: page,
            pageSize: PAGE,
            total: holdersData?.total ?? 0,
            showSizeChanger: false,
            showTotal: (t) => `Всего: ${t}`,
          }}
          onChange={(p) => update({ page: p.current && p.current > 1 ? String(p.current) : null })}
          cardRender={(r) => (
            <div>
              <Typography.Text strong>{r.name}</Typography.Text>
              <div>
                {r.positions} {plural(r.positions, 'позиция', 'позиции', 'позиций')} на учёте ·{' '}
                {r.sites.map((s) => s.code).join(', ') || '—'}
              </div>
              {r.inTransitOut.length ? <div>Отправлено (в пути): {r.inTransitOut.map((t) => `П-${t.displayId}`).join(', ')}</div> : null}
              {r.inTransitIn.length ? <div>Ожидается (в пути): {r.inTransitIn.map((t) => `П-${t.displayId}`).join(', ')}</div> : null}
              {accountsText(r.accounts) ? (
                <div>
                  Учётка: <AccountsCell accounts={r.accounts} inline />
                </div>
              ) : null}
            </div>
          )}
        />
      )}
      <Typography.Text type="secondary" style={{ display: 'block', marginTop: 8, fontSize: 12 }}>
        Числится = остаток на начало (ноль или загрузка) + приёмки на человека или подрядчика + получено − передано
        перемещениями. Вывоз с объекта и расход на работы остаток не уменьшают. Пока груз в пути, он числится на
        отправителе.
      </Typography.Text>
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
                Заявка П-{card.displayId} отправлена на согласование · <a onClick={() => openTransfer(card.id)}>открыть</a>
              </span>,
            );
          }}
        />
      ) : null}
      {startOpen ? (
        <StartDateModal current={startDate} onCancel={() => setStartOpen(false)} onOk={(d) => setStart(d)} />
      ) : null}
    </StickyPageHeader>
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
