// Перемещение на путях сохранения операций (upsert приёмки и отгрузки, этап 1b-II):
// планшет — в первую очередь, но и портал, когда правит операцию по заявке.
//
// Правила (план temp/transfers/plan-2026-12-15.md, «Принципы корректности данных»):
//  1. Факт с планшета не отклоняется: неверная заявка — операция сохраняется без
//     связи; по заявке уже есть основная операция — сохраняется повторное
//     оформление (transfer_duplicate) под UUID планшета.
//  3. Заявка блокируется первой в транзакции операции (порядок «заявка → операция»
//     общий с командами портала).
//  4. Поля, которыми владеет заявка, клиент не перезаписывает: старый планшет
//     присылает kind='contractor', пустой «Куда» и item_kind='material' по умолчанию.
//  5. События — по фактам, ключ — id операции и её статус; повтор того же
//     сохранения событий не плодит.
//  8. Устаревшая версия с планшета у операции по заявке — не 409 (409 замораживает
//     очередь планшета): подтверждённая — сверка, неподтверждённая — применяется.

import { createHash } from 'node:crypto';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import {
  deliveries,
  deliveryItems,
  shipmentItems,
  shipments,
  statuses,
  transferEvents,
  transfers,
} from '../../db/schema.js';
import type { transferItems } from '../../db/schema.js';
import { appendTransferEvent } from './events.js';
import { markShipmentPendingBySystem } from './pending.js';
import { assertTrip, isSameSite } from './sides.js';
import {
  PURPOSE_TRANSFER,
  createAutoShipment,
  ensureAssets,
  loadItems,
  operationQty,
  recipientOf,
} from './facts.js';
import {
  canonQty,
  loadFacts,
  stateOf,
  storeState,
  type TransferRow,
  type Tx,
} from './service.js';

type ItemRow = typeof transferItems.$inferSelect;
export type OperationKind = 'delivery' | 'shipment';

/** Блокировка заявки — первой в транзакции операции. */
export async function lockTransferRow(tx: Tx, transferId: string): Promise<TransferRow | null> {
  const [t] = await tx.select().from(transfers).where(eq(transfers.id, transferId)).for('update');
  return t ?? null;
}

export type CreateLink = {
  transferId: string;
  duplicate: boolean;
  items: ItemRow[];
  transfer: TransferRow;
};

/**
 * Создание операции по заявке (планшет прислал transferId). Заявки нет или она не
 * этого объекта — null: операция сохраняется обычной, факт не теряется. Основная
 * операция той же стороны уже есть — повторное оформление. Автоотгрузка уступает
 * место фактической отгрузке (помечается на удаление, а не стирается: иначе
 * планшет отправителя вернул бы её своей сверкой).
 */
export async function linkForCreate(
  tx: Tx,
  kind: OperationKind,
  transferId: string | null | undefined,
  siteId: string,
  actorUserId: string | null,
  source: 'tablet' | 'portal',
): Promise<CreateLink | null> {
  if (!transferId) return null;
  const t = await lockTransferRow(tx, transferId);
  if (!t) return null;
  if ((kind === 'delivery' ? t.toSiteId : t.fromSiteId) !== siteId) return null;
  // Переход на одном объекте рейсом не оформляют. Планшету такие заявки не приходят, но
  // его факт не отклоняется никогда — операция сохраняется обычной, без связи.
  if (isSameSite(t)) {
    if (source === 'portal') assertTrip(t);
    return null;
  }
  const facts = await loadFacts(tx, transferId);
  const primary = kind === 'delivery' ? facts.delivery : facts.shipment;
  let duplicate = !!primary;
  if (kind === 'shipment' && facts.shipment?.auto && actorUserId) {
    await markShipmentPendingBySystem(
      tx,
      transferId,
      facts.shipment.id,
      new Date(),
      actorUserId,
      'Заменена фактической отгрузкой с планшета',
      { auto: true, cause: 'replaced_by_tablet' },
    );
    duplicate = false;
  }
  const items = await ensureAssets(tx, await loadItems(tx, transferId));
  return { transferId, duplicate, items, transfer: t };
}

type IncomingItem = {
  clientId?: string | null;
  transferItemId?: string | null;
  nameRaw: string;
  unit: string;
  lineNo: number;
  itemKind: 'material' | 'asset';
  materialId?: string | null;
  qtyPlanned?: string | null;
};

/** Поля строки, которыми владеет строка заявки. */
export type ItemOverride = {
  transferItemId: string;
  itemKind: 'material' | 'asset';
  materialId: string | null;
  assetId: string | null;
  inventoryNumber: string | null;
  serialNumber: string | null;
  qtyPlanned: string | null;
};

