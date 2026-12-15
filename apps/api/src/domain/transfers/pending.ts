// Пометка на удаление операции по заявке, которую ставит сама система (не человек):
// автоотгрузка уступает место фактической отгрузке, уходит вместе с приёмкой или
// теряет основание. Запись не стирается — иначе планшет отправителя вернул бы её
// своей сверкой; версия растёт, как у пометки с портала; в историю заявки —
// событие `reverted` (ключ — id операции и время пометки: повтор не дублирует).

import { and, eq, isNull, sql } from 'drizzle-orm';
import { shipments } from '../../db/schema.js';
import type { Db } from '../../db/client.js';
import { appendTransferEvent } from './events.js';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export type MarkedShipment = { id: string; siteId: string; displayId: number };

export async function markShipmentPendingBySystem(
  tx: Tx,
  transferId: string,
  shipmentId: string,
  at: Date,
  actorUserId: string | null,
  reason: string,
  details: Record<string, unknown>,
): Promise<MarkedShipment | null> {
  const [row] = await tx
    .update(shipments)
    .set({
      pendingDeletionAt: at,
      pendingDeletionByUserId: actorUserId,
      pendingDeletionReason: reason,
      version: sql`${shipments.version} + 1`,
      updatedAt: at,
    })
    .where(and(eq(shipments.id, shipmentId), isNull(shipments.pendingDeletionAt)))
    .returning({ id: shipments.id, siteId: shipments.siteId, displayId: shipments.displayId });
  if (!row) return null;
  await appendTransferEvent(tx, {
    transferId,
    eventKey: `reverted:shipment:${row.id}:marked:${at.getTime()}`,
    event: 'reverted',
    source: 'system',
    actorUserId,
    shipmentId: row.id,
    details: { side: 'shipment', action: 'marked', displayId: row.displayId, reason, ...details },
  });
  return row;
}
