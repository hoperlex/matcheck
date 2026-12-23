import type { MouseEvent, ReactNode } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Alert, Button, Card, Input, Popconfirm, Space, Tag, Tooltip, Typography, message } from 'antd';
import {
  ApartmentOutlined,
  CheckSquareOutlined,
  DeleteOutlined,
  EditOutlined,
  ExclamationCircleOutlined,
  EyeOutlined,
  LinkOutlined,
  ShareAltOutlined,
  UndoOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  BulkDeleteResponse,
  Counterparty,
  DispatcherBulkCheckResponse,
  CustomerCounterparty,
  DeliveryListResponseSchema,
  Site,
} from '@matcheck/contracts';
import {
  DELIVERY_PURPOSE_FILTER_LABELS,
  DELIVERY_PURPOSE_FILTER_VALUES,
  DELIVERY_SOFT_DELETE_STATUSES,
  parseDeliveryPurposeFilter,
  type DeliveryPurposeFilterValue,
} from '@matcheck/contracts';
import type { z } from 'zod';
import type { ColumnsType, TableRowSelection } from 'antd/es/table/interface';
import dayjs from 'dayjs';
import { ApiError, api } from '../../services/api';
import { hardDeleteDelivery, markDeletion, unmarkDeletion } from '../../services/deliveries';
import { useAuthStore } from '../../stores/auth';
import { usePermissions } from '../../shared/hooks/usePermissions';
import { ResponsiveTable } from '../../shared/ui/ResponsiveTable';
import {
  StatusIconsCell,
  StatusLegend,
  ReviewStatusIcon,
  DispatcherStatusIcon,
} from '../../shared/ui/operationStatusIcon';
import { operationsRowClass } from '../../shared/utils/operationsRowHighlight';
import { StickyPageHeader } from '../../shared/ui/StickyPageHeader';
import { ListFilters, type ListFiltersValue } from '../../shared/ui/ListFilters';
import { FilterSelect } from '../../shared/ui/FilterSelect';
import { ActiveFilterChips, type ActiveFilterChip } from '../../shared/ui/ActiveFilterChips';
import { PageTabs, type PageTabItem } from '../../shared/ui/PageTabs';
import { useBulkSelection } from '../../shared/ui/useBulkSelection';
import { BulkActionInline } from '../../shared/ui/BulkActionInline';
import { LegendOrBulkBar } from '../../shared/ui/LegendOrBulkBar';
import {} from '../../shared/ui/tableSorters';
import { PendingDeletionTag } from '../../shared/ui/PendingDeletionTag';
import { TransferTag } from '../../shared/ui/TransferTag';
import { formatMoneyRu } from '../../shared/utils/formatRu';
import {
  edoHeaderSumLabel,
  edoListHint,
  edoListSourceLabel,
  edoNumbersText,
  listSums,
} from '../../shared/utils/edoSummaryView';
import { shortenCounterpartyName } from '../../shared/utils/companyShortName';
import { partyCell } from '../../shared/ui/documentPartyColumns';
import { externalColumnFilter } from '../../shared/ui/ColumnFilterWindow';
import { useStatusFilterOptions } from '../../shared/hooks/useStatusFilterOptions';
import { parseCsvIds, toCsvIds } from '../../shared/utils/csvIds';
// directoryFilterMap (ИНН-маппинг customer_counterparties → operational
// counterparties) больше не нужен — фильтрация переехала на сервер.
import {
  DELIVERY_FEATURE_VALUES,
  FEATURE_VALUES,
  ShipmentFeatureFilters,
  type OperationFeature,
} from '../shipments/ShipmentFeatureFilters';
import { DeliveryViewModal, type DeliveryViewData } from './DeliveryViewModal';
import { useSyncGlobalFilters } from '../../shared/hooks/useSyncGlobalFilters';
import { ShareLinkModal } from '../../components/ShareLinkModal';
import { OperationsRowLegend } from '../operations/OperationsRowLegend';
import { BulkEdoLinkFlow } from './BulkEdoLinkFlow';
import { bulkEdoLinkBlock } from './bulkEdoLinkBlock';
import {
  buildGroupedRows,
  deliveriesCount,
  groupJoinPlan,
  groupLeaveBlock,
  isGroupHead,
  withGroupRows,
  type GroupHeadRow,
} from './deliveryGroupRows';
import { DeliveryGroupHeader } from './DeliveryGroupHeader';
import { DeliveryGroupStyle, DeliveryGroupToggle, gutterCellClass } from './DeliveryGroupGutter';
import { DeliveryGroupModal } from './DeliveryGroupModal';
import { GroupEdoLinkFlow } from './GroupEdoLinkFlow';
import { useCollapsedDeliveryGroups, useDeliveryGroupMutations } from './useDeliveryGroups';
import {
  dispatcherBulkPlan,
  dispatcherBulkResult,
  dispatcherConfirmTitle,
  dispatcherCountsOf,
} from './dispatcherBulk';
import {
  hasOperationsFilters,
  operationsListQuery,
  parseEntry,
  withoutOperationsFilters,
} from '../operations/operationsQuery';
import {
  formatDocumentsShort,
  sumDocumentTotals,
} from '../../shared/utils/operationDocumentsSummary';
import { sourceKindLabel } from '../../shared/utils/sourceKindLabel';
import { contractorFilterOptions } from '../shared/contractorFilterOptions';
import { useSupplierFilterOptions } from '../shared/useSupplierFilterOptions';

type List = z.infer<typeof DeliveryListResponseSchema>;
type Row = List['items'][number];
/** Строка таблицы: приёмка или строка группы над её приёмками. */
type TableRow = Row | GroupHeadRow;

export { bulkEdoLinkBlock };

// Статусы, для которых вместо hard-delete показываем «Пометить на удаление»,
// берём из @matcheck/contracts — общий источник с сервером (см. statuses.ts).

// Пункты «Признака приёмки»: подписи как в теге карточки, без номеров «1 …»
// из её выбора; последним — «Не указан».
const PURPOSE_FILTER_OPTIONS = DELIVERY_PURPOSE_FILTER_VALUES.map((value) => ({
  value,
  label: DELIVERY_PURPOSE_FILTER_LABELS[value],
}));

