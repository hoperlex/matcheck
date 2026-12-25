import { useMemo, useState } from 'react';
import { Button, Space, Tag, Tooltip, Typography, type TableProps } from 'antd';
import { PictureOutlined } from '@ant-design/icons';
import { DebouncedSearch } from '../../shared/ui/DebouncedSearch';
import { MaterialPhotosModal } from './MaterialPhotosModal';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { usePermissions } from '../../shared/hooks/usePermissions';
import type {
  CustomerCounterparty,
  MovementRow,
  MovementsResponse,
  Site,
} from '@matcheck/contracts';
import { api } from '../../services/api';
import { ResponsiveTable } from '../../shared/ui/ResponsiveTable';
import { FilterSelect } from '../../shared/ui/FilterSelect';
import { StickyPageHeader } from '../../shared/ui/StickyPageHeader';
import { parseDateRangeKey, serverDateRangeColumnFilter } from '../../shared/ui/DateRangeFilter';
import { antdColumnFilter, externalColumnFilter } from '../../shared/ui/ColumnFilterWindow';
import { formatMoneyRu } from '../../shared/utils/formatRu';
import { transferNo } from '../transfers/transferLabels';
import { useSyncGlobalFiltersSiteContractor } from '../../shared/hooks/useSyncGlobalFilters';
import { patchSearchParams, type SearchParamsPatch } from '../../shared/utils/searchParams';
import { operationCardUrl } from '../../shared/listMemory';
import { ResetFiltersButton } from '../../shared/ui/ResetFiltersButton';
import { contractorFilterOptions } from '../shared/contractorFilterOptions';
import {
  hasMaterialsFilters,
  panelPatch,
  readMaterialsFilters,
  movementTypeQuery,
  resetPatch,
  typesParam,
  type MovementType,
} from './materialsFilters';

// Поля серверной сортировки объединённого журнала — ровно enum `sort` в
// /reports/movements: значение вне списка сервер отклоняет с 400.
const MOVEMENT_SORTS = [
  'date',
  'siteName',
  'materialName',
  'qty',
  'docNumber',
  'docDate',
  'sum',
  'status',
] as const;
type MovementSort = (typeof MOVEMENT_SORTS)[number];

function asMovementSort(key: unknown): MovementSort | null {
  return (MOVEMENT_SORTS as readonly unknown[]).includes(key) ? (key as MovementSort) : null;
}

const STATUS_COLOR: Record<string, string> = {
  filled: 'green',
  shipped: 'green',
  confirmed_mol: 'blue',
};

const statusTagColor = (code: string) => STATUS_COLOR[code] ?? 'default';

const formatDocDate = (v: string | null) =>
  v ? v.slice(0, 10).split('-').reverse().join('.') : '—';

const trimQty = (s: string | null) => {
  if (!s) return '—';
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
};

// Тип движения — общий «отметчик» строки журнала. Цвета совпадают с
// чипами в Документах: green = приёмка, purple = отгрузка.
type RowType = 'intake' | 'shipment';
const TYPE_LABELS: Record<RowType, { label: string; color: string }> = {
  intake: { label: 'Поступление', color: 'green' },
  shipment: { label: 'Отгрузка', color: 'purple' },
};

// Перемещения между объектами (0172): строка остаётся своей стороной (type), а
// признак перемещения приходит отдельным полем — старый ответ и старая сборка
// продолжают работать как раньше.
const TRANSFER_LABELS = {
  in: { label: 'Перемещение · поступление', color: 'cyan' },
  out: { label: 'Перемещение · отгрузка', color: 'geekblue' },
} as const;

function typeTagOf(r: Pick<MovementRow, 'type' | 'transfer'>): { label: string; color: string } {
  return r.transfer ? TRANSFER_LABELS[r.transfer] : TYPE_LABELS[r.type];
}

/**
 * Строка журнала приходит с сервера уже унифицированной (/reports/movements):
 * поступления и отгрузки — одна лента по дате. Раньше страница делала два
 * независимых запроса по 500 строк и склеивала их в браузере: при тысячах
 * записей в выборку попадали последние сутки, а фильтры по датам и сортировки
 * работали только по ним.
 */
type UnifiedRow = MovementRow;

