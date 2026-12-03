/**
 * УПД, загруженная диспетчером в карточке приёмки вместо УПД из ЭДО (0165).
 * Маршрут загрузки — routes/delivery-legal-upd.ts.
 */
import { and, eq, isNotNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { deliveries, deliveryEdoMatches, sourceDocuments } from '../../db/schema.js';

/**
 * Приёмки, где документ стоит юридической УПД, — кому сообщить, что строки
 * распознаны. Пусто — документ не загружен как УПД приёмки.
 */
export async function legalUpdDeliveries(
  db: Pick<Db, 'select'>,
  sourceDocumentId: string,
): Promise<{ deliveryId: string; siteId: string }[]> {
  return db
    .select({ deliveryId: deliveryEdoMatches.deliveryId, siteId: deliveries.siteId })
    .from(deliveryEdoMatches)
    .innerJoin(sourceDocuments, eq(sourceDocuments.id, deliveryEdoMatches.sourceDocumentId))
    .innerJoin(deliveries, eq(deliveries.id, deliveryEdoMatches.deliveryId))
    .where(
      and(
        eq(deliveryEdoMatches.sourceDocumentId, sourceDocumentId),
        isNotNull(sourceDocuments.legalUploadDeliveryId),
      ),
    );
}

/** Документ загружен как юридическая УПД приёмки (проверку дублей ему не делают). */
export async function isLegalUpload(db: Pick<Db, 'select'>, sourceDocumentId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: sourceDocuments.legalUploadDeliveryId })
    .from(sourceDocuments)
    .where(eq(sourceDocuments.id, sourceDocumentId))
    .limit(1);
  return !!row?.id;
}
