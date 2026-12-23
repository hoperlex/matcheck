// История заявки на перемещение: только добавление, по фактам.
//
// Ключ события (event_key) уникален в заявке, вставка — ON CONFLICT DO NOTHING:
// повтор того же запроса (двойное нажатие, обрыв связи, повторная мутация планшета)
// не создаёт второго события. Поэтому ключ строится из того, что делает событие
// единственным: версии заявки после правки, id операции и её статуса и т. п. — а не
// из времени запроса.

import { transferEvents, type TransferEventSourceDb } from '../../db/schema.js';
import type { Db } from '../../db/client.js';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export type TransferEventName =
  | 'created'
  | 'edited'
  | 'approved'
  | 'approval_reset'
  | 'rejected'
  | 'cancelled'
  | 'shipped'
  | 'shipment_updated'
  | 'arrived'
  | 'received'
  | 'receipt_updated'
  | 'linked'
  | 'duplicate'
  | 'reverted'
  | 'primary_changed'
  | 'corrected'
  | 'revoked'
  | 'stock_warning'
  | 'attachment_added'
  | 'attachment_removed';

export type AppendTransferEvent = {
  transferId: string;
  eventKey: string;
  event: TransferEventName;
  source: TransferEventSourceDb;
  actorUserId: string | null;
  molId?: string | null;
  shipmentId?: string | null;
  deliveryId?: string | null;
  details?: Record<string, unknown>;
  /** Время факта (с устройства); по умолчанию — серверное время записи. */
  occurredAt?: Date | null;
};

/** Возвращает true, если событие записано, и false, если такое уже было. */
export async function appendTransferEvent(tx: Tx | Db, e: AppendTransferEvent): Promise<boolean> {
  const rows = await tx
    .insert(transferEvents)
    .values({
      transferId: e.transferId,
      eventKey: e.eventKey,
      event: e.event,
      source: e.source,
      actorUserId: e.actorUserId,
      molId: e.molId ?? null,
      shipmentId: e.shipmentId ?? null,
      deliveryId: e.deliveryId ?? null,
      details: e.details ?? {},
      ...(e.occurredAt ? { occurredAt: e.occurredAt } : {}),
    })
    .onConflictDoNothing({ target: [transferEvents.transferId, transferEvents.eventKey] })
    .returning({ id: transferEvents.id });
  return rows.length > 0;
}
