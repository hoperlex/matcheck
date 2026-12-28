// Факты перемещения с портала (этап 1a-II): «Отметить отгрузку», «Отметить
// прибытие», «Подтвердить приёмку», привязка уже оформленной на планшете операции.
//
// Как и решения по заявке, каждая команда — одна транзакция под блокировкой заявки:
// запись факта, связь с заявкой, событие истории и пересчёт состояния. Повтор того
// же запроса (тот же id операции, то же содержимое) возвращает сохранённое без
// нового события.
//
// Отгрузка и приёмка — обычные операции (shipments/deliveries) со ссылкой на заявку
// и на строки заявки (transfer_item_id). Портал оформляет отгрузку сразу
// «Подтверждено МОЛ», а приёмку — «Оформлена» (прибытие) или «Подтверждено МОЛ»:
// так старые планшеты не увидят их в рабочих списках (только в архиве).

import { randomUUID } from 'node:crypto';
import { and, asc, eq, sql } from 'drizzle-orm';
import type {
  TransferArrive,
  TransferConfirm,
  TransferFactLine,
  TransferLink,
  TransferLinkCandidate,
  TransferLinkSide,
  TransferReceive,
  TransferShip,
} from '@matcheck/contracts';
import {
  deliveries,
  deliveryItems,
  shipmentItems,
  shipments,
  statuses,
  transferEvents,
  transferItems,
  transfers,
} from '../../db/schema.js';
import type { Db } from '../../db/client.js';
import { purposeOnInsert } from '../operations/delivery-purpose.js';
import { appendTransferEvent } from './events.js';
import { loadMovements } from './movements.js';
import { markShipmentPendingBySystem } from './pending.js';
import { assertTrip, isSameSite, sidesOf } from './sides.js';
import { parseHolder } from '../warehouse/key.js';
import {
  TransferError,
  approveLocked,
  assertFreshVersion,
  assertMayDecide,
  canonQty,
  checkStockAtReceipt,
  factsPresent,
  loadFacts,
  lockTransfer,
  stateOf,
  storeState,
  transferSiteScope,
  type CommandResult,
  type DbOrTx,
  type Facts,
  type TouchedOperation,
  type TransferActor,
  type TransferRow,
  type Tx,
} from './service.js';

type ItemRow = typeof transferItems.$inferSelect;

/** Тот же «Тип отгрузки», что выбирают на планшете, — старые экраны его знают. */
export const PURPOSE_TRANSFER = 'Перемещение на объект';

// ─── Общие помощники ────────────────────────────────────────────────────────

function assertSiteActor(actor: TransferActor, siteId: string, what: string): void {
  if (actor.role === 'inspector_kpp' && actor.siteId !== siteId) {
    throw new TransferError(403, 'foreign_site', `${what} отмечают на своём объекте`);
  }
}

function assertOpen(t: TransferRow): void {
  if (t.rejectedAt || t.cancelledAt) {
    throw new TransferError(409, 'transfer_closed', 'Заявка отклонена или отменена');
  }
}

async function statusIdOf(
  tx: DbOrTx,
  entity: 'delivery' | 'shipment',
  code: string,
): Promise<string> {
  const [s] = await tx
    .select({ id: statuses.id })
    .from(statuses)
    .where(and(eq(statuses.entityType, entity), eq(statuses.code, code)))
    .limit(1);
  if (!s) throw new Error(`status ${entity}/${code} is missing`);
  return s.id;
}

/** Примечание в формате, который разбирают планшет и портал (compat №1). */
export function noteComment(text: string | null | undefined): string | null {
  return text ? `Примечание: ${text.replace(/\s*\n\s*/g, ' ')}` : null;
}

const timeOf = (iso: string | null | undefined): Date => (iso ? new Date(iso) : new Date());

const qtyKey = (q: string | null | undefined): string | null => (q == null ? null : canonQty(q));

export async function loadItems(tx: DbOrTx, transferId: string): Promise<ItemRow[]> {
  return tx
    .select()
    .from(transferItems)
    .where(eq(transferItems.transferId, transferId))
    .orderBy(asc(transferItems.lineNo));
}

/**
 * Строки ОС без записи справочника: CHECK строк операций требует asset_id, а
 * справочник ОС может быть пуст. Заводим запись (код — инвентарный номер, если он
 * есть) и запоминаем её в строке заявки, чтобы вторая сторона взяла ту же.
 */
export async function ensureAssets(tx: Tx, items: ItemRow[]): Promise<ItemRow[]> {
  const out: ItemRow[] = [];
  for (const i of items) {
    if (i.itemKind !== 'asset' || i.assetId) {
      out.push(i);
      continue;
    }
    const code = i.inventoryNumber?.trim() || null;
    let assetId: string | undefined;
    if (code) {
      await tx.execute(sql`
        INSERT INTO assets (name, code, unit) VALUES (${i.nameRaw}, ${code}, ${i.unit})
        ON CONFLICT (code) WHERE code IS NOT NULL DO NOTHING`);
      const rows = await tx.execute<{ id: string }>(
        sql`SELECT id FROM assets WHERE code = ${code} LIMIT 1`,
      );
      assetId = [...rows][0]?.id;
    } else {
      const rows = await tx.execute<{ id: string }>(
        sql`INSERT INTO assets (name, unit) VALUES (${i.nameRaw}, ${i.unit}) RETURNING id`,
      );
      assetId = [...rows][0]?.id;
    }
    if (!assetId) throw new Error('asset find-or-create failed');
    await tx.update(transferItems).set({ assetId }).where(eq(transferItems.id, i.id));
    out.push({ ...i, assetId });
  }
  return out;
}

/**
 * Получатель в операциях — держатель, у которого груз окажется в конце (movements.ts; он
 * у всех строк один): МОЛ или операционный контрагент подрядчика по ИНН. У сданного на
 * хранение — подрядчик-владелец.
 */