function override(t: ItemRow, incoming: IncomingItem, fallback: { qtyPlanned: string | null; materialId: string | null } | null): ItemOverride {
  const asset = t.itemKind === 'asset';
  return {
    transferItemId: t.id,
    itemKind: t.itemKind,
    materialId: asset ? null : (incoming.materialId ?? fallback?.materialId ?? t.materialId),
    assetId: asset ? t.assetId : null,
    inventoryNumber: t.inventoryNumber,
    serialNumber: t.serialNumber,
    // Планшет 1.0.42 плана не присылает — берём из прежней строки, иначе заявленное.
    qtyPlanned: incoming.qtyPlanned ?? fallback?.qtyPlanned ?? canonQty(t.qty),
  };
}

/** Создание: строки, которые клиент явно связал со строками заявки (каждая — один раз). */
export function overridesForCreate(link: CreateLink, incoming: IncomingItem[]): (ItemOverride | null)[] {
  const byId = new Map(link.items.map((i) => [i.id, i]));
  const used = new Set<string>();
  return incoming.map((i) => {
    const tid = i.transferItemId;
    if (!tid || used.has(tid)) return null;
    const t = byId.get(tid);
    if (!t) return null;
    used.add(tid);
    return override(t, i, null);
  });
}

const nameKey = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');

/**
 * Перезапись строк (DELETE + INSERT): связь со строкой заявки берётся из БД, а не
 * из запроса — тем же порядком, что происхождение (domain/operations/item-origin.ts):
 * id прежней строки → присланная ссылка на строку этой заявки → название, единица и
 * номер строки (только однозначно). Каждая строка заявки — не более одной строке.
 */
export async function overridesForUpdate(
  tx: Tx,
  kind: OperationKind,
  operationId: string,
  transferId: string,
  incoming: IncomingItem[],
): Promise<(ItemOverride | null)[]> {
  const prev =
    kind === 'delivery'
      ? await tx
          .select({
            id: deliveryItems.id,
            transferItemId: deliveryItems.transferItemId,
            nameRaw: deliveryItems.nameRaw,
            unit: deliveryItems.unit,
            lineNo: deliveryItems.lineNo,
            qtyPlanned: deliveryItems.qtyPlanned,
            materialId: deliveryItems.materialId,
          })
          .from(deliveryItems)
          .where(eq(deliveryItems.deliveryId, operationId))
      : await tx
          .select({
            id: shipmentItems.id,
            transferItemId: shipmentItems.transferItemId,
            nameRaw: shipmentItems.nameRaw,
            unit: shipmentItems.unit,
            lineNo: shipmentItems.lineNo,
            qtyPlanned: shipmentItems.qtyPlanned,
            materialId: shipmentItems.materialId,
          })
          .from(shipmentItems)
          .where(eq(shipmentItems.shipmentId, operationId));
  const items = await ensureAssets(tx, await loadItems(tx, transferId));
  const byId = new Map(items.map((i) => [i.id, i]));
  const used = new Set<string>();
  const prevLinked = prev.filter((p) => p.transferItemId !== null);
  return incoming.map((i) => {
    let row = i.clientId ? prevLinked.find((p) => p.id === i.clientId) : undefined;
    let tid = row?.transferItemId ?? null;
    if (!tid && i.transferItemId && byId.has(i.transferItemId)) tid = i.transferItemId;
    if (!tid) {
      const key = `${nameKey(i.nameRaw)}|${i.unit}|${i.lineNo}`;
      const hits = prevLinked.filter((p) => `${nameKey(p.nameRaw)}|${p.unit}|${p.lineNo}` === key);
      if (hits.length === 1) {
        row = hits[0];
        tid = row!.transferItemId;
      }
    }
    if (!tid || used.has(tid)) return null;
    const t = byId.get(tid);
    if (!t) return null;
    used.add(tid);
    row ??= prev.find((p) => p.transferItemId === tid);
    return override(t, i, row ? { qtyPlanned: row.qtyPlanned, materialId: row.materialId } : null);
  });
}

/** Поля отгрузки, которыми владеет заявка (старый планшет шлёт kind='contractor'). */
export async function shipmentForcedFields(tx: Tx, t: TransferRow) {
  const recipient = await recipientOf(tx, t);
  return {
    kind: 'transfer' as const,
    destSiteId: t.toSiteId,
    purpose: PURPOSE_TRANSFER,
    receiverMolId: recipient.molId,
    receiverCounterpartyId: recipient.counterpartyId,
  };
}

/**
 * Получатель приёмки по заявке — из заявки: планшет шлёт того, кто в УПД, или никого.
 * Не определён (подрядчика нет среди операционных контрагентов) — остаётся присланный.
 */
export async function deliveryForcedRecipient(
  tx: Tx,
  t: TransferRow,
): Promise<{ contractorId: string | null; recipientMolId: string | null } | null> {
  const r = await recipientOf(tx, t);
  if (!r.molId && !r.counterpartyId) return null;
  return { contractorId: r.counterpartyId, recipientMolId: r.molId };
}

