// «Склады → Объекты»: Центральный склад каждого объекта — материалы его МОЛ (СУ-10) и
// материалы его подрядчиков. Строка раскрывается: кто на объекте и сколько за ним числится;
// отсюда же открывается перемещение — отправитель уже выбран.

import { useState } from 'react';
import { Button, Space, Spin, Table, Tag, Tooltip, Typography, type TableProps } from 'antd';
import { SwapOutlined } from '@ant-design/icons';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  CONTRACTOR_SITE_KIND_LABELS,
  type WarehouseSiteHolder,
  type WarehouseSiteRow,
} from '@matcheck/contracts';
import { warehousesApi, warehousesKeys } from '../../services/warehouses';
import { ResponsiveTable } from '../../shared/ui/ResponsiveTable';
import type { externalColumnFilter } from '../../shared/ui/ColumnFilterWindow';
import type { ColumnToolsState, ToolColumn } from '../../shared/ui/columnTools';
import { parseCsvIds } from '../../shared/utils/csvIds';
import { CENTRAL, type SideRef } from '../transfers/sides';
import { tableWidth } from './positionsTable';
import { HeaderHint, HolderTags, LoadError, busy, countRu as ru, plural } from './shared';

/** Названия воронок вкладки — для меток действующих фильтров. */
export const SITE_FILTER_TITLE: Record<string, string> = {
  mols: 'Позиции у МОЛ',
  contractors: 'Позиции у подрядчиков',
  assets: 'ОС',
  transit: 'Перемещения в пути',
};
const yesNo = (n: number) => (n ? 'Есть' : 'Нет');

type Actions = {
  /** Нет права или дата не сегодня — кнопок «Переместить» нет. */
  canMove: boolean;
  onMove: (siteId: string, from: SideRef) => void;
  /** holder null — материалы всего склада объекта. */
  onOpenMaterials: (siteId: string, holder: SideRef | null) => void;
};

function HolderList({
  siteId,
  list,
  canMove,
  onMove,
  onOpenMaterials,
}: { siteId: string; list: WarehouseSiteHolder[] } & Actions) {
  const [all, setAll] = useState(false);
  const withStock = list.filter((h) => h.positions > 0 || h.stored > 0);
  const empty = list.length - withStock.length;
  // Подрядчиков без остатка в MatCheck большинство — по умолчанию одной строкой.
  const rows = all ? list : withStock;
  return (
    <>
      <Table<WarehouseSiteHolder>
        size="small"
        rowKey="holder"
        showHeader={false}
        pagination={false}
        dataSource={rows}
        locale={{ emptyText: 'Ничего не числится' }}
        columns={[
          {
            key: 'name',
            className: 'mc-wrap',
            render: (_, h) => (
              <Space size={6} wrap>
                <span>{h.name}</span>
                {h.siteKind ? (
                  <Typography.Text type="secondary">{CONTRACTOR_SITE_KIND_LABELS[h.siteKind]}</Typography.Text>
                ) : null}
                {h.flag ? <HolderTags holder={h} /> : null}
              </Space>
            ),
          },
          {
            key: 'positions',
            className: 'mc-wrap',
            width: 210,
            align: 'right',
            render: (_, h) => (
              <span>
                {ru(h.positions)} {plural(h.positions, 'позиция', 'позиции', 'позиций')}
                {h.assets ? <Typography.Text type="secondary"> (ОС {ru(h.assets)})</Typography.Text> : null}
                {h.stored ? (
                  <div>
                    <Tag color="cyan" style={{ marginInlineEnd: 0 }}>
                      на хранении {ru(h.stored)}
                    </Tag>
                  </div>
                ) : null}
              </span>
            ),
          },
          {
            key: 'actions',
            className: 'mc-wrap',
            width: canMove ? 290 : 140,
            align: 'right',
            render: (_, h) => (
              <Space>
                <Button size="small" onClick={() => onOpenMaterials(siteId, h.holder)}>
                  Материалы
                </Button>
                {canMove ? (
                  <Tooltip
                    title={
                      h.kind === 'contractor_op'
                        ? 'Подрядчика нет в справочнике «Контрагенты» — переместить нельзя'
                        : null
                    }
                  >
                    <Button
                      size="small"
                      icon={<SwapOutlined />}
                      disabled={h.kind === 'contractor_op'}
                      onClick={() => onMove(siteId, h.holder)}
                    >
                      Переместить
                    </Button>
                  </Tooltip>
                ) : null}
              </Space>
            ),
          },
        ]}
      />
      {empty > 0 ? (
        <Button type="link" size="small" onClick={() => setAll((v) => !v)}>
          {all ? 'Скрыть без остатка' : `Ещё без остатка: ${empty}`}
        </Button>
      ) : null}
    </>
  );
}

