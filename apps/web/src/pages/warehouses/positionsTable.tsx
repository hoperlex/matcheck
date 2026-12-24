// Столбцы позиций с сортировкой и воронкой — общие для «Всех позиций» и «Материалов»
// человека. Сортирует и фильтрует сервер по всему списку, а не по странице.

import { Tag, Tooltip, Typography } from 'antd';
import type {
  WarehouseOnly,
  WarehousePosition,
  WarehousePositionSort,
  WarehousePositionsResponse,
} from '@matcheck/contracts';
import { externalColumnFilter } from '../../shared/ui/ColumnFilterWindow';
import { ClampText } from '../../shared/ui/ResponsiveTable';
import type { ActiveFilterChip } from '../../shared/ui/ActiveFilterChips';
import type { ToolColumn } from '../../shared/ui/columnTools';
import { qtyRu } from '../../services/warehouses';
import { antdOrder, type AddressPatch, type PositionsState } from './listAddress';
import {
  HeaderHint,
  MaterialTypes,
  PositionMarks,
  StoredNote,
  TYPE_COLUMN_HINT,
  TYPE_COLUMN_WIDTH,
  countRu,
  purposeLabel,
  typeFilterPatch,
  typeOptions,
} from './shared';

type Counts = Pick<WarehousePositionsResponse, 'typeCounts' | 'unitCounts'> | undefined;

const ONLY_LABEL: Record<WarehouseOnly, string> = {
  positive: 'Больше нуля',
  negative: 'Меньше нуля',
  reserved: 'Есть в заявках',
  available: 'Есть доступное',
  received: 'Есть поступления',
  transferIn: 'Есть полученное',
  transferOut: 'Есть переданное',
  correction: 'Есть поправка',
};

/** Действующие воронки, у которых нет поля над таблицей. */
export function positionChips(st: PositionsState, update: (p: AddressPatch) => void): ActiveFilterChip[] {
  const drop = (k: WarehouseOnly) => update({ only: st.only.filter((x) => x !== k).join(','), page: null });
  return [
    ...(st.unit.length
      ? [{ key: 'unit', label: `Ед. изм.: ${st.unit.join(', ')}`, onClear: () => update({ unit: null, page: null }) }]
      : []),
    ...st.only.map((k) => ({
      key: k,
      label: k === 'positive' || k === 'negative' ? `Остаток: ${ONLY_LABEL[k].toLowerCase()}` : ONLY_LABEL[k],
      onClear: () => drop(k),
    })),
  ];
}

export const POSITION_FILTERS_OFF: AddressPatch = {
  q: null,
  mtype: null,
  os: null,
  unit: null,
  only: null,
  sort: null,
  order: null,
  page: null,
};

export const positionsFiltered = (st: PositionsState) => !!(st.q || st.type || st.unit.length || st.only.length);

/** Название в две строки, под ним — инвентарный номер, признак и пометки пути. */
export function PositionName({
  p,
  onOpen,
  onOpenTransfer,
  purpose = false,
}: {
  p: WarehousePosition;
  onOpen: () => void;
  onOpenTransfer: (id: string) => void;
  purpose?: boolean;
}) {
  return (
    <div>
      <a onClick={onOpen}>
        <ClampText text={p.name} />
      </a>
      {p.inventoryNumber || (purpose && p.purpose) ? (
        <div>
          {p.inventoryNumber ? <span className="mc-wh-note">инв. {p.inventoryNumber} </span> : null}
          {purpose && p.purpose ? <Tag>{purposeLabel(p.purpose)}</Tag> : null}
        </div>
      ) : null}
      <PositionMarks p={p} onOpenTransfer={onOpenTransfer} />
    </div>
  );
}

/**
 * Столбцы. `pick` достаёт позицию из строки таблицы: у строки объекта (группы) позиции нет,
 * и её ячейки пустые.
 */
