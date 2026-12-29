// «Исправить количество» и «Отменить передачу» — для подтверждённой передачи на одном
// объекте (план temp/transfers-v2, правило 12). Между объектами приёмку правят и удаляют в
// её карточке, как раньше.
//
// Обе команды — admin, manager и «Мониторинг», с причиной и версией карточки; повтор уже выполненной
// возвращает тот же ответ. Проверка зависимых движений — dependents.ts.

import { eq, sql } from 'drizzle-orm';
import type { TransferCorrect, TransferRevoke } from '@matcheck/contracts';
import { deliveries, deliveryItems, transfers } from '../../db/schema.js';
import type { Db } from '../../db/client.js';
import { detachDeliveries } from '../operations/delivery-groups.js';
import { markCascade } from './cascade.js';
import { assertNoShortages, watchDependents } from './dependents.js';
import { appendTransferEvent } from './events.js';
import { assertNotOver, factQty, loadItems, operationQty } from './facts.js';
import {
  APPROVER_ROLES,
  TransferError,
  assertFreshVersion,
  assertStockForMore,
  canonQty,
  loadFacts,
  lockTransfer,
  type CommandResult,
  type Facts,
  type TransferActor,
  type TransferRow,
  type Tx,
} from './service.js';
import { isSameSite } from './sides.js';
import { followAutoShipment } from './upsert.js';

async function lockForCorrection(
  tx: Tx,
  id: string,
  actor: TransferActor,
): Promise<{ t: TransferRow; facts: Facts }> {
  const t = await lockTransfer(tx, id, actor);
  if (!APPROVER_ROLES.has(actor.role)) {
    throw new TransferError(403, 'forbidden', 'Исправить передачу может менеджер, «Мониторинг» или администратор');
  }
  if (!isSameSite(t)) {
    throw new TransferError(
      409,
      'correct_in_delivery',
      'Перемещение между объектами исправляют в карточке его приёмки',
    );
  }
  return { t, facts: await loadFacts(tx, id) };
}

const notReceived = () =>
  new TransferError(409, 'not_received', 'Передача ещё не подтверждена — исправьте саму заявку');

export async function correctTransfer(
  db: Db,
  id: string,
  input: TransferCorrect,
  actor: TransferActor,
): Promise<CommandResult> {
  return db.transaction(async (tx) => {
    const { t, facts } = await lockForCorrection(tx, id, actor);
    if (t.cancelledAt) throw new TransferError(409, 'transfer_cancelled', 'Передача отменена');
    if (facts.delivery?.statusCode !== 'confirmed_mol') throw notReceived();
    const deliveryId = facts.delivery.id;
    const items = await loadItems(tx, id);
    const next = factQty(items, input.items);
    const unchecked = items.filter((i) => next.get(i.id) == null);
    if (unchecked.length) {
      throw new TransferError(400, 'unchecked_lines', 'Укажите количество во всех строках (0 — не передано)', {
        items: unchecked.map((i) => i.nameRaw),
      });
    }
    const [d] = await tx.select().from(deliveries).where(eq(deliveries.id, deliveryId)).for('update');
    if (!d) throw new Error('primary delivery vanished');
    const current = await operationQty(tx, 'delivery', deliveryId);
    const changed = items.filter((i) => (current.get(i.id) ?? null) !== next.get(i.id));
    // Повтор уже выполненного исправления — даже со старой версией карточки.
    if (!changed.length) return { id, changed: false };
    assertFreshVersion(t, input.version);
    assertNotOver(items, next);
    if (items.every((i) => Number(next.get(i.id)) === 0)) {
      throw new TransferError(400, 'use_revoke', 'Чтобы ничего не передавать, нажмите «Отменить передачу»');
    }

    // Блокирует остаток обеих сторон — до проверки, хватает ли отправителю.
    const watch = await watchDependents(tx, t);
    await assertStockForMore(tx, t, items, current, next, actor);
    const now = new Date();
    const lines = await tx
      .select({ id: deliveryItems.id, itemId: deliveryItems.transferItemId })
      .from(deliveryItems)
      .where(eq(deliveryItems.deliveryId, deliveryId))
      .orderBy(deliveryItems.lineNo);
    for (const i of changed) {
      const own = lines.filter((l) => l.itemId === i.id);
      if (!own.length) throw new Error('delivery line of transfer item is missing');
      for (const [n, l] of own.entries()) {
        await tx
          .update(deliveryItems)
          .set({ qtyActual: n === 0 ? next.get(i.id)! : '0' })
          .where(eq(deliveryItems.id, l.id));
      }
    }
    await tx
      .update(deliveries)
      .set({ version: d.version + 1, updatedAt: now })
      .where(eq(deliveries.id, deliveryId));
    if (facts.shipment) await followAutoShipment(tx, facts.shipment.id, deliveryId, next);
    await assertNoShortages(tx, watch);

    const version = t.version + 1;
    await tx.update(transfers).set({ version, updatedAt: now }).where(eq(transfers.id, id));
    await appendTransferEvent(tx, {
      transferId: id,
      eventKey: `corrected:v${version}`,
      event: 'corrected',
      source: 'portal',
      actorUserId: actor.id,
      deliveryId,
      details: {
        reason: input.reason,
        lines: changed.map((i) => ({
          transferItemId: i.id,
          name: i.nameRaw,
          unit: i.unit,
          requested: canonQty(i.qty),
          from: current.get(i.id) ?? null,
          to: next.get(i.id) ?? null,
        })),
      },
    });
    return { id, changed: true };
  });
}

/**
 * Приёмка и автоотгрузка помечаются на удаление, заявка — «Отменена»: в «Согласовано» она
 * не возвращается и остаток не резервирует. Снять пометку с этих операций нельзя
 * (cascade.ts) — передачу оформляют новой заявкой.
 */
export async function revokeTransfer(
  db: Db,
  id: string,
  input: TransferRevoke,
  actor: TransferActor,
): Promise<CommandResult> {
  return db.transaction(async (tx) => {
    const { t, facts } = await lockForCorrection(tx, id, actor);
    if (t.cancelledAt && !facts.delivery) return { id, changed: false };
    if (facts.delivery?.statusCode !== 'confirmed_mol') throw notReceived();
    assertFreshVersion(t, input.version);
    const deliveryId = facts.delivery.id;

    const watch = await watchDependents(tx, t);
    const now = new Date();
    const cancelled = {
      cancelledAt: now,
      cancelledByUserId: actor.id,
      cancelledReason: input.reason,
      version: t.version + 1,
    };
    await tx.update(transfers).set({ ...cancelled, updatedAt: now }).where(eq(transfers.id, id));
    await tx
      .update(deliveries)
      .set({
        pendingDeletionAt: now,
        pendingDeletionByUserId: actor.id,
        pendingDeletionReason: input.reason,
        version: sql`${deliveries.version} + 1`,
        updatedAt: now,
      })
      .where(eq(deliveries.id, deliveryId));
    await detachDeliveries(tx, [deliveryId]);
    await markCascade(tx, { ...t, ...cancelled }, 'delivery', deliveryId, now, actor.id);
    await assertNoShortages(tx, watch);
    await appendTransferEvent(tx, {
      transferId: id,
      eventKey: 'revoked',
      event: 'revoked',
      source: 'portal',
      actorUserId: actor.id,
      deliveryId,
      details: { reason: input.reason },
    });
    return { id, changed: true };
  });
}