function SiteCard({ row, date, ...actions }: { row: WarehouseSiteRow; date: string } & Actions) {
  const site = useQuery({
    queryKey: warehousesKeys.site(row.id, { date }),
    queryFn: () => warehousesApi.site(row.id, { date }),
  });
  if (site.isError) return <LoadError what="склад объекта" onRetry={() => void site.refetch()} />;
  if (!site.data) return <Spin />;
  const sum = (list: WarehouseSiteHolder[]) => list.reduce((s, h) => s + h.positions, 0);
  const section = (title: string, list: WarehouseSiteHolder[]) => (
    <div style={{ marginTop: 12 }}>
      <Typography.Text strong>{title}</Typography.Text>{' '}
      <Typography.Text type="secondary">{ru(sum(list))}</Typography.Text>
      <HolderList siteId={row.id} list={list} {...actions} />
    </div>
  );
  return (
    // Щелчок внутри раскрытого объекта строку не сворачивает.
    <div style={{ padding: '4px 0 8px' }} onClick={(e) => e.stopPropagation()}>
      <Space style={{ justifyContent: 'space-between', width: '100%' }} wrap>
        <Typography.Title level={5} style={{ margin: 0 }}>
          Центральный склад {row.code} · {ru(row.total.positions)}{' '}
          {plural(row.total.positions, 'позиция', 'позиции', 'позиций')}
        </Typography.Title>
        <Space>
          <Button size="small" onClick={() => actions.onOpenMaterials(row.id, null)}>
            Все материалы склада
          </Button>
          {actions.canMove ? (
            <Button size="small" type="primary" icon={<SwapOutlined />} onClick={() => actions.onMove(row.id, CENTRAL)}>
              Переместить со склада
            </Button>
          ) : null}
        </Space>
      </Space>
      {section('Материалы МОЛ (СУ-10)', site.data.mols)}
      {section('Материалы подрядчиков', site.data.contractors)}
    </div>
  );
}

/** Раскрытые объекты в адресе: `open` — их id, «none» — свёрнут и тот, что раскрывается сам. */
const NONE_OPEN = 'none';

