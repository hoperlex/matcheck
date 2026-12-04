import { withDb, SYSTEM_SITE_ID, type MutationRecord, type ShipmentRecord } from '../lib/db';
import type {
  Shipment,
  ShipmentKind,
  ShipmentStatusCode,
  ShipmentUpsert,
  Status,
} from '@matcheck/contracts';
import { api } from './api';
import { localCacheEnabled } from '../lib/localCache';

const PLACEHOLDER_NOT_FILLED: Status = {
  id: '',
  entityType: 'shipment',
  code: 'not_filled',
  label: 'Не оформлена',
  color: 'orange',
  sortOrder: 10,
};

export async function listLocalShipments(): Promise<ShipmentRecord[]> {
  // Наблюдатель локальной базой не пользуется (lib/localCache.ts).
  if (!localCacheEnabled()) return [];
  return withDb((dbi) => dbi.getAll('shipments'));
}

export async function getShipment(id: string): Promise<ShipmentRecord | undefined> {
  if (!localCacheEnabled()) return undefined;
  return withDb((dbi) => dbi.get('shipments', id));
}

export function effectiveState(r: ShipmentRecord): Shipment | null {
  if (r.tombstone) return null;
  if (!r.server) {
    if (!r.local) return null;
    return {
      id: r.id,
      // displayId назначается БД через sequence (миграция 0059); у
      // pure-local-черновика ставим 0.
      displayId: 0,
      status: PLACEHOLDER_NOT_FILLED,
      kind: 'contractor' satisfies ShipmentKind,
      siteId: SYSTEM_SITE_ID,
      receiverCounterpartyId: null,
      destSiteId: null,
      vehiclePlate: null,
      driverName: null,
      shippedAt: null,
      inspectorId: null,
      comment: null,
      version: 0,
      sourceDocumentIds: [],
      items: [],
      photos: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...r.local,
    } as Shipment;
  }
  if (!r.local) return r.server;
  return { ...r.server, ...r.local };
}

export async function upsertServerSnapshot(
  items: Shipment[],
  // Чья база ожидается — для ответа /sync, пришедшего после смены аккаунта.
  owner?: string | null,
): Promise<void> {
  // Наблюдателю снимки не пишем: копия пережила бы потерю доступа к объекту.
  if (!localCacheEnabled()) return;
  await withDb(async (dbi) => {
    const tx = dbi.transaction('shipments', 'readwrite');
    for (const item of items) {
      const existing = await tx.store.get(item.id);
      if (existing) {
        await tx.store.put({
          ...existing,
          server: item,
          version: item.version,
          lastSyncedAt: Date.now(),
        });
      } else {
        await tx.store.put({
          id: item.id,
          server: item,
          local: null,
          tombstone: false,
          version: item.version,
          lastSyncedAt: Date.now(),
        });
      }
    }
    await tx.done;
  }, owner);
}

/**
 * `keepIfSet` — поля, которые НЕ перезаписываются, если в локальной правке уже
 * есть значение. Так новая ручная запись сохраняет момент операции первого
 * «Сохранить»: повторное «Сохранить» офлайн присылает новое время, но в очередь
 * уходит первое (как на планшете). Проверка — в той же транзакции.
 */
export async function applyLocalEdit(
  id: string,
  patch: Partial<Shipment>,
  keepIfSet: readonly (keyof Shipment)[] = [],
): Promise<void> {
  // Чтение и запись — одной транзакцией: `withDb` повторяет колбэк на новом
  // соединении, и разнесённые get/put повторились бы поверх чужой правки.
  await withDb(async (dbi) => {
    const tx = dbi.transaction('shipments', 'readwrite');
    const existing = await tx.store.get(id);
    const prevLocal: Partial<Shipment> = existing?.local ?? {};
    const kept: Partial<Shipment> = {};
    for (const key of keepIfSet) {
      if (prevLocal[key] != null) Object.assign(kept, { [key]: prevLocal[key] });
    }
    const next: ShipmentRecord = existing
      ? { ...existing, local: { ...prevLocal, ...patch, ...kept } }
      : {
          id,
          server: null,
          local: patch,
          tombstone: false,
          version: 0,
          lastSyncedAt: null,
        };
    await tx.store.put(next);
    await tx.done;
  });
}

/** Есть ли в неотправленной правке выбор получателя (режим «до Сохранить»). */
export function hasLocalReceiverEdit(r: ShipmentRecord): boolean {
  const local = r.local;
  return local != null && ('receiverCounterpartyId' in local || 'receiverMolId' in local);
}

/**
 * Убрать выбор получателя из неотправленной правки отгрузки перед PATCH
 * получателя — зеркало dropLocalRecipient в services/deliveries.ts (там же
 * почему). «Тип отгрузки» с получателем не связан и остаётся. Вызывать под
 * withQueueLock.
 */
export async function dropLocalReceiver(id: string): Promise<void> {
  if (!localCacheEnabled()) return;
  await withDb(async (dbi) => {
    const tx = dbi.transaction('shipments', 'readwrite');
    const existing = await tx.store.get(id);
    const local = existing?.local;
    if (existing && local && hasLocalReceiverEdit(existing)) {
      const { receiverCounterpartyId: _c, receiverMolId: _m, ...rest } = local;
      await tx.store.put({ ...existing, local: rest });
    }
    await tx.done;
  });
}

