// Удаление и восстановление операций по заявке, «Сделать основной» (этап 1b-III).
//
// Правила (план temp/transfers/plan-2026-12-15.md, «Автоотгрузка», принцип 6):
//  - Приёмку пометили на удаление → её автоотгрузка помечается в той же транзакции;
//    фактическая отгрузка остаётся фактом (заявка → «В пути»).
//  - Пометку сняли → снимается и с автоотгрузки, если другой основной отгрузки нет
//    (или система оформляет её заново). Восстановленная операция, у которой место
//    основной уже занято, становится повторным оформлением: частичный UNIQUE
//    «одна основная действующая» не нарушается, а планшет не получает 409 (правило
//    совместимости №5). Исключение: фактическая отгрузка вытесняет автоотгрузку.
//  - Окончательное удаление приёмки удаляет и её автоотгрузки (иначе FK SET NULL
//    превратил бы их в «настоящие»); обе — в entity_deletions.
//  - История — события `reverted` по каждой операции; статус пересчитывается.
//  - Порядок блокировок «заявка → операция» — общий с upsert и командами портала.

import { and, desc, eq, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import type { TransferMakePrimary } from '@matcheck/contracts';
import { deliveries, shipments, statuses } from '../../db/schema.js';
import type { Db } from '../../db/client.js';
import { hardDeleteShipmentInTx } from '../operations/shipment-hard-delete.js';
import { guardDependents } from './dependents.js';
import { appendTransferEvent } from './events.js';
import { createAutoShipment, ensureAssets, loadItems, operationQty } from './facts.js';
import { markShipmentPendingBySystem } from './pending.js';
import {
  TransferError,
  loadFacts,
  lockTransfer,
  stateOf,
  storeState,
  type CommandResult,
  type TouchedOperation,
  type TransferActor,
  type TransferRow,
  type Tx,
} from './service.js';
import { assertTrip, isSameSite } from './sides.js';
import { followAutoShipment, lockTransferRow, type OperationKind } from './upsert.js';

type EventSource = 'portal' | 'tablet';

export type CascadeTouched = { updated: TouchedOperation[]; deleted: TouchedOperation[] };

const emptyTouched = (): CascadeTouched => ({ updated: [], deleted: [] });

export function mergeTouched(...parts: (CascadeTouched | null | undefined)[]): CascadeTouched {
  const out = emptyTouched();
  for (const p of parts) {
    if (!p) continue;
    out.updated.push(...p.updated);
    out.deleted.push(...p.deleted);
  }
  return out;
}

// ─── Транзакция над операцией ───────────────────────────────────────────────

class TransferLockRace extends Error {}

async function transferIdOf(
  tx: Tx,
  kind: OperationKind,
  id: string,
): Promise<string | null | undefined> {
  const [r] =
    kind === 'delivery'
      ? await tx.select({ t: deliveries.transferId }).from(deliveries).where(eq(deliveries.id, id))
      : await tx.select({ t: shipments.transferId }).from(shipments).where(eq(shipments.id, id));
  return r ? r.t : undefined;
}

async function lockOperation(
  tx: Tx,
  kind: OperationKind,
  id: string,
): Promise<string | null | undefined> {
  const [r] =
    kind === 'delivery'
      ? await tx
          .select({ t: deliveries.transferId })
          .from(deliveries)
          .where(eq(deliveries.id, id))
          .for('update')
      : await tx
          .select({ t: shipments.transferId })
          .from(shipments)
          .where(eq(shipments.id, id))
          .for('update');
  return r ? r.t : undefined;
}

/**
 * Транзакция над операцией: сначала заявка (если операция по заявке), потом сама
 * операция. transfer_id операции меняется только с пустого на заявку (привязка) —
 * если это случилось между чтением и блокировкой, транзакция повторяется.
 * Операции нет — fn получает null вместо заявки и сам решает, что ответить.
 *
 * Изменение приёмки по заявке — под проверкой зависимых движений (dependents.ts).
 */
export async function inOperationTx<T>(
  db: Db,
  kind: OperationKind,
  id: string,
  fn: (tx: Tx, transfer: TransferRow | null) => Promise<T>,
  ctx: { source?: EventSource; actorUserId?: string | null } = {},
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.transaction(async (tx) => {
        const before = await transferIdOf(tx, kind, id);
        const t = before ? await lockTransferRow(tx, before) : null;
        const locked = await lockOperation(tx, kind, id);
        if (locked !== undefined && (locked ?? null) !== (before ?? null))
          throw new TransferLockRace();
        if (!t || kind !== 'delivery') return fn(tx, t);
        return guardDependents(
          tx,
          t,
          { source: ctx.source ?? 'portal', deliveryId: id, actorUserId: ctx.actorUserId ?? null },
          () => fn(tx, t),
        );
      });
    } catch (err) {
      if (err instanceof TransferLockRace && attempt < 2) continue;
      throw err;
    }
  }
}

