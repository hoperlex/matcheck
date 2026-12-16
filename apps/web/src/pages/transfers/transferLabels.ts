// Подписи статусов, признаков и событий заявки на перемещение — общие для списка,
// карточки и журнала. Незнакомое значение (новая сборка API раньше веба) не
// роняет экран: подпись — само значение, цвет — нейтральный.

import type { Transfer, TransferEvent, TransferState } from '@matcheck/contracts';

export const TRANSFER_STATE_LABELS: Record<TransferState, { label: string; color: string }> = {
  requested: { label: 'Ждёт согласования', color: 'gold' },
  approved: { label: 'Согласовано', color: 'blue' },
  shipped: { label: 'В пути', color: 'processing' },
  arrived: { label: 'На сверке', color: 'orange' },
  received: { label: 'Принято', color: 'green' },
  rejected: { label: 'Отклонено', color: 'red' },
  cancelled: { label: 'Отменено', color: 'default' },
};

export function stateLabel(state: string): { label: string; color: string } {
  return TRANSFER_STATE_LABELS[state as TransferState] ?? { label: state, color: 'default' };
}

/** Признаки рядом со статусом — в порядке важности. */
export function flagLabels(flags: Transfer['flags']): { key: string; label: string; color: string }[] {
  const out: { key: string; label: string; color: string }[] = [];
  if (flags.factAfterClose) out.push({ key: 'factAfterClose', label: 'Факт после отмены', color: 'red' });
  if (flags.discrepancy) out.push({ key: 'discrepancy', label: 'С расхождением', color: 'volcano' });
  if (flags.withoutPriorApproval) {
    out.push({ key: 'withoutPriorApproval', label: 'Без предварительного согласования', color: 'gold' });
  }
  if (flags.autoShipment) out.push({ key: 'autoShipment', label: 'Отгрузка создана по приёмке', color: 'default' });
  if (flags.hasDuplicate) out.push({ key: 'hasDuplicate', label: 'Есть повторное оформление', color: 'purple' });
  return out;
}

const SIDE = { shipment: 'отгрузка', delivery: 'приёмка' } as const;

function opName(side: unknown, displayId: unknown): string {
  const s = SIDE[side as keyof typeof SIDE] ?? 'операция';
  return typeof displayId === 'number' ? `${s} №${displayId}` : s;
}

/** Текст события истории — что произошло, без автора и времени. */
export function eventText(e: Pick<TransferEvent, 'event' | 'details' | 'source'>): string {
  const d = e.details ?? {};
  switch (e.event) {
    case 'created':
      return 'создал заявку';
    case 'edited':
      return 'изменил заявку';
    case 'approved':
      return 'согласовал';
    case 'approval_reset':
      return 'заявка изменена — согласование снято';
    case 'rejected':
      return `отклонил${d.reason ? `: ${String(d.reason)}` : ''}`;
    case 'cancelled':
      return `отменил${d.reason ? `: ${String(d.reason)}` : ''}`;
    case 'shipped':
      return d.auto ? 'отгрузка оформлена по приёмке' : 'отметил отгрузку';
    case 'shipment_updated':
      return 'уточнил отгрузку';
    case 'arrived':
      return 'машина прибыла';
    case 'received':
      return d.discrepancy ? 'подтвердил приёмку (с расхождением)' : 'подтвердил приёмку';
    case 'receipt_updated':
      return d.reconciliation ? 'количества с планшета — для сверки' : 'изменил принятое количество';
    case 'linked':
      return `привязал ${opName(d.side, d.displayId)}`;
    case 'duplicate':
      return `повторное оформление: ${opName(d.side, d.displayId)}`;
    case 'reverted': {
      const what = `${opName(d.side, d.displayId)}${d.auto ? ' (по приёмке)' : ''}`;
      if (d.action === 'marked') return `${what} помечена на удаление${d.reason ? ` — ${String(d.reason)}` : ''}`;
      if (d.action === 'unmarked') return `${what}: пометка на удаление снята`;
      if (d.action === 'deleted') return `${what} удалена`;
      return `${what}: изменение`;
    }
    case 'primary_changed':
      return `сделал основной: ${opName(d.side, d.displayId)}`;
    case 'attachment_added':
      return `приложил файл «${String(d.fileName ?? '')}»`;
    case 'attachment_removed':
      return `удалил файл «${String(d.fileName ?? '')}»`;
    default:
      return e.event;
  }
}

/** Статус приёмки или отгрузки — для блоков карточки (полная подпись — в самой операции). */
const OP_STATUS_LABELS: Record<string, string> = {
  not_filled: 'Не оформлена',
  draft: 'Черновик',
  filled: '1 этап',
  shipped: 'Оформлена',
  confirmed_mol: 'Подтверждено МОЛ',
};

export function opStatusLabel(code: string): string {
  return OP_STATUS_LABELS[code] ?? code;
}

export const SOURCE_LABELS: Record<string, string> = {
  portal: 'портал',
  tablet: 'планшет',
  system: 'система',
};

/** «П-12». */
export function transferNo(displayId: number): string {
  return `П-${displayId}`;
}

/** Разница «принято − заявлено» со знаком; null — не с чем сравнивать. */
export function qtyDiff(requested: string, received: string | null): string | null {
  if (received === null) return null;
  const diff = Number(received) - Number(requested);
  if (!Number.isFinite(diff)) return null;
  if (diff === 0) return '0';
  const s = String(Math.round(diff * 10000) / 10000).replace('.', ',');
  return diff > 0 ? `+${s}` : s.replace('-', '−');
}
