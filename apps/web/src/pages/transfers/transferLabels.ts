// Подписи статусов, признаков и событий заявки на перемещение — общие для списка,
// карточки и журнала. Незнакомое значение (новая сборка API раньше веба) не
// роняет экран: подпись — само значение, цвет — нейтральный.

import type {
  Transfer,
  TransferEvent,
  TransferLinkCandidate,
  TransferListItem,
  TransferState,
} from '@matcheck/contracts';
import { mskDate } from '../../shared/utils/formatRu';

export const TRANSFER_STATE_LABELS: Record<TransferState, { label: string; color: string }> = {
  requested: { label: 'Ждёт подтверждения', color: 'gold' },
  approved: { label: 'Согласовано', color: 'blue' },
  shipped: { label: 'В пути', color: 'processing' },
  arrived: { label: 'На сверке', color: 'orange' },
  received: { label: 'Принято', color: 'green' },
  rejected: { label: 'Отклонено', color: 'red' },
  cancelled: { label: 'Отменено', color: 'default' },
};

/** На одном объекте ничего не едет: подтверждённое — «Передано», а не «Принято». */
export function stateLabel(state: string, sameSite = false): { label: string; color: string } {
  if (sameSite && state === 'received') return { label: 'Передано', color: 'green' };
  return TRANSFER_STATE_LABELS[state as TransferState] ?? { label: state, color: 'default' };
}

export type FlagLabel = { key: string; label: string; color: string };

/** Признаки рядом со статусом — в порядке важности. */
export function flagLabels(flags: Transfer['flags'], sameSite = false): FlagLabel[] {
  const out: { key: string; label: string; color: string }[] = [];
  if (flags.factAfterClose) out.push({ key: 'factAfterClose', label: 'Факт после отмены', color: 'red' });
  if (flags.stockWarning) out.push({ key: 'stockWarning', label: 'Не хватает остатка — исправьте', color: 'red' });
  if (flags.discrepancy) {
    out.push({ key: 'discrepancy', label: sameSite ? 'Передано меньше' : 'С расхождением', color: 'volcano' });
  }
  if (flags.withoutPriorApproval) {
    out.push({ key: 'withoutPriorApproval', label: 'Без предварительного согласования', color: 'gold' });
  }
  if (flags.autoShipment && !sameSite) out.push({ key: 'autoShipment', label: 'Отгрузка создана по приёмке', color: 'default' });
  if (flags.hasDuplicate) out.push({ key: 'hasDuplicate', label: 'Есть повторное оформление', color: 'purple' });
  return out;
}

/** Пометка, которую нельзя пропустить: в списке она красная. */
export const isAlarm = (f: FlagLabel): boolean => f.color === 'red' || f.color === 'volcano';

/** Согласовано системой: автор перемещает сам себе, подтверждать некому. */
export function isSelfApproved(t: Pick<Transfer, 'approvedAt' | 'events'>): boolean {
  const last = [...t.events].reverse().find((e) => e.event === 'approved');
  return !!t.approvedAt && last?.details?.auto === true;
}

/**
 * Кто подтверждает: получатель или менеджер. У Центрального склада своей учётной записи
 * нет, а самому себе (когда числится меньше указанного) человек не подтверждает.
 */
export function whoConfirms(t: Pick<Transfer, 'from' | 'to'>): string {
  const of = (s: Transfer['from']) => (s.kind === 'mol' ? s.mol : s.kind === 'contractor' ? s.contractor : null);
  const to = of(t.to);
  return to && to.id !== of(t.from)?.id ? `${to.name} или менеджер` : 'менеджер';
}

/** Решение за тем, кто смотрит: у него есть кнопка «Подтвердить» или «Подтвердить передачу». */
export const awaitsMe = (t: Pick<Transfer, 'allowedActions'>): boolean =>
  t.allowedActions.approve || t.allowedActions.confirm;

/** Что стало с заявкой после отправки или правки. */
export function sentText(t: Transfer, edited = false): string {
  if (t.approvedAt) return edited ? 'Заявка сохранена, можно везти' : 'Согласовано, можно везти';
  if (awaitsMe(t)) return `Заявка ${edited ? 'сохранена' : 'создана'}, подтвердите её`;
  return `${edited ? 'Заявка сохранена' : 'Отправлено'}, подтверждает ${whoConfirms(t)}`;
}

const SIDE = { shipment: 'отгрузка', delivery: 'приёмка' } as const;

function opName(side: unknown, displayId: unknown): string {
  const s = SIDE[side as keyof typeof SIDE] ?? 'операция';
  return typeof displayId === 'number' ? `${s} №${displayId}` : s;
}