// ─── Чтение операции ────────────────────────────────────────────────────────

type OpRow = {
  id: string;
  siteId: string;
  displayId: number;
  duplicate: boolean;
  pendingAt: Date | null;
  statusCode: string;
  autoFrom: string | null;
};

async function opRow(tx: Tx, kind: OperationKind, id: string): Promise<OpRow | null> {
  if (kind === 'delivery') {
    const [r] = await tx
      .select({
        id: deliveries.id,
        siteId: deliveries.siteId,
        displayId: deliveries.displayId,
        duplicate: deliveries.transferDuplicate,
        pendingAt: deliveries.pendingDeletionAt,
        statusCode: statuses.code,
      })
      .from(deliveries)
      .innerJoin(statuses, eq(statuses.id, deliveries.statusId))
      .where(eq(deliveries.id, id));
    return r ? { ...r, autoFrom: null } : null;
  }
  const [r] = await tx
    .select({
      id: shipments.id,
      siteId: shipments.siteId,
      displayId: shipments.displayId,
      duplicate: shipments.transferDuplicate,
      pendingAt: shipments.pendingDeletionAt,
      statusCode: statuses.code,
      autoFrom: shipments.autoFromDeliveryId,
    })
    .from(shipments)
    .innerJoin(statuses, eq(statuses.id, shipments.statusId))
    .where(eq(shipments.id, id));
  return r ?? null;
}

async function recompute(tx: Tx, t: TransferRow): Promise<void> {
  // Кэш состояния читается заново: каскад мог поменять его раньше в этой транзакции.
  const [fresh] = await tx.execute<{ state: TransferRow['state'] }>(
    sql`SELECT state FROM transfers WHERE id = ${t.id}`,
  );
  await storeState(
    tx,
    { ...t, state: fresh?.state ?? t.state },
    stateOf(t, await loadFacts(tx, t.id)),
  );
}

// ─── Автоотгрузка по подтверждённой приёмке ────────────────────────────────

/**
 * Основная приёмка подтверждена, а основной отгрузки нет: вернуть автоотгрузку этой
 * приёмки (последнюю помеченную — со строками по принятому) или оформить новую.
 */
