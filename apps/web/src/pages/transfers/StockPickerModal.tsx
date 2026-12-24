// «Выбрать из остатков»: позиции отправителя на объекте на сегодня. Со склада объекта — всех
// его МОЛ и подрядчиков, видно, чья позиция; у подрядчика то, что сдано на хранение, —
// отдельной строкой со своим «доступно». Поиск и страницы — на сервере: на складе объекта
// тысячи позиций. Выбранное не сбрасывается при поиске и переходе по страницам.

import { useState } from 'react';
import { Alert, Modal, Pagination, Select, Space, Table, Tag, Tooltip, Typography } from 'antd';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { WarehousePosition, WarehouseTypeFilter } from '@matcheck/contracts';
import { qtyRu, warehousesApi, warehousesKeys } from '../../services/warehouses';
import { useBreakpoint } from '../../shared/hooks/useBreakpoint';
import { DebouncedSearch } from '../../shared/ui/DebouncedSearch';
import { DELIVERY_PURPOSE_LABELS } from '../../shared/utils/deliveryPurpose';
import { MaterialTypes, MaterialTypeSelect, TYPE_COLUMN_WIDTH } from '../warehouses/shared';
import { CENTRAL, holderTitle, type SideRef } from './sides';
import type { DraftItem } from './transferForm';

export type StockPart = 'free' | 'stored';

const PAGE = 50;

/**
 * Таблица занимает всё окно: 268px — поля окна, заголовок, поиск, шапка таблицы, страницы и
 * кнопки. Прокручиваются только строки, шапка на месте.
 */
const TABLE_HEIGHT = 'calc(100dvh - 268px)';

/** Одна и та же позиция дважды не добавляется: держатель, ключ и часть. */
export const stockKey = (holder: SideRef, key: string, part: StockPart): string => `${holder}|${key}|${part}`;

export const takenKey = (i: DraftItem, from: SideRef): string | null =>
  i.sourceKey ? stockKey(i.holder ?? from, i.sourceKey, i.fromStorage ? 'stored' : 'free') : null;

/**
 * Позиция остатков → строка формы (количество — всё доступное). central — строка берётся со
 * склада объекта и помнит, чья она и из какой части.
 */
export function draftFromPosition(
  p: WarehousePosition,
  opts: { part?: StockPart; central?: boolean } = {},
): DraftItem {
  const part = opts.part ?? 'free';
  const available = p[part].available ?? p[part].qty;
  return {
    key: crypto.randomUUID(),
    itemKind: p.itemKind,
    nameRaw: p.name,
    unit: p.unit,
    qty: Number(available) > 0 ? available : null,
    inventoryNumber: p.inventoryNumber,
    serialNumber: null,
    comment: null,
    sourceKey: p.key,
    purpose: p.purpose,
    available,
    types: p.types,
    ...(opts.central
      ? {
          holder: p.holder.holder,
          holderName: p.holder.name,
          fromStorage: p.holder.kind === 'contractor' ? part === 'stored' : null,
        }
      : {}),
  };
}

type Row = { key: string; p: WarehousePosition; part: StockPart; blocked: string | null };

export function stockRows(items: WarehousePosition[], central: boolean, taken: Set<string>): Row[] {
  return items.flatMap((p) => {
    const parts: StockPart[] = central && Number(p.stored.qty) > 0 ? ['free', 'stored'] : ['free'];
    return parts.flatMap((part): Row[] => {
      if (Number(p[part].qty) <= 0) return [];
      const key = stockKey(p.holder.holder, p.key, part);
      const blocked =
        p.holder.kind === 'contractor_op'
          ? 'Подрядчика нет в справочнике «Контрагенты» — переместить нельзя'
          : taken.has(key)
            ? 'Уже в заявке'
            : Number(p[part].available ?? p[part].qty) <= 0
              ? 'Всё уже в других заявках или в пути'
              : null;
      return [{ key, p, part, blocked }];
    });
  });
}

