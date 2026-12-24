// Общие части экранов «Склады» и материалов держателя.

import { Alert, Button, DatePicker, Popover, Segmented, Select, Space, Tag, Tooltip, Typography } from 'antd';
import { QuestionCircleOutlined } from '@ant-design/icons';
import dayjs, { type Dayjs } from 'dayjs';
import type { ReactNode } from 'react';
import {
  MATERIAL_TYPE_LABELS,
  WAREHOUSE_TYPE_FILTERS,
  type MaterialType,
  type WarehouseTypeFilter,
} from '@matcheck/contracts';
import type {
  DeliveryPurpose,
  WarehouseEntry,
  WarehouseHolder,
  WarehouseHolderTransit,
  WarehouseMoveKind,
  WarehousePosition,
  WarehousePositionsResponse,
} from '@matcheck/contracts';
import { DELIVERY_PURPOSE_LABELS } from '../../shared/utils/deliveryPurpose';
import { mskToday, qtyRu, type DateOrPeriod } from '../../services/warehouses';

/** «2142» → «2 142»: счётчики позиций. */
export const countRu = (n: number): string => n.toLocaleString('ru-RU');

/** Список не пришёл: это не «ничего не числится». */
export function LoadError({ what, onRetry }: { what: string; onRetry: () => void }) {
  return (
    <Alert
      type="error"
      showIcon
      message={`Не удалось загрузить: ${what}`}
      action={
        <Button size="small" onClick={onRetry}>
          Повторить
        </Button>
      }
    />
  );
}

export const NOTHING_FOUND = 'По этим фильтрам ничего нет';

/**
 * Прежние строки, пока грузятся новые, — только если список тот же: под другой вкладкой или
 * у другого человека они чужие.
 */
export const keepWhen =
  (same: (prevKey: readonly unknown[]) => boolean) =>
  <T,>(prev: T | undefined, prevQuery: { queryKey: readonly unknown[] } | undefined): T | undefined =>
    prevQuery && same(prevQuery.queryKey) ? prev : undefined;

/** Крутилка с задержкой: быстрый ответ не мигает. */
export const busy = (q: { isLoading: boolean; isPlaceholderData: boolean }) => ({
  spinning: q.isLoading || q.isPlaceholderData,
  delay: 150,
});

export const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** «На дату» или период из адреса: date | from+to. Ничего — сегодня. */
export function readPeriod(params: URLSearchParams): DateOrPeriod & { mode: 'date' | 'period' } {
  const from = params.get('from');
  const to = params.get('to');
  if (from && DAY.test(from)) {
    return { mode: 'period', from, to: to && DAY.test(to) ? to : mskToday() };
  }
  const date = params.get('date');
  return { mode: 'date', date: date && DAY.test(date) ? date : mskToday() };
}

export function periodPatch(p: DateOrPeriod & { mode: 'date' | 'period' }) {
  return p.mode === 'period'
    ? { date: null, from: p.from ?? null, to: p.to ?? null }
    : { date: p.date && p.date !== mskToday() ? p.date : null, from: null, to: null };
}

/** Конец прошлых месяцев — быстрый выбор «как было на конец октября». */
function monthEnds(n: number): { label: string; value: Dayjs }[] {
  const out: { label: string; value: Dayjs }[] = [];
  for (let i = 1; i <= n; i++) {
    const end = dayjs().subtract(i, 'month').endOf('month');
    out.push({ label: `Конец ${end.format('MMMM YYYY')}`, value: end.startOf('day') });
  }
  return out;
}

function months(n: number): { label: string; value: [Dayjs, Dayjs] }[] {
  const out: { label: string; value: [Dayjs, Dayjs] }[] = [
    { label: 'Этот месяц', value: [dayjs().startOf('month'), dayjs().startOf('day')] },
  ];
  for (let i = 1; i <= n; i++) {
    const m = dayjs().subtract(i, 'month');
    out.push({ label: m.format('MMMM YYYY'), value: [m.startOf('month'), m.endOf('month').startOf('day')] });
  }
  return out;
}