export async function ensureAutoShipment(
  tx: Tx,
  t: TransferRow,
  deliveryId: string,
  actorUserId: string | null,
): Promise<TouchedOperation | null> {
  const facts = await loadFacts(tx, t.id);
  if (facts.shipment) return null;
  if (facts.delivery?.id !== deliveryId || facts.delivery.statusCode !== 'confirmed_mol')
    return null;
  const received = await operationQty(tx, 'delivery', deliveryId);

  const [prev] = await tx
    .select({
      id: shipments.id,
      siteId: shipments.siteId,
      displayId: shipments.displayId,
      pendingAt: shipments.pendingDeletionAt,
    })
    .from(shipments)
    .where(
      and(
        eq(shipments.transferId, t.id),
        eq(shipments.autoFromDeliveryId, deliveryId),
        isNotNull(shipments.pendingDeletionAt),
      ),
    )
    .orderBy(desc(shipments.pendingDeletionAt))
    .limit(1)
    .for('update');
  if (prev) {
    const now = new Date();
    await tx
      .update(shipments)
      .set({
        pendingDeletionAt: null,
        pendingDeletionByUserId: null,
        pendingDeletionReason: null,
        transferDuplicate: false,
        version: sql`${shipments.version} + 1`,
        updatedAt: now,
      })
      .where(eq(shipments.id, prev.id));
    await followAutoShipment(tx, prev.id, deliveryId, received);
    await appendTransferEvent(tx, {
      transferId: t.id,
      eventKey: `reverted:shipment:${prev.id}:unmarked:${prev.pendingAt!.getTime()}`,
      event: 'reverted',
      source: 'system',
      actorUserId,
      shipmentId: prev.id,
      deliveryId,
      details: { side: 'shipment', action: 'unmarked', auto: true, displayId: prev.displayId },
    });
    return { kind: 'shipment', id: prev.id, siteId: prev.siteId };
  }

  const [d] = await tx
    .select({
      confirmedAt: deliveries.confirmedByMolAt,
      arrivedAt: deliveries.arrivedAt,
      plate: deliveries.vehiclePlate,
    })
    .from(deliveries)
    .where(eq(deliveries.id, deliveryId));
  const items = await ensureAssets(tx, await loadItems(tx, t.id));
  return createAutoShipment(
    tx,
    t,
    items,
    deliveryId,
    received,
    d?.confirmedAt ?? d?.arrivedAt ?? new Date(),
    d?.plate ?? null,
  );
}

// ─── Пометка на удаление ───────────────────────────────────────────────────

/** После UPDATE пометки (одиночной или массовой), в той же транзакции. */
export async function afterOperationMarked(
  tx: Tx,
  t: TransferRow,
  ...rest: MarkArgs
): Promise<CascadeTouched> {
  assertTrip(t);
  return markCascade(tx, t, ...rest);
}

type MarkArgs = [
  kind: OperationKind,
  id: string,
  markedAt: Date,
  actorUserId: string | null,
  source?: EventSource,
];

/** Событие, автоотгрузка и статус после пометки; «Отменить передачу» зовёт напрямую. */
export async function markCascade(
  tx: Tx,
  t: TransferRow,
  kind: OperationKind,
  id: string,
  markedAt: Date,
  actorUserId: string | null,
  source: EventSource = 'portal',
): Promise<CascadeTouched> {
  const touched = emptyTouched();
  const op = await opRow(tx, kind, id);
  if (!op) return touched;
  await appendTransferEvent(tx, {
    transferId: t.id,
    eventKey: `reverted:${kind}:${id}:marked:${markedAt.getTime()}`,
    event: 'reverted',
    source,
    actorUserId,
    ...(kind === 'delivery' ? { deliveryId: id } : { shipmentId: id }),
    details: {
      side: kind,
      action: 'marked',
      displayId: op.displayId,
      duplicate: op.duplicate,
      ...(op.autoFrom ? { auto: true } : {}),
    },
  });
  if (kind === 'delivery' && !op.duplicate) {
    const autos = await tx
      .select({ id: shipments.id })
      .from(shipments)
      .where(and(eq(shipments.autoFromDeliveryId, id), isNull(shipments.pendingDeletionAt)));
    for (const a of autos) {
      const marked = await markShipmentPendingBySystem(
        tx,
        t.id,
        a.id,
        markedAt,
        actorUserId,
        `Приёмка №${op.displayId} помечена на удаление`,
        { auto: true, cause: 'delivery_marked', byDeliveryId: id },
      );
      if (marked) touched.updated.push({ kind: 'shipment', id: marked.id, siteId: marked.siteId });
    }
  }
  await recompute(tx, t);
  return touched;
}

// ─── Снятие пометки ────────────────────────────────────────────────────────

