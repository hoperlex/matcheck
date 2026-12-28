// «Мои материалы» на телефоне: поиск и объект сверху, материалы — карточками с количеством,
// «Переместить» — у нижнего края. Данные и действия те же, что у таблицы на компьютере
// (HolderMaterialsPage), здесь только показ.

import { useState, type CSSProperties, type ReactNode } from 'react';
import { Badge, Button, Drawer, Empty, Pagination, Spin, Typography } from 'antd';
import { CaretDownOutlined, CaretRightOutlined, FilterOutlined, HistoryOutlined, SwapOutlined } from '@ant-design/icons';
import type { WarehouseEntry, WarehousePosition } from '@matcheck/contracts';
import { qtyRu } from '../../services/warehouses';
import { DebouncedSearch } from '../../shared/ui/DebouncedSearch';
import { CardNote, PickCard } from '../../shared/ui/PickCard';
import { EntryDescription, PositionMarks, countRu, entryQty, formatDateTime, plural, purposeLabel } from './shared';

/** Строка объекта: сколько позиций на нём при выбранных фильтрах — считает сервер. */
export type GroupRow = { kind: 'group'; rowKey: string; code: string; name: string; count: number };
export type ItemRow = { kind: 'item'; rowKey: string; p: WarehousePosition };
export type MaterialRow = GroupRow | ItemRow;

export type PhonePage = { current: number; pageSize: number; total: number; onChange: (p: number) => void };

/** Сколько можно переместить: остаток без того, что уже в пути и в заявках. */
export const canTake = (p: WarehousePosition): boolean => Number(p.free.available ?? p.free.qty) > 0;

/** Поиск, фильтры и объект — прилипают к верху списка. */
export function PhoneToolbar({
  q,
  onSearch,
  site,
  filters,
  active,
  onReset,
}: {
  q: string;
  onSearch: (v: string) => void;
  site: ReactNode;
  /** Поля нижней шторки: дата, тип, признак. */
  filters: ReactNode;
  /** Сколько фильтров действует — число на кнопке. */
  active: number;
  onReset: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div style={{ position: 'sticky', top: -12, zIndex: 9, background: '#f5f5f5', margin: '0 -12px', padding: '8px 12px' }}>
      <div style={{ display: 'flex', gap: 8 }}>
        <DebouncedSearch placeholder="Найти материал" value={q} onChange={onSearch} style={{ flex: 1, minWidth: 0 }} />
        <Badge count={active} size="small">
          <Button icon={<FilterOutlined />} aria-label="Фильтры" onClick={() => setOpen(true)} />
        </Badge>
      </div>
      {site ? <div style={{ marginTop: 8 }}>{site}</div> : null}
      <Drawer
        open={open}
        onClose={() => setOpen(false)}
        placement="bottom"
        height="auto"
        title="Фильтры"
        styles={{ body: { padding: 16 }, footer: { paddingBottom: 'max(12px, env(safe-area-inset-bottom))' } }}
        footer={
          <div style={{ display: 'flex', gap: 8 }}>
            <Button style={{ flex: 1 }} disabled={!active} onClick={onReset}>
              Сбросить
            </Button>
            <Button style={{ flex: 1 }} type="primary" onClick={() => setOpen(false)}>
              Показать
            </Button>
          </div>
        }
      >
        <div style={{ display: 'grid', gap: 16 }}>{filters}</div>
      </Drawer>
    </div>
  );
}

function PhonePages({ page }: { page: PhonePage }) {
  return (
    <Pagination
      simple
      align="center"
      style={{ margin: '12px 0' }}
      current={page.current}
      pageSize={page.pageSize}
      total={page.total}
      showSizeChanger={false}
      hideOnSinglePage
      onChange={page.onChange}
    />
  );
}

/** За период: откуда взялся остаток. */
function movesText(p: WarehousePosition): string | null {
  if (p.opening === null) return null;
  const part = (label: string, v: string | null) => (v && Number(v) ? `${label}${qtyRu(v.replace('-', ''))}` : null);
  return [
    `на начало ${qtyRu(p.opening)}`,
    part('приёмки +', p.received),
    part('получено +', p.transferIn),
    part('передано −', p.transferOut),
    part(Number(p.correction) < 0 ? 'поправка −' : 'поправка +', p.correction),
  ]
    .filter(Boolean)
    .join(' · ');
}