async function statusCodeOf(tx: Tx, kind: OperationKind, id: string) {
  if (kind === 'delivery') {
    const [r] = await tx
      .select({
        code: statuses.code,
        duplicate: deliveries.transferDuplicate,
        arrivedAt: deliveries.arrivedAt,
        plate: deliveries.vehiclePlate,
        confirmedAt: deliveries.confirmedByMolAt,
      })
      .from(deliveries)
      .innerJoin(statuses, eq(statuses.id, deliveries.statusId))
      .where(eq(deliveries.id, id));
    return r ? { ...r, at: r.confirmedAt ?? r.arrivedAt } : null;
  }
  const [r] = await tx
    .select({
      code: statuses.code,
      duplicate: shipments.transferDuplicate,
      at: shipments.shippedAt,
      plate: shipments.vehiclePlate,
    })
    .from(shipments)
    .innerJoin(statuses, eq(statuses.id, shipments.statusId))
    .where(eq(shipments.id, id));
  return r ?? null;
}

function linesOf(items: ItemRow[], qty: Map<string, string | null>) {
  return items.map((i) => ({
    transferItemId: i.id,
    requested: canonQty(i.qty),
    qty: qty.get(i.id) ?? null,
  }));
}

/**
 * После записи операции по заявке: события по фактам, «без предварительного
 * согласования», автоотгрузка при подтверждённой приёмке (и следование её строк за
 * принятым количеством, пока отправитель не уточнил), пересчёт состояния. Всё — в
 * транзакции операции.
 */