export async function recipientOf(
  tx: DbOrTx,
  t: TransferRow,
): Promise<{ molId: string | null; counterpartyId: string | null }> {
  const last = (await loadMovements(tx, t.id)).at(-1)?.to.holder ?? null;
  const s = sidesOf(t);
  const h = last ? parseHolder(last) : null;
  // Строк нет (рейс с планшета до разбора состава) — по стороне-получателю.
  const molId = h ? (h.kind === 'mol' ? h.id : null) : s.toKind === 'contractor' ? null : s.toMolId;
  if (molId) return { molId, counterpartyId: null };
  const contractorId = h?.kind === 'contractor' ? h.id : s.toContractorId;
  if (!contractorId) return { molId: null, counterpartyId: null };
  const rows = await tx.execute<{ id: string }>(sql`
    SELECT c.id FROM counterparties c
    JOIN customer_counterparties cc
      ON regexp_replace(coalesce(c.inn, ''), '[^0-9]', '', 'g')
       = regexp_replace(coalesce(cc.inn, ''), '[^0-9]', '', 'g')
    WHERE cc.id = ${contractorId}
      AND regexp_replace(coalesce(c.inn, ''), '[^0-9]', '', 'g') !~ '^0*$'
    ORDER BY c.id LIMIT 1`);
  return { molId: null, counterpartyId: [...rows][0]?.id ?? null };
}

/** Количество по строкам заявки из запроса; null — «не сверено». */
export function factQty(items: ItemRow[], lines: TransferFactLine[]): Map<string, string | null> {
  const byId = new Map(items.map((i) => [i.id, i]));
  const out = new Map<string, string | null>();
  for (const l of lines) {
    const item = byId.get(l.transferItemId);
    if (!item) {
      throw new TransferError(400, 'unknown_transfer_item', 'Строка не из этой заявки');
    }
    if (out.has(l.transferItemId)) {
      throw new TransferError(400, 'duplicate_line', 'Строка заявки указана дважды');
    }
    const q = qtyKey(l.qty);
    if (q !== null && Number(q) < 0) {
      throw new TransferError(400, 'negative_qty', 'Количество не может быть отрицательным');
    }
    if (item.itemKind === 'asset' && q !== null && q !== '0' && q !== '1') {
      throw new TransferError(
        400,
        'asset_qty',
        `${item.nameRaw}: для ОС — 1 (есть) или 0 (отсутствует)`,
      );
    }
    out.set(l.transferItemId, q);
  }
  return out;
}

type LineQty = { qtyPlanned: string | null; qtyActual: string | null };

function lineFromItem(i: ItemRow, lineNo: number, q: LineQty) {
  return {
    itemKind: i.itemKind,
    materialId: i.itemKind === 'material' ? i.materialId : null,
    assetId: i.itemKind === 'asset' ? i.assetId : null,
    inventoryNumber: i.inventoryNumber,
    serialNumber: i.serialNumber,
    nameRaw: i.nameRaw,
    unit: i.unit,
    qtyPlanned: q.qtyPlanned,
    qtyActual: q.qtyActual,
    comment: i.comment,
    lineNo,
    transferItemId: i.id,
  };
}

/** Первый факт без согласования — признак, который поздним согласованием не снимается. */
function firstFactPatch(t: TransferRow, facts: Facts): { withoutPriorApproval?: true } {
  return !factsPresent(facts) && !t.approvedAt && !t.withoutPriorApproval
    ? { withoutPriorApproval: true }
    : {};
}

async function finish(tx: Tx, t: TransferRow, patch: { withoutPriorApproval?: true }): Promise<void> {
  if (patch.withoutPriorApproval) {
    await tx
      .update(transfers)
      .set({ withoutPriorApproval: true, updatedAt: new Date() })
      .where(eq(transfers.id, t.id));
  }
  await storeState(tx, t, stateOf(t, await loadFacts(tx, t.id)));
}

async function assertFreeId(tx: Tx, table: 'shipment' | 'delivery', id: string): Promise<void> {
  const rows =
    table === 'shipment'
      ? await tx.select({ id: shipments.id }).from(shipments).where(eq(shipments.id, id)).limit(1)
      : await tx.select({ id: deliveries.id }).from(deliveries).where(eq(deliveries.id, id)).limit(1);
  if (rows.length) {
    throw new TransferError(409, 'operation_id_conflict', 'Операция с этим id уже есть');
  }
}

/** Количество по строкам заявки в операции (сумма факта; null — нигде не сверено). */
export async function operationQty(
  tx: DbOrTx,
  table: 'shipment' | 'delivery',
  operationId: string,
): Promise<Map<string, string | null>> {
  const rows =
    table === 'shipment'
      ? await tx
          .select({ itemId: shipmentItems.transferItemId, qty: shipmentItems.qtyActual })
          .from(shipmentItems)
          .where(eq(shipmentItems.shipmentId, operationId))
      : await tx
          .select({ itemId: deliveryItems.transferItemId, qty: deliveryItems.qtyActual })
          .from(deliveryItems)
          .where(eq(deliveryItems.deliveryId, operationId));
  const out = new Map<string, string | null>();
  for (const r of rows) {
    if (!r.itemId) continue;
    const prev = out.get(r.itemId) ?? null;
    if (r.qty === null) {
      if (!out.has(r.itemId)) out.set(r.itemId, null);
      continue;
    }
    out.set(r.itemId, canonQty(String(Number(prev ?? '0') + Number(r.qty))));
  }
  return out;
}

// ─── Автоотгрузка ───────────────────────────────────────────────────────────

/**
 * Приёмку подтвердили, а действующей отгрузки нет: отгрузку оформляет система по
 * факту приёмки — с принятым количеством. Пока отправитель её не уточнит, она
 * помечена auto_from_delivery_id.
 */