export async function markTombstone(id: string): Promise<void> {
  await withDb(async (dbi) => {
    const tx = dbi.transaction('shipments', 'readwrite');
    const existing = await tx.store.get(id);
    if (existing) await tx.store.put({ ...existing, tombstone: true });
    await tx.done;
  });
}

export async function enqueueMutation(
  m: Omit<MutationRecord, 'attempts' | 'createdAt'>,
): Promise<void> {
  await withDb((dbi) => dbi.put('mutations', { ...m, attempts: 0, createdAt: Date.now() }));
}

// Soft-delete операции — см. одноимённые функции в services/deliveries.ts.
export function markDeletion(id: string, reason: string | null = null): Promise<Shipment> {
  return api.post<Shipment>(`/shipments/${id}/mark-deletion`, { reason });
}

export function unmarkDeletion(id: string): Promise<Shipment> {
  return api.post<Shipment>(`/shipments/${id}/unmark-deletion`);
}

export function hardDeleteShipment(id: string): Promise<{ ok: true }> {
  return api.delete<{ ok: true }>(`/shipments/${id}`);
}

/**
 * `baseVersion` — версия, с которой форма взяла строки (её кладёт в мутацию
 * карточка), а не `r.version`: ту поллинг карточки переписывает каждые 5 с через
 * `upsertServerSnapshot`, а строки формы при этом не перечитываются. С версией
 * записи устаревшая форма проходила проверку на сервере и молча возвращала
 * удалённые строки — например, после отвязки документа с удалением в другой
 * вкладке.
 */
export function buildUpsertPayload(r: ShipmentRecord, baseVersion: number): ShipmentUpsert {
  const effective = effectiveState(r);
  if (!effective) {
    throw new Error('Cannot build payload for empty shipment');
  }
  return {
    id: r.id,
    statusCode: effective.status.code as ShipmentStatusCode,
    kind: effective.kind,
    siteId: effective.siteId,
    // Все три «получателя/поставщика/тип отгрузки» — UI их обновляет
    // через InlineEditChip, но без этих строк save через offline-очередь
    // отбрасывал значения, и при повторном открытии Принятой отгрузки
    // поля возвращались к исходному состоянию.
    receiverCounterpartyId: effective.receiverCounterpartyId,
    receiverMolId: effective.receiverMolId,
    // Получателя в форме не правили — он сохраняется отдельным PATCH, сервер
    // оставляет того, что в строке (см. keepRecipient в services/deliveries.ts).
    ...(r.server !== null && !hasLocalReceiverEdit(r) && { keepReceiver: true }),
    supplierId: effective.supplierId,
    destSiteId: effective.destSiteId,
    purpose: effective.purpose,
    vehiclePlate: effective.vehiclePlate,
    driverName: effective.driverName,
    shippedAt: effective.shippedAt,
    comment: effective.comment,
    inTransit: effective.inTransit ?? false,
    isAssets: effective.isAssets ?? false,
    // Ручная запись (без машины, одним этапом) — только при СОЗДАНИИ: сервер
    // учитывает поле лишь при INSERT, а записи, которой ещё нет на сервере, нет
    // и серверного снимка. Время подтверждения — момент первого «Сохранить»,
    // а не время отправки очереди (иначе офлайн разнесёт приход и подтверждение).
    ...(r.server === null && r.local?.isManual === true && { isManual: true }),
    ...(r.server === null &&
      r.local?.confirmedByMolAt != null && { confirmedByMolAt: r.local.confirmedByMolAt }),
    sourceDocumentIds: effective.sourceDocumentIds,
    items: effective.items.map((it) => ({
      id: it.id,
      // Происхождение позиции. Без него строки, заведённые с портала «из УПД»,
      // приезжали на сервер без атрибуции: createDelivery/createShipment берут
      // её только из запроса, и карточка показывала бы материалы «без привязки
      // к документу». Для существующей строки сервер присланное значение
      // игнорирует и берёт сохранённое — переписать атрибуцию клиент не может.
      sourceDocumentId: it.sourceDocumentId ?? null,
      sourceDocumentItemId: it.sourceDocumentItemId ?? null,
      itemKind: it.itemKind,
      materialId: it.materialId,
      assetId: it.assetId,
      inventoryNumber: it.inventoryNumber,
      serialNumber: it.serialNumber,
      nameRaw: it.nameRaw,
      qtyPlanned: it.qtyPlanned,
      qtyActual: it.qtyActual,
      unit: it.unit,
      comment: it.comment,
      lineNo: it.lineNo,
      volumeM3: it.volumeM3,
      massKg: it.massKg,
      // Цена / ставка НДС / сумма НДС материалов теперь доезжают до
      // сервера и не теряются на пути IDB → API.
      price: it.price,
      vatRate: it.vatRate,
      vatSum: it.vatSum,
      volumeConfidence: it.volumeConfidence,
      groupName: it.groupName,
    })),
    baseVersion,
  };
}
