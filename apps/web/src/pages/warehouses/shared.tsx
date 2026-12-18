// Общие части экранов «Склады» и материалов держателя.

import { DatePicker, Segmented, Space, Tag, Tooltip, Typography } from 'antd';
import dayjs, { type Dayjs } from 'dayjs';
import type { ReactNode } from 'react';
import type {
  DeliveryPurpose,
  WarehouseEntry,
  WarehouseHolder,
  WarehousePosition,
} from '@matcheck/contracts';
import { DELIVERY_PURPOSE_LABELS } from '../../shared/utils/deliveryPurpose';
import { mskToday, qtyRu, type DateOrPeriod } from '../../services/warehouses';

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
    <div style={{ fontSize: 12 }}>
      {p.inTransit.map((t) => (
        <div key={t.transferId}>
          <Typography.Text type="warning" style={{ fontSize: 12 }}>
            {t.arrived ? 'прибыло, ждёт подтверждения' : 'в пути'} {qtyRu(t.qty)}
          </Typography.Text>{' '}
          · {link(t.transferId, t.displayId)} → {t.counterSite.code}
        </div>
      ))}
      {p.shortages.map((s) => (
        <div key={s.transferId}>
          <Typography.Text type="danger" style={{ fontSize: 12 }}>
            недовезено {qtyRu(s.qty)}
          </Typography.Text>{' '}
          · {link(s.transferId, s.displayId)}
        </div>
      ))}
    </div>
  );
}

const ENTRY_LABEL: Record<WarehouseEntry['kind'], string> = {
  upload: 'Загружено',
  receipt: 'Приёмка',
  transfer_in: 'Получено',
  transfer_out: 'Передано',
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
  const delivery =
    e.deliveryId && e.deliveryDisplayId !== null ? (
      <a onClick={() => onOpenDelivery(e.deliveryId!)}>приёмка №{e.deliveryDisplayId}</a>
    ) : null;
  const counter = [e.counterSite?.code, e.counterHolder?.name].filter(Boolean).join(' · ');
  return (
    <span>
      <Typography.Text strong>{ENTRY_LABEL[e.kind]}</Typography.Text>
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
        </>
      ) : null}
      {e.kind === 'transfer_in' ? (
        <>
          {' '}
          · {transfer} с {counter}
          {delivery ? <> · {delivery}</> : null}
        </>
      ) : null}
    </span>
  );
}

export function entryQty(e: WarehouseEntry): string {
  if (e.kind === 'shipped') return qtyRu(e.qty);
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