export default function MaterialsPage() {
  const navigate = useNavigate();
  // Все фильтры, страница и сортировка — в адресе (materialsFilters.ts): так
  // они переживают переход в приёмку и обратно, «Назад» и меню.
  const [params, setParams] = useSearchParams();
  const { siteIds, contractorIds, molIds, q, types, dateRange, docDateRange, sort, order, page } =
    readMaterialsFilters(params, asMovementSort);
  const perms = usePermissions();
  // Единственная точка записи. Один setParams на действие: два вызова от одного
  // снимка адреса затёрли бы друг друга.
  const updateParams = (patch: SearchParamsPatch) => {
    setParams(patchSearchParams(params, patch), { replace: true });
  };
  const updateFilters = (patch: Parameters<typeof panelPatch>[0]) => {
    updateParams(panelPatch(patch));
  };
  // Состояние модалки «Фото материала». Открывается из иконки 📷 в
  // колонке «Тип» — не путать с onRowClick (тот ведёт в edit-режим).
  const [photosFor, setPhotosFor] = useState<{
    kind: 'delivery' | 'shipment';
    id: string;
  } | null>(null);
  useSyncGlobalFiltersSiteContractor({ siteIds, contractorIds, apply: updateFilters });

  // Ключи кэша включают параметры запроса: под общим ['sites','all'] лежали
  // ответы с разными limit/activeOnly, и какой из них выиграет, зависело от
  // порядка монтирования страниц.
  const sites = useQuery({
    queryKey: ['sites', { limit: 500 }],
    queryFn: () => api.get<{ items: Site[]; total: number }>('/sites?limit=500'),
  });
  // Подрядчики — из справочника заказчика, как в «Операциях» и «Отгрузке».
  // Раньше здесь был операционный /counterparties без фильтра is_contractor:
  // в списке подрядчиков висели поставщики и покупатели, а выбранный id не
  // совпадал с тем, что кладут в общий стор соседние разделы.
  const customerCounterparties = useQuery({
    queryKey: ['customer-counterparties', 'all'],
    queryFn: () =>
      api.get<{ items: CustomerCounterparty[]; total: number }>(
        '/customer-counterparties?limit=5000',
      ),
  });

  // Страница, сортировка и колоночные фильтры — состояние таблицы; всё это
  // применяет сервер, поэтому клиентских sorter'ов и onFilter здесь нет.
  const PAGE_SIZE = 100;

  const movementsQuery = useQuery({
    queryKey: [
      'reports',
      'movements',
      { siteIds, contractorIds, molIds, q, types, dateRange, docDateRange, sort, order, page },
    ],
    queryFn: () => {
      const qs = new URLSearchParams({
        limit: String(PAGE_SIZE),
        offset: String((page - 1) * PAGE_SIZE),
      });
      if (siteIds.length) qs.set('siteId', siteIds.join(','));
      if (contractorIds.length) qs.set('contractorId', contractorIds.join(','));
      if (molIds.length) qs.set('molId', molIds.join(','));
      if (q) qs.set('q', q);
      // Выбранные виды строк сужают выборку на сервере; все (или ни одного) —
      // значит показываем всё (materialsFilters.movementTypeQuery).
      const byType = movementTypeQuery(types);
      if (byType.type) qs.set('type', byType.type);
      if (byType.kinds) qs.set('kinds', byType.kinds);
      if (dateRange.from) qs.set('dateFrom', `${dateRange.from}T00:00:00.000Z`);
      if (dateRange.to) qs.set('dateTo', `${dateRange.to}T23:59:59.999Z`);
      if (docDateRange.from) qs.set('docDateFrom', docDateRange.from);
      if (docDateRange.to) qs.set('docDateTo', docDateRange.to);
      if (sort) {
        qs.set('sort', sort);
        qs.set('order', order);
      }
      return api.get<MovementsResponse>(`/reports/movements?${qs.toString()}`);
    },
    placeholderData: keepPreviousData,
  });

  const rows = movementsQuery.data?.items ?? [];

  // Варианты воронок «Объект» и «Подрядчик» — те же, что у полей панели. Воронка
  // меняет тот же параметр адреса (updateFilters), поэтому поле панели
  // и воронка всегда показывают одно и то же.
  const siteOptions = useMemo(
    () => (sites.data?.items ?? []).map((s) => ({ value: s.id, label: `${s.code} · ${s.name}` })),
    [sites.data],
  );
  const contractorOptions = useMemo(
    () => contractorFilterOptions(customerCounterparties.data?.items ?? []),
    [customerCounterparties.data],
  );
  // МОЛ — тот же справочник, что в формах (активные: ФОТ и добавленные вручную).
  const mols = useQuery({
    queryKey: ['responsible-persons', 'active'],
    queryFn: () =>
      api.get<{ items: { id: string; fullName: string }[] }>('/responsible-persons?activeOnly=true&limit=500'),
  });
  const molOptions = useMemo(
    () => (mols.data?.items ?? []).map((m) => ({ value: m.id, label: m.fullName })),
    [mols.data],
  );

  // Сортировка серверная — колонке достаточно знать, активна ли она сейчас.
  // key — то самое поле сервера: antd отдаёт в onChange `columnKey = column.key`,
  // и без него клик по колонке снимал сортировку (или слал чужой ключ).
  const sortProps = (columnKey: MovementSort) => ({
    key: columnKey,
    sorter: true as const,
    sortOrder:
      sort === columnKey
        ? ((order === 'asc' ? 'ascend' : 'descend') as 'ascend' | 'descend')
        : null,
  });

  const handleTableChange: NonNullable<TableProps<UnifiedRow>['onChange']> = (
    tablePagination,
    tableFilters,
    tableSorter,
  ) => {
    const single = Array.isArray(tableSorter) ? tableSorter[0] : tableSorter;
    // Белый список: ключ, которого нет в enum сервера, превратился бы в 400.
    const nextSort = single?.order ? asMovementSort(single.columnKey ?? single.field) : null;
    const nextOrder: 'asc' | 'desc' = single?.order === 'ascend' ? 'asc' : 'desc';
    const nextTypes = ((tableFilters['type'] as MovementType[] | null) ?? []).filter(Boolean);
    const nextDate = parseDateRangeKey(tableFilters['date']?.[0] as string | undefined);
    const nextDocDate = parseDateRangeKey(tableFilters['docDate']?.[0] as string | undefined);
    const changed =
      nextSort !== sort ||
      nextOrder !== order ||
      nextTypes.join(',') !== types.join(',') ||
      nextDate.from !== dateRange.from ||
      nextDate.to !== dateRange.to ||
      nextDocDate.from !== docDateRange.from ||
      nextDocDate.to !== docDateRange.to;
    // Смена состава выдачи возвращает на первую страницу.
    const nextPage = changed ? 1 : (tablePagination.current ?? 1);
    updateParams({
      sort: nextSort,
      order: nextSort ? nextOrder : null,
      type: typesParam(nextTypes),
      dfrom: nextDate.from,
      dto: nextDate.to,
      docFrom: nextDocDate.from,
      docTo: nextDocDate.to,
      page: nextPage > 1 ? String(nextPage) : null,
    });
  };
  // Смена фильтров панели — с первой страницы: это делает panelPatch. Эффект
  // «сбросить страницу при смене фильтров» здесь нельзя: он срабатывал бы и
  // при заходе на страницу, стирая восстановленный номер страницы.

  return (
    <StickyPageHeader
      header={
        <Space wrap style={{ justifyContent: 'space-between', width: '100%' }}>
          <Typography.Title level={3} style={{ margin: 0 }}>
            История поступлений
          </Typography.Title>
          {perms.canView('warehouses') ? (
            <Link to="/warehouses">Остатки на дату → Склады</Link>
          ) : null}
        </Space>
      }
    >
      <StickyPageHeader
        header={
          <Space wrap>
            {/* Панель фильтров — общий FilterSelect: фиксированная ширина и
                «+N» вместо responsive-режима, из-за которого поля прыгали при
                длинных названиях. */}
            <FilterSelect
              mode="multiple"
              width={240}
              placeholder="Все объекты"
              value={siteIds}
              onChange={(ids) => updateFilters({ siteIds: ids })}
              loading={sites.isLoading}
              options={(sites.data?.items ?? []).map((s) => ({
                value: s.id,
                label: `${s.code} · ${s.name}`,
              }))}
            />
            <FilterSelect
              mode="multiple"
              width={240}
              placeholder="Подрядчик"
              value={contractorIds}
              onChange={(ids) => updateFilters({ contractorIds: ids })}
              loading={customerCounterparties.isLoading}
              options={contractorOptions}
              popupWidth={360}
            />
            <FilterSelect
              mode="multiple"
              width={240}
              placeholder="МОЛ"
              value={molIds}
              onChange={(ids: string[]) => updateFilters({ molIds: ids })}
              loading={mols.isLoading}
              options={molOptions}
              popupWidth={360}
            />
            <DebouncedSearch
              placeholder="Материал или контрагент"
              value={q}
              onChange={(v) => updateFilters({ q: v })}
              style={{ width: 320 }}
            />
            <ResetFiltersButton
              disabled={!hasMaterialsFilters(params)}
              onReset={() => updateParams(resetPatch())}
            />
          </Space>
        }
      >
        <ResponsiveTable<UnifiedRow>
          items={rows}
          loading={movementsQuery.isLoading}
          numberedOffset={(page - 1) * PAGE_SIZE}
          pagination={{
            current: page,
            pageSize: PAGE_SIZE,
            total: movementsQuery.data?.total ?? 0,
            showSizeChanger: false,
            showTotal: (total) => `Всего: ${total}`,
          }}
          onChange={handleTableChange}
          rowKey="rowKey"
          emptyText="Нет данных"
          // У десяти из тринадцати колонок жёсткая ширина, и без своей
          // минимальной ширины таблица отдавала «Объекту», «Поставщику» и
          // «Подрядчику» по ~40px — подпись «ОБЪЕКТ» рвалась на пять строк.
          // Теперь у них свои ширины, а на узком экране таблица скроллится.
          scrollX={2270}
          numbered
          // «№» — номер строки страницы, а не поле сервера: клик по нему слал
          // sort=__num__, и сервер отвечал 400.
          numberedSortable={false}
          onRowClick={(r) => {
            // from=materials — флажок «после закрытия модалки вернуть
            // пользователя в Историю поступлений, а не оставить в Операциях».
            // Обрабатывается в OperationsPage.closeModal и savedOperationListUrl;
            // фильтры Истории возвращает память списков (shared/listMemory).
            if (r.type === 'intake' && r.deliveryId) {
              navigate(operationCardUrl('delivery', r.deliveryId, 'materials'));
            } else if (r.type === 'shipment' && r.shipmentId) {
              navigate(operationCardUrl('shipment', r.shipmentId, 'materials'));
            }
          }}
          columns={[
            {
              title: 'Тип',
              key: 'type',
              // Шире прежних 130: «Перемещение · поступление» и строка с номером под ним.
              width: 215,
              // По умолчанию открыт только «Поступление» — раздел исторически
              // называется «История поступлений». Пользователь снимает галочку
              // или ставит «Отгрузка», чтобы посмотреть исходящее движение.
              ...antdColumnFilter<UnifiedRow>({
                kind: 'values',
                title: 'Тип',
                options: [
                  { value: 'intake', label: TYPE_LABELS.intake.label },
                  { value: 'intake_transfer', label: TRANSFER_LABELS.in.label },
                  { value: 'shipment', label: TYPE_LABELS.shipment.label },
                  { value: 'shipment_transfer', label: TRANSFER_LABELS.out.label },
                ],
              }),
              filteredValue: types.length ? types : null,
              render: (_: unknown, r: UnifiedRow) => {
                // Иконка 📷 — открывает модалку с фото этой приёмки/отгрузки.
                // stopPropagation: иначе onRowClick параллельно открыл бы
                // edit-модалку в /operations.
                const targetId = r.type === 'intake' ? r.deliveryId : r.shipmentId;
                const targetKind = r.type === 'intake' ? 'delivery' : 'shipment';
                return (
                  <div>
                    <Space size={4}>
                      <Tag color={typeTagOf(r).color} style={{ marginInlineEnd: 0 }}>
                        {typeTagOf(r).label}
                      </Tag>
                      {targetId && (
                        <Tooltip title="Фото">
                          <Button
                            type="text"
                            size="small"
                            icon={<PictureOutlined />}
                            onClick={(e) => {
                              e.stopPropagation();
                              setPhotosFor({ kind: targetKind, id: targetId });
                            }}
                          />
                        </Tooltip>
                      )}
                    </Space>
                    {/* Вторая строка: номер заявки (карточка перемещения; клик по
                      строке — сама операция) или пометка старой отгрузки. */}
                    {r.transferId && r.transferDisplayId ? (
                      <div style={{ fontSize: 12 }}>
                        <a
                          onClick={(e) => {
                            e.stopPropagation();
                            navigate(`/operations?type=transfer&transfer=${r.transferId}`);
                          }}
                        >
                          {transferNo(r.transferDisplayId)}
                        </a>
                      </div>
                    ) : r.legacyTransfer ? (
                      <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block' }}>
                        старое · получатель не указан
                      </Typography.Text>
                    ) : null}
                  </div>
                );
              },
            },
            {
              title: 'Дата',
              dataIndex: 'date',
              width: 110,
              ...sortProps('date'),
              ...serverDateRangeColumnFilter<UnifiedRow>(dateRange, 'Дата'),
              render: (v: string | null) => (v ? new Date(v).toLocaleDateString('ru-RU') : '—'),
            },
            {
              title: 'Объект',
              width: 200,
              ...sortProps('siteName'),
              ...externalColumnFilter<UnifiedRow>({
                kind: 'values',
                title: 'Объект',
                options: siteOptions,
                loading: sites.isLoading,
                value: siteIds,
                onApply: (ids) => updateFilters({ siteIds: ids }),
              }),
              render: (_: unknown, r: UnifiedRow) => (
                <div>
                  <div>
                    {r.siteCode} · {r.siteName}
                  </div>
                  {r.transfer && r.counterSiteCode ? (
                    // Вторая сторона перемещения: откуда пришло или куда ушло.
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {r.transfer === 'in' ? 'с ' : 'на '}
                      {r.counterSiteCode}
                      {r.counterMolName ? ` · ${r.counterMolName}` : ''}
                    </Typography.Text>
                  ) : null}
                </div>
              ),
            },
            {
              title: 'Материал',
              dataIndex: 'materialName',
              width: 320,
              ...sortProps('materialName'),
            },
            {
              title: 'Кол-во',
              dataIndex: 'qty',
              width: 110,
              ...sortProps('qty'),
              render: (v: string | null) => trimQty(v),
            },
            {
              title: 'Ед.',
              dataIndex: 'unit',
              width: 80,
            },
            {
              title: 'МОЛ',
              dataIndex: 'molName',
              width: 200,
              ...externalColumnFilter<UnifiedRow>({
                kind: 'values',
                title: 'МОЛ',
                options: molOptions,
                loading: mols.isLoading,
                value: molIds,
                onApply: (ids) => updateFilters({ molIds: ids }),
              }),
              render: (v: string | null | undefined) => v ?? '—',
            },
            {
              title: 'Поставщик',
              dataIndex: 'supplierName',
              width: 180,
              render: (v: string | null) => v ?? '—',
            },
            {
              title: 'Подрядчик',
              dataIndex: 'contractorName',
              width: 180,
              ...externalColumnFilter<UnifiedRow>({
                kind: 'values',
                title: 'Подрядчик',
                options: contractorOptions,
                loading: customerCounterparties.isLoading,
                value: contractorIds,
                onApply: (ids) => updateFilters({ contractorIds: ids }),
              }),
              render: (v: string | null) => v ?? '—',
            },
            {
              title: '№ УПД',
              dataIndex: 'docNumber',
              width: 140,
              ...sortProps('docNumber'),
              render: (v: string | null) => v ?? '—',
            },
            {
              title: 'Дата УПД',
              dataIndex: 'docDate',
              // «ДАТА УПД» со стрелкой и воронкой в одну строку — от ~118px.
              width: 124,
              ...sortProps('docDate'),
              ...serverDateRangeColumnFilter<UnifiedRow>(docDateRange, 'Дата УПД'),
              render: (v: string | null) => formatDocDate(v),
            },
            {
              title: 'Сумма НДС',
              dataIndex: 'vatSum',
              width: 120,

              render: (v: string | null) => formatMoneyRu(v),
            },
            {
              title: 'Сумма',
              dataIndex: 'sum',
              width: 130,
              ...sortProps('sum'),
              render: (v: string | null) => formatMoneyRu(v),
            },
            {
              title: 'Статус',
              width: 160,
              ...sortProps('status'),
              render: (_: unknown, r: UnifiedRow) => (
                <Tag color={statusTagColor(r.statusCode)}>{r.statusLabel}</Tag>
              ),
            },
          ]}
          cardRender={(r) => (
            <div style={{ width: '100%' }}>
              <Space style={{ width: '100%', justifyContent: 'space-between' }}>
                <Typography.Text strong>{r.materialName}</Typography.Text>
                <Typography.Text strong>
                  {trimQty(r.qty)} {r.unit}
                </Typography.Text>
              </Space>
              <Space>
                <Tag color={typeTagOf(r).color}>{typeTagOf(r).label}</Tag>
                <Tag color={statusTagColor(r.statusCode)}>{r.statusLabel}</Tag>
                <Typography.Text type="secondary">
                  {r.siteCode} · {r.siteName}
                </Typography.Text>
              </Space>
              <Typography.Text type="secondary" style={{ display: 'block' }}>
                {r.date ? new Date(r.date).toLocaleDateString('ru-RU') : '—'} ·{' '}
                {r.type === 'intake' ? (r.supplierName ?? '—') : (r.contractorName ?? 'списание')}
              </Typography.Text>
              {r.type === 'intake' && (
                <Typography.Text type="secondary" style={{ display: 'block' }}>
                  Сумма {formatMoneyRu(r.sum)} · НДС {formatMoneyRu(r.vatSum)}
                </Typography.Text>
              )}
            </div>
          )}
        />
      </StickyPageHeader>
      <MaterialPhotosModal
        kind={photosFor?.kind ?? null}
        id={photosFor?.id ?? null}
        open={photosFor !== null}
        onClose={() => setPhotosFor(null)}
      />
    </StickyPageHeader>
  );
}
