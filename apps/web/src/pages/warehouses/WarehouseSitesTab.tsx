// «Склады → Объекты»: Центральный склад каждого объекта — материалы его МОЛ (СУ-10) и
// материалы его подрядчиков. Строка раскрывается: кто на объекте и сколько за ним числится;
// отсюда же открывается перемещение — отправитель уже выбран.

import { useState } from 'react';
import { Alert, Button, Space, Spin, Table, Tag, Tooltip, Typography } from 'antd';
import { SwapOutlined } from '@ant-design/icons';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  CONTRACTOR_SITE_KIND_LABELS,
  type WarehouseSiteHolder,
  type WarehouseSiteRow,
} from '@matcheck/contracts';
import { warehousesApi, warehousesKeys } from '../../services/warehouses';
import { CENTRAL, type SideRef } from '../transfers/sides';
import { HeaderHint, HolderTags, plural } from './shared';

const ru = (n: number) => n.toLocaleString('ru-RU');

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
            width: canMove ? 270 : 130,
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
  if (site.isError) return <Alert type="error" showIcon message="Не удалось загрузить склад объекта" />;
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
    <div style={{ padding: '4px 0 8px' }}>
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

export function WarehouseSitesTab({
  date,
  q,
  siteIds,
  started,
  ...actions
}: { date: string; q: string; siteIds: string[]; started: boolean } & Actions) {
  const filter = { date, q: q || undefined };
  const sites = useQuery({
    queryKey: warehousesKeys.sites(filter),
    queryFn: () => warehousesApi.sites(filter),
    enabled: started,
    placeholderData: keepPreviousData,
  });
  const items = (sites.data?.items ?? []).filter((s) => !siteIds.length || siteIds.includes(s.id));
  // Выбран один объект — сразу раскрыт: за ним и пришли.
  const only = siteIds.length === 1 && items.length === 1 ? items[0]!.id : null;
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const isOpen = (id: string) => toggled[id] ?? id === only;

  if (sites.isError) return <Alert type="error" showIcon message="Не удалось загрузить объекты" />;
  return (
    <Table<WarehouseSiteRow>
      rowKey="id"
      size="middle"
      loading={sites.isLoading}
      dataSource={items}
      pagination={false}
      scroll={{ x: 1080 }}
      locale={{ emptyText: started ? 'Объектов не нашлось' : 'Учёт ещё не начат' }}
      expandable={{
        expandedRowKeys: items.filter((s) => isOpen(s.id)).map((s) => s.id),
        onExpand: (open, r) => setToggled((p) => ({ ...p, [r.id]: open })),
        expandRowByClick: true,
        expandedRowRender: (r) => <SiteCard row={r} date={date} {...actions} />,
      }}
      columns={[
        {
          title: 'Объект',
          key: 'site',
          render: (_, r) => (
            <span>
              <b>{r.code}</b> · {r.name}
            </span>
          ),
        },
        {
          title: (
            <HeaderHint
              title="Материалы МОЛ (СУ-10)"
              hint="Сколько МОЛ с остатком на объекте и сколько разных позиций за ними числится — это не количество материала."
            />
          ),
          key: 'mols',
          width: 230,
          render: (_, r) =>
            r.mols.holders ? `${r.mols.holders} МОЛ · ${ru(r.mols.positions)}` : <Typography.Text type="secondary">—</Typography.Text>,
        },
        {
          title: (
            <HeaderHint
              title="Материалы подрядчиков"
              hint="Подрядчики объекта и сколько позиций за ними числится. У многих подрядчиков остатков в MatCheck ещё нет."
            />
          ),
          key: 'contractors',
          width: 250,
          render: (_, r) =>
            r.contractors.holders ? (
              `${r.contractors.holders} ${plural(r.contractors.holders, 'подрядчик', 'подрядчика', 'подрядчиков')} · ${ru(r.contractors.positions)}`
            ) : (
              <Typography.Text type="secondary">—</Typography.Text>
            ),
        },
        { title: 'Всего', key: 'total', width: 100, align: 'right', render: (_, r) => <b>{ru(r.total.positions)}</b> },
        { title: 'Из них ОС', key: 'assets', width: 110, align: 'right', render: (_, r) => ru(r.total.assets) },
        {
          title: <HeaderHint title="В пути" hint="Перемещения, которые едут с объекта и на объект." />,
          key: 'transit',
          width: 170,
          render: (_, r) =>
            r.inTransitOut || r.inTransitIn ? (
              <span>
                {[r.inTransitOut ? `с объекта ${r.inTransitOut}` : null, r.inTransitIn ? `на объект ${r.inTransitIn}` : null]
                  .filter(Boolean)
                  .join(', ')}
              </span>
            ) : (
              <Typography.Text type="secondary">—</Typography.Text>
            ),
        },
      ]}
    />
  );
}