export function PeriodControl({
  value,
  onChange,
  allowPeriod = true,
  minDate,
}: {
  value: DateOrPeriod & { mode: 'date' | 'period' };
  onChange: (v: DateOrPeriod & { mode: 'date' | 'period' }) => void;
  allowPeriod?: boolean;
  minDate?: string | null;
}) {
  const today = dayjs(mskToday());
  const disabled = (d: Dayjs) => d.isAfter(today, 'day') || (!!minDate && d.isBefore(dayjs(minDate), 'day'));
  return (
    <Space wrap>
      {allowPeriod ? (
        <Segmented
          value={value.mode}
          options={[
            { value: 'date', label: 'На дату' },
            { value: 'period', label: 'За период' },
          ]}
          onChange={(m) =>
            onChange(
              m === 'period'
                ? { mode: 'period', from: today.startOf('month').format('YYYY-MM-DD'), to: today.format('YYYY-MM-DD') }
                : { mode: 'date', date: value.to ?? mskToday() },
            )
          }
        />
      ) : null}
      {value.mode === 'date' || !allowPeriod ? (
        <DatePicker
          allowClear={false}
          format="DD.MM.YYYY"
          value={dayjs(value.date ?? value.to ?? mskToday())}
          disabledDate={disabled}
          presets={[{ label: 'Сегодня', value: today }, ...monthEnds(6)]}
          onChange={(d) => d && onChange({ mode: 'date', date: d.format('YYYY-MM-DD') })}
        />
      ) : (
        <DatePicker.RangePicker
          allowClear={false}
          format="DD.MM.YYYY"
          value={[dayjs(value.from), dayjs(value.to)]}
          disabledDate={disabled}
          presets={months(6)}
          onChange={(v) =>
            v?.[0] && v[1] && onChange({ mode: 'period', from: v[0].format('YYYY-MM-DD'), to: v[1].format('YYYY-MM-DD') })
          }
        />
      )}
    </Space>
  );
}

export function purposeLabel(p: DeliveryPurpose | null | undefined): string | null {
  return p ? DELIVERY_PURPOSE_LABELS[p] : null;
}

/** Типы материала строки: «МБП», две подписи — позиция числится на двух счетах 1С. */
export function MaterialTypes({ types }: { types: MaterialType[] }) {
  if (!types.length) return <Typography.Text type="secondary">—</Typography.Text>;
  return (
    <>
      {types.map((t) => (
        <div key={t}>{MATERIAL_TYPE_LABELS[t]}</div>
      ))}
    </>
  );
}

/** «Строительное оборудование» в одну строку. */
export const TYPE_COLUMN_WIDTH = 218;

export const TYPE_COLUMN_HINT =
  'Тип из остатков 1С. «—» — тип неизвестен: материал пришёл по приёмке, перемещению или ручной загрузке.';

/** Фильтр «Тип» из адреса; os=1 — прежняя ссылка «только ОС». */
export function readTypeFilter(params: URLSearchParams): WarehouseTypeFilter | undefined {
  const raw = params.get('mtype');
  const known = WAREHOUSE_TYPE_FILTERS.find((t) => t === raw);
  return known ?? (params.get('os') === '1' ? 'asset' : undefined);
}

export const typeFilterPatch = (type: WarehouseTypeFilter | undefined) => ({
  mtype: type ?? null,
  os: null,
  page: null,
});

const ASSET_TYPES = ['construction_equipment', 'office_equipment'] as const;
const MATERIAL_ONLY_TYPES = ['construction_materials', 'office_materials', 'low_value', 'workwear'] as const;

/**
 * Значения «Типа»: группы «ОС» и «Материалы» (по виду позиции) и типы в них, с числом
 * позиций. Одни и те же в поле над таблицей и в воронке столбца.
 */
export function typeOptions(counts: WarehousePositionsResponse['typeCounts'] | undefined) {
  const option = (type: WarehouseTypeFilter, label: string) => {
    const n = counts?.find((c) => c.type === type)?.positions;
    return { value: type, label: n === undefined ? label : `${label} (${countRu(n)})` };
  };
  return [
    {
      label: 'ОС',
      options: [option('asset', 'Все ОС'), ...ASSET_TYPES.map((t) => option(t, MATERIAL_TYPE_LABELS[t]))],
    },
    {
      label: 'Материалы',
      options: [
        option('material', 'Все материалы'),
        ...MATERIAL_ONLY_TYPES.map((t) => option(t, MATERIAL_TYPE_LABELS[t])),
      ],
    },
    { label: 'Без типа', options: [option('none', 'Не указан')] },
  ];
}

export function MaterialTypeSelect({
  value,
  counts,
  onChange,
  width = 290,
}: {
  value: WarehouseTypeFilter | undefined;
  counts: WarehousePositionsResponse['typeCounts'] | undefined;
  onChange: (v: WarehouseTypeFilter | undefined) => void;
  width?: number;
}) {
  return (
    <Select<WarehouseTypeFilter>
      allowClear
      aria-label="Тип материала"
      style={{ width }}
      popupMatchSelectWidth={false}
      listHeight={460}
      placeholder="Тип: все"
      value={value}
      onChange={(v?: WarehouseTypeFilter) => onChange(v)}
      options={typeOptions(counts)}
    />
  );
}