const ARRIVAL_DATE_FMT = new Intl.DateTimeFormat('ru-RU', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

function formatArrival(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return ARRIVAL_DATE_FMT.format(d).replace(',', '');
}

// Σ qty × price по позициям, где price задан. Если ни у одной позиции нет
// цены — возвращаем null, чтобы UI показал «—», а не нолик.
function deliveryItemsTotal(items: Row['items'] | undefined): number | null {
  if (!items?.length) return null;
  let sum = 0;
  let hasAny = false;
  for (const it of items) {
    const price = it.price !== null && it.price !== '' ? Number(it.price) : null;
    if (price === null || !Number.isFinite(price)) continue;
    const qtyRaw = it.qtyActual ?? it.qtyPlanned;
    const qty = qtyRaw !== null && qtyRaw !== '' ? Number(qtyRaw) : null;
    if (qty === null || !Number.isFinite(qty)) continue;
    sum += qty * price;
    hasAny = true;
  }
  return hasAny ? sum : null;
}

function deliveryItemsVatSum(items: Row['items'] | undefined): number | null {
  if (!items?.length) return null;
  let sum = 0;
  let hasAny = false;
  for (const it of items) {
    if (it.vatSum === null || it.vatSum === '') continue;
    const v = Number(it.vatSum);
    if (!Number.isFinite(v)) continue;
    sum += v;
    hasAny = true;
  }
  return hasAny ? sum : null;
}

/** Факт приёмки — Σ по строкам, как было в колонках до ЭДО. */
function factSums(r: Row): { exVat: number | null; vat: number | null } {
  return {
    exVat: r.itemsTotal ?? deliveryItemsTotal(r.items),
    vat: r.itemsVatSum ?? deliveryItemsVatSum(r.items),
  };
}

/**
 * Сумма в колонке списка. С УПД из ЭДО — по ЭДО (edoSummary.list) с меткой
 * источника и фактом приёмки в подсказке; без ЭДО — факт, как раньше. Те же
 * цифры уходят в выгрузку Excel.
 */
function ListSumCell({ row, field }: { row: Row; field: 'exVat' | 'vat' }) {
  const fact = factSums(row);
  const money = formatMoneyRu(listSums(row.edoSummary, fact)[field]);
  const label = edoListSourceLabel(row.edoSummary);
  if (!label || !row.edoSummary) return <>{money}</>;
  return (
    <Tooltip title={edoListHint(row.edoSummary, fact)}>
      <span>
        {money}
        <div>
          <Typography.Text type="secondary" style={{ fontSize: 11 }}>
            {label}
          </Typography.Text>
        </div>
      </span>
    </Tooltip>
  );
}

export function DeliveriesHistory({
  onOpen,
  tabs,
  activeTab,
  onTabChange,
  filtersExtra,
  showGroups = false,
}: {
  onOpen: (id: string) => void;
  tabs?: PageTabItem[];
  activeTab?: string;
  onTabChange?: (key: string) => void;
  filtersExtra?: ReactNode;
  /**
   * Группы приёмок (рейсы одной поставки): скобка слева, строка группы,
   * «Объединить в группу». Включает только «Принятые» в Операциях — список у
   * инспектора (KppPage) остаётся прежним.
   */
  showGroups?: boolean;
}) {
  const queryClient = useQueryClient();
  const [deleteErrors, setDeleteErrors] = useState<Record<string, string>>({});
  const [reasonDraft, setReasonDraft] = useState<Record<string, string>>({});
  const [viewData, setViewData] = useState<DeliveryViewData | null>(null);
  const [shareId, setShareId] = useState<string | null>(null);
  const [params, setParams] = useSearchParams();
  const authUser = useAuthStore((s) => s.user);
  const isAdmin = authUser?.role === 'admin';
  // Подрядчик: read-only + справочники закрыты (403). Не грузим справочные
  // запросы и берём имена из DTO; фильтры/действия записи скрыты.
  const isContractor = authUser?.role === 'contractor';

  // Действия — по матрице, а не по имени роли. Ссылка-шаринг спрашивается
  // отдельной возможностью: у неё свой allow-list, и выданная правка её не
  // открывает (см. route-map, operations.share.manage).
  const { can, hasCapability } = usePermissions();
  const canEdit = can('operations.deliveries', 'edit');
  const canDelete = can('operations.deliveries', 'delete');
  // Отметка проверки: бейдж в таблице и легенда — по ячейке матрицы, а не по
  // имени роли. Роль без базовых прав (наблюдатель) получает отметку только
  // выданной галочкой, и перечислять её поимённо здесь было бы вторым списком
  // прав, расходящимся с матрицей. Для admin/manager/monitor результат прежний:
  // у первого права полные, у двух других review есть в дефолте.
  const canReview = can('operations.deliveries', 'review');
  // Ячейка И возможность: создание ссылки помечено operations.*:edit, а список
  // ссылок — always. Спрашивая одну возможность, мы оставили бы кнопку
  // менеджеру со снятым edit — и создание вернуло бы 403.
  const canShare = canEdit && hasCapability('operations.share.manage');
  // Признак «УПД из ЭДО/СБИС» — тем, кому привязки ЭДО видны в карточке (та же
  // возможность, что у чипов). Сервер без неё параметр игнорирует, поэтому и
  // разбор адреса ниже его выкидывает: фильтр не действует — и не виден.
  const deliveryFeatures = hasCapability('operations.edit.link_source')
    ? DELIVERY_FEATURE_VALUES
    : FEATURE_VALUES;
  // Одна УПД из ЭДО — к нескольким отмеченным приёмкам: та же пара «ячейка +
  // возможность», что у кнопки «+ УПД из ЭДО» в карточке.
  const canLinkUpd = canEdit && hasCapability('operations.edit.link_source');

  // Две вкладки: «Активные» (включая приёмки без УПД) и «Корзина».
  // URL: trash=1 — корзина. Поиск «Без документа» доступен через
  // селект «Статус» как псевдо-значение no_document.
  type View = 'active' | 'trash';
  const view: View = params.get('trash') === '1' ? 'trash' : 'active';
  const isTrash = view === 'trash';
  // Группы приёмок — действие «Проверять», как «Диспетчер»: по умолчанию у
  // менеджера и мониторинга, админ всегда. В корзине групп нет (удалённая
  // приёмка из группы выходит).
  const canGroup = canReview;
  const groupsOn = showGroups && canGroup && !isTrash;

  // «Признаки» в Принятых приёмках — повторяющиеся ?feature=A&feature=B.
  // Симметрично с ShipmentsHistory: повторяющиеся ключи через
  // URLSearchParams.getAll/append, CSV не использую (имена короткие, но
  // оставляем единообразие). Невалидные значения из URL отбрасываются.
  const FEATURE_SET = new Set<string>(deliveryFeatures);
  const urlFeatures = params
    .getAll('feature')
    .filter((v): v is OperationFeature => FEATURE_SET.has(v));

  type ExtraFilters = {
    status: string | null;
    // Короткий id приёмки (колонка «id»). Строка — это то, что набрано в
    // поле; на сервер уходит как ?displayId=N (точное совпадение).
    displayId: string;
    plate: string;
    features: OperationFeature[];
    // «Признак приёмки» — повторяющиеся ?purpose=A&purpose=B, ИЛИ между ними.
    // Ключ тот же, что у «Типа отгрузки»: у каждой вкладки «Операций» своё
    // значение (OPERATIONS_TAB_KEYS), чужое из адреса отбрасывается разбором.
    purposes: DeliveryPurposeFilterValue[];
    // ?nophoto=1 — deep-link из дашборда «Статистика». В UI селекта нет,
    // ради единственного use-case городить отдельный псевдо-статус
    // (как было с no_document) избыточно. Сбрасывается ручной очисткой URL.
    nophoto: boolean;
    // Порог «давно без фото» (часы) из плашки «Требует внимания».
    nophotoOlderHours: string | null;
    // Фильтр по отметке проверки (менеджмент): approved|issues|none.
    reviewState: string | null;
    // Фильтр по этапам диспетчера (те же роли): none|upd_present|verified|checked.
    dispatcherCheck: string | null;
    // Вид операции: ручной внос / с машиной (null — все). В URL — ?entry=.
    entry: 'manual' | 'vehicle' | null;
    // Диапазон даты прибытия — дни (YYYY-MM-DD), пустая строка = граница не
    // задана. В URL это ?dfrom=/?dto= — короче и читаемее ISO; конверсия в
    // ISO-границы для сервера живёт в queryFn (см. arrivedFrom/arrivedTo).
    dateFrom: string;
    dateTo: string;
  };
  const filters: ListFiltersValue & ExtraFilters = {
    contractorIds: parseCsvIds(params.get('contractor')),
    supplierIds: parseCsvIds(params.get('supplier')),
    siteIds: parseCsvIds(params.get('site')),
    q: params.get('q') ?? '',
    status: params.get('status'),
    // ?id= — короткий человекочитаемый id; модалки ходят по ?delivery=<uuid>,
    // так что ключ свободен.
    displayId: params.get('id') ?? '',
    plate: params.get('plate') ?? '',
    features: urlFeatures,
    purposes: parseDeliveryPurposeFilter(params.getAll('purpose')),
    nophoto: params.get('nophoto') === '1',
    nophotoOlderHours: params.get('nophotoHours'),
    reviewState: params.get('review'),
    dispatcherCheck: params.get('dispatcher'),
    entry: parseEntry(params.get('entry')),
    dateFrom: params.get('dfrom') ?? '',
    dateTo: params.get('dto') ?? '',
  };

  const updateFilters = (patch: Partial<ListFiltersValue & ExtraFilters>) => {
    const next = new URLSearchParams(params);
    const apply = (key: string, val: string | null | undefined) => {
      if (val) next.set(key, val);
      else next.delete(key);
    };
    if ('contractorIds' in patch) apply('contractor', toCsvIds(patch.contractorIds));
    if ('supplierIds' in patch) apply('supplier', toCsvIds(patch.supplierIds));
    if ('siteIds' in patch) apply('site', toCsvIds(patch.siteIds));
    if ('q' in patch) apply('q', patch.q);
    if ('status' in patch) apply('status', patch.status);
    if ('displayId' in patch) apply('id', patch.displayId);
    if ('plate' in patch) apply('plate', patch.plate);
    if ('features' in patch) {
      next.delete('feature');
      for (const f of patch.features ?? []) next.append('feature', f);
    }
    if ('purposes' in patch) {
      next.delete('purpose');
      for (const p of patch.purposes ?? []) next.append('purpose', p);
    }
    // nophoto приходит дип-линком из «Статистики»; писать его панель не умела
    // вовсе, поэтому снять фильтр можно было только правкой адреса.
    if ('nophoto' in patch) apply('nophoto', patch.nophoto ? '1' : null);
    if ('nophotoOlderHours' in patch) apply('nophotoHours', patch.nophotoOlderHours);
    if ('reviewState' in patch) apply('review', patch.reviewState);
    if ('dispatcherCheck' in patch) apply('dispatcher', patch.dispatcherCheck);
    if ('entry' in patch) apply('entry', patch.entry);
    if ('dateFrom' in patch) apply('dfrom', patch.dateFrom);
    if ('dateTo' in patch) apply('dto', patch.dateTo);
    setParams(next, { replace: true });
  };

  // «Липкие» фильтры между разделами — см. useSyncGlobalFilters.
  useSyncGlobalFilters({
    current: {
      contractorIds: filters.contractorIds,
      supplierIds: filters.supplierIds,
      siteIds: filters.siteIds,
    },
    apply: (next) =>
      updateFilters({
        contractorIds: next.contractorIds,
        supplierIds: next.supplierIds,
        siteIds: next.siteIds,
      }),
  });

  // setView был выпилен — переключатель «Удалённые» теперь живёт в шапке
  // KppPage. Здесь читаем только URL для запроса /deliveries?trash=1.

  // ─── server-side pagination ─────────────────────────────────────────
  // page хранится в URL (?page=N) — переживает F5, можно share by link.
  // pageSize фиксированный 50 (см. ETAP 1 в plan-discussion). Стрелки
  // сортировки в колонках убраны: серверный ORDER BY displayId DESC
  // не должен спорить с visual hint «можно отсортировать»; на серверной
  // пагинации клиентская сортировка в рамках страницы стала бы
  // UX-ловушкой.
  const PAGE_SIZE = 50;
  const pageRaw = Number.parseInt(params.get('page') ?? '1', 10);
  const page = Number.isFinite(pageRaw) && pageRaw >= 1 ? pageRaw : 1;
  const setPage = (next: number) => {
    const np = new URLSearchParams(params);
    if (next <= 1) np.delete('page');
    else np.set('page', String(next));
    setParams(np, { replace: true });
  };
  const offset = (page - 1) * PAGE_SIZE;

  // queryKey включает ВСЕ параметры, влияющие на серверный фильтр и
  // пагинацию. При смене любого — React Query делает новый запрос,
  // existing invalidateQueries({ queryKey: ['deliveries'] }) по префиксу
  // продолжит работать.
  const listQueryKey = [
    'deliveries',
    view,
    page,
    PAGE_SIZE,
    groupsOn ? 'grouped' : 'plain',
    {
      contractor: filters.contractorIds.join(','),
      supplier: filters.supplierIds.join(','),
      site: filters.siteIds.join(','),
      q: filters.q,
      displayId: filters.displayId,
      plate: filters.plate,
      features: filters.features.join(','),
      purposes: filters.purposes.join(','),
      status: filters.status,
      nophoto: filters.nophoto,
      nophotoHours: filters.nophotoOlderHours,
      review: filters.reviewState,
      dispatcher: filters.dispatcherCheck,
      entry: filters.entry,
      dateFrom: filters.dateFrom,
      dateTo: filters.dateTo,
    },
  ] as const;
  const list = useQuery({
    queryKey: listQueryKey,
    queryFn: () => {
      // Тот же сборщик, что у «Экспорт Excel»: выгрузка обязана повторять
      // таблицу, а не собирать свой урезанный набор фильтров.
      const qs = operationsListQuery(filters, { kind: 'delivery', trash: view === 'trash' });
      // Группы — только таблице: выгрузка в Excel идёт тем же сборщиком без них.
      if (groupsOn) qs.set('grouped', '1');
      qs.set('limit', String(PAGE_SIZE));
      qs.set('offset', String(offset));
      return api.get<List>(`/deliveries?${qs.toString()}`);
    },
    placeholderData: keepPreviousData,
  });

  // Операционная таблица counterparties — нужна для:
  //   1) резолва имён в колонках «Подрядчик»/«Поставщик» (FK операций
  //      ссылаются именно на неё);
  //   2) маппинга «id справочника заказчика → set операционных id по ИНН»,
  //      см. ниже directoryFilterMap.
  // Опции селектов фильтра берутся из заказчиковских справочников
  // (customer_counterparties / suppliers) — это то, что пользователь видит
  // на вкладках Справочников.
  const counterpartiesQuery = useQuery({
    queryKey: ['counterparties', { limit: 5000 }],
    queryFn: () => api.get<{ items: Counterparty[]; total: number }>('/counterparties?limit=5000'),
    enabled: !isContractor,
  });
  const customerCounterpartiesQuery = useQuery({
    queryKey: ['customer-counterparties', 'all'],
    queryFn: () =>
      api.get<{ items: CustomerCounterparty[]; total: number }>(
        '/customer-counterparties?limit=5000',
      ),
    enabled: !isContractor,
  });
  // Одна строка на поставщика: дубли справочника с ошибочным ИНН — внутри неё.
  const supplierFilter = useSupplierFilterOptions({ enabled: !isContractor });
  const sitesQuery = useQuery({
    queryKey: ['sites', { activeOnly: true, limit: 200 }],
    queryFn: () => api.get<{ items: Site[]; total: number }>('/sites?activeOnly=true&limit=200'),
    enabled: !isContractor,
  });
  const clearErr = (id: string) => {
    setDeleteErrors((prev) => {
      if (!(id in prev)) return prev;
      const { [id]: _removed, ...rest } = prev;
      return rest;
    });
  };

  // Окончательное удаление: оптимистично убираем строку из активного списка (для draft/not_filled)
  // или из корзины (для уже помеченных). Откат — при ошибке.
  const hardDel = useMutation({
    mutationFn: (id: string) => hardDeleteDelivery(id),
    retry: (failureCount, err) => {
      if (failureCount >= 2) return false;
      if (err instanceof ApiError && err.status >= 400 && err.status < 500) return false;
      return true;
    },
    onMutate: async (id: string) => {
      clearErr(id);
      await queryClient.cancelQueries({ queryKey: ['deliveries'] });
      const snapshots = queryClient.getQueriesData<List>({ queryKey: ['deliveries'] });
      queryClient.setQueriesData<List>({ queryKey: ['deliveries'] }, (old) => {
        if (!old || !Array.isArray(old.items)) return old;
        return { ...old, items: old.items.filter((x) => x.id !== id) };
      });
      message.success('Приёмка удалена');
      return { snapshots };
    },
    onError: (err: Error, id, ctx) => {
      const snapshots = (
        ctx as { snapshots?: Array<[readonly unknown[], List | undefined]> } | undefined
      )?.snapshots;
      if (snapshots) {
        for (const [key, value] of snapshots) {
          queryClient.setQueryData(key, value);
        }
      }
      setDeleteErrors((prev) => ({ ...prev, [id]: err.message }));
      message.error(err.message);
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['deliveries'] });
      void queryClient.invalidateQueries({ queryKey: ['reports', 'operations-counters'] });
      void queryClient.invalidateQueries({ queryKey: ['source-documents'] });
    },
  });

  // Пометить на удаление: на активной вкладке убираем строку (она «уехала» в корзину),
  // полную инвалидизацию делаем в onSettled.
  const markDel = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string | null }) => markDeletion(id, reason),
    onMutate: async ({ id }) => {
      clearErr(id);
      await queryClient.cancelQueries({ queryKey: ['deliveries', 'active'] });
      const prev = queryClient.getQueryData<List>(['deliveries', 'active']);
      queryClient.setQueryData<List>(['deliveries', 'active'], (old) => {
        if (!old || !Array.isArray(old.items)) return old;
        return { ...old, items: old.items.filter((x) => x.id !== id) };
      });
      message.success('Помечено на удаление');
      return { prev };
    },
    onError: (err: Error, { id }, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(['deliveries', 'active'], ctx.prev);
      setDeleteErrors((prev) => ({ ...prev, [id]: err.message }));
      message.error(err.message);
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['deliveries'] });
      void queryClient.invalidateQueries({ queryKey: ['reports', 'operations-counters'] });
    },
  });

  // Восстановить: из корзины убираем строку, активная вкладка дополнит её при invalidate.
  const unmarkDel = useMutation({
    mutationFn: (id: string) => unmarkDeletion(id),
    onMutate: async (id) => {
      clearErr(id);
      await queryClient.cancelQueries({ queryKey: ['deliveries', 'trash'] });
      const prev = queryClient.getQueryData<List>(['deliveries', 'trash']);
      queryClient.setQueryData<List>(['deliveries', 'trash'], (old) => {
        if (!old || !Array.isArray(old.items)) return old;
        return { ...old, items: old.items.filter((x) => x.id !== id) };
      });
      message.success('Пометка снята');
      return { prev };
    },
    onError: (err: Error, id, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(['deliveries', 'trash'], ctx.prev);
      setDeleteErrors((prev) => ({ ...prev, [id]: err.message }));
      message.error(err.message);
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['deliveries'] });
      void queryClient.invalidateQueries({ queryKey: ['reports', 'operations-counters'] });
    },
  });

  // Массовый выбор. Набор кнопок в bulk-bar зависит от вкладки:
  //  - Активные: «Пометить N на удаление»;
  //  - Удалённые (trash): «Восстановить N» + «Удалить N навсегда».
  // Bulk-bar живёт в PageTabs.tabBarExtraContent — занимает зарезервированное
  // место в шапке, не сдвигает таблицу при появлении/исчезновении.
  const bulk = useBulkSelection<TableRow>((r) => r.id);
  const handleBulkSuccess = (res: BulkDeleteResponse, okMsg: string) => {
    bulk.clear();
    if (res.deleted.length > 0) message.success(`${okMsg}: ${res.deleted.length}`);
    if (res.skipped.length > 0) {
      message.warning(`Пропущено ${res.skipped.length}: ${bulkSkipMessage(res.skipped)}`);
    }
    void queryClient.invalidateQueries({ queryKey: ['deliveries'] });
  };
  const bulkMark = useMutation({
    mutationFn: (ids: string[]) =>
      api.post<BulkDeleteResponse>('/deliveries/bulk-mark-deletion', { ids }),
    onSuccess: (res) => handleBulkSuccess(res, 'Помечено на удаление'),
    onError: (err: Error) => message.error(err.message),
  });
  const bulkUnmark = useMutation({
    mutationFn: (ids: string[]) =>
      api.post<BulkDeleteResponse>('/deliveries/bulk-unmark-deletion', { ids }),
    onSuccess: (res) => handleBulkSuccess(res, 'Восстановлено'),
    onError: (err: Error) => message.error(err.message),
  });
  const bulkHard = useMutation({
    mutationFn: (ids: string[]) =>
      api.post<BulkDeleteResponse>('/deliveries/bulk-hard-delete', { ids }),
    onSuccess: (res) => handleBulkSuccess(res, 'Удалено навсегда'),
    onError: (err: Error) => message.error(err.message),
  });
  // «Диспетчер» разом: у всей группы (строка группы) или у отмеченных строк.
  const bulkDispatcher = useMutation({
    mutationFn: (v: { ids: string[]; checked: boolean; from: string }) =>
      api.post<DispatcherBulkCheckResponse>('/deliveries/bulk-dispatcher-check', {
        ids: v.ids,
        checked: v.checked,
      }),
    onSuccess: (res, v) => {
      const { success, warning } = dispatcherBulkResult(res, v.checked);
      if (success) message.success(success);
      if (warning) message.warning(warning);
      if (v.from === 'selected') bulk.clear();
      void queryClient.invalidateQueries({ queryKey: ['deliveries'] });
    },
    onError: (err: Error) => message.error(err.message),
  });
  const dispatchingFrom = (from: string) =>
    bulkDispatcher.isPending && bulkDispatcher.variables?.from === from;

  const items = list.data?.items ?? [];
  // Отмеченные строки: выбор сбрасывается при листании, поэтому все они — на
  // текущей странице.
  const selectedRows = items.filter((r) => bulk.selectedIds.has(r.id));
  const bulkEdoBlocked = bulkEdoLinkBlock(selectedRows);
  const selectedDispatcherPlan = dispatcherBulkPlan(dispatcherCountsOf(selectedRows));
  const [bulkEdoOpen, setBulkEdoOpen] = useState(false);

  // ─── группы приёмок ───────────────────────────────────────────────
  const { collapsed, toggle: toggleCollapsed } = useCollapsedDeliveryGroups();
  const grouped = useMemo(
    () => (groupsOn ? buildGroupedRows(items, collapsed) : null),
    [groupsOn, items, collapsed],
  );
  const tableItems: TableRow[] = grouped?.rows ?? items;
  const groupMutations = useDeliveryGroupMutations();
  const joinPlan = groupJoinPlan(selectedRows);
  const leaveBlocked = groupLeaveBlock(selectedRows);
  const [groupModal, setGroupModal] = useState<{
    groupId: string | null;
    siteId: string;
    initial: Row[];
  } | null>(null);
  const [groupLinkId, setGroupLinkId] = useState<string | null>(null);
  // Свернуть — значит и снять отметки со скрытых приёмок: невидимое не должно
  // уйти в массовое действие.
  const toggleGroup = (head: GroupHeadRow) => {
    if (!head.collapsed) head.visibleIds.forEach((id) => bulk.remove(id));
    toggleCollapsed(head.group.id);
  };
  const siteNameOf = (head: GroupHeadRow): string | null =>
    items.find((r) => head.visibleIds.includes(r.id))?.siteName ??
    sitesMap.get(head.group.siteId) ??
    null;
  const leaveSelected = () =>
    groupMutations.leave.mutate(
      selectedRows.filter((r) => r.deliveryGroup).map((r) => r.id),
      {
        onSuccess: (res) => {
          message.success(
            `Из группы убрано: ${deliveriesCount(res.removed.length)}${
              res.dissolvedGroupIds.length ? ' — группа, где осталась одна приёмка, распущена' : ''
            }`,
          );
          bulk.clear();
        },
        onError: (err: Error) => message.error(err.message),
      },
    );
  const dissolveGroup = (groupId: string) =>
    groupMutations.dissolve.mutate(groupId, {
      onSuccess: () => message.success('Группа распущена'),
      onError: (err: Error) => message.error(err.message),
    });
  const renderGroupHead = (head: GroupHeadRow, wrap = false) => (
    <DeliveryGroupHeader
      head={head}
      siteName={siteNameOf(head)}
      canGroup={canGroup}
      canLinkUpd={canLinkUpd}
      canDispatch={canReview}
      wrap={wrap}
      onLink={() => setGroupLinkId(head.group.id)}
      onEdit={() =>
        setGroupModal({ groupId: head.group.id, siteId: head.group.siteId, initial: [] })
      }
      onDissolve={() => dissolveGroup(head.group.id)}
      // Все участники группы, а не только видимые на странице: отмечается
      // вся поставка. Неоформленные сервер пропустит.
      onDispatcher={(checked) =>
        bulkDispatcher.mutate({
          ids: head.group.members.map((m) => m.deliveryId),
          checked,
          from: head.group.id,
        })
      }
      dispatching={dispatchingFrom(head.group.id)}
      dissolving={
        groupMutations.dissolve.isPending && groupMutations.dissolve.variables === head.group.id
      }
    />
  );

  const counterpartiesMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const c of counterpartiesQuery.data?.items ?? []) m.set(c.id, c.name);
    return m;
  }, [counterpartiesQuery.data]);
  const sitesMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const s of sitesQuery.data?.items ?? []) m.set(s.id, `${s.code} · ${s.name}`);
    return m;
  }, [sitesQuery.data]);

  // Опции селектов «Подрядчик»/«Поставщик» — берём из заказчиковских
  // справочников (того, что видно во вкладках Справочники → Контрагенты /
  // Поставщики). id в URL фильтра — это id записи справочника, не FK операций.
  const contractorOptions = useMemo(
    () => contractorFilterOptions(customerCounterpartiesQuery.data?.items ?? []),
    [customerCounterpartiesQuery.data],
  );
  const supplierIdsShown = supplierFilter.normalize(filters.supplierIds);
  // Варианты воронки «Объект» — те же, что в поле панели (код · название).
  const siteOptions = useMemo(
    () =>
      (sitesQuery.data?.items ?? []).map((s) => ({ value: s.id, label: `${s.code} · ${s.name}` })),
    [sitesQuery.data],
  );
  const statusFilter = useStatusFilterOptions('delivery');
  // Раньше тут было buildInnMatchMap клиента — теперь ИНН-маппинг
  // делает сервер в /deliveries (см. expandCustomerCounterpartyToOpIds
  // в apps/api/src/routes/deliveries.ts). На клиенте остался только
  // counterpartiesMap (для отображения имён в колонках), его строим выше.

  const resolveContractor = (r: Row): { id: string | null; inherited: boolean } => {
    if (r.contractorId) return { id: r.contractorId, inherited: false };
    const sd = r.primarySourceDocument ?? null;
    return { id: sd?.contractorId ?? null, inherited: !!sd?.contractorId };
  };
  const resolveSite = (r: Row): { id: string | null; inherited: boolean } => {
    return { id: r.siteId, inherited: false };
  };
  // Имя поставщика: сначала старое прямое поле deliveries.supplier_id
  // → counterparties (legacy + ручной выбор), потом fallback на
  // sourceDocuments.supplierName, которое сервер сам COALESCE-резолвит
  // через suppliers + counterparties (см. routes/source-documents.ts).
  // Это симметрично resolveContractor выше: для новых распознанных УПД
  // поставщик пишется в source_documents.supplier_directory_id, а
  // deliveries.supplier_id остаётся NULL — без этого fallback колонка
  // «Поставщик» в таблице была пустой, хотя в карточке/мобиле имя есть.
  const resolveSupplierName = (r: Row): string | null => {
    // DTO-имя (сервер резолвит через JOIN) — приоритетно и работает без
    // справочников (нужно для роли contractor, у которой они закрыты).
    if (r.supplierName) return r.supplierName;
    if (r.supplierId) return counterpartiesMap.get(r.supplierId) ?? null;
    const sd = r.primarySourceDocument ?? null;
    return sd?.supplierName ?? null;
  };

  // Собираем готовый снимок для read-only Drawer: уже подставлены имена
  // подрядчика/объекта/поставщика и метаданные привязанного УПД. Drawer
  // сам не лезет в API — отрисовывает то, что мы передали.
  const buildViewData = (r: Row): DeliveryViewData => {
    const { id: contractorId } = resolveContractor(r);
    const { id: siteId } = resolveSite(r);
    const sd = r.primarySourceDocument ?? null;
    // Все связанные документы операции, а не только «основной»: у поставки из
    // нескольких УПД просмотр показывал номер одной бумаги и её сумму вместо
    // суммы по всем. Отвязанные (linked: false) сюда не входят — их место в
    // блоках материалов, а не в шапке.
    const linkedDocs = (r.sourceDocuments ?? []).filter((d) => d.linked);
    const short = formatDocumentsShort(linkedDocs);
    const kindLabel =
      short.kindLabel ?? (linkedDocs.length === 0 && sd ? sourceKindLabel(sd.kind) : null);
    const money = sumDocumentTotals(linkedDocs);
    // Фолбэк на «основной» документ нужен офлайн-снимку: сводки в нём нет.
    const fallbackSum =
      sd?.totalSum != null && sd.totalSum !== '' && Number.isFinite(Number(sd.totalSum))
        ? Number(sd.totalSum)
        : null;
    const totalSum = money ? money.total : linkedDocs.length === 0 ? fallbackSum : null;
    // С УПД из ЭДО номер и сумма — по ЭДО, как в шапке карточки.
    const edo = r.edoSummary;
    return {
      delivery: r,
      contractorName:
        r.contractorName ??
        (contractorId ? (counterpartiesMap.get(contractorId) ?? null) : null) ??
        sd?.contractorName ??
        null,
      supplierName: resolveSupplierName(r),
      siteName: r.siteName ?? (siteId ? (sitesMap.get(siteId) ?? null) : null),
      docNumber: edo ? edoNumbersText(edo, linkedDocs) : (short.numbers ?? sd?.docNumber ?? null),
      docKindLabel: edo ? 'УПД из ЭДО' : kindLabel,
      docTotalSum: edo ? edo.header.total : totalSum,
      docTotalLabel: edo ? edoHeaderSumLabel(edo) : 'Сумма',
    };
  };

  // Опции селекта «Статус» собираем из реальных данных и добавляем
  // псевдо-опцию «Без документа» — это не код статуса в БД, а способ
  // отфильтровать приёмки с пустым sourceDocumentIds.

  // Фильтры без своего контрола на панели: их задаёт только адрес (старая
  // ссылка, дип-линк из «Статистики»). Без чипа список молча сужается, и
  // понять причину нельзя — см. ActiveFilterChips.
  const hiddenFilterChips = useMemo(() => {
    const chips: ActiveFilterChip[] = [];
    if (filters.status) {
      const label =
        filters.status === 'no_document'
          ? 'Без документа'
          : (items.find((r) => r.status.code === filters.status)?.status.label ?? filters.status);
      chips.push({
        key: 'status',
        label: `Статус: ${label}`,
        onClear: () => updateFilters({ status: null }),
      });
    }
    if (filters.nophoto) {
      chips.push({
        key: 'nophoto',
        label: 'Без фото',
        onClear: () => updateFilters({ nophoto: false, nophotoOlderHours: null }),
      });
    }
    return chips;
  }, [filters.status, filters.nophoto, items]);

  // Клиентская filteredItems удалена — фильтрация полностью на сервере
  // (см. apps/api/src/routes/deliveries.ts: contractorIds/supplierIds/
  // siteIds/q/plate/features/nophoto/status в WHERE). items, что пришёл
  // из API уже отфильтрован и ограничен 50 строками текущей страницы.
  //
  // При смене любого фильтра — сбрасываем page=1 и selection (иначе
  // пользователь может «удалить выбранные строки» на странице 7,
  // забыв что они с прошлой выборки). useEffect ниже отслеживает
  // комбинированный ключ фильтров.
  const filterKey = `${filters.contractorIds.join(',')}|${filters.supplierIds.join(',')}|${filters.siteIds.join(',')}|${filters.q}|${filters.displayId}|${filters.plate}|${filters.features.join(',')}|${filters.purposes.join(',')}|${filters.status ?? ''}|${filters.nophoto ? '1' : ''}|${filters.reviewState ?? ''}|${filters.dispatcherCheck ?? ''}|${filters.entry ?? ''}|${filters.dateFrom}|${filters.dateTo}|${view}`;

  // Сброс страницы и выбора — только на РЕАЛЬНУЮ смену фильтра. Эффект с
  // массивом зависимостей срабатывает и на монтировании, и ссылка вида
  // ?page=4 открывалась первой страницей: коллега получал не тот экран,
  // которым с ним поделились.
  const lastFilterKey = useRef<string | null>(null);
  useEffect(() => {
    const first = lastFilterKey.current === null;
    lastFilterKey.current = filterKey;
    if (first) return;
    if (page !== 1) setPage(1);
    // Выбор относился к прежней выдаче: «Удалить выбранные» отправило бы id
    // строк, которых на экране уже нет.
    bulk.clear();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterKey]);

  // Возвращает блок кнопок действий в зависимости от вкладки, статуса и прав.
  const renderActions = (r: Row) => {
    // Право удаления спрашиваем у матрицы, а не у имени роли: администратор
    // может выдать «Удалять» во вкладке «Роли», и кнопки обязаны появиться.
    // Ограничения ниже (добить помеченное — только админ, восстановить — автор
    // пометки) остаются: это бизнес-правила, а не авторизация.
    if (!canDelete) return null;
    const errMsg = deleteErrors[r.id];
    const errIcon = errMsg ? (
      <Tooltip title={errMsg}>
        <ExclamationCircleOutlined style={{ color: '#ff4d4f' }} />
      </Tooltip>
    ) : null;

    if (isTrash) {
      const canUnmark = isAdmin || authUser?.id === r.pendingDeletionByUserId;
      return (
        <Space size={4} onClick={(e) => e.stopPropagation()}>
          {errIcon}
          {canUnmark && (
            <Tooltip title="Восстановить">
              <Button
                size="small"
                shape="circle"
                icon={<UndoOutlined />}
                onClick={() => unmarkDel.mutate(r.id)}
              />
            </Tooltip>
          )}
          {isAdmin && (
            <Popconfirm
              title="Удалить навсегда?"
              description="Запись, фото и связи с УПД будут стёрты. УПД вернётся в «Ожидаемые»."
              okText="Да, удалить"
              cancelText="Нет"
              okButtonProps={{ danger: true }}
              onConfirm={() => hardDel.mutate(r.id)}
            >
              <Tooltip title="Удалить навсегда">
                <Button danger size="small" shape="circle" icon={<DeleteOutlined />} />
              </Tooltip>
            </Popconfirm>
          )}
        </Space>
      );
    }

    // Активная вкладка.
    if (DELIVERY_SOFT_DELETE_STATUSES.has(r.status.code)) {
      return (
        <Space size={4} onClick={(e) => e.stopPropagation()}>
          {errIcon}
          <Popconfirm
            title="Пометить на удаление?"
            description={
              <Input.TextArea
                placeholder="Причина (необязательно)"
                rows={2}
                maxLength={500}
                value={reasonDraft[r.id] ?? ''}
                onChange={(e) => setReasonDraft((prev) => ({ ...prev, [r.id]: e.target.value }))}
              />
            }
            okText="Пометить"
            cancelText="Нет"
            onConfirm={() => {
              const reason = (reasonDraft[r.id] ?? '').trim() || null;
              markDel.mutate({ id: r.id, reason });
              setReasonDraft((prev) => {
                const { [r.id]: _removed, ...rest } = prev;
                return rest;
              });
            }}
          >
            <Tooltip title="Пометить на удаление">
              <Button danger size="small" shape="circle" icon={<DeleteOutlined />} />
            </Tooltip>
          </Popconfirm>
        </Space>
      );
    }

    // draft / not_filled — старое поведение hard-delete.
    return (
      <Space size={4} onClick={(e) => e.stopPropagation()}>
        {errIcon}
        <Popconfirm
          title="Удалить приёмку?"
          description="Запись, фото и связи с УПД будут удалены. УПД вернётся в «Ожидаемые»."
          okText="Да, удалить"
          cancelText="Нет"
          okButtonProps={{ danger: true }}
          onConfirm={() => hardDel.mutate(r.id)}
        >
          <Button danger size="small" shape="circle" icon={<DeleteOutlined />} />
        </Popconfirm>
      </Space>
    );
  };

  // Две кнопки слева от привычного блока «Удалить/Восстановить»:
  // 👁 — лёгкий Drawer-просмотр (фото + материалы read-only),
  // ✏ — переход в полный редактор (тот же путь что был у клика по строке).
  // Клик по строке оставлен как был — иконки появляются как дополнительный
  // путь, чтобы не ломать мышечную память.
  const renderViewEdit = (r: Row) => (
    <>
      <Tooltip title="Просмотр">
        <Button
          size="small"
          shape="circle"
          icon={<EyeOutlined />}
          onClick={() => setViewData(buildViewData(r))}
        />
      </Tooltip>
      {/* Правка — по матрице; ссылка-шаринг — по своей возможности: у неё
          отдельный allow-list, и выданный edit её не открывает. */}
      {canEdit && (
        <Tooltip title="Редактировать">
          <Button
            size="small"
            shape="circle"
            icon={<EditOutlined />}
            onClick={() => onOpen(r.id)}
          />
        </Tooltip>
      )}
      {canShare && (
        <Tooltip title="Поделиться ссылкой">
          <Button
            size="small"
            shape="circle"
            icon={<ShareAltOutlined />}
            onClick={() => setShareId(r.id)}
          />
        </Tooltip>
      )}
    </>
  );

  const renderStatusCell = (r: Row) => (
    <StatusIconsCell
      code={r.status.code}
      label={r.status.label}
      color={r.status.color}
      noDocument={r.sourceDocumentIds.length === 0}
      extra={
        <>
          {/* Разбор документа нашёл расхождение или подозрение. Признак берётся
              с сервера (docAttention) — тот же, что у фильтра «Требует
              проверки» и у колонки выгрузки. Считать его на клиенте по
              sourceDocuments нельзя: у приёмки сигнал бывает только в сверке
              фото, а её сводка в этот список не приезжает — строка попадала в
              фильтр, но выглядела чистой. */}
          {r.docAttention === true && (
            <Tooltip title="Разбор документа нашёл расхождение или подозрение — откройте приёмку">
              <WarningOutlined style={{ color: '#fa8c16' }} />
            </Tooltip>
          )}
          {/* УПД из ЭДО с тем же номером, а строк в ней больше, чем распознано:
              часть материалов могла не попасть в приёмку. Приходит только тем,
              кто видит ЭДО; построчно — в таблице материалов карточки. */}
          {r.edoRowsMore === true && (
            <Tooltip title="По ЭДО строк больше, чем в распознанном документе — откройте приёмку и сверьте материалы">
              <Tag color="orange" style={{ marginInlineEnd: 0, fontSize: 11, lineHeight: '16px', padding: '0 4px' }}>
                ЭДО: строк больше
              </Tag>
            </Tooltip>
          )}
          {/* Значок проверки — приходит в DTO только менеджменту (иначе null →
              значка нет). Расшифровка — в легенде сверху (showReview). */}
          <ReviewStatusIcon state={r.reviewState} />
          <TransferTag transfer={r.transfer} />
          <DispatcherStatusIcon
            checkedAt={r.dispatcherCheckedAt}
            verifiedAt={r.dispatcherVerifiedAt}
            verifiedStale={r.dispatcherVerifiedStale}
          />
          {isTrash ? (
            <PendingDeletionTag
              at={r.pendingDeletionAt}
              byEmail={r.pendingDeletionByUserEmail}
              reason={r.pendingDeletionReason}
            />
          ) : null}
        </>
      }
    />
  );

  // Легенда значков статуса: собираем реальные статусы из данных (code/label/
  // color), чтобы расшифровка всегда соответствовала столбцу «Статус».
  const legendStatuses = useMemo(() => {
    const seen = new Map<string, { code: string; label: string; color: string | null }>();
    for (const r of items) {
      if (!seen.has(r.status.code)) {
        seen.set(r.status.code, {
          code: r.status.code,
          label: r.status.label,
          color: r.status.color,
        });
      }
    }
    return Array.from(seen.values());
  }, [items]);

  // renderContractor убран вместе с колонкой «Подрядчик»: в списке это поле
  // почти всегда повторяло покупателя документа. resolveContractor остаётся —
  // он нужен не для показа, а для подбора подрядчика (см. вызовы ниже).
  const siteName = (r: Row): string => {
    const { id } = resolveSite(r);
    return r.siteName ?? (id ? sitesMap.get(id) : null) ?? '—';
  };
  // Карточка (узкий экран): одна строка с подсказкой. В таблице колонка
  // отдаёт строку, и ResponsiveTable переносит её до двух строк сам.
  const renderSite = (r: Row) => {
    const name = siteName(r);
    return (
      <Tooltip title={name} placement="topLeft">
        <span>{name}</span>
      </Tooltip>
    );
  };
  // Принимает Row, а не id, потому что нужен fallback на
  // sourceDocuments.supplierName для новых УПД (см. resolveSupplierName).
  const renderSupplierName = (r: Row) => {
    const name = resolveSupplierName(r);
    return name ? shortenCounterpartyName(name) : '—';
  };
  // Та же цепочка источников, что в resolveSupplierName, но с ИНН второй
  // строкой. ИНН подставляем ТОЛЬКО когда имя пришло от привязанного документа:
  // у поставщика самой приёмки реквизитов в DTO нет, и дописать к нему ИНН из
  // УПД значило бы показать чужие — приёмку и документ связывает человек.
  const renderSupplierCell = (r: Row) => {
    const own =
      r.supplierName ?? (r.supplierId ? (counterpartiesMap.get(r.supplierId) ?? null) : null);
    if (own) return partyCell(own, null);
    const sd = r.primarySourceDocument ?? null;
    return partyCell(sd?.supplierName ?? null, sd?.supplierInn ?? null);
  };

  // Галочки: по праву удаления (в корзине — только у админа), по привязке УПД
  // и по группам. Строку группы отметить нельзя, её ячейка выбора закрыта
  // (заголовок растянут на всю ширину).
  const selectionWanted =
    ((isAdmin || !isTrash) && canDelete) || (!isTrash && canLinkUpd) || groupsOn;
  const rowSelection: TableRowSelection<TableRow> | undefined = selectionWanted
    ? groupsOn
      ? {
          ...bulk.selection,
          getCheckboxProps: (r: TableRow) => ({ disabled: isGroupHead(r) }),
          onCell: (r: TableRow) => (isGroupHead(r) ? { colSpan: 0 } : {}),
        }
      : bulk.selection
    : undefined;

  // Колонки и карточка, пережившие строки групп: строка группы растянута на
  // всю ширину, колонки её не рисуют (withGroupRows), карточка — своя.
  const groupColumns = (columns: ColumnsType<Row>) =>
    withGroupRows<Row>(columns, (head) => renderGroupHead(head), {
      selectionCell: !!rowSelection,
    });
  const groupCard =
    (render: (r: Row) => ReactNode) =>
    (r: TableRow): ReactNode =>
      isGroupHead(r) ? (
        <Card key={r.id} size="small" style={{ width: '100%', background: '#f5f7fa' }}>
          <Space size={8} align="start">
            <DeliveryGroupToggle collapsed={r.collapsed} onToggle={() => toggleGroup(r)} />
            {renderGroupHead(r, true)}
          </Space>
        </Card>
      ) : (
        render(r)
      );

  return (
    <>
      <StickyPageHeader
        header={
          <Space direction="vertical" size="small" style={{ width: '100%' }}>
            {/* Переключатель «Удалённые» теперь живёт в шапке KppPage рядом
              с Title (читается через URL ?trash=1) — это даёт постоянное
              место наверху и убирает «прыжок» контента при переключении
              вкладок Ожидаемые/Принятые. */}
            <ListFilters
              value={{ ...filters, supplierIds: supplierIdsShown }}
              onChange={updateFilters}
              // Все фильтры разом, одним изменением адреса. Вкладка, тип и
              // «Удалённые» остаются: это режимы, а не фильтры.
              onReset={() => setParams(withoutOperationsFilters(params), { replace: true })}
              resetDisabled={!hasOperationsFilters(params)}
              // Подрядчик видит один свой срез — справочные фильтры ему не нужны
              // (и справочники для них закрыты). Поиск, авто и даты — оставляем:
              // они работают внутри его среза.
              fields={
                isContractor
                  ? ['displayId', 'q', 'plate', 'dates']
                  : ['displayId', 'contractor', 'supplier', 'site', 'q', 'plate', 'dates']
              }
              contractorOptions={contractorOptions}
              supplierOptions={supplierFilter.options}
              sites={sitesQuery.data?.items ?? []}
              loading={
                customerCounterpartiesQuery.isLoading ||
                supplierFilter.loading ||
                sitesQuery.isLoading
              }
              searchPlaceholder="№ УПД или накладной"
              displayId={filters.displayId}
              onDisplayIdChange={(v) => updateFilters({ displayId: v })}
              plate={filters.plate}
              onPlateChange={(v) => updateFilters({ plate: v })}
              dateRange={[
                filters.dateFrom ? dayjs(filters.dateFrom) : null,
                filters.dateTo ? dayjs(filters.dateTo) : null,
              ]}
              onDateRangeChange={(r) =>
                updateFilters({
                  dateFrom: r?.[0]?.format('YYYY-MM-DD') ?? '',
                  dateTo: r?.[1]?.format('YYYY-MM-DD') ?? '',
                })
              }
              datesPlaceholder={['Прибытие с', 'по']}
              tail={
                // showPurpose=false → purpose-селект не рендерится, поэтому
                // purposes в onChange-patch'е никогда не приходят. Адаптер
                // прокидывает только features, чтобы не тащить shipment-
                // специфичные поля в delivery-фильтр.
                <>
                  <ShipmentFeatureFilters
                    value={{ purposes: [], features: filters.features }}
                    onChange={(patch) => {
                      if ('features' in patch) {
                        updateFilters({ features: patch.features });
                      }
                    }}
                    showPurpose={false}
                    availableFeatures={deliveryFeatures}
                  />
                  {/* Признак приёмки (как в карточке) — всем, кому открыт список. */}
                  <FilterSelect
                    mode="multiple"
                    // 230: «Давальческий акт» в поле целиком; длиннее — многоточие и подсказка.
                    width={230}
                    popupWidth={240}
                    placeholder="Признак приёмки"
                    value={filters.purposes}
                    onChange={(v: DeliveryPurposeFilterValue[]) => updateFilters({ purposes: v })}
                    options={PURPOSE_FILTER_OPTIONS}
                  />
                  {/* Вид операции — всем: ручной внос (без машины) / с машиной. */}
                  <FilterSelect
                    size="small"
                    width={170}
                    allowClear={false}
                    value={filters.entry ?? 'all'}
                    onChange={(v: string) =>
                      updateFilters({ entry: v === 'manual' || v === 'vehicle' ? v : null })
                    }
                    options={[
                      { value: 'all', label: 'Вид: все' },
                      { value: 'manual', label: 'Ручной внос' },
                      { value: 'vehicle', label: 'С машиной' },
                    ]}
                  />
                  {/* Фильтр по отметке проверки — только менеджменту. */}
                  {canReview && (
                    <FilterSelect
                      size="small"
                      width={150}
                      allowClear={false}
                      value={filters.reviewState ?? 'all'}
                      onChange={(v: string) =>
                        updateFilters({ reviewState: v === 'all' ? null : v })
                      }
                      options={[
                        { value: 'all', label: 'Проверка: все' },
                        { value: 'issues', label: 'С замечаниями' },
                        { value: 'approved', label: 'Проверено' },
                        { value: 'none', label: 'Не проверено' },
                      ]}
                    />
                  )}
                  {/* «Диспетчер» — те же роли, что у отметки проверки. */}
                  {canReview && (
                    <FilterSelect
                      size="small"
                      width={190}
                      allowClear={false}
                      value={filters.dispatcherCheck ?? 'all'}
                      onChange={(v: string) =>
                        updateFilters({ dispatcherCheck: v === 'all' ? null : v })
                      }
                      // Этапы диспетчера: ① «УПД есть» без ② и ② «Проверено».
                      // checked (прежнее «отметил») из старых ссылок сервер
                      // понимает как «① стоит».
                      options={[
                        { value: 'all', label: 'Диспетчер: все' },
                        { value: 'none', label: 'Диспетчер: нет отметок' },
                        { value: 'upd_present', label: 'Диспетчер: УПД есть' },
                        { value: 'verified', label: 'Диспетчер: проверено' },
                        ...(filters.dispatcherCheck === 'checked'
                          ? [{ value: 'checked', label: 'Диспетчер: УПД есть или проверено' }]
                          : []),
                      ]}
                    />
                  )}
                </>
              }
              // Инпута «Статус» на панели нет по UX-запросу, но параметр из
              // старой ссылки продолжает фильтровать — поэтому он показывается
              // чипом ниже и снимается оттуда же.
              extra={filtersExtra}
            />
            <ActiveFilterChips items={hiddenFilterChips} />
            {(() => {
              // Bulk-actions: набор зависит от вкладки (Активные / Удалённые)
              // и роли (hard-delete только admin). Раньше блок рендерился
              // ТОЛЬКО внутри PageTabs.extra, поэтому при отсутствии tabs
              // (как в OperationsPage, где собственные табы Ожидаемые/
              // Принятые) кнопки «Удалить выбранные» / «Снять выбор» не
              // появлялись при массовом выборе. Теперь блок отдельный:
              // если есть tabs — переезжает в PageTabs.extra (как было);
              // иначе рисуется самостоятельной строкой справа от шапки.
              const actions = bulk.hasSelection ? (
                isTrash ? (
                  <Space size={8}>
                    <Typography.Text type="secondary">
                      Выбрано: <b>{bulk.selectedCount}</b>
                    </Typography.Text>
                    <Popconfirm
                      title={`Восстановить ${bulk.selectedCount} ${pluralizeDelivery(bulk.selectedCount)}?`}
                      okText="Восстановить"
                      cancelText="Отмена"
                      onConfirm={() => bulkUnmark.mutate(Array.from(bulk.selectedIds))}
                      placement="bottomRight"
                    >
                      <Button icon={<UndoOutlined />} loading={bulkUnmark.isPending}>
                        Восстановить выбранные
                      </Button>
                    </Popconfirm>
                    {isAdmin && (
                      <Popconfirm
                        title={`Удалить ${bulk.selectedCount} ${pluralizeDelivery(bulk.selectedCount)} навсегда?`}
                        description="Восстановить будет невозможно."
                        okText="Удалить"
                        cancelText="Отмена"
                        okButtonProps={{ danger: true, loading: bulkHard.isPending }}
                        onConfirm={() => bulkHard.mutate(Array.from(bulk.selectedIds))}
                        placement="bottomRight"
                      >
                        <Button danger icon={<DeleteOutlined />} loading={bulkHard.isPending}>
                          Удалить навсегда
                        </Button>
                      </Popconfirm>
                    )}
                    <Button
                      onClick={bulk.clear}
                      disabled={bulkUnmark.isPending || bulkHard.isPending}
                    >
                      Снять выбор
                    </Button>
                  </Space>
                ) : (
                  <BulkActionInline
                    selectedCount={bulk.selectedCount}
                    onClear={bulk.clear}
                    extra={
                      canLinkUpd || groupsOn || canReview ? (
                        <Space size={8}>
                          {canReview &&
                            (selectedDispatcherPlan.block !== null ? (
                              <Tooltip title={selectedDispatcherPlan.block}>
                                <span>
                                  <Button icon={<CheckSquareOutlined />} disabled>
                                    УПД есть
                                  </Button>
                                </span>
                              </Tooltip>
                            ) : (
                              <Popconfirm
                                title={dispatcherConfirmTitle(selectedDispatcherPlan, 'selected')}
                                okText={
                                  selectedDispatcherPlan.mode === 'check' ? 'Отметить' : 'Снять'
                                }
                                cancelText="Отмена"
                                placement="bottomLeft"
                                onConfirm={() =>
                                  bulkDispatcher.mutate({
                                    ids: selectedRows.map((r) => r.id),
                                    checked: selectedDispatcherPlan.mode === 'check',
                                    from: 'selected',
                                  })
                                }
                              >
                                <Button
                                  icon={<CheckSquareOutlined />}
                                  type={
                                    selectedDispatcherPlan.mode === 'uncheck'
                                      ? 'primary'
                                      : 'default'
                                  }
                                  loading={dispatchingFrom('selected')}
                                >
                                  УПД есть
                                </Button>
                              </Popconfirm>
                            ))}
                          {groupsOn && (
                            <Tooltip title={joinPlan.block}>
                              <span>
                                <Button
                                  icon={<ApartmentOutlined />}
                                  disabled={!!joinPlan.block}
                                  onClick={() => {
                                    if (joinPlan.block !== null) return;
                                    setGroupModal({
                                      groupId: joinPlan.groupId,
                                      siteId: joinPlan.siteId,
                                      initial: selectedRows,
                                    });
                                  }}
                                >
                                  Объединить в группу
                                </Button>
                              </span>
                            </Tooltip>
                          )}
                          {groupsOn && !leaveBlocked && (
                            <Popconfirm
                              title="Убрать отмеченные приёмки из их групп?"
                              description="Группа, где останется одна приёмка, распустится."
                              okText="Убрать"
                              cancelText="Отмена"
                              onConfirm={leaveSelected}
                              placement="bottomRight"
                            >
                              <Button loading={groupMutations.leave.isPending}>
                                Убрать из группы
                              </Button>
                            </Popconfirm>
                          )}
                          {canLinkUpd && (
                            <Tooltip title={bulkEdoBlocked}>
                              <span>
                                <Button
                                  icon={<LinkOutlined />}
                                  disabled={!!bulkEdoBlocked}
                                  onClick={() => setBulkEdoOpen(true)}
                                >
                                  Привязать УПД из ЭДО
                                </Button>
                              </span>
                            </Tooltip>
                          )}
                        </Space>
                      ) : null
                    }
                    onDelete={
                      canDelete ? () => bulkMark.mutate(Array.from(bulk.selectedIds)) : undefined
                    }
                    deleting={bulkMark.isPending}
                    confirmTitle={`Пометить ${bulk.selectedCount} ${pluralizeDelivery(bulk.selectedCount)} на удаление?`}
                  />
                )
              ) : null;

              const legend = (
                <StatusLegend statuses={legendStatuses} showReview={canReview} showDispatcher />
              );
              if (tabs && activeTab && onTabChange) {
                return (
                  <>
                    <PageTabs
                      items={tabs}
                      activeKey={activeTab}
                      onChange={onTabChange}
                      extra={actions}
                    />
                    {legend}
                  </>
                );
              }
              // Действия — на месте «Обозначений», в строке постоянной высоты:
              // отметка строки не сдвигает таблицу (LegendOrBulkBar).
              return <LegendOrBulkBar actions={actions} legend={legend} />;
            })()}
          </Space>
        }
      >
        {/* Ошибка запроса ЗАМЕНЯЕТ таблицу, а не дополняет её: items внизу —
          это `list.data?.items ?? []`, и при упавшем запросе таблица молча
          рисует «Нет приёмок» (а с keepPreviousData — устаревшие строки).
          Так 500 от фильтра дат месяц выглядел как «данных нет».
          Ветка живёт в JSX, а не ранним return — иначе поедет порядок
          хуков (React #310, уже чинили в cfd6941). */}
        {list.isError ? (
          <Alert
            type="error"
            showIcon
            message="Не удалось загрузить приёмки"
            description={list.error instanceof Error ? list.error.message : String(list.error)}
            action={
              <Button size="small" danger onClick={() => void list.refetch()}>
                Повторить
              </Button>
            }
          />
        ) : (
          <ResponsiveTable<TableRow>
            items={tableItems}
            loading={list.isLoading}
            rowKey="id"
            // 14 колонок, из них три стороны документа — фиксированные 170px под
            // ИНН второй строкой. Без явной минимальной ширины остальные ужимались
            // бы на 1024-1366px в нечитаемую кашу.
            scrollX={1700}
            // Массовые действия — по праву удаления; в корзине они только у админа
            // (окончательное удаление помеченного — его прерогатива).
            rowSelection={rowSelection}
            // Без права правки клик по строке ведёт в просмотр (там же — отметка
            // проверки), а не в редактор, который всё равно откажет. Клик по
            // строке группы сворачивает её.
            onRowClick={(r) =>
              isGroupHead(r)
                ? toggleGroup(r)
                : canEdit
                  ? onOpen(r.id)
                  : setViewData(buildViewData(r))
            }
            emptyText={view === 'trash' ? 'Корзина пуста' : 'Нет приёмок'}
            rowClassName={(r) =>
              isGroupHead(r)
                ? 'mc-group-head'
                : operationsRowClass({ statusCode: r.status.code, dateIso: r.arrivedAt })
            }
            numberedOffset={offset}
            // Строки групп добавляются к 50 приёмкам страницы — переключатель
            // страниц отдельно, иначе antd резал бы их повторно.
            externalPagination={groupsOn}
            leadingColumn={
              grouped
                ? {
                    key: '__group__',
                    width: 28,
                    onCell: (r: TableRow) => ({
                      className: gutterCellClass(
                        grouped.gutter.get(r.id) ?? null,
                        isGroupHead(r) && r.collapsed,
                      ),
                    }),
                    render: (_: unknown, r: TableRow) =>
                      isGroupHead(r) ? (
                        <DeliveryGroupToggle
                          collapsed={r.collapsed}
                          onToggle={() => toggleGroup(r)}
                        />
                      ) : null,
                  }
                : undefined
            }
            pagination={{
              // Server-side controlled: current/pageSize/total — антд сам
              // рендерит 1, 2, ... N. При смене страницы вызываем setPage,
              // queryFn делает новый запрос с offset=(page-1)*PAGE_SIZE.
              // Bulk-selection чистим при смене страницы — пользователь не
              // должен случайно удалить «невидимые» выбранные строки.
              current: page,
              pageSize: PAGE_SIZE,
              total: list.data?.total ?? 0,
              showSizeChanger: false,
              onChange: (next) => {
                bulk.clear();
                setPage(next);
              },
              showTotal: () => <OperationsRowLegend />,
            }}
            columns={groupColumns([
              // ─── sorter/dateRangeColumnFilter из колонок удалены ───
              // Server-side pagination несовместима с клиентской сортировкой
              // в рамках одной страницы (UX-ловушка «отсортировал только то
              // что вижу»). Бэк всегда возвращает ORDER BY displayId DESC
              // — свежие сверху. Фильтр по диапазону даты прибытия будет
              // добавлен отдельным UI-элементом (params: arrivedFrom/arrivedTo
              // уже принимаются сервером).
              {
                // Короткий человекочитаемый id — серверный авто-возрастающий
                // displayId (см. миграцию 0059). Помогает быстро находить
                // приёмку в разговоре «по id». В Ожидаемых не показывается
                // — там УПД (другая сущность с другой нумерацией).
                title: 'id',
                key: 'displayId',
                width: 80,
                dataIndex: 'displayId',
                // Воронки в шапке — те же фильтры, что в панели и чипах над
                // таблицей: значение живёт в адресе и меняется тем же
                // updateFilters, поэтому воронка и панель показывают одно и то же.
                ...externalColumnFilter<Row>({
                  kind: 'text',
                  title: 'id приёмки',
                  placeholder: 'Точный id',
                  sanitize: (v) => v.replace(/\D/g, '').slice(0, 15),
                  value: filters.displayId,
                  onApply: (displayId) => updateFilters({ displayId }),
                }),
              },
              {
                title: 'Статус',
                key: 'status',
                ...externalColumnFilter<Row>({
                  kind: 'values',
                  title: 'Статус',
                  single: true,
                  options: statusFilter.options,
                  loading: statusFilter.loading,
                  value: filters.status ? [filters.status] : [],
                  onApply: (values) => updateFilters({ status: values[0] ?? null }),
                }),
                render: (_: unknown, r: Row) => renderStatusCell(r),
              },
              {
                title: 'Авто',
                dataIndex: 'vehiclePlate',
                // У ручного вноса машины нет — пустая ячейка выглядела бы недочётом.
                render: (plate: string | null, r: Row) =>
                  plate ||
                  (r.isManual ? (
                    <Typography.Text type="secondary">ручной внос</Typography.Text>
                  ) : null),
                ...externalColumnFilter<Row>({
                  kind: 'text',
                  title: 'Номер авто',
                  value: filters.plate,
                  onApply: (plate) => updateFilters({ plate }),
                }),
              },
              {
                title: 'Прибытие',
                dataIndex: 'arrivedAt',
                ...externalColumnFilter<Row>({
                  kind: 'dates',
                  title: 'Прибытие',
                  from: filters.dateFrom || null,
                  to: filters.dateTo || null,
                  onApply: ({ from, to }) =>
                    updateFilters({ dateFrom: from ?? '', dateTo: to ?? '' }),
                }),
                render: (v: string | null) => formatArrival(v),
              },
              // Стороны из шапки привязанного УПД — тот же набор, что в «Документах»
              // и «Ожидаемых»: покупатель (графа 6), грузополучатель (графа 4),
              // продавец (графа 2). Берутся от primarySourceDocument, то есть от
              // ПЕРВОГО привязанного документа, без агрегации по всем.
              // Ячейки двухстрочные (название + ИНН), поэтому ellipsis выключен —
              // обрезкой и тултипами занимается partyCell.
              {
                title: 'Покупатель',
                key: 'buyer',
                width: 170,
                ellipsis: false,
                render: (_: unknown, r: Row) =>
                  partyCell(
                    r.primarySourceDocument?.buyerName ?? null,
                    r.primarySourceDocument?.buyerInn ?? null,
                  ),
              },
              {
                title: 'Грузополучатель',
                key: 'consignee',
                width: 170,
                ellipsis: false,
                render: (_: unknown, r: Row) =>
                  partyCell(
                    r.primarySourceDocument?.consigneeName ?? null,
                    r.primarySourceDocument?.consigneeInn ?? null,
                  ),
              },
              {
                title: 'Поставщик',
                key: 'supplier',
                width: 170,
                ellipsis: false,
                ...(isContractor
                  ? {}
                  : externalColumnFilter<Row>({
                      kind: 'values',
                      title: 'Поставщик',
                      options: supplierFilter.options,
                      loading: supplierFilter.loading,
                      value: supplierIdsShown,
                      onApply: (supplierIds) => updateFilters({ supplierIds }),
                    })),
                render: (_: unknown, r: Row) => renderSupplierCell(r),
              },
              {
                title: 'Объект',
                key: 'site',
                // Длинные имена переносятся до двух строк, дальше «…» с
                // подсказкой (ClampText в ResponsiveTable) — как во всех
                // таблицах раздела «Операции».
                ...(isContractor
                  ? {}
                  : externalColumnFilter<Row>({
                      kind: 'values',
                      title: 'Объект',
                      options: siteOptions,
                      loading: sitesQuery.isLoading,
                      value: filters.siteIds,
                      onApply: (siteIds) => updateFilters({ siteIds }),
                    })),
                render: (_: unknown, r: Row) => siteName(r),
              },
              {
                title: 'Фото',
                key: 'photos',
                width: 80,
                // Суммарное количество фото обоих этапов (stage='before' + 'after').
                // r.photos уже агрегирован сервером — отдельно по stage не считаем.
                // «Без фото» — тот же фильтр, что дип-линк из «Статистики» и чип.
                ...externalColumnFilter<Row>({
                  kind: 'values',
                  title: 'Фото',
                  single: true,
                  options: [{ value: 'nophoto', label: 'Без фото' }],
                  value: filters.nophoto ? ['nophoto'] : [],
                  onApply: (values) =>
                    updateFilters(
                      values.includes('nophoto')
                        ? { nophoto: true }
                        : { nophoto: false, nophotoOlderHours: null },
                    ),
                }),
                render: (_: unknown, r: Row) => r.photos?.length ?? 0,
              },
              {
                title: 'Сумма НДС',
                key: 'vatSum',
                width: 120,
                render: (_: unknown, r: Row) => <ListSumCell row={r} field="vat" />,
              },
              {
                title: 'Сумма',
                key: 'totalSum',
                width: 130,
                render: (_: unknown, r: Row) => <ListSumCell row={r} field="exVat" />,
              },
              {
                title: 'Действия',
                key: 'actions',
                width: 200,
                align: 'right' as const,
                onCell: () => ({
                  onClick: (e: MouseEvent) => e.stopPropagation(),
                }),
                render: (_: unknown, r: Row) => (
                  <Space size={4}>
                    {renderViewEdit(r)}
                    {renderActions(r)}
                  </Space>
                ),
              },
            ])}
            cardRender={groupCard((r) => (
              <Card key={r.id} style={{ width: '100%' }} size="small">
                <Space
                  direction="vertical"
                  size={4}
                  style={{ width: '100%', position: 'relative' }}
                >
                  <Space wrap>
                    {renderStatusCell(r)}
                    <Typography.Text strong>
                      {r.vehiclePlate || (r.isManual ? 'Ручной внос' : 'Без номера')}
                    </Typography.Text>
                  </Space>
                  <Typography.Text type="secondary">
                    {renderSupplierName(r)} · {r.items?.length ?? 0} стр.
                  </Typography.Text>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {renderSite(r)}
                  </Typography.Text>
                  <Typography.Text type="secondary">{r.arrivedAt ?? '—'}</Typography.Text>
                  <div
                    style={{ position: 'absolute', top: 0, right: 0 }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <Space size={4}>
                      {renderViewEdit(r)}
                      {renderActions(r)}
                    </Space>
                  </div>
                </Space>
              </Card>
            ))}
          />
        )}
      </StickyPageHeader>
      {groupsOn && <DeliveryGroupStyle />}
      {groupModal && (
        <DeliveryGroupModal
          open
          groupId={groupModal.groupId}
          siteId={groupModal.siteId}
          siteName={sitesMap.get(groupModal.siteId) ?? groupModal.initial[0]?.siteName ?? null}
          initial={groupModal.initial}
          onClose={() => setGroupModal(null)}
          onDone={() => {
            setGroupModal(null);
            bulk.clear();
          }}
        />
      )}
      <GroupEdoLinkFlow
        groupId={canLinkUpd ? groupLinkId : null}
        onClose={() => setGroupLinkId(null)}
        onDone={() => setGroupLinkId(null)}
      />
      <DeliveryViewModal
        data={viewData}
        open={viewData !== null}
        onClose={() => setViewData(null)}
        onEdit={() => {
          if (!viewData) return;
          const id = viewData.delivery.id;
          setViewData(null);
          onOpen(id);
        }}
      />
      <ShareLinkModal
        entityType="delivery"
        entityId={shareId}
        open={shareId !== null}
        onClose={() => setShareId(null)}
        title="Поделиться приёмкой"
      />
      {canLinkUpd && (
        <BulkEdoLinkFlow
          open={bulkEdoOpen}
          deliveries={selectedRows}
          onClose={() => setBulkEdoOpen(false)}
          onDone={() => {
            setBulkEdoOpen(false);
            bulk.clear();
          }}
        />
      )}
    </>
  );
}