/**
 * До UPDATE снятия пометки: если место основной уже занято, восстановленная
 * операция станет повторным оформлением (возвращает transferDuplicate: true).
 * Фактическая отгрузка вытесняет основную автоотгрузку (та помечается).
 */
export async function beforeOperationUnmarked(
  tx: Tx,
  t: TransferRow,
  kind: OperationKind,
  id: string,
  actorUserId: string | null,
): Promise<{ patch: { transferDuplicate?: true }; touched: CascadeTouched }> {
  const touched = emptyTouched();
  if (isSameSite(t) && t.cancelledAt) {
    throw new TransferError(
      409,
      'transfer_cancelled',
      'Передача отменена — чтобы передать материал, создайте новое перемещение',
    );
  }
  assertTrip(t);
  const op = await opRow(tx, kind, id);
  if (!op || op.duplicate) return { patch: {}, touched };
  const facts = await loadFacts(tx, t.id);
  const primary = kind === 'delivery' ? facts.delivery : facts.shipment;
  if (!primary || primary.id === id) return { patch: {}, touched };
  if (kind === 'shipment' && op.autoFrom === null && facts.shipment?.auto) {
    const marked = await markShipmentPendingBySystem(
      tx,
      t.id,
      primary.id,
      new Date(),
      actorUserId,
      `Заменена восстановленной отгрузкой №${op.displayId}`,
      { auto: true, cause: 'replaced_by_restored', byShipmentId: id },
    );
    if (marked) touched.updated.push({ kind: 'shipment', id: marked.id, siteId: marked.siteId });
    return { patch: {}, touched };
  }
  return { patch: { transferDuplicate: true }, touched };
}

/** После UPDATE снятия пометки, в той же транзакции. */
export async function afterOperationUnmarked(
  tx: Tx,
  t: TransferRow,
  kind: OperationKind,
  id: string,
  wasPendingAt: Date | null,
  actorUserId: string | null,
  source: EventSource = 'portal',
): Promise<CascadeTouched> {
  const touched = emptyTouched();
  const op = await opRow(tx, kind, id);
  if (!op) return touched;
  await appendTransferEvent(tx, {
    transferId: t.id,
    eventKey: `reverted:${kind}:${id}:unmarked:${wasPendingAt?.getTime() ?? 0}`,
    event: 'reverted',
    source,
    actorUserId,
    ...(kind === 'delivery' ? { deliveryId: id } : { shipmentId: id }),
    details: {
      side: kind,
      action: 'unmarked',
      displayId: op.displayId,
      duplicate: op.duplicate,
      ...(op.autoFrom ? { auto: true } : {}),
    },
  });
  if (kind === 'delivery' && !op.duplicate && op.statusCode === 'confirmed_mol') {
    const auto = await ensureAutoShipment(tx, t, id, actorUserId);
    if (auto) touched.updated.push(auto);
  }
  await recompute(tx, t);
  return touched;
}

// ─── Окончательное удаление ────────────────────────────────────────────────

/**
 * До DELETE операции по заявке: событие; у приёмки — окончательное удаление её
 * автоотгрузок (с фото в очередь дочистки и записью в entity_deletions).
 */
