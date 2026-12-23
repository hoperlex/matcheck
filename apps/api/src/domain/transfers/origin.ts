// Срочный рейс с планшета без заявки (этап 2a, решение владельца 16.12: планшет
// выбирает оба МОЛ). Отгрузка приходит с видом «перемещение», «Куда» и обоими МОЛ —
// сервер заводит заявку по ней самой: id заявки = id отгрузки, поэтому повтор
// мутации (обрыв связи, офлайн-очередь) идемпотентен и происхождение заявки видно
// по совпадению id. Заявка без предварительного согласования — признак ставит общий
// пересчёт после записи (afterOperationWrite).
//
// Позиции такой заявки — это строки её отгрузки: пока по заявке нет приёмки,
// строки заявки следуют за строками отгрузки (1 этап, 2 этап, правка). С первой
// приёмкой позиции фиксируются — дальше сверка идёт по ним.
//
// Факт с планшета не отклоняется: не хватает МОЛ, «Куда» совпадает с объектом или
// ссылка на МОЛ/объект неверна — заявка не заводится, отгрузка сохраняется как есть.
// Привязать такую отгрузку к заявке на портале НЕЛЬЗЯ: в кандидаты на привязку идут
// только отгрузки вида «подрядчику» без получателя (facts.ts, candidateSql), а
// привязка перезаписала бы вид, «Куда» и получателя. Восстановление через
// «Привязать» — только с правилом обязательных совпадений (отдельная задача).
// Заявка заводится только при создании отгрузки — правка её не заводит.

import { and, eq, inArray, isNull, notInArray, sql } from 'drizzle-orm';
import {
  deliveries,
  responsiblePersons,
  shipmentItems,
  sites,
  transferItems,
  transfers,
} from '../../db/schema.js';
import { appendTransferEvent } from './events.js';
import { canonQty, type Tx } from './service.js';

export type OriginInput = {
  shipmentId: string;
  siteId: string;
  destSiteId: string | null | undefined;
  senderMolId: string | null | undefined;
  receiverMolId: string | null | undefined;
  actorUserId: string | null;
};

/** Заявка по отгрузке заведена (или уже была) — true; данных не хватает — false. */
export async function ensureOriginTransfer(tx: Tx, a: OriginInput): Promise<boolean> {
  const { destSiteId, senderMolId, receiverMolId } = a;
  if (!destSiteId || !senderMolId || !receiverMolId || destSiteId === a.siteId) return false;
  const [existing] = await tx
    .select({ id: transfers.id, fromSiteId: transfers.fromSiteId })
    .from(transfers)
    .where(eq(transfers.id, a.shipmentId));
  if (existing) return existing.fromSiteId === a.siteId;
  const siteRows = await tx
    .select({ id: sites.id })
    .from(sites)
    .where(inArray(sites.id, [a.siteId, destSiteId]));
  const molRows = await tx
    .select({ id: responsiblePersons.id })
    .from(responsiblePersons)
    .where(inArray(responsiblePersons.id, [senderMolId, receiverMolId]));
  if (siteRows.length !== 2 || molRows.length !== new Set([senderMolId, receiverMolId]).size) {
    return false;
  }
  const inserted = await tx
    .insert(transfers)
    .values({
      id: a.shipmentId,
      displayId: sql`nextval('transfers_display_id_seq')`,
      ownerKind: 'mol',
      fromKind: 'mol',
      toKind: 'mol',
      fromSiteId: a.siteId,
      fromMolId: senderMolId,
      toSiteId: destSiteId,
      toMolId: receiverMolId,
      createdByUserId: a.actorUserId,
      createRequestHash: `tablet-shipment:${a.shipmentId}`,
    })
    .onConflictDoNothing()
    .returning({ id: transfers.id });
  if (inserted.length) {
    await appendTransferEvent(tx, {
      transferId: a.shipmentId,
      eventKey: 'created',
      event: 'created',
      source: 'tablet',
      actorUserId: a.actorUserId,
      molId: senderMolId,
      shipmentId: a.shipmentId,
      details: { origin: 'tablet_shipment' },
    });
  }
  return true;
}

/**
 * Строки заявки, заведённой по отгрузке, — по строкам этой отгрузки. Только пока по
 * заявке нет приёмки (ни основной, ни повторной): после неё позиции не меняются.
 * Строка без названия, без положительного количества или ОС с количеством не 1 в
 * заявку не попадает (остаётся в отгрузке без связи).
 */
export async function mirrorOriginItems(tx: Tx, transferId: string, shipmentId: string): Promise<void> {
  if (transferId !== shipmentId) return;
  const [anyDelivery] = await tx
    .select({ id: deliveries.id })
    .from(deliveries)
    .where(and(eq(deliveries.transferId, transferId), isNull(deliveries.pendingDeletionAt)))
    .limit(1);
  if (anyDelivery) return;

  const lines = await tx
    .select()
    .from(shipmentItems)
    .where(eq(shipmentItems.shipmentId, shipmentId))
    .orderBy(shipmentItems.lineNo);
  const usable = lines.filter((l) => {
    const raw = l.qtyActual ?? l.qtyPlanned;
    const qty = raw === null ? null : Number(raw);
    return l.nameRaw.trim() !== '' && qty !== null && qty > 0 && (l.itemKind !== 'asset' || qty === 1);
  });
  const current = new Set(
    (
      await tx
        .select({ id: transferItems.id })
        .from(transferItems)
        .where(eq(transferItems.transferId, transferId))
    ).map((r) => r.id),
  );
  const keep = new Set(
    usable.map((l) => l.transferItemId).filter((id): id is string => !!id && current.has(id)),
  );
  // Сначала — лишнее (строки отгрузки на них отвяжет FK SET NULL) и сдвиг номеров
  // оставшихся: номер строки уникален в заявке, а порядок мог измениться.
  await tx
    .delete(transferItems)
    .where(
      keep.size
        ? and(eq(transferItems.transferId, transferId), notInArray(transferItems.id, [...keep]))
        : eq(transferItems.transferId, transferId),
    );
  if (keep.size) {
    await tx
      .update(transferItems)
      .set({ lineNo: sql`${transferItems.lineNo} + 100000` })
      .where(eq(transferItems.transferId, transferId));
  }
  let lineNo = 0;
  for (const l of usable) {
    lineNo += 1;
    const values = {
      lineNo,
      itemKind: l.itemKind,
      materialId: l.itemKind === 'asset' ? null : l.materialId,
      assetId: l.itemKind === 'asset' ? l.assetId : null,
      inventoryNumber: l.inventoryNumber,
      serialNumber: l.serialNumber,
      nameRaw: l.nameRaw.trim(),
      unit: l.unit,
      qty: canonQty(String(l.qtyActual ?? l.qtyPlanned)),
      comment: l.comment,
    };
    if (l.transferItemId && keep.has(l.transferItemId)) {
      await tx.update(transferItems).set(values).where(eq(transferItems.id, l.transferItemId));
      continue;
    }
    const [created] = await tx
      .insert(transferItems)
      .values({ transferId, ...values })
      .returning({ id: transferItems.id });
    await tx.update(shipmentItems).set({ transferItemId: created!.id }).where(eq(shipmentItems.id, l.id));
  }
}