export async function afterOperationWrite(
  tx: Tx,
  transferId: string,
  op: { kind: OperationKind; id: string },
  ctx: { actorUserId: string | null; source: 'tablet' | 'portal' },
): Promise<void> {
  const [t] = await tx.select().from(transfers).where(eq(transfers.id, transferId));
  if (!t) return;
  const row = await statusCodeOf(tx, op.kind, op.id);
  if (!row) return;
  const items = await loadItems(tx, transferId);
  const qty = await operationQty(tx, op.kind, op.id);
  const base = {
    transferId,
    source: ctx.source,
    actorUserId: ctx.actorUserId,
    ...(op.kind === 'delivery' ? { deliveryId: op.id } : { shipmentId: op.id }),
    occurredAt: row.at ?? null,
  } as const;

  if (row.duplicate) {
    await appendTransferEvent(tx, {
      ...base,
      eventKey: `duplicate:${op.kind}:${op.id}:${row.code}`,
      event: 'duplicate',
      molId: op.kind === 'delivery' ? t.toMolId : t.fromMolId,
      details: { side: op.kind, statusCode: row.code, lines: linesOf(items, qty) },
    });
    return;
  }

  if (op.kind === 'shipment') {
    if (row.code === 'shipped' || row.code === 'confirmed_mol') {
      await appendTransferEvent(tx, {
        ...base,
        eventKey: `shipped:${op.id}`,
        event: 'shipped',
        molId: t.fromMolId,
        details: { lines: linesOf(items, qty) },
      });
    }
  } else if (row.code === 'filled') {
    await appendTransferEvent(tx, {
      ...base,
      eventKey: `arrived:${op.id}`,
      event: 'arrived',
      molId: t.toMolId,
      details: { vehiclePlate: row.plate },
    });
  } else if (row.code === 'confirmed_mol') {
    const lines = linesOf(items, qty);
    const first = await appendTransferEvent(tx, {
      ...base,
      eventKey: `received:${op.id}`,
      event: 'received',
      molId: t.toMolId,
      details: { lines, discrepancy: lines.some((l) => Number(l.qty ?? 0) !== Number(l.requested)) },
    });
    if (!first) {
      // Уже принята: событие — только если принятое изменилось с прошлой записи.
      const [last] = await tx
        .select({ details: transferEvents.details })
        .from(transferEvents)
        .where(
          and(
            eq(transferEvents.transferId, transferId),
            eq(transferEvents.deliveryId, op.id),
            inArray(transferEvents.event, ['received', 'receipt_updated']),
          ),
        )
        .orderBy(desc(transferEvents.id))
        .limit(1);
      // Сравнение в каноническом виде: jsonb хранит ключи объекта в своём порядке.
      const canon = (ls: { transferItemId: string; qty: string | null }[] | undefined) =>
        JSON.stringify((ls ?? []).map((l) => [l.transferItemId, l.qty]));
      const prevLines = canon(
        (last?.details as { lines?: { transferItemId: string; qty: string | null }[] })?.lines,
      );
      if (prevLines !== canon(lines)) {
        const counted = await tx.execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM transfer_events
              WHERE transfer_id = ${transferId} AND delivery_id = ${op.id}
                AND event = 'receipt_updated'`,
        );
        const n = [...counted][0]?.n ?? 0;
        await appendTransferEvent(tx, {
          ...base,
          eventKey: `receipt_updated:${op.id}:${n + 1}`,
          event: 'receipt_updated',
          molId: t.toMolId,
          details: { lines },
        });
      }
    }
    const facts = await loadFacts(tx, transferId);
    if (!facts.shipment) {
      await createAutoShipment(tx, t, items, op.id, qty, row.at ?? new Date(), row.plate);
    } else if (facts.shipment.auto) {
      await followAutoShipment(tx, facts.shipment.id, op.id, qty);
    }
  }

  const facts = await loadFacts(tx, transferId);
  const present =
    facts.shipment !== null &&
    (facts.shipment.statusCode === 'shipped' || facts.shipment.statusCode === 'confirmed_mol');
  const arrived =
    facts.delivery !== null &&
    (facts.delivery.statusCode === 'filled' || facts.delivery.statusCode === 'confirmed_mol');
  if ((present || arrived) && !t.approvedAt && !t.withoutPriorApproval) {
    await tx
      .update(transfers)
      .set({ withoutPriorApproval: true, updatedAt: new Date() })
      .where(eq(transfers.id, transferId));
  }
  await storeState(tx, t, stateOf(t, facts));
}

/** Строки автоотгрузки следуют за принятым количеством этой приёмки. */
export async function followAutoShipment(
  tx: Tx,
  shipmentId: string,
  deliveryId: string,
  received: Map<string, string | null>,
): Promise<void> {
  const [sh] = await tx
    .select({ autoFrom: shipments.autoFromDeliveryId, version: shipments.version })
    .from(shipments)
    .where(eq(shipments.id, shipmentId))
    .for('update');
  if (!sh || sh.autoFrom !== deliveryId) return;
  const lines = await tx
    .select({ id: shipmentItems.id, itemId: shipmentItems.transferItemId, qty: shipmentItems.qtyActual })
    .from(shipmentItems)
    .where(eq(shipmentItems.shipmentId, shipmentId));
  let changed = false;
  for (const l of lines) {
    if (!l.itemId || !received.has(l.itemId)) continue;
    const next = received.get(l.itemId) ?? null;
    if ((l.qty === null ? null : canonQty(l.qty)) !== next) {
      await tx.update(shipmentItems).set({ qtyActual: next }).where(eq(shipmentItems.id, l.id));
      changed = true;
    }
  }
  if (changed) {
    await tx
      .update(shipments)
      .set({ version: sh.version + 1, updatedAt: new Date() })
      .where(eq(shipments.id, shipmentId));
  }
}

/**
 * Устаревшая версия с планшета у операции по заявке. Подтверждённая операция —
 * первое подтверждение побеждает, количества планшета записываются событием сверки
 * (по строкам заявки) и операция не меняется. Неподтверждённая — сохранение
 * применяется: сервер её поля по заявке защищает сам. Не по заявке — null
 * (обычный 409).
 */
export async function staleUpsertDecision(
  tx: Tx,
  kind: OperationKind,
  existing: { id: string; transferId: string | null; statusId: string },
  incoming: IncomingItem[],
  qtyActualOf: (i: number) => string | null | undefined,
  actorUserId: string | null,
): Promise<'reconciled' | 'apply' | null> {
  if (!existing.transferId) return null;
  const [st] = await tx
    .select({ code: statuses.code })
    .from(statuses)
    .where(eq(statuses.id, existing.statusId));
  if (st?.code !== 'confirmed_mol') return 'apply';
  const overrides = await overridesForUpdate(tx, kind, existing.id, existing.transferId, incoming);
  const lines = overrides
    .map((o, idx) => (o ? { transferItemId: o.transferItemId, qty: qtyActualOf(idx) ?? null } : null))
    .filter((l): l is { transferItemId: string; qty: string | null } => l !== null)
    .map((l) => ({ ...l, qty: l.qty === null ? null : canonQty(l.qty) }));
  // Планшет повторяет то же, что уже сохранено (например, своё же подтверждение
  // после повышения версии), — сверять нечего, событие не пишется.
  const current = await operationQty(tx, kind, existing.id);
  if (lines.every((l) => (current.get(l.transferItemId) ?? null) === l.qty)) return 'reconciled';
  const key = JSON.stringify(lines);
  await appendTransferEvent(tx, {
    transferId: existing.transferId,
    eventKey: `reconcile:${kind}:${existing.id}:${createHash('sha256').update(key).digest('hex').slice(0, 32)}`,
    event: 'receipt_updated',
    source: 'tablet',
    actorUserId,
    ...(kind === 'delivery' ? { deliveryId: existing.id } : { shipmentId: existing.id }),
    details: { reconciliation: true, side: kind, lines },
  });
  return 'reconciled';
}