export async function createAutoShipment(
  tx: Tx,
  t: TransferRow,
  items: ItemRow[],
  deliveryId: string,
  received: Map<string, string | null>,
  at: Date,
  vehiclePlate: string | null,
): Promise<TouchedOperation> {
  const id = randomUUID();
  const recipient = await recipientOf(tx, t);
  const now = new Date();
  await tx.insert(shipments).values({
    id,
    displayId: sql`nextval('shipments_display_id_seq')`,
    statusId: await statusIdOf(tx, 'shipment', 'confirmed_mol'),
    kind: 'transfer',
    purpose: PURPOSE_TRANSFER,
    siteId: t.fromSiteId,
    destSiteId: t.toSiteId,
    receiverMolId: recipient.molId,
    receiverCounterpartyId: recipient.counterpartyId,
    vehiclePlate,
    shippedAt: at,
    inspectorId: null,
    comment: noteComment(`Оформлено автоматически по приёмке перемещения № ${t.displayId}`),
    confirmedByMolAt: now,
    isAssets: items.some((i) => i.itemKind === 'asset'),
    transferId: t.id,
    autoFromDeliveryId: deliveryId,
    version: 1,
  });
  await tx.insert(shipmentItems).values(
    items.map((i, idx) => ({
      ...lineFromItem(i, idx + 1, {
        qtyPlanned: canonQty(i.qty),
        qtyActual: received.get(i.id) ?? null,
      }),
      shipmentId: id,
    })),
  );
  await appendTransferEvent(tx, {
    transferId: t.id,
    eventKey: `shipped:${id}`,
    event: 'shipped',
    source: 'system',
    actorUserId: null,
    molId: t.fromMolId,
    shipmentId: id,
    deliveryId,
    occurredAt: at,
    details: { auto: true },
  });
  return { kind: 'shipment', id, siteId: t.fromSiteId };
}

// ─── Отгрузка ───────────────────────────────────────────────────────────────

export async function shipTransfer(
  db: Db,
  id: string,
  input: TransferShip,
  actor: TransferActor,
): Promise<CommandResult> {
  return db.transaction(async (tx) => {
    const t = await lockTransfer(tx, id, actor);
    assertTrip(t);
    assertSiteActor(actor, t.fromSiteId, 'Отгрузку');
    const facts = await loadFacts(tx, id);
    let items = await loadItems(tx, id);
    const qty = factQty(items, input.items);
    const primary = facts.shipment;

    if (primary) {
      const sameRequest =
        primary.id === input.shipmentId ||
        (await refinedBy(tx, id, primary.id, input.shipmentId));
      if (!primary.auto && !sameRequest) {
        throw new TransferError(409, 'already_shipped', 'Отгрузка по заявке уже оформлена', {
          shipmentId: primary.id,
        });
      }
      return refineShipment(tx, t, items, primary, input, qty, actor);
    }

    assertOpen(t);
    await assertFreeId(tx, 'shipment', input.shipmentId);
    items = await ensureAssets(tx, items);
    const recipient = await recipientOf(tx, t);
    const shippedAt = timeOf(input.shippedAt);
    const now = new Date();
    await tx.insert(shipments).values({
      id: input.shipmentId,
      displayId: sql`nextval('shipments_display_id_seq')`,
      statusId: await statusIdOf(tx, 'shipment', 'confirmed_mol'),
      kind: 'transfer',
      purpose: PURPOSE_TRANSFER,
      siteId: t.fromSiteId,
      destSiteId: t.toSiteId,
      receiverMolId: recipient.molId,
      receiverCounterpartyId: recipient.counterpartyId,
      vehiclePlate: input.vehiclePlate ?? null,
      driverName: input.driverName ?? null,
      shippedAt,
      inspectorId: actor.id,
      comment: noteComment(input.comment),
      confirmedByMolUserId: actor.id,
      confirmedByMolAt: now,
      isAssets: items.some((i) => i.itemKind === 'asset'),
      transferId: id,
      version: 1,
    });
    await tx.insert(shipmentItems).values(
      items.map((i, idx) => ({
        ...lineFromItem(i, idx + 1, {
          qtyPlanned: canonQty(i.qty),
          qtyActual: qty.get(i.id) ?? null,
        }),
        shipmentId: input.shipmentId,
      })),
    );
    await appendTransferEvent(tx, {
      transferId: id,
      eventKey: `shipped:${input.shipmentId}`,
      event: 'shipped',
      source: 'portal',
      actorUserId: actor.id,
      molId: t.fromMolId,
      shipmentId: input.shipmentId,
      occurredAt: shippedAt,
      details: {
        lines: items.length,
        checked: [...qty.values()].filter((v) => v !== null).length,
      },
    });
    await finish(tx, t, firstFactPatch(t, facts));
    return {
      id,
      changed: true,
      touched: [{ kind: 'shipment', id: input.shipmentId, siteId: t.fromSiteId }],
    };
  });
}