export function StockPickerModal({
  from,
  me = false,
  siteId,
  title,
  taken,
  onClose,
  onPick,
}: {
  /** Отправитель: central — весь склад объекта. */
  from: SideRef;
  /** «Пользователь»: свои остатки — держателя берёт сервер из учётки. */
  me?: boolean;
  siteId: string;
  title: string;
  /** Уже добавленные в форму (takenKey) — второй раз не выбираются. */
  taken: Set<string>;
  onClose: () => void;
  onPick: (items: DraftItem[]) => void;
}) {
  const central = from === CENTRAL;
  const [q, setQ] = useState('');
  const [type, setType] = useState<WarehouseTypeFilter | undefined>();
  const [holderKind, setHolderKind] = useState<'mol' | 'contractor' | undefined>();
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<Map<string, Row>>(new Map());
  const narrow = useBreakpoint() === 'mobile';
  const filter = { siteId: [siteId], q: q || undefined, type, limit: PAGE, offset: (page - 1) * PAGE };
  const stock = useQuery({
    queryKey: warehousesKeys.items({ picker: me ? 'me' : from, holderKind, ...filter }),
    queryFn: () =>
      me
        ? warehousesApi.me(filter)
        : central
          ? warehousesApi.items({ ...filter, holderKind })
          : warehousesApi.holder(from, filter),
    placeholderData: keepPreviousData,
    staleTime: 15_000,
  });
  const rows = stockRows(stock.data?.items ?? [], central, taken);

  return (
    <Modal
      open
      // Размер постоянный, как у самой формы: загрузка и поиск окно не двигают.
      width={1400}
      rootClassName="mc-modal-fill"
      title={title}
      okText={selected.size ? `Добавить (${selected.size})` : 'Добавить'}
      okButtonProps={{ disabled: selected.size === 0 }}
      cancelText="Отмена"
      onCancel={onClose}
      onOk={() => onPick([...selected.values()].map((r) => draftFromPosition(r.p, { part: r.part, central })))}
    >
      {stock.isError ? (
        <Alert type="error" showIcon message={(stock.error as Error).message || 'Не удалось загрузить остатки'} />
      ) : stock.data && !stock.data.started ? (
        <Alert type="info" showIcon message="Учёт ещё не начат — остатков пока нет. Впишите позиции вручную." />
      ) : (
        <>
          <Space wrap style={{ marginBottom: 8 }}>
            <DebouncedSearch
              placeholder="Наименование"
              value={q}
              onChange={(v) => {
                setQ(v);
                setPage(1);
              }}
              style={{ width: 300 }}
            />
            {central ? (
              <Select<'all' | 'mol' | 'contractor'>
                aria-label="Чьи позиции"
                style={{ width: 210 }}
                value={holderKind ?? 'all'}
                onChange={(v) => {
                  setHolderKind(v === 'all' ? undefined : v);
                  setPage(1);
                }}
                options={[
                  { value: 'all', label: 'Все позиции склада' },
                  { value: 'mol', label: 'Только МОЛ' },
                  { value: 'contractor', label: 'Только подрядчики' },
                ]}
              />
            ) : null}
            <MaterialTypeSelect
              value={type}
              counts={stock.data?.typeCounts}
              onChange={(v) => {
                setType(v);
                setPage(1);
              }}
            />
          </Space>
          <Table<Row>
            size="small"
            rowKey="key"
            loading={stock.isFetching}
            dataSource={rows}
            // На узком экране поиск занимает несколько строк — там прокручивается окно целиком.
            scroll={{ y: narrow ? undefined : TABLE_HEIGHT, x: central ? 1080 : 860 }}
            locale={{ emptyText: q || type || holderKind ? 'Ничего не нашлось' : 'На этом объекте ничего не числится' }}
            // Страницы листает сервер, а строк бывает больше позиций (хранение — отдельной
            // строкой): встроенная постраничность таблицы обрезала бы лишние.
            pagination={false}
            rowSelection={{
              selectedRowKeys: [...selected.keys()],
              preserveSelectedRowKeys: true,
              onSelect: (r, on) =>
                setSelected((prev) => {
                  const next = new Map(prev);
                  if (on) next.set(r.key, r);
                  else next.delete(r.key);
                  return next;
                }),
              onSelectAll: (on, _all, changed) =>
                setSelected((prev) => {
                  const next = new Map(prev);
                  for (const r of changed) {
                    if (on) next.set(r.key, r);
                    else next.delete(r.key);
                  }
                  return next;
                }),
              getCheckboxProps: (r) => ({ disabled: !!r.blocked }),
            }}
            columns={[
              {
                title: 'Наименование',
                key: 'name',
                render: (_, r) => (
                  <div>
                    {r.p.name}
                    {r.p.inventoryNumber ? (
                      <Typography.Text type="secondary"> · инв. {r.p.inventoryNumber}</Typography.Text>
                    ) : null}
                    {r.p.purpose ? <Tag style={{ marginLeft: 6 }}>{DELIVERY_PURPOSE_LABELS[r.p.purpose]}</Tag> : null}
                    {r.blocked ? (
                      <div>
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                          {r.blocked}
                        </Typography.Text>
                      </div>
                    ) : null}
                  </div>
                ),
              },
              ...(central
                ? [
                    {
                      title: 'Чья позиция',
                      key: 'holder',
                      width: 240,
                      render: (_: unknown, r: Row) => (
                        <div>
                          {r.p.holder.kind === 'mol' ? holderTitle({ kind: 'mol', name: r.p.holder.name }) : r.p.holder.name}
                          {r.p.holder.kind === 'contractor' && Number(r.p.stored.qty) !== 0 ? (
                            <div>
                              <Tag color={r.part === 'stored' ? 'cyan' : 'default'}>
                                {r.part === 'stored' ? 'на хранении' : 'у подрядчика'}
                              </Tag>
                            </div>
                          ) : null}
                        </div>
                      ),
                    },
                  ]
                : []),
              {
                title: 'Тип',
                key: 'type',
                width: TYPE_COLUMN_WIDTH,
                render: (_, r) => <MaterialTypes types={r.p.types} />,
              },
              { title: 'Ед.', key: 'unit', width: 70, render: (_, r) => r.p.unit },
              { title: 'Остаток', key: 'qty', width: 95, align: 'right', render: (_, r) => qtyRu(r.p[r.part].qty) },
              {
                title: <Tooltip title="Остаток − в пути − уже в заявках">Доступно</Tooltip>,
                key: 'available',
                width: 95,
                align: 'right',
                render: (_, r) => <b>{qtyRu(r.p[r.part].available ?? r.p[r.part].qty)}</b>,
              },
            ]}
          />
          <Pagination
            style={{ marginTop: 12 }}
            align="end"
            size="small"
            current={page}
            pageSize={PAGE}
            total={stock.data?.total ?? 0}
            showSizeChanger={false}
            hideOnSinglePage
            showTotal={(t) => `Позиций: ${t.toLocaleString('ru-RU')}`}
            onChange={setPage}
          />
        </>
      )}
    </Modal>
  );
}