export async function beforeOperationHardDeleted(
  tx: Tx,
  t: TransferRow,
  kind: OperationKind,
  id: string,
  actorUserId: string | null,
  source: EventSource = 'portal',
): Promise<CascadeTouched> {
  const touched = emptyTouched();
  const op = await opRow(tx, kind, id);
  if (!op) return touched;
  // Окончательно удалить можно только операции отменённой передачи (уже помеченные).
  if (isSameSite(t) && !op.pendingAt) assertTrip(t);
  await appendTransferEvent(tx, {
    transferId: t.id,
    eventKey: `reverted:${kind}:${id}:deleted`,
    event: 'reverted',
    source,
    actorUserId,
    ...(kind === 'delivery' ? { deliveryId: id } : { shipmentId: id }),
    details: {
      side: kind,
      action: 'deleted',
      displayId: op.displayId,
      duplicate: op.duplicate,
      ...(op.autoFrom ? { auto: true } : {}),
    },
  });
  if (kind === 'delivery') {
    const autos = await tx
      .select({ id: shipments.id, siteId: shipments.siteId, displayId: shipments.displayId })
      .from(shipments)
      .where(eq(shipments.autoFromDeliveryId, id));
    for (const a of autos) {
      await appendTransferEvent(tx, {
        transferId: t.id,
        eventKey: `reverted:shipment:${a.id}:deleted`,
        event: 'reverted',
        source: 'system',
        actorUserId,
        shipmentId: a.id,
        deliveryId: id,
        details: {
          side: 'shipment',
          action: 'deleted',
          displayId: a.displayId,
          auto: true,
          cause: 'delivery_deleted',
          byDeliveryId: id,
        },
      });
      if (await hardDeleteShipmentInTx(tx, { id: a.id, siteId: a.siteId }, actorUserId)) {
        touched.deleted.push({ kind: 'shipment', id: a.id, siteId: a.siteId });
      }
    }
  }
  return touched;
}

/** После DELETE операции по заявке — пересчёт статуса. */
export async function afterOperationHardDeleted(tx: Tx, t: TransferRow): Promise<void> {
  await recompute(tx, t);
}

// ─── «Сделать основной» ─────────────────────────────────────────────────────

/**
 * Повторное оформление становится основной операцией своей стороны: прежняя основная
 * — повторным оформлением (автоотгрузка — помечается: её заменяет фактическая).
 * У приёмки автоотгрузка прежней основной переходит к новой (строки — по её
 * принятому) или помечается, если новая ещё не подтверждена. Одна транзакция; повтор
 * после успеха — без изменений.
 */
export async function makePrimary(
  db: Db,
  id: string,
  input: TransferMakePrimary,
  actor: TransferActor,
): Promise<CommandResult> {
  return db.transaction(async (tx) => {
    const t = await lockTransfer(tx, id, actor);
    const change = () => swapPrimary(tx, t, input, actor);
    if (input.side !== 'delivery') return change();
    return guardDependents(
      tx,
      t,
      { source: 'portal', deliveryId: input.operationId, actorUserId: actor.id },
      change,
    );
  });
}