export function WarehouseSitesTab({
  date,
  q,
  siteIds,
  started,
  emptyText,
  siteFilter,
  tools,
  onTools,
  open,
  onOpen,
  returned,
  ...actions
}: {
  date: string;
  q: string;
  siteIds: string[];
  started: boolean;
  emptyText: (nothing: string, loaded: boolean) => string;
  /** Воронка «Объект»: то же поле, что над таблицей. */
  siteFilter: ReturnType<typeof externalColumnFilter<WarehouseSiteRow>>;
  tools: ColumnToolsState;
  onTools: NonNullable<TableProps<WarehouseSiteRow>['onChange']>;
  open: string | null;
  onOpen: (open: string | null) => void;
  /** Объект, из которого ушли к материалам: при возврате он на экране. */
  returned: string | null;
} & Actions) {
  const filter = { date, q: q || undefined };
  const sites = useQuery({
    queryKey: warehousesKeys.sites(filter),
    queryFn: () => warehousesApi.sites(filter),
    enabled: started,
    placeholderData: keepPreviousData,
  });
  const items = (sites.data?.items ?? []).filter((s) => !siteIds.length || siteIds.includes(s.id));
  // Выбран один объект — сразу раскрыт: за ним и пришли.
  const own = siteIds.length === 1 && items.length === 1 ? [items[0]!.id] : [];
  const opened = open === null ? own : open === NONE_OPEN ? [] : parseCsvIds(open);
  const toggle = (id: string, on: boolean) => {
    const next = on ? [...opened, id] : opened.filter((x) => x !== id);
    onOpen(next.length ? next.join(',') : own.length ? NONE_OPEN : null);
  };

  if (sites.isError) return <LoadError what="объекты" onRetry={() => void sites.refetch()} />;

  const none = <Typography.Text type="secondary">—</Typography.Text>;
  const columns: ToolColumn<WarehouseSiteRow>[] = [
    {
      title: 'Объект',
      key: 'site',
      fixed: 'left',
      ellipsis: false,
      tools: { text: (r) => `${r.code} · ${r.name}` },
      ...siteFilter,
      render: (_: unknown, r) => (
        <span>
          <b>{r.code}</b> · {r.name}
        </span>
      ),
    },
    {
      title: (
        <HeaderHint
          title="Позиций у МОЛ (СУ-10)"
          hint="Сколько разных позиций числится за МОЛ на объекте и сколько таких МОЛ — это не количество материала."
        />
      ),
      key: 'mols',
      width: 190,
      sortDirections: ['descend', 'ascend'],
      tools: { label: SITE_FILTER_TITLE.mols, text: (r) => yesNo(r.mols.positions), sortValue: (r) => r.mols.positions },
      render: (_: unknown, r) =>
        r.mols.holders ? (
          <span>
            <span className="mc-wh-count">{ru(r.mols.positions)}</span>{' '}
            <Typography.Text type="secondary">· {r.mols.holders} МОЛ</Typography.Text>
          </span>
        ) : (
          none
        ),
    },
    {
      title: (
        <HeaderHint
          title="Позиций у подрядчиков"
          hint="Сколько разных позиций числится за подрядчиками объекта и у скольких из них есть остаток. У многих подрядчиков остатков в MatCheck ещё нет."
        />
      ),
      key: 'contractors',
      width: 235,
      sortDirections: ['descend', 'ascend'],
      tools: {
        label: SITE_FILTER_TITLE.contractors,
        text: (r) => yesNo(r.contractors.positions),
        sortValue: (r) => r.contractors.positions,
      },
      render: (_: unknown, r) => {
        const { holders, withStock, positions } = r.contractors;
        if (!holders) return none;
        if (!withStock) {
          return (
            <Typography.Text type="secondary">
              нет остатков · {holders} {plural(holders, 'подрядчик', 'подрядчика', 'подрядчиков')}
            </Typography.Text>
          );
        }
        return (
          <span>
            <span className="mc-wh-count">{ru(positions)}</span>{' '}
            <Typography.Text type="secondary">
              · у {withStock} из {holders}
            </Typography.Text>
          </span>
        );
      },
    },
    {
      title: 'Всего позиций',
      key: 'total',
      width: 145,
      align: 'right',
      sortDirections: ['descend', 'ascend'],
      tools: { text: (r) => String(r.total.positions), sortValue: (r) => r.total.positions, filter: false },
      render: (_: unknown, r) => <b>{ru(r.total.positions)}</b>,
    },
    {
      title: <HeaderHint title="В том числе ОС" hint="Основные средства: оборудование с инвентарным номером." />,
      key: 'assets',
      width: 145,
      align: 'right',
      sortDirections: ['descend', 'ascend'],
      tools: { label: SITE_FILTER_TITLE.assets, text: (r) => yesNo(r.total.assets), sortValue: (r) => r.total.assets },
      render: (_: unknown, r) => ru(r.total.assets),
    },
    {
      title: <HeaderHint title="Перемещения в пути" hint="Перемещения, которые едут с объекта и на объект." />,
      key: 'transit',
      width: 190,
      ellipsis: false,
      sortDirections: ['descend', 'ascend'],
      tools: {
        label: SITE_FILTER_TITLE.transit,
        text: (r) => yesNo(r.inTransitOut + r.inTransitIn),
        sortValue: (r) => r.inTransitOut + r.inTransitIn,
      },
      render: (_: unknown, r) =>
        r.inTransitOut || r.inTransitIn ? (
          <span>
            {[r.inTransitOut ? `с объекта ${r.inTransitOut}` : null, r.inTransitIn ? `на объект ${r.inTransitIn}` : null]
              .filter(Boolean)
              .join(', ')}
          </span>
        ) : (
          none
        ),
    },
  ];

  return (
    <ResponsiveTable<WarehouseSiteRow>
      rowKey="id"
      items={items}
      loading={busy(sites)}
      columns={columns}
      autoColumnTools={{ total: items.length, state: tools }}
      onChange={onTools}
      mobileTable
      cardRender={() => null}
      scrollX={48 + tableWidth(columns, 230)}
      emptyText={emptyText('Объектов не нашлось', !!sites.data)}
      pagination={{ pageSize: 500, showSizeChanger: false, hideOnSinglePage: false, showTotal: (t) => `Объектов: ${ru(t)}` }}
      scrollToRow={returned}
      expandable={{
        fixed: 'left',
        expandedRowKeys: opened,
        onExpand: (on, r) => toggle(r.id, on),
        expandRowByClick: true,
        expandedRowRender: (r) => <SiteCard row={r} date={date} {...actions} />,
      }}
    />
  );
}