/** Этот запрос уже уточнял автоотгрузку (повтор после обрыва связи). */
async function refinedBy(
  tx: Tx,
  transferId: string,
  shipmentId: string,
  requestId: string,
): Promise<boolean> {
  const rows = await tx
    .select({ id: transferEvents.id })
    .from(transferEvents)
    .where(
      and(
        eq(transferEvents.transferId, transferId),
        eq(transferEvents.shipmentId, shipmentId),
        eq(transferEvents.event, 'shipment_updated'),
        sql`${transferEvents.details}->>'requestId' = ${requestId}`,
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/**
 * Уточнить действующую отгрузку: ту же (повтор/правка того же окна) или созданную
 * системой по приёмке — тогда она становится отгрузкой отправителя.
 */
async function refineShipment(
  tx: Tx,
  t: TransferRow,
  items: ItemRow[],
  primary: NonNullable<Facts['shipment']>,
  input: TransferShip,
  qty: Map<string, string | null>,
  actor: TransferActor,
): Promise<CommandResult> {
  const [sh] = await tx.select().from(shipments).where(eq(shipments.id, primary.id)).for('update');
  if (!sh) throw new Error('primary shipment vanished');
  const lines = await tx
    .select({
      id: shipmentItems.id,
      itemId: shipmentItems.transferItemId,
      qty: shipmentItems.qtyActual,
      lineNo: shipmentItems.lineNo,
    })
    .from(shipmentItems)
    .where(eq(shipmentItems.shipmentId, primary.id));

  const header: Record<string, unknown> = {};
  if (input.vehiclePlate !== undefined && input.vehiclePlate !== sh.vehiclePlate) {
    header.vehiclePlate = input.vehiclePlate;
  }
  if (input.driverName !== undefined && input.driverName !== sh.driverName) {
    header.driverName = input.driverName;
  }
  if (input.shippedAt) {
    const at = new Date(input.shippedAt);
    if (sh.shippedAt?.getTime() !== at.getTime()) header.shippedAt = at;
  }
  if (input.comment !== undefined && noteComment(input.comment) !== sh.comment) {
    header.comment = noteComment(input.comment);
  }

  const changedLines: { transferItemId: string; from: string | null; to: string | null }[] = [];
  let nextLineNo = Math.max(0, ...lines.map((l) => l.lineNo)) + 1;
  const needAssets = items.some((i) => qty.has(i.id) && i.itemKind === 'asset' && !i.assetId);
  const resolved = needAssets ? await ensureAssets(tx, items) : items;
  for (const [itemId, q] of qty) {
    const line = lines.find((l) => l.itemId === itemId);
    if (line) {
      if (qtyKey(line.qty) !== q) {
        await tx.update(shipmentItems).set({ qtyActual: q }).where(eq(shipmentItems.id, line.id));
        changedLines.push({ transferItemId: itemId, from: qtyKey(line.qty), to: q });
      }
      continue;
    }
    const item = resolved.find((i) => i.id === itemId)!;
    await tx.insert(shipmentItems).values({
      ...lineFromItem(item, nextLineNo++, { qtyPlanned: canonQty(item.qty), qtyActual: q }),
      shipmentId: primary.id,
    });
    changedLines.push({ transferItemId: itemId, from: null, to: q });
  }

  const wasAuto = sh.autoFromDeliveryId !== null;
  if (!wasAuto && !changedLines.length && !Object.keys(header).length) {
    return { id: t.id, changed: false };
  }
  const version = sh.version + 1;
  await tx
    .update(shipments)
    .set({
      ...header,
      ...(wasAuto && { autoFromDeliveryId: null, inspectorId: actor.id, confirmedByMolUserId: actor.id }),
      version,
      updatedAt: new Date(),
    })
    .where(eq(shipments.id, primary.id));
  await appendTransferEvent(tx, {
    transferId: t.id,
    eventKey: `shipment_updated:${primary.id}:v${version}`,
    event: 'shipment_updated',
    source: 'portal',
    actorUserId: actor.id,
    molId: t.fromMolId,
    shipmentId: primary.id,
    details: {
      requestId: input.shipmentId,
      refinedAuto: wasAuto,
      header: Object.keys(header),
      lines: changedLines,
    },
  });
  await finish(tx, t, {});
  return {
    id: t.id,
    changed: true,
    touched: [{ kind: 'shipment', id: primary.id, siteId: t.fromSiteId }],
  };
}

// ─── Прибытие и приёмка ─────────────────────────────────────────────────────

async function insertDelivery(
  tx: Tx,
  t: TransferRow,
  items: ItemRow[],
  input: TransferArrive,
  actor: TransferActor,
  mode: { statusCode: 'filled' | 'confirmed_mol'; received: Map<string, string | null> | null },
  planned: Map<string, string | null>,
): Promise<void> {
  const recipient = await recipientOf(tx, t);
  const purpose = await purposeOnInsert(
    tx,
    { contractorId: recipient.counterpartyId, recipientMolId: recipient.molId },
    t.toSiteId,
  );
  const now = new Date();
  const confirmed = mode.statusCode === 'confirmed_mol';
  await tx.insert(deliveries).values({
    id: input.deliveryId,
    displayId: sql`nextval('deliveries_display_id_seq')`,
    statusId: await statusIdOf(tx, 'delivery', mode.statusCode),
    siteId: t.toSiteId,
    contractorId: recipient.counterpartyId,
    recipientMolId: recipient.molId,
    purpose: purpose.purpose,
    purposeFromDirectory: purpose.fromDirectory,
    vehiclePlate: input.vehiclePlate ?? null,
    driverName: input.driverName ?? null,
    arrivedAt: timeOf(input.arrivedAt),
    inspectorId: actor.id,
    comment: noteComment(input.comment),
    isAssets: items.some((i) => i.itemKind === 'asset'),
    transferId: t.id,
    ...(confirmed && { confirmedByMolUserId: actor.id, confirmedByMolAt: now }),
    version: 1,
  });
  await tx.insert(deliveryItems).values(
    items.map((i, idx) => ({
      ...lineFromItem(i, idx + 1, {
        qtyPlanned: planned.get(i.id) ?? canonQty(i.qty),
        qtyActual: mode.received?.get(i.id) ?? null,
      }),
      deliveryId: input.deliveryId,
    })),
  );
}

/** План приёмки — фактически отгруженное, где оно известно, иначе заявленное. */
async function plannedForDelivery(
  tx: Tx,
  facts: Facts,
): Promise<Map<string, string | null>> {
  if (!facts.shipment) return new Map();
  const shipped = await operationQty(tx, 'shipment', facts.shipment.id);
  return new Map([...shipped].filter(([, q]) => q !== null));
}

export async function arriveTransfer(
  db: Db,
  id: string,
  input: TransferArrive,
  actor: TransferActor,
): Promise<CommandResult> {
  return db.transaction(async (tx) => {
    const t = await lockTransfer(tx, id, actor);
    assertTrip(t);
    assertSiteActor(actor, t.toSiteId, 'Прибытие');
    const facts = await loadFacts(tx, id);
    if (facts.delivery) {
      if (facts.delivery.id === input.deliveryId) return { id, changed: false };
      throw new TransferError(409, 'already_arrived', 'Приёмка по заявке уже начата', {
        deliveryId: facts.delivery.id,
      });
    }
    assertOpen(t);
    await assertFreeId(tx, 'delivery', input.deliveryId);
    const items = await ensureAssets(tx, await loadItems(tx, id));
    const at = timeOf(input.arrivedAt);
    await insertDelivery(
      tx,
      t,
      items,
      { ...input, arrivedAt: at.toISOString() },
      actor,
      { statusCode: 'filled', received: null },
      await plannedForDelivery(tx, facts),
    );
    await appendTransferEvent(tx, {
      transferId: id,
      eventKey: `arrived:${input.deliveryId}`,
      event: 'arrived',
      source: 'portal',
      actorUserId: actor.id,
      molId: t.toMolId,
      deliveryId: input.deliveryId,
      occurredAt: at,
      details: { vehiclePlate: input.vehiclePlate ?? null },
    });
    await finish(tx, t, firstFactPatch(t, facts));
    return {
      id,
      changed: true,
      touched: [{ kind: 'delivery', id: input.deliveryId, siteId: t.toSiteId }],
    };
  });
}

/** Подтвердить больше заявленного на одном объекте нельзя: согласовали не это. */
export function assertNotOver(items: ItemRow[], received: Map<string, string | null>): void {
  const over = items.filter((i) => Number(received.get(i.id) ?? 0) > Number(i.qty));
  if (!over.length) return;
  throw new TransferError(
    400,
    'over_requested',
    over
      .map((i) => `${i.nameRaw}: в заявке ${canonQty(i.qty)}, указано ${received.get(i.id)}`)
      .join('; '),
    { lines: over.map((i) => i.lineNo) },
  );
}

function assertAllChecked(items: ItemRow[], received: Map<string, string | null>): void {
  const unchecked = items.filter((i) => received.get(i.id) == null);
  if (!unchecked.length) return;
  throw new TransferError(400, 'unchecked_lines', 'Сверьте все строки (0 — позиции нет)', {
    items: unchecked.map((i) => i.nameRaw),
  });
}

/** Передача, в которой не передано ничего, — не передача: у заявки есть отказ и отмена. */
function assertSomeReceived(t: TransferRow, received: Map<string, string | null>): void {
  if ([...received.values()].some((q) => Number(q ?? 0) > 0)) return;
  throw new TransferError(
    400,
    'nothing_received',
    t.approvedAt
      ? 'Чтобы ничего не передавать, отмените заявку'
      : 'Чтобы ничего не принимать, нажмите «Отклонить»',
  );
}

export async function receiveTransfer(
  db: Db,
  id: string,
  input: TransferReceive,
  actor: TransferActor,
): Promise<CommandResult> {
  return db.transaction(async (tx) => receiveLocked(tx, await lockTransfer(tx, id, actor), input, actor));
}

/**
 * «Подтвердить передачу» на одном объекте — одна кнопка того, кто вправе решать: заявка
 * согласуется и сразу передаётся. Всё в одной транзакции под блокировкой заявки, поэтому
 * отказ на любом шаге не оставляет её согласованной наполовину.
 *
 * Остаток проверяется один раз — по подтверждённому количеству: заявлено 100, числится 60,
 * принять 50 можно. Заявку, согласованную со старой вкладки, та же кнопка завершает.
 * Повтор после обрыва связи узнаётся по уже записанной приёмке с теми же количествами —
 * раньше сверки версии, которую первая попытка успела поднять.
 */
export async function confirmTransfer(
  db: Db,
  id: string,
  input: TransferConfirm,
  actor: TransferActor,
): Promise<CommandResult> {
  return db.transaction(async (tx) => {
    const t = await lockTransfer(tx, id, actor);
    if (!isSameSite(t)) {
      throw new TransferError(
        409,
        'not_same_site',
        'Между объектами отгрузку и приёмку отмечает КПП — подтвердите саму заявку',
      );
    }
    assertMayDecide(actor, t);
    const facts = await loadFacts(tx, id);
    const receipt = { deliveryId: input.deliveryId, comment: input.comment, items: input.items };
    if (facts.delivery) return receiveLocked(tx, t, { ...receipt, version: input.version }, actor);

    assertOpen(t);
    assertFreshVersion(t, input.version);
    const items = await loadItems(tx, id);
    const received = factQty(items, input.items);
    assertAllChecked(items, received);
    assertNotOver(items, received);
    assertSomeReceived(t, received);
    const approved = t.approvedAt
      ? t
      : await approveLocked(tx, t, facts, input, actor, { withReceipt: true });
    return receiveLocked(tx, approved, { ...receipt, version: approved.version }, actor);
  });
}

async function receiveLocked(
  tx: Tx,
  t: TransferRow,
  input: Pick<TransferReceive, 'deliveryId' | 'version' | 'items'> & Partial<TransferReceive>,
  actor: TransferActor,
): Promise<CommandResult> {
  const { id } = t;
  assertSiteActor(actor, t.toSiteId, 'Приёмку');
  const facts = await loadFacts(tx, id);
  let items = await loadItems(tx, id);
  const received = factQty(items, input.items);
  assertAllChecked(items, received);
  const now = new Date();
  // На одном объекте приезда нет: момент передачи — подтверждение.
  const sameSite = isSameSite(t);
  const at = sameSite ? now : timeOf(input.arrivedAt);
  const touched: TouchedOperation[] = [];
  let deliveryId: string;
  let started: 'portal' | 'existing';

  if (facts.delivery) {
    deliveryId = facts.delivery.id;
    const [d] = await tx.select().from(deliveries).where(eq(deliveries.id, deliveryId)).for('update');
    if (!d) throw new Error('primary delivery vanished');
    const current = await operationQty(tx, 'delivery', deliveryId);
    if (facts.delivery.statusCode === 'confirmed_mol') {
      const same = items.every((i) => (current.get(i.id) ?? null) === received.get(i.id));
      if (same) return { id, changed: false };
      throw new TransferError(
        409,
        'already_received',
        sameSite
          ? 'Передача уже подтверждена — количество меняет «Исправить количество» в карточке перемещения'
          : 'Приёмка уже подтверждена — количество исправляют в карточке приёмки',
        { deliveryId },
      );
    }
    items = await ensureAssets(tx, items);
    const lines = await tx
      .select({ id: deliveryItems.id, itemId: deliveryItems.transferItemId, lineNo: deliveryItems.lineNo })
      .from(deliveryItems)
      .where(eq(deliveryItems.deliveryId, deliveryId));
    // В приёмке есть строки не из заявки, а части строк заявки нет: досоздать их
    // значило бы посчитать одно и то же дважды (на планшете «Опалубка щитовая», в
    // заявке «Опалубка»). Пусть строки сопоставит человек в карточке приёмки.
    const missing = items.filter((i) => !lines.some((l) => l.itemId === i.id));
    if (missing.length && lines.some((l) => l.itemId === null)) {
      throw new TransferError(
        409,
        'unmatched_lines',
        'В приёмке есть строки не из заявки — сопоставьте их со строками заявки в карточке приёмки',
        { items: missing.map((i) => i.nameRaw) },
      );
    }
    let nextLineNo = Math.max(0, ...lines.map((l) => l.lineNo)) + 1;
    for (const i of items) {
      const q = received.get(i.id) ?? null;
      const own = lines.filter((l) => l.itemId === i.id);
      if (own.length) {
        // Строк одной позиции бывает несколько (планшет разбил) — факт целиком
        // кладём в первую, остальные обнуляем, чтобы сумма была равна введённому.
        await tx.update(deliveryItems).set({ qtyActual: q }).where(eq(deliveryItems.id, own[0]!.id));
        for (const extra of own.slice(1)) {
          await tx.update(deliveryItems).set({ qtyActual: '0' }).where(eq(deliveryItems.id, extra.id));
        }
      } else {
        await tx.insert(deliveryItems).values({
          ...lineFromItem(i, nextLineNo++, { qtyPlanned: canonQty(i.qty), qtyActual: q }),
          deliveryId,
        });
      }
    }
    await tx
      .update(deliveries)
      .set({
        statusId: await statusIdOf(tx, 'delivery', 'confirmed_mol'),
        confirmedByMolUserId: sql`COALESCE(${deliveries.confirmedByMolUserId}, ${actor.id}::uuid)`,
        confirmedByMolAt: sql`COALESCE(${deliveries.confirmedByMolAt}, ${now.toISOString()}::timestamptz)`,
        ...(d.arrivedAt === null && { arrivedAt: at }),
        ...(input.vehiclePlate && !d.vehiclePlate && { vehiclePlate: input.vehiclePlate }),
        ...(input.driverName && !d.driverName && { driverName: input.driverName }),
        version: d.version + 1,
        updatedAt: now,
      })
      .where(eq(deliveries.id, deliveryId));
    started = 'existing';
  } else {
    assertOpen(t);
    if (sameSite) {
      // Между объектами факт с КПП принимается и без согласования; на одном объекте
      // фактом становится само согласованное решение.
      if (!t.approvedAt) {
        throw new TransferError(409, 'not_approved', 'Сначала перемещение нужно согласовать');
      }
      assertFreshVersion(t, input.version);
      assertNotOver(items, received);
      assertSomeReceived(t, received);
      await checkStockAtReceipt(tx, t, items, received, actor);
    } else if (input.version !== undefined) {
      assertFreshVersion(t, input.version);
    }
    deliveryId = input.deliveryId;
    await assertFreeId(tx, 'delivery', deliveryId);
    items = await ensureAssets(tx, items);
    await insertDelivery(
      tx,
      t,
      items,
      {
        deliveryId,
        arrivedAt: at.toISOString(),
        vehiclePlate: input.vehiclePlate ?? null,
        driverName: input.driverName ?? null,
        comment: input.comment ?? null,
      },
      actor,
      { statusCode: 'confirmed_mol', received },
      await plannedForDelivery(tx, facts),
    );
    started = 'portal';
  }
  touched.push({ kind: 'delivery', id: deliveryId, siteId: t.toSiteId });

  const lines = items.map((i) => ({
    transferItemId: i.id,
    requested: canonQty(i.qty),
    received: received.get(i.id) ?? null,
  }));
  await appendTransferEvent(tx, {
    transferId: id,
    eventKey: `received:${deliveryId}`,
    event: 'received',
    source: 'portal',
    actorUserId: actor.id,
    molId: t.toMolId,
    deliveryId,
    occurredAt: now,
    details: {
      started,
      lines,
      discrepancy: lines.some((l) => Number(l.received) !== Number(l.requested)),
    },
  });
  if (!facts.shipment) {
    touched.push(
      await createAutoShipment(tx, t, items, deliveryId, received, at, input.vehiclePlate ?? null),
    );
  }
  await finish(tx, t, firstFactPatch(t, facts));
  return { id, changed: true, touched };
}

// ─── Привязка уже оформленной операции ──────────────────────────────────────

type CandidateRow = {
  id: string;
  display_id: string | number;
  status_code: string;
  at: Date;
  vehicle_plate: string | null;
  purpose: string | null;
  items_count: string | number;
};

/**
 * Какие операции можно привязать: объект совпадает, заявки нет, не помечена, без
 * юридических документов (допустимы только ОС-2 и ТН); приёмка — без ②, не в
 * группе и не передана в 1С. withinDays — окно подсказки; при повторной проверке
 * под блокировкой окно не применяется.
 */
function candidateSql(
  side: TransferLinkSide,
  t: TransferRow,
  opts: { withinDays: number | null; operationId?: string; lock?: boolean },
) {
  const window = (col: string) =>
    opts.withinDays === null
      ? sql``
      : sql`AND coalesce(${sql.raw(col)}) >= now() - make_interval(days => ${opts.withinDays})`;
  const only = (col: string) => (opts.operationId ? sql`AND ${sql.raw(col)} = ${opts.operationId}` : sql``);
  if (side === 'shipment') {
    return sql`
      SELECT s.id, s.display_id, st.code AS status_code, coalesce(s.shipped_at, s.created_at) AS at,
             s.vehicle_plate, s.purpose,
             (SELECT count(*) FROM shipment_items i WHERE i.shipment_id = s.id) AS items_count
      FROM shipments s JOIN statuses st ON st.id = s.status_id
      WHERE s.site_id = ${t.fromSiteId} AND s.transfer_id IS NULL AND s.pending_deletion_at IS NULL
        AND s.kind = 'contractor' AND s.receiver_counterparty_id IS NULL AND s.receiver_mol_id IS NULL
        AND st.code IN ('shipped', 'confirmed_mol')
        AND NOT EXISTS (
          SELECT 1 FROM shipment_sources ss JOIN source_documents sd ON sd.id = ss.source_document_id
          WHERE ss.shipment_id = s.id AND sd.kind NOT IN ('os2_transfer', 'transport_waybill'))
        ${window('s.shipped_at, s.created_at')} ${only('s.id')}
      ORDER BY coalesce(s.purpose = ${PURPOSE_TRANSFER}, false) DESC, 4 DESC
      LIMIT 30
      ${opts.lock ? sql`FOR UPDATE OF s` : sql``}`;
  }
  return sql`
    SELECT d.id, d.display_id, st.code AS status_code, coalesce(d.arrived_at, d.created_at) AS at,
           d.vehicle_plate, d.purpose,
           (SELECT count(*) FROM delivery_items i WHERE i.delivery_id = d.id) AS items_count
    FROM deliveries d JOIN statuses st ON st.id = d.status_id
    WHERE d.site_id = ${t.toSiteId} AND d.transfer_id IS NULL AND d.source_shipment_id IS NULL
      AND d.pending_deletion_at IS NULL AND st.code IN ('filled', 'confirmed_mol')
      AND d.dispatcher_verified_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM delivery_onec_exports e WHERE e.delivery_id = d.id)
      AND NOT EXISTS (SELECT 1 FROM delivery_group_members g WHERE g.delivery_id = d.id)
      AND NOT EXISTS (SELECT 1 FROM delivery_edo_matches m WHERE m.delivery_id = d.id)
      AND NOT EXISTS (
        SELECT 1 FROM delivery_sources ds JOIN source_documents sd ON sd.id = ds.source_document_id
        WHERE ds.delivery_id = d.id AND sd.kind NOT IN ('os2_transfer', 'transport_waybill'))
      ${window('d.arrived_at, d.created_at')} ${only('d.id')}
    ORDER BY 4 DESC
    LIMIT 30
    ${opts.lock ? sql`FOR UPDATE OF d` : sql``}`;
}

const plateKey = (p: string | null | undefined) =>
  (p ?? '').toUpperCase().replace(/[^0-9A-ZА-Я]/g, '');

export async function linkCandidates(
  db: DbOrTx,
  id: string,
  side: TransferLinkSide,
  actor: TransferActor,
): Promise<TransferLinkCandidate[]> {
  const [t] = await db.select().from(transfers).where(eq(transfers.id, id)).limit(1);
  const scope = transferSiteScope(actor);
  if (!t || (scope !== null && !scope.includes(t.fromSiteId) && !scope.includes(t.toSiteId))) {
    throw new TransferError(404, 'not_found', 'Перемещение не найдено');
  }
  const facts = await loadFacts(db, id);
  const other = side === 'shipment' ? facts.delivery : facts.shipment;
  let otherPlate: string | null = null;
  if (other) {
    const rows =
      side === 'shipment'
        ? await db.select({ p: deliveries.vehiclePlate }).from(deliveries).where(eq(deliveries.id, other.id))
        : await db.select({ p: shipments.vehiclePlate }).from(shipments).where(eq(shipments.id, other.id));
    otherPlate = rows[0]?.p ?? null;
  }
  const rows = await db.execute<CandidateRow>(candidateSql(side, t, { withinDays: 7 }));
  return [...rows].map((r) => ({
    id: r.id,
    displayId: Number(r.display_id),
    statusCode: r.status_code,
    at: new Date(r.at).toISOString(),
    vehiclePlate: r.vehicle_plate,
    purpose: r.purpose,
    itemsCount: Number(r.items_count),
    sameVehicle: !!otherPlate && plateKey(otherPlate) === plateKey(r.vehicle_plate),
  }));
}

type OpLine = {
  id: string;
  nameRaw: string;
  unit: string;
  inventoryNumber: string | null;
  serialNumber: string | null;
  itemId: string | null;
};

const nameKey = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');

/**
 * Сопоставить строки операции со строками заявки. ОС — по инвентарному или
 * серийному номеру, материалы — по названию и единице; только однозначные пары,
 * угадывать нельзя.
 */
export function matchLines(items: ItemRow[], lines: OpLine[]): Map<string, string> {
  const out = new Map<string, string>(); // lineId → transferItemId
  const used = new Set<string>();
  for (const i of items.filter((x) => x.itemKind === 'asset')) {
    const hits = lines.filter(
      (l) =>
        !out.has(l.id) &&
        ((i.inventoryNumber && l.inventoryNumber === i.inventoryNumber) ||
          (i.serialNumber && l.serialNumber === i.serialNumber)),
    );
    if (hits.length === 1) {
      out.set(hits[0]!.id, i.id);
      used.add(i.id);
    }
  }
  const materials = items.filter((x) => x.itemKind === 'material');
  for (const i of materials) {
    const key = `${nameKey(i.nameRaw)}|${i.unit}`;
    const sameItems = materials.filter((x) => `${nameKey(x.nameRaw)}|${x.unit}` === key);
    const hits = lines.filter((l) => !out.has(l.id) && `${nameKey(l.nameRaw)}|${l.unit}` === key);
    if (sameItems.length === 1 && hits.length === 1 && !used.has(i.id)) {
      out.set(hits[0]!.id, i.id);
      used.add(i.id);
    }
  }
  return out;
}

export async function linkTransfer(
  db: Db,
  id: string,
  input: TransferLink,
  actor: TransferActor,
): Promise<CommandResult> {
  return db.transaction(async (tx) => {
    const t = await lockTransfer(tx, id, actor);
    const side = input.side;
    assertTrip(t);
    assertSiteActor(actor, side === 'shipment' ? t.fromSiteId : t.toSiteId, 'Привязку');
    const facts = await loadFacts(tx, id);
    const existing = side === 'shipment' ? facts.shipment : facts.delivery;
    const replacesAuto = side === 'shipment' && facts.shipment?.auto === true;
    if (existing?.id === input.operationId) return { id, changed: false };
    assertOpen(t);
    if (existing && !replacesAuto) {
      throw new TransferError(409, 'already_linked', 'У заявки уже есть такая операция', {
        operationId: existing.id,
      });
    }
    const [candidate] = [
      ...(await tx.execute<CandidateRow>(
        candidateSql(side, t, { withinDays: null, operationId: input.operationId, lock: true }),
      )),
    ];
    if (!candidate) {
      throw new TransferError(
        409,
        'not_linkable',
        'Эту операцию нельзя привязать: она изменилась, уже привязана или передана дальше',
      );
    }
    const now = new Date();
    const touched: TouchedOperation[] = [];
    let items = await ensureAssets(tx, await loadItems(tx, id));
    const recipient = await recipientOf(tx, t);

    // Автоотгрузку заменяет фактическая отгрузка планшета; запись остаётся (только
    // помечается) — иначе планшет отправителя вернул бы её своей сверкой.
    if (replacesAuto && existing) {
      await markShipmentPendingBySystem(
        tx,
        t.id,
        existing.id,
        now,
        actor.id,
        `Заменена фактической отгрузкой №${candidate.display_id}`,
        { auto: true, cause: 'replaced_by_link', byShipmentId: input.operationId },
      );
      touched.push({ kind: 'shipment', id: existing.id, siteId: t.fromSiteId });
    }

    const opLines: OpLine[] =
      side === 'shipment'
        ? await tx
            .select({
              id: shipmentItems.id,
              nameRaw: shipmentItems.nameRaw,
              unit: shipmentItems.unit,
              inventoryNumber: shipmentItems.inventoryNumber,
              serialNumber: shipmentItems.serialNumber,
              itemId: shipmentItems.transferItemId,
            })
            .from(shipmentItems)
            .where(eq(shipmentItems.shipmentId, input.operationId))
        : await tx
            .select({
              id: deliveryItems.id,
              nameRaw: deliveryItems.nameRaw,
              unit: deliveryItems.unit,
              inventoryNumber: deliveryItems.inventoryNumber,
              serialNumber: deliveryItems.serialNumber,
              itemId: deliveryItems.transferItemId,
            })
            .from(deliveryItems)
            .where(eq(deliveryItems.deliveryId, input.operationId));

    const matched = matchLines(items, opLines);
    for (const [lineId, itemId] of matched) {
      if (side === 'shipment') {
        await tx.update(shipmentItems).set({ transferItemId: itemId }).where(eq(shipmentItems.id, lineId));
      } else {
        await tx.update(deliveryItems).set({ transferItemId: itemId }).where(eq(deliveryItems.id, lineId));
      }
    }
    // Строк нет вовсе (на планшете оформили только фото) — заявленное идёт планом,
    // факт пустой до явного ввода.
    const planLines = opLines.length === 0 ? items.length : 0;
    if (planLines) {
      if (side === 'shipment') {
        await tx.insert(shipmentItems).values(
          items.map((i, idx) => ({
            ...lineFromItem(i, idx + 1, { qtyPlanned: canonQty(i.qty), qtyActual: null }),
            shipmentId: input.operationId,
          })),
        );
      } else {
        await tx.insert(deliveryItems).values(
          items.map((i, idx) => ({
            ...lineFromItem(i, idx + 1, { qtyPlanned: canonQty(i.qty), qtyActual: null }),
            deliveryId: input.operationId,
          })),
        );
      }
    }

    if (side === 'shipment') {
      const [sh] = await tx
        .select({ version: shipments.version })
        .from(shipments)
        .where(eq(shipments.id, input.operationId));
      await tx
        .update(shipments)
        .set({
          kind: 'transfer',
          destSiteId: t.toSiteId,
          purpose: PURPOSE_TRANSFER,
          receiverMolId: recipient.molId,
          receiverCounterpartyId: recipient.counterpartyId,
          transferId: id,
          version: (sh?.version ?? 1) + 1,
          updatedAt: now,
        })
        .where(eq(shipments.id, input.operationId));
      touched.push({ kind: 'shipment', id: input.operationId, siteId: t.fromSiteId });
    } else {
      const [d] = await tx
        .select({
          version: deliveries.version,
          contractorId: deliveries.contractorId,
          recipientMolId: deliveries.recipientMolId,
        })
        .from(deliveries)
        .where(eq(deliveries.id, input.operationId));
      const noRecipient = !d?.contractorId && !d?.recipientMolId;
      await tx
        .update(deliveries)
        .set({
          transferId: id,
          ...(noRecipient && {
            contractorId: recipient.counterpartyId,
            recipientMolId: recipient.molId,
          }),
          version: (d?.version ?? 1) + 1,
          updatedAt: now,
        })
        .where(eq(deliveries.id, input.operationId));
      touched.push({ kind: 'delivery', id: input.operationId, siteId: t.toSiteId });
    }

    await appendTransferEvent(tx, {
      transferId: id,
      eventKey: `linked:${side}:${input.operationId}`,
      event: 'linked',
      source: 'portal',
      actorUserId: actor.id,
      molId: side === 'shipment' ? t.fromMolId : t.toMolId,
      ...(side === 'shipment'
        ? { shipmentId: input.operationId }
        : { deliveryId: input.operationId }),
      details: {
        side,
        displayId: Number(candidate.display_id),
        statusCode: candidate.status_code,
        matchedLines: matched.size,
        unmatchedLines: opLines.length - matched.size,
        planLines,
        replacedAuto: replacesAuto,
      },
    });

    // Привязали подтверждённую приёмку, а отгрузки нет — оформить по факту приёмки.
    if (side === 'delivery' && candidate.status_code === 'confirmed_mol' && !facts.shipment) {
      items = await loadItems(tx, id);
      const received = await operationQty(tx, 'delivery', input.operationId);
      touched.push(
        await createAutoShipment(
          tx,
          t,
          items,
          input.operationId,
          received,
          new Date(candidate.at),
          candidate.vehicle_plate,
        ),
      );
    }
    await finish(tx, t, firstFactPatch(t, facts));
    return { id, changed: true, touched };
  });
}