async function swapPrimary(
  tx: Tx,
  t: TransferRow,
  input: TransferMakePrimary,
  actor: TransferActor,
): Promise<CommandResult> {
  const id = t.id;
  const side = input.side;
  assertTrip(t);
  if (
    actor.role === 'inspector_kpp' &&
    actor.siteId !== (side === 'shipment' ? t.fromSiteId : t.toSiteId)
  ) {
    throw new TransferError(403, 'foreign_site', 'Основную операцию выбирают на своём объекте');
  }
  if (side === 'delivery') {
    await tx
      .select({ id: deliveries.id })
      .from(deliveries)
      .where(eq(deliveries.id, input.operationId))
      .for('update');
  } else {
    await tx
      .select({ id: shipments.id })
      .from(shipments)
      .where(eq(shipments.id, input.operationId))
      .for('update');
  }
  const op = await opRow(tx, side, input.operationId);
  const opTransfer = op ? await transferIdOf(tx, side, op.id) : undefined;
  if (!op || opTransfer !== id) {
    throw new TransferError(404, 'operation_not_found', 'Операция не относится к этой заявке');
  }
  if (!op.duplicate) {
    if (op.pendingAt) {
      throw new TransferError(
        409,
        'pending_deletion',
        'Операция помечена на удаление — сначала снимите пометку',
      );
    }
    return { id, changed: false };
  }
  if (op.pendingAt) {
    throw new TransferError(
      409,
      'pending_deletion',
      'Операция помечена на удаление — сначала снимите пометку',
    );
  }
  if (side === 'shipment' && op.autoFrom) {
    throw new TransferError(409, 'auto_shipment', 'Автоотгрузку нельзя сделать основной');
  }

  const now = new Date();
  const touched: TouchedOperation[] = [];
  const facts = await loadFacts(tx, id);
  const current = side === 'delivery' ? facts.delivery : facts.shipment;
  if (current) {
    if (side === 'shipment' && facts.shipment?.auto) {
      const marked = await markShipmentPendingBySystem(
        tx,
        id,
        current.id,
        now,
        actor.id,
        `Заменена отгрузкой №${op.displayId}`,
        { auto: true, cause: 'replaced_by_primary', byShipmentId: op.id },
      );
      if (marked) touched.push({ kind: 'shipment', id: marked.id, siteId: marked.siteId });
    } else if (side === 'delivery') {
      await tx
        .update(deliveries)
        .set({ transferDuplicate: true, version: sql`${deliveries.version} + 1`, updatedAt: now })
        .where(eq(deliveries.id, current.id));
      touched.push({ kind: 'delivery', id: current.id, siteId: t.toSiteId });
    } else {
      await tx
        .update(shipments)
        .set({ transferDuplicate: true, version: sql`${shipments.version} + 1`, updatedAt: now })
        .where(eq(shipments.id, current.id));
      touched.push({ kind: 'shipment', id: current.id, siteId: t.fromSiteId });
    }
  }
  if (side === 'delivery') {
    await tx
      .update(deliveries)
      .set({ transferDuplicate: false, version: sql`${deliveries.version} + 1`, updatedAt: now })
      .where(eq(deliveries.id, op.id));
  } else {
    await tx
      .update(shipments)
      .set({ transferDuplicate: false, version: sql`${shipments.version} + 1`, updatedAt: now })
      .where(eq(shipments.id, op.id));
  }
  touched.push({ kind: side, id: op.id, siteId: op.siteId });

  if (side === 'delivery') {
    const [auto] = await tx
      .select({ id: shipments.id, siteId: shipments.siteId })
      .from(shipments)
      .where(
        and(
          eq(shipments.transferId, id),
          isNotNull(shipments.autoFromDeliveryId),
          ne(shipments.autoFromDeliveryId, op.id),
          isNull(shipments.pendingDeletionAt),
          eq(shipments.transferDuplicate, false),
        ),
      )
      .for('update');
    if (auto && op.statusCode === 'confirmed_mol') {
      await tx
        .update(shipments)
        .set({ autoFromDeliveryId: op.id, version: sql`${shipments.version} + 1`, updatedAt: now })
        .where(eq(shipments.id, auto.id));
      await followAutoShipment(tx, auto.id, op.id, await operationQty(tx, 'delivery', op.id));
      touched.push({ kind: 'shipment', id: auto.id, siteId: auto.siteId });
    } else if (auto) {
      const marked = await markShipmentPendingBySystem(
        tx,
        id,
        auto.id,
        now,
        actor.id,
        `Основной стала неподтверждённая приёмка №${op.displayId}`,
        { auto: true, cause: 'primary_not_confirmed', byDeliveryId: op.id },
      );
      if (marked) touched.push({ kind: 'shipment', id: marked.id, siteId: marked.siteId });
    } else if (op.statusCode === 'confirmed_mol') {
      const created = await ensureAutoShipment(tx, t, op.id, actor.id);
      if (created) touched.push(created);
    }
  }

  await appendTransferEvent(tx, {
    transferId: id,
    eventKey: `primary:${side}:${op.id}:${current?.id ?? 'none'}`,
    event: 'primary_changed',
    source: 'portal',
    actorUserId: actor.id,
    ...(side === 'delivery' ? { deliveryId: op.id } : { shipmentId: op.id }),
    details: {
      side,
      displayId: op.displayId,
      previousId: current?.id ?? null,
      previousDisplayId: current?.displayId ?? null,
    },
  });
  await recompute(tx, t);
  return { id, changed: true, touched };
}