export function HolderTags({ holder }: { holder: WarehouseHolder }) {
  return (
    <Space size={4}>
      <Tag color={holder.kind === 'mol' ? 'blue' : 'purple'} style={{ marginInlineEnd: 0 }}>
        {holder.kind === 'mol' ? 'МОЛ' : 'Подрядчик'}
      </Tag>
      {holder.flag === 'ambiguous_inn' ? (
        <Tooltip title="ИНН совпадает у нескольких подрядчиков справочника — материалы показаны по записи из приёмок">
          <Tag color="orange">неоднозначный ИНН</Tag>
        </Tooltip>
      ) : holder.flag === 'not_in_directory' ? (
        <Tooltip title="Подрядчика нет в справочнике «Контрагенты» — загрузить ему остатки нельзя">
          <Tag color="orange">нет в справочнике</Tag>
        </Tooltip>
      ) : null}
    </Space>
  );
}

/** Пометки строки: в пути от держателя и недовоз по принятым заявкам. */
export function PositionMarks({
  p,
  onOpenTransfer,
}: {
  p: Pick<WarehousePosition, 'inTransit' | 'shortages'>;
  onOpenTransfer: (id: string) => void;
}) {
  if (!p.inTransit.length && !p.shortages.length) return null;
  const link = (id: string, displayId: number) => (
    <a
      onClick={(e) => {
        e.stopPropagation();
        onOpenTransfer(id);
      }}
    >
      П-{displayId}
    </a>
  );
  return (
    <div style={{ fontSize: 13 }}>
      {p.inTransit.map((t) => (
        <div key={t.transferId}>
          <Typography.Text type="warning" style={{ fontSize: 13 }}>
            {t.arrived ? 'прибыло, ждёт подтверждения' : 'в пути'} {qtyRu(t.qty)}
          </Typography.Text>{' '}
          · {link(t.transferId, t.displayId)} → {t.counterSite.code}
        </div>
      ))}
      {p.shortages.map((s) => (
        <div key={s.transferId}>
          <Typography.Text type="danger" style={{ fontSize: 13 }}>
            недовезено {qtyRu(s.qty)}
          </Typography.Text>{' '}
          · {link(s.transferId, s.displayId)}
        </div>
      ))}
    </div>
  );
}

/**
 * Позиция подрядчика, часть которой он сдал на Центральный склад: «из них на хранении 5».
 * Минус в свободной части — сдано или передано больше, чем заведено прихода.
 */
export function StoredNote({ p }: { p: Pick<WarehousePosition, 'stored'> }) {
  if (!Number(p.stored.qty)) return null;
  return (
    <Tooltip title="Подрядчик сдал на Центральный склад объекта; материал остаётся за ним">
      <div>
        <Typography.Text type="secondary" style={{ fontSize: 13, whiteSpace: 'nowrap' }}>
          на хранении {qtyRu(p.stored.qty)}
        </Typography.Text>
      </div>
    </Tooltip>
  );
}

export const ENTRY_LABEL: Record<WarehouseEntry['kind'], string> = {
  upload: 'Загружено',
  receipt: 'Приёмка',
  transfer_in: 'Получено',
  transfer_out: 'Передано',
  storage: 'Хранение',
  shipped: 'Отгружено',
};

/** Описание записи книги: что случилось и с какой операцией. */
export function EntryDescription({
  e,
  onOpenTransfer,
  onOpenDelivery,
}: {
  e: WarehouseEntry;
  onOpenTransfer: (id: string) => void;
  onOpenDelivery: (id: string) => void;
}): ReactNode {
  const transfer =
    e.transferId && e.transferDisplayId !== null ? (
      <a onClick={() => onOpenTransfer(e.transferId!)}>П-{e.transferDisplayId}</a>
    ) : null;
  // Без id (у «Пользователя» сервер их не отдаёт) — номер приёмки подписью, без ссылки.
  // У перехода на одном объекте приёмка — внутренняя запись, машины не было: не показываем.
  const internal = e.transferId !== null && e.counterSite?.id === e.site.id;
  const delivery =
    e.deliveryDisplayId === null || internal ? null : e.deliveryId ? (
      <a onClick={() => onOpenDelivery(e.deliveryId!)}>приёмка №{e.deliveryDisplayId}</a>
    ) : (
      <span>приёмка №{e.deliveryDisplayId}</span>
    );
  // Переход на одном объекте: код объекта ничего не добавляет — важно, кто.
  const elsewhere = e.counterSite && e.counterSite.id !== e.site.id ? e.counterSite.code : null;
  const counter = [elsewhere, e.counterHolder?.name].filter(Boolean).join(' · ') || (e.counterSite?.code ?? '');
  const via = e.viaCentral ? ' · через Центральный склад' : '';
  const taken = Number(e.storedQty ?? 0) < 0;
  return (
    <span>
      <Typography.Text strong>
        {e.kind === 'storage' ? (taken ? 'Забрано с хранения' : 'Сдано на хранение') : ENTRY_LABEL[e.kind]}
      </Typography.Text>
      {e.kind === 'storage' ? (
        <>
          {' '}
          · {transfer} · Центральный склад {e.site.code}, числится столько же
        </>
      ) : null}
      {e.kind === 'receipt' ? <> · {delivery}</> : null}
      {e.kind === 'upload' ? <> · остатки на начало {mskDate(e.at)}</> : null}
      {e.kind === 'shipped' ? (
        <>
          {' '}
          · {transfer} → {counter}
          {e.vehiclePlate ? ` · ${e.vehiclePlate}` : ''} · в пути
        </>
      ) : null}
      {e.kind === 'transfer_out' ? (
        <>
          {' '}
          · {transfer} → {counter}
          {via}
        </>
      ) : null}
      {e.kind === 'transfer_in' ? (
        <>
          {' '}
          · {transfer} от {counter}
          {via}
          {delivery ? <> · {delivery}</> : null}
        </>
      ) : null}
    </span>
  );
}