// Склонение «приёмка»: 1 приёмку / 2-4 приёмки / 5+ приёмок.
function pluralizeDelivery(n: number): string {
  const last = n % 10;
  const lastTwo = n % 100;
  if (lastTwo >= 11 && lastTwo <= 14) return 'приёмок';
  if (last === 1) return 'приёмку';
  if (last >= 2 && last <= 4) return 'приёмки';
  return 'приёмок';
}

// Сообщение для toast о пропущенных строках — группирует по reason
// и переводит коды в человеческий текст.
function bulkSkipMessage(skipped: BulkDeleteResponse['skipped']): string {
  const counts = new Map<string, number>();
  for (const s of skipped) counts.set(s.reason, (counts.get(s.reason) ?? 0) + 1);
  const labels: Record<string, string> = {
    not_found: 'не найдены',
    already_pending: 'уже на удалении',
    not_pending: 'не помечены на удаление',
    wrong_status: 'статус не позволяет',
    must_mark_first: 'нужно сначала пометить',
    forbidden: 'нет прав',
    has_references: 'есть привязки',
    system_readonly: 'системные записи',
    transfer_locked: 'меняются в карточке перемещения',
    internal_error: 'другая ошибка',
  };
  return Array.from(counts.entries())
    .map(([reason, n]) => `${n} — ${labels[reason] ?? reason}`)
    .join('; ');
}