export function positionColumns<T>({
  st,
  counts,
  update,
  pick,
  defaultSort,
  today,
}: {
  st: PositionsState;
  counts: Counts;
  update: (p: AddressPatch) => void;
  pick: (row: T) => WarehousePosition | null;
  /** Обычный порядок списка: стрелка показана, пока столбец не выбран. */
  defaultSort: WarehousePositionSort;
  /** Столбцы «В заявках» и «Доступно»: только на сегодня и только у одного держателя. */
  today: boolean;
}) {
  const sort = (key: WarehousePositionSort) => ({
    key,
    sorter: true as const,
    sortOrder: st.sort === key || (!st.sort && key === defaultSort) ? antdOrder(st.sort ? st.order : 'asc') : null,
  });
  /** Количества: первым щелчком — самые большие. */
  const sortQty = (key: WarehousePositionSort) => ({
    ...sort(key),
    align: 'right' as const,
    sortDirections: ['descend', 'ascend'] as ('descend' | 'ascend')[],
  });
  const onlyFilter = (title: string, keys: WarehouseOnly[], hint?: string) =>
    externalColumnFilter<T>({
      kind: 'values',
      title,
      hint,
      single: true,
      options: keys.map((k) => ({ value: k, label: ONLY_LABEL[k] })),
      value: st.only.filter((k) => keys.includes(k)),
      onApply: (v) => update({ only: [...st.only.filter((k) => !keys.includes(k)), ...v].join(','), page: null }),
    });
  const cell =
    (render: (p: WarehousePosition) => React.ReactNode) =>
    (_: unknown, row: T): React.ReactNode => {
      const p = pick(row);
      return p ? render(p) : null;
    };
  const turnover = (key: 'received' | 'transferIn' | 'transferOut' | 'correction', title: string, hint: string, width: number): ToolColumn<T> => ({
    title: <HeaderHint title={title} hint={hint} />,
    width,
    ...sortQty(key),
    ...onlyFilter(title, [key]),
    render: cell((p) => (Number(p[key]) ? qtyRu(p[key]) : '—')),
  });

  const name: ToolColumn<T> = {
    title: 'Наименование',
    ellipsis: false,
    ...sort('name'),
    ...externalColumnFilter<T>({
      kind: 'text',
      title: 'Наименование',
      placeholder: 'Часть названия…',
      value: st.q,
      onApply: (v) => update({ q: v, page: null }),
    }),
  };
  const type: ToolColumn<T> = {
    title: <HeaderHint title="Тип" hint={TYPE_COLUMN_HINT} />,
    width: TYPE_COLUMN_WIDTH,
    ellipsis: false,
    ...sort('type'),
    ...externalColumnFilter<T>({
      kind: 'values',
      title: 'Тип',
      single: true,
      options: typeOptions(counts?.typeCounts).flatMap((g) => g.options),
      value: st.type ? [st.type] : [],
      onApply: (v) => update(typeFilterPatch(v[0] as Parameters<typeof typeFilterPatch>[0])),
    }),
    render: cell((p) => <MaterialTypes types={p.types} />),
  };
  const unit: ToolColumn<T> = {
    title: 'Ед. изм.',
    width: 122,
    ...sort('unit'),
    ...externalColumnFilter<T>({
      kind: 'values',
      title: 'Единица измерения',
      options: (counts?.unitCounts ?? [])
        .filter((u) => u.unit)
        .map((u) => ({ value: u.unit, label: `${u.unit} (${countRu(u.positions)})` })),
      value: st.unit,
      onApply: (v) => update({ unit: v, page: null }),
    }),
    render: cell((p) => p.unit),
  };
  const quantities: ToolColumn<T>[] = [
    ...(st.isPeriod
      ? [
          {
            title: <HeaderHint title="Остаток на начало" hint="Сколько числилось к началу первого дня периода." />,
            width: 140,
            ...sortQty('opening'),
            render: cell((p) => qtyRu(p.opening)),
          },
          turnover('received', 'Поступило по приёмкам', 'Приёмки за период, где он указан получателем.', 170),
          turnover('transferIn', 'Получено перемещением', 'Перемещения к нему, приёмка которых подтверждена за период.', 185),
          turnover('transferOut', 'Передано перемещением', 'Перемещения от него, приёмка которых подтверждена за период.', 185),
          turnover(
            'correction',
            'Поправка при загрузке остатков',
            'На сколько загрузка остатков из 1С изменила то, что было посчитано до неё.',
            195,
          ),
        ]
      : []),
    {
      title: (
        <HeaderHint
          title={st.isPeriod ? 'Остаток на конец' : 'Остаток'}
          hint="Сколько числится на конец дня, в том числе груз в пути: до подтверждения приёмки он остаётся за отправителем. Метры, штуки и килограммы сравнивать нельзя: перед сортировкой выберите единицу измерения."
        />
      ),
      width: 145,
      ellipsis: false,
      ...sortQty('qty'),
      ...onlyFilter('Остаток', ['positive', 'negative']),
      render: cell((p) => (
        <Typography.Text strong type={Number(p.qty) < 0 ? 'danger' : undefined}>
          {qtyRu(p.qty)}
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
    ...(today
      ? [
          {
            title: <HeaderHint title="В заявках на перемещение" hint="Уже в заявках на перемещение, ещё не отгружено." />,
            width: 180,
            ...sortQty('reserved'),
            ...onlyFilter('В заявках на перемещение', ['reserved']),
            render: cell((p) => (Number(p.reserved) ? qtyRu(p.reserved) : '—')),
          },
          {
            title: (
              <HeaderHint
                title="Доступно к перемещению"
                hint="Можно переместить сейчас: остаток − в пути − в заявках − на хранении на Центральном складе."
              />
            ),
            width: 180,
            ...sortQty('available'),
            ...onlyFilter('Доступно к перемещению', ['available']),
            render: cell((p) => qtyRu(p.free.available)),
          },
        ]
      : []),
  ];
  return { name, type, unit, quantities, sort };
}

/** Ширина таблицы: столбцы без ширины (название) получают не меньше `flexible`. */
export function tableWidth<T>(columns: readonly ToolColumn<T>[], flexible: number): number {
  return columns.reduce((sum, c) => sum + (typeof c.width === 'number' ? c.width : flexible), 0);
}
