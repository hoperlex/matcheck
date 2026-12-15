// Окончательное удаление отгрузки внутри транзакции — общий путь для DELETE
// /shipments/:id, массового удаления и каскада перемещений (автоотгрузка уходит
// вместе с приёмкой, по которой её оформила система).
//
// Порядок критичен для сохранности фото (подробно — в routes/deliveries.ts):
//  1) SELECT … FOR UPDATE блокирует строку отгрузки: конкурентная загрузка фото
//     (INSERT в shipment_photos берёт FK-лок FOR KEY SHARE) ждёт нас и падает
//     после DELETE — новое фото между чтением ключей и удалением не проскользнёт;
//  2) S3-ключи собираются под блокировкой и пишутся в s3_cleanup_outbox — их
//     дочистит воркер;
//  3) touchSourceDocuments — в той же транзакции: /sync вернёт привязанные
//     документы в Inbox;
//  4) entity_deletions — чтобы планшеты убрали запись у себя.

import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  entityDeletions,
  s3CleanupOutbox,
  shipmentPhotos,
  shipmentSources,
  shipments,
} from '../../db/schema.js';
import { touchSourceDocuments } from '../sourceDocuments/touch.js';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/** false — отгрузку уже удалили конкурентно (no-op). */
export async function hardDeleteShipmentInTx(
  tx: Tx,
  shipment: { id: string; siteId: string },
  deletedByUserId: string | null,
): Promise<boolean> {
  const locked = await tx
    .select({ id: shipments.id })
    .from(shipments)
    .where(eq(shipments.id, shipment.id))
    .for('update')
    .limit(1);
  if (locked.length === 0) return false;

  const photos = await tx
    .select({ s3Key: shipmentPhotos.s3Key, thumbS3Key: shipmentPhotos.thumbS3Key })
    .from(shipmentPhotos)
    .where(eq(shipmentPhotos.shipmentId, shipment.id));
  const keySet = new Set<string>();
  for (const p of photos) {
    if (p.s3Key) keySet.add(p.s3Key);
    if (p.thumbS3Key) keySet.add(p.thumbS3Key);
  }
  const attachedSdIds = (
    await tx
      .select({ sourceDocumentId: shipmentSources.sourceDocumentId })
      .from(shipmentSources)
      .where(eq(shipmentSources.shipmentId, shipment.id))
  ).map((r: { sourceDocumentId: string }) => r.sourceDocumentId);

  await tx.insert(entityDeletions).values({
    entityType: 'shipment',
    entityId: shipment.id,
    siteId: shipment.siteId,
    deletedByUserId,
  });
  if (keySet.size > 0) {
    await tx.insert(s3CleanupOutbox).values(
      Array.from(keySet, (s3Key) => ({ s3Key, entityType: 'shipment', entityId: shipment.id })),
    );
  }
  await touchSourceDocuments({ db: tx }, attachedSdIds);
  await tx.delete(shipments).where(eq(shipments.id, shipment.id));
  return true;
}