export function PhoneMaterials({
  rows,
  loading,
  emptyText,
  selected,
  onSelect,
  collapsed,
  onToggleGroup,
  onOpen,
  onOpenTransfer,
  page,
}: {
  rows: readonly MaterialRow[];
  loading: boolean;
  emptyText: string;
  selected: ReadonlyMap<string, WarehousePosition>;
  /** Нет — перемещать нельзя (прошлая дата, учёт не начат): отметок не показываем. */
  onSelect?: (rowKey: string, p: WarehousePosition, on: boolean) => void;
  collapsed: ReadonlySet<string>;
  onToggleGroup: (rowKey: string) => void;
  /** Путь материала. */
  onOpen: (p: WarehousePosition) => void;
  onOpenTransfer: (id: string) => void;
  page: PhonePage;
}) {
  return (
    <Spin spinning={loading} delay={150}>
      {rows.length === 0 ? <Empty style={{ padding: '32px 0' }} description={emptyText} /> : null}
      {rows.map((r) => {
        if (r.kind === 'group') {
          const closed = collapsed.has(r.rowKey);
          return (
            <button
              key={r.rowKey}
              type="button"
              aria-expanded={!closed}
              onClick={() => onToggleGroup(r.rowKey)}
              style={{ display: 'flex', gap: 8, width: '100%', minHeight: 44, alignItems: 'center', border: 0, background: 'none', font: 'inherit', textAlign: 'left', padding: '4px 0' }}
            >
              {closed ? <CaretRightOutlined /> : <CaretDownOutlined />}
              <b style={{ flex: 1, minWidth: 0 }}>
                {r.code} · {r.name}
              </b>
              <Typography.Text type="secondary" style={{ flex: 'none' }}>
                {countRu(r.count)} {plural(r.count, 'позиция', 'позиции', 'позиций')}
              </Typography.Text>
            </button>
          );
        }
        const { p } = r;
        const available = p.free.available ?? p.free.qty;
        const moves = movesText(p);
        return (
          <PickCard
            key={r.rowKey}
            name={p.name}
            qty={qtyRu(p.qty)}
            unit={p.unit}
            checked={selected.has(r.rowKey)}
            disabled={!canTake(p)}
            onChange={onSelect ? (on) => onSelect(r.rowKey, p, on) : undefined}
            notes={
              p.inventoryNumber || p.purpose || moves || p.inTransit.length || p.shortages.length || (onSelect && available !== p.qty) ? (
                <>
                  {p.inventoryNumber || p.purpose ? (
                    <CardNote>{[p.inventoryNumber && `инв. ${p.inventoryNumber}`, purposeLabel(p.purpose)].filter(Boolean).join(' · ')}</CardNote>
                  ) : null}
                  {moves ? <CardNote>{moves}</CardNote> : null}
                  {onSelect && available !== p.qty ? (
                    <CardNote>
                      {canTake(p)
                        ? `Можно передать ${qtyRu(available)} ${p.unit}: остальное в заявках или в пути`
                        : Number(p.qty) > 0
                          ? 'Всё уже в заявках или в пути'
                          : 'Передать нечего'}
                    </CardNote>
                  ) : null}
                  <PositionMarks p={p} onOpenTransfer={onOpenTransfer} />
                </>
              ) : null
            }
            aside={
              <Button type="text" icon={<HistoryOutlined />} aria-label={`Путь материала: ${p.name}`} style={{ color: '#8c8c8c' }} onClick={() => onOpen(p)} />
            }
          />
        );
      })}
      <PhonePages page={page} />
    </Spin>
  );
}

/** «Переместить (2)» — у нижнего края, пока что-то отмечено. */
export function PhoneMoveBar({
  count,
  blocked,
  fixed,
  onClear,
  onMove,
}: {
  count: number;
  blocked: string | null;
  /**
   * Прокручивается вся страница (меню менеджера), а не область над нижними вкладками: липкая
   * панель оказалась бы под всеми карточками, поэтому закрепляем её на экране.
   */
  fixed: boolean;
  onClear: () => void;
  onMove: () => void;
}) {
  if (!count) return null;
  const place: CSSProperties = fixed
    ? { position: 'fixed', left: 0, right: 0, bottom: 0, paddingBottom: 'max(12px, env(safe-area-inset-bottom))' }
    : { position: 'sticky', bottom: -12, margin: '0 -12px -12px' };
  return (
    <>
      {fixed ? <div style={{ height: 64 }} /> : null}
      <div style={{ padding: 12, zIndex: 9, background: '#fff', borderTop: '1px solid #dadce0', boxShadow: '0 -4px 12px rgba(0,0,0,.08)', ...place }}>
        {blocked ? (
          <Typography.Text type="danger" style={{ display: 'block', marginBottom: 8 }}>
            {blocked}
          </Typography.Text>
        ) : null}
        <div style={{ display: 'flex', gap: 8 }}>
          <Button onClick={onClear}>Снять</Button>
          <Button type="primary" icon={<SwapOutlined />} style={{ flex: 1 }} disabled={!!blocked} onClick={onMove}>
            Переместить ({count})
          </Button>
        </div>
      </div>
    </>
  );
}

export function PhoneHistory({
  items,
  loading,
  emptyText,
  rowKey,
  onOpen,
  onOpenTransfer,
  onOpenDelivery,
  page,
}: {
  items: readonly WarehouseEntry[];
  loading: boolean;
  emptyText: string;
  rowKey: (e: WarehouseEntry) => string;
  onOpen: (e: WarehouseEntry) => void;
  onOpenTransfer: (id: string) => void;
  onOpenDelivery: (id: string) => void;
  page: PhonePage;
}) {
  return (
    <Spin spinning={loading} delay={150}>
      {items.length === 0 ? <Empty style={{ padding: '32px 0' }} description={emptyText} /> : null}
      {items.map((e) => (
        <PickCard
          key={rowKey(e)}
          name={e.name}
          qty={entryQty(e)}
          unit={e.unit}
          notes={
            <>
              <EntryDescription e={e} onOpenTransfer={onOpenTransfer} onOpenDelivery={onOpenDelivery} />
              <CardNote>
                {formatDateTime(e.at)} · {e.site.code}
              </CardNote>
            </>
          }
          aside={
            <Button type="text" icon={<HistoryOutlined />} aria-label={`Путь материала: ${e.name}`} style={{ color: '#8c8c8c' }} onClick={() => onOpen(e)} />
          }
        />
      ))}
      <PhonePages page={page} />
    </Spin>
  );
}
