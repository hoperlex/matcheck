// Состояние заявки на перемещение — функция фактов и решений (план
// temp/transfers/plan-2026-12-15.md, «Жизненный цикл»).
//
// Факты — основная действующая отгрузка (shipments.transfer_id, не помечена на
// удаление, не повторное оформление) и такая же приёмка. Решения — согласование,
// отклонение, отмена. Факт важнее решения: офлайн-планшет может оформить приёмку по
// заявке, которую тем временем отменили, — данные не теряются, статус говорит, что
// груз принят, а признак «факт после отмены» — что так быть не должно было.
//
// Функция чистая: её зовут в каждой транзакции, которая трогает заявку или её
// операции, и кладут результат в transfers.state (кэш для списков и фильтров).

import type { TransferState } from '@matcheck/contracts';

export type ShipmentFactStatus = 'not_filled' | 'draft' | 'shipped' | 'confirmed_mol' | string;
export type DeliveryFactStatus = 'not_filled' | 'draft' | 'filled' | 'confirmed_mol' | string;

export type TransferFacts = {
  approved: boolean;
  rejected: boolean;
  cancelled: boolean;
  /** Статус основной действующей отгрузки; null — её нет. */
  shipmentStatus: ShipmentFactStatus | null;
  /** Статус основной действующей приёмки; null — её нет. */
  deliveryStatus: DeliveryFactStatus | null;
};

/** Отгрузка оформлена (машина ушла). Черновик и «не оформлена» фактом не считаются. */
export function isShipped(status: ShipmentFactStatus | null): boolean {
  return status === 'shipped' || status === 'confirmed_mol';
}

/** Приёмка начата (1 этап) или подтверждена. */
export function isArrived(status: DeliveryFactStatus | null): boolean {
  return status === 'filled' || status === 'confirmed_mol';
}

/** Есть хотя бы один факт — заявку больше нельзя править, отклонять или отменять. */
export function hasFacts(f: Pick<TransferFacts, 'shipmentStatus' | 'deliveryStatus'>): boolean {
  return isShipped(f.shipmentStatus) || isArrived(f.deliveryStatus);
}

export function computeTransferState(f: TransferFacts): TransferState {
  if (f.deliveryStatus === 'confirmed_mol') return 'received';
  if (f.deliveryStatus === 'filled') return 'arrived';
  if (isShipped(f.shipmentStatus)) return 'shipped';
  if (f.cancelled) return 'cancelled';
  if (f.rejected) return 'rejected';
  if (f.approved) return 'approved';
  return 'requested';
}

/** Решение закрыло заявку (отмена или отклонение). */
export function isClosedByDecision(f: Pick<TransferFacts, 'rejected' | 'cancelled'>): boolean {
  return f.rejected || f.cancelled;
}