/** Что исправили: «Кабель: 500 → 450; ещё 2». */
function correctedLines(raw: unknown): string {
  const lines = Array.isArray(raw) ? (raw as { name?: string; from?: string | null; to?: string | null }[]) : [];
  const shown = lines.slice(0, 3).map((l) => `${l.name ?? 'строка'}: ${l.from ?? '—'} → ${l.to ?? '—'}`);
  return [...shown, ...(lines.length > 3 ? [`ещё ${lines.length - 3}`] : [])].join('; ');
}

/**
 * События для показа. На одном объекте приёмка и отгрузка — внутренние записи: автоотгрузку
 * не показываем никогда, а пометки на удаление — если они часть «Отменить передачу».
 * Подтверждение одной кнопкой сервер пишет двумя событиями; человек сделал одно действие.
 */
export function visibleEvents<E extends Pick<TransferEvent, 'event' | 'details'>>(events: E[], sameSite: boolean): E[] {
  if (!sameSite) return events;
  const revoked = events.some((e) => e.event === 'revoked');
  return events.filter(
    (e) =>
      !((e.event === 'shipped' || e.event === 'reverted') && e.details?.auto === true) &&
      !(e.event === 'approved' && e.details?.withReceipt === true) &&
      !(revoked && e.event === 'reverted' && e.details?.action === 'marked'),
  );
}

/** Текст события истории — что произошло, без автора и времени. */
export function eventText(e: Pick<TransferEvent, 'event' | 'details' | 'source'>, sameSite = false): string {
  const d = e.details ?? {};
  switch (e.event) {
    case 'created':
      return 'создал заявку';
    case 'edited':
      return 'изменил заявку';
    case 'approved':
      return d.auto ? 'согласовано без подтверждения: перемещает сам себе' : 'согласовал';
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
      if (sameSite) return d.discrepancy ? 'подтвердил передачу (передано меньше заявленного)' : 'подтвердил передачу';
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
    case 'corrected': {
      const what = correctedLines(d.lines);
      return `исправил количество${what ? ` — ${what}` : ''}${d.reason ? `. Причина: ${String(d.reason)}` : ''}`;
    }
    case 'revoked':
      return `отменил передачу${d.reason ? `: ${String(d.reason)}` : ''}`;
    case 'stock_warning':
      return typeof d.text === 'string' && d.text ? d.text : 'не хватает остатка: материал уже передан дальше';
    case 'attachment_added':
      return `приложил файл «${String(d.fileName ?? '')}»`;
    case 'attachment_removed':
      return `удалил файл «${String(d.fileName ?? '')}»`;
    default:
      return e.event;
  }
}

/** «Иванов И. И. — подтвердил приёмку» — последнее действие в списке. */
export function lastEventText(r: Pick<TransferListItem, 'lastEvent' | 'sameSite'>): string {
  const e = r.lastEvent;
  if (!e) return '—';
  // Почему — видно в самой строке: в «От кого» и «Кому» один и тот же человек.
  if (e.event === 'approved' && e.auto) return 'Согласовано без подтверждения';
  const what = eventText({ event: e.event, details: { auto: e.auto }, source: 'portal' }, r.sameSite);
  return e.actor && !e.auto ? `${e.actor.name} — ${what}` : what.charAt(0).toUpperCase() + what.slice(1);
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

/** «№ 12» — пробел неразрывный: номер не отрывается от знака. */
export function transferNo(displayId: number): string {
  return `№\u00a0${displayId}`;
}

/** «№ 12 от 25.12.2026»: дата заявки, как в накладной. */
export function transferNoDate(t: Pick<Transfer, 'displayId' | 'createdAt'>): string {
  return `${transferNo(t.displayId)} от ${mskDate(t.createdAt)}`;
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

/**
 * Тип отгрузки «Перемещение на объект», который КПП выбирает на планшете
 * (`shipments.purpose`). Планшет 1.0.42 о заявках не знает: рейс по заявке он
 * оформляет обычной отгрузкой с этим типом, без связи с заявкой.
 */
export const LEGACY_TRANSFER_PURPOSE = 'Перемещение на объект';

/**
 * Отгрузки отправителя, похожие на рейс этой заявки: тип «Перемещение на объект»
 * или тот же госномер, что у приёмки. Подбор сервера уже ограничен объектом-
 * отправителем, 7 днями и отгрузками без заявки; остальные отгрузки без получателя
 * (вывоз мусора, без типа — сотни в месяц) подсказку не включают.
 */
export function likelyTripShipments(items: readonly TransferLinkCandidate[]): TransferLinkCandidate[] {
  return items.filter((c) => c.purpose === LEGACY_TRANSFER_PURPOSE || c.sameVehicle);
}
