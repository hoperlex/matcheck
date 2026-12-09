import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../../db/client.js';
import { deliveries, deliveryEdoMatches } from '../../db/schema.js';
import { publishSseEvent } from '../sse/redis-bridge.js';

/** Документ, у которого изменилась категоризация: одна из двух ссылок задана. */
export type NotifiableDocument = {
  exportDocumentId: string | null;
  sourceDocumentId: string | null;
};

/**
 * `delivery_updated` по каждой приёмке, к которой привязан документ (одна УПД бывает общей
 * для нескольких приёмок): у них изменились категории (ревизия, состояние, «Повторить»). Так
 * же, как у `notifySourceDocumentUpdated` воркера. `publishSseEvent` не бросает; выборка
 * приёмок — может: сбой уведомления не должен ломать вызывающего (прогон исполнителя,
 * маршрут «Повторить»), он только в журнал. Возвращает, сколько приёмок оповещено.
 *
 * Общий для исполнителя (`runner.ts`) и маршрута «Повторить» (`routes/delivery-edo.ts`).
 */
export async function notifyDocumentDeliveries(
  db: Db,
  doc: NotifiableDocument,
  log: FastifyBaseLogger,
): Promise<number> {
  try {
    const owner = doc.exportDocumentId
      ? eq(deliveryEdoMatches.exportDocumentId, doc.exportDocumentId)
      : doc.sourceDocumentId
        ? eq(deliveryEdoMatches.sourceDocumentId, doc.sourceDocumentId)
        : null;
    if (!owner) return 0;
    const links = await db
      .select({ deliveryId: deliveryEdoMatches.deliveryId, siteId: deliveries.siteId })
      .from(deliveryEdoMatches)
      .innerJoin(deliveries, eq(deliveries.id, deliveryEdoMatches.deliveryId))
      .where(owner);
    const seen = new Set<string>();
    for (const link of links) {
      if (seen.has(link.deliveryId)) continue;
      seen.add(link.deliveryId);
      await publishSseEvent({
        type: 'delivery_updated',
        entityId: link.deliveryId,
        siteId: link.siteId,
        ts: new Date().toISOString(),
      });
    }
    return seen.size;
  } catch (err) {
    log.warn({ err }, 'upd-categorization: не удалось оповестить приёмки документа');
    return 0;
  }
}