export function entryQty(e: WarehouseEntry): string {
  if (e.kind === 'shipped') return qtyRu(e.qty);
  // Остаток не меняется — показываем, сколько сдано или забрано.
  if (e.kind === 'storage') return qtyRu(String(Math.abs(Number(e.storedQty ?? 0))));
  const n = Number(e.qty);
  return `${n > 0 ? '+' : ''}${qtyRu(e.qty)}`;
}

/** Календарный день по Москве: момент «10.12 00:00 МСК» в UTC — ещё 09.12. */
export function mskDate(iso: string): string {
  return new Date(iso).toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow' });
}

export function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString('ru-RU', {
    timeZone: 'Europe/Moscow',
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** Заголовок колонки с подсказкой ⓘ: значок не отрывается от последнего слова. */
export function HeaderHint({ title, hint }: { title: string; hint: string }) {
  const cut = title.lastIndexOf(' ') + 1;
  return (
    <span>
      {title.slice(0, cut)}
      <span style={{ whiteSpace: 'nowrap' }}>
        {title.slice(cut)}
        <Tooltip title={hint}>
          <QuestionCircleOutlined style={{ marginInlineStart: 4, color: 'rgba(0, 0, 0, 0.45)', cursor: 'help' }} />
        </Tooltip>
      </span>
    </span>
  );
}

/** 1 перемещение, 2 перемещения, 5 перемещений. */
export function plural(n: number, one: string, few: string, many: string): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

export const MOVE_KIND_LABEL: Record<WarehouseMoveKind, string> = {
  upload: 'загрузка',
  receipt: 'приёмка',
  transfer_in: 'получено',
  transfer_out: 'передано',
  storage: 'хранение',
};

/**
 * «N перемещений» в пути со всплывающим списком: П-N · откуда → куда · вторая сторона ·
 * когда отгружено · статус · позиций. Клики внутри не открывают строку таблицы.
 */
export function TransitCell({
  list,
  direction,
  onOpenTransfer,
}: {
  list: WarehouseHolderTransit[];
  direction: 'out' | 'in';
  onOpenTransfer: (id: string) => void;
}) {
  if (!list.length) return <Typography.Text type="secondary">—</Typography.Text>;
  const content = (
    <div style={{ maxWidth: 560 }} onClick={(e) => e.stopPropagation()}>
      {list.map((t) => (
        <div key={t.transferId} style={{ padding: '4px 0' }}>
          <a onClick={() => onOpenTransfer(t.transferId)}>П-{t.displayId}</a> · {t.fromSite.code} → {t.toSite.code}
          {t.counterHolder ? ` · ${direction === 'out' ? 'получатель' : 'от'} ${t.counterHolder.name}` : ''}
          {t.shippedAt ? ` · отгружено ${formatDateTime(t.shippedAt)}` : ''} ·{' '}
          <Typography.Text type="warning">{t.arrived ? 'прибыло, ждёт подтверждения' : 'в пути'}</Typography.Text> ·{' '}
          {t.positions} {plural(t.positions, 'позиция', 'позиции', 'позиций')}
        </div>
      ))}
    </div>
  );
  return (
    <Popover
      trigger="click"
      placement="bottomLeft"
      title={direction === 'out' ? 'Отправлено, ещё не принято' : 'Едет к нему, ещё не принято'}
      content={content}
    >
      <a onClick={(e) => e.stopPropagation()}>
        {list.length} {plural(list.length, 'перемещение', 'перемещения', 'перемещений')}
      </a>
    </Popover>
  );
}
