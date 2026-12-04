/**
 * Прежняя общая база `matcheck` — до баз на пользователя.
 *
 * До единого входа su10 все, кто входил в этом браузере, писали в одну базу:
 * очередь правок, черновики и фото не знали владельца. После обновления новая
 * сборка эту базу ТОЛЬКО ЧИТАЕТ:
 *
 *  - неотправленное в ней не уходит на сервер само: от чьего имени — неизвестно;
 *  - всем показывается только счётчик (components/LegacyQueueBanner.tsx);
 *  - посмотреть и «Перенести в мою очередь» (с подтверждением) может тот, чей
 *    id записан в её `local_access_key` (последний работавший в браузере до
 *    обновления), и администратор;
 *  - синхронизированный кеш (не очередь) переносится в базу пользователя
 *    молча — и только если общая база наполнялась под тем же ключом.
 *
 * Сама база не меняется: старая вкладка, открытая до обновления, продолжает с
 * ней работать как раньше. Что уже перенесено, помнит localStorage браузера —
 * иначе счётчик показывал бы перенесённое вечно.
 */

import { openDB, type IDBPDatabase } from 'idb';
import {
  LEGACY_DB_NAME,
  withDb,
  type DeliveryRecord,
  type MatcheckDB,
  type MutationRecord,
  type PhotoRecord,
  type ShipmentRecord,
} from '../lib/db';

const ACCESS_KEY = 'local_access_key';
const CURSOR_KEY = 'sync_cursor';
const TRANSFERRED_KEY = 'matcheck.legacyQueue.transferred';

type LegacyDb = IDBPDatabase<MatcheckDB>;

/**
 * Открыть прежнюю общую базу, НЕ создавая её. Открытие без версии создало бы
 * пустую базу версии 1, и старая вкладка, открывая её с версией 4, не нашла
 * бы хранилищ. Поэтому создание прерываем в upgrade.
 */
export async function openLegacyDb(): Promise<LegacyDb | null> {
  let handle: LegacyDb | null = null;
  try {
    handle = await openDB<MatcheckDB>(LEGACY_DB_NAME, undefined, {
      upgrade(_database, oldVersion, _newVersion, tx) {
        if (oldVersion !== 0) return;
        // Отказ транзакции ожидаем — не даём ему всплыть необработанным.
        tx.done.catch(() => undefined);
        tx.abort();
      },
      // Старая вкладка попросила апгрейд — не держим её.
      blocking() {
        handle?.close();
      },
    });
    return handle;
  } catch {
    return null;
  }
}

function has(dbi: LegacyDb, name: string): boolean {
  return dbi.objectStoreNames.contains(name as never);
}

async function withLegacyDb<T>(fn: (dbi: LegacyDb) => Promise<T>): Promise<T | null> {
  const dbi = await openLegacyDb();
  if (!dbi) return null;
  try {
    return await fn(dbi);
  } finally {
    // Соединение не держим: читаем и сразу закрываем.
    dbi.close();
  }
}

// ── Что уже перенесено (localStorage браузера) ───────────────────────────

type Transferred = { mutations: string[]; photos: string[] };

function storage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

function readTransferred(): Transferred {
  try {
    const raw = storage()?.getItem(TRANSFERRED_KEY);
    const parsed = raw ? (JSON.parse(raw) as Partial<Transferred>) : {};
    return {
      mutations: Array.isArray(parsed.mutations) ? parsed.mutations : [],
      photos: Array.isArray(parsed.photos) ? parsed.photos : [],
    };
  } catch {
    return { mutations: [], photos: [] };
  }
}

function rememberTransferred(add: Transferred): void {
  const cur = readTransferred();
  const next: Transferred = {
    mutations: Array.from(new Set([...cur.mutations, ...add.mutations])),
    photos: Array.from(new Set([...cur.photos, ...add.photos])),
  };
  try {
    storage()?.setItem(TRANSFERRED_KEY, JSON.stringify(next));
  } catch {
    // Без памяти о переносе счётчик просто покажет перенесённое ещё раз.
  }
}

// ── Счётчик и просмотр ────────────────────────────────────────────────────

export type LegacyQueueItem = {
  mutationId: string;
  kind: 'delivery' | 'shipment';
  action: 'upsert' | 'delete';
  // Номер операции; 0 — черновик, ещё не получивший номер на сервере.
  displayId: number;
  createdAt: number;
};

export type LegacyQueueInfo = {
  // Кто последним работал в браузере до обновления (id из local_access_key).
  ownerUserId: string | null;
  mutations: number;
  photos: number;
  items: LegacyQueueItem[];
};

function ownerOfKey(key: unknown): string | null {
  if (typeof key !== 'string') return null;
  const id = key.split('|')[0];
  return id ? id : null;
}

function displayIdOf(rec: DeliveryRecord | ShipmentRecord | undefined): number {
  const n = (rec?.server as { displayId?: unknown } | null | undefined)?.displayId;
  const local = (rec?.local as { displayId?: unknown } | null | undefined)?.displayId;
  if (typeof n === 'number') return n;
  if (typeof local === 'number') return local;
  return 0;
}

/**
 * Неотправленное в прежней общей базе — без уже перенесённого. null — базы
 * нет или в ней ничего не ждёт отправки.
 */
export async function inspectLegacyQueue(): Promise<LegacyQueueInfo | null> {
  const transferred = readTransferred();
  const skipMutations = new Set(transferred.mutations);
  const skipPhotos = new Set(transferred.photos);
  const info = await withLegacyDb(async (dbi) => {
    const ownerUserId = has(dbi, 'settings')
      ? ownerOfKey((await dbi.get('settings', ACCESS_KEY))?.value)
      : null;
    const mutations = has(dbi, 'mutations')
      ? (await dbi.getAll('mutations')).filter((m) => !skipMutations.has(m.id))
      : [];
    let photos = 0;
    if (has(dbi, 'photos')) {
      let cursor = await dbi.transaction('photos').store.openCursor();
      while (cursor) {
        if (!cursor.value.uploaded && !skipPhotos.has(cursor.value.id)) photos += 1;
        cursor = await cursor.continue();
      }
    }
    const items: LegacyQueueItem[] = [];
    for (const m of mutations) {
      const kind = m.kind.startsWith('shipment') ? 'shipment' : 'delivery';
      const storeName = kind === 'shipment' ? 'shipments' : 'deliveries';
      const rec = has(dbi, storeName)
        ? ((await dbi.get(storeName, m.entityId)) as DeliveryRecord | ShipmentRecord | undefined)
        : undefined;
      items.push({
        mutationId: m.id,
        kind,
        action: m.kind.endsWith('_delete') ? 'delete' : 'upsert',
        displayId: displayIdOf(rec),
        createdAt: m.createdAt,
      });
    }
    items.sort((a, b) => a.createdAt - b.createdAt);
    return { ownerUserId, mutations: mutations.length, photos, items };
  });
  if (!info || (info.mutations === 0 && info.photos === 0)) return null;
  return info;
}

/** Кому можно смотреть и переносить: последнему работавшему и администратору. */
export function canManageLegacyQueue(
  info: Pick<LegacyQueueInfo, 'ownerUserId'>,
  user: { id: string; role: string } | null,
): boolean {
  if (!user) return false;
  return user.role === 'admin' || (info.ownerUserId !== null && info.ownerUserId === user.id);
}

// ── Перенос в очередь пользователя ───────────────────────────────────────

/**
 * Перенести неотправленное из общей базы в базу пользователя `owner` — только
 * по явному подтверждению человека. Одна транзакция: правки, их черновики и
 * фото переезжают вместе. Уже существующее в базе пользователя не
 * перезаписывается: черновик сливается (локальная правка из общей базы
 * поверх), мутации и фото с тем же id пропускаются.
 */
export async function transferLegacyQueue(
  owner: string,
): Promise<{ mutations: number; photos: number }> {
  const transferred = readTransferred();
  const skipMutations = new Set(transferred.mutations);
  const skipPhotos = new Set(transferred.photos);
  const legacy = await withLegacyDb(async (dbi) => {
    const mutations = has(dbi, 'mutations')
      ? (await dbi.getAll('mutations')).filter((m) => !skipMutations.has(m.id))
      : [];
    const deliveries: DeliveryRecord[] = [];
    const shipments: ShipmentRecord[] = [];
    for (const m of mutations) {
      if (m.kind.startsWith('shipment')) {
        const rec = has(dbi, 'shipments') ? await dbi.get('shipments', m.entityId) : undefined;
        if (rec) shipments.push(rec);
      } else {
        const rec = has(dbi, 'deliveries') ? await dbi.get('deliveries', m.entityId) : undefined;
        if (rec) deliveries.push(rec);
      }
    }
    const photos: PhotoRecord[] = has(dbi, 'photos')
      ? (await dbi.getAll('photos')).filter((p) => !p.uploaded && !skipPhotos.has(p.id))
      : [];
    return { mutations, deliveries, shipments, photos };
  });
  if (!legacy) return { mutations: 0, photos: 0 };

  await withDb(async (dbi) => {
    const tx = dbi.transaction(['mutations', 'deliveries', 'shipments', 'photos'], 'readwrite');
    for (const rec of legacy.deliveries) {
      const cur = await tx.objectStore('deliveries').get(rec.id);
      await tx.objectStore('deliveries').put(mergeDraft(cur, rec));
    }
    for (const rec of legacy.shipments) {
      const cur = await tx.objectStore('shipments').get(rec.id);
      await tx.objectStore('shipments').put(mergeDraft(cur, rec));
    }
    for (const m of legacy.mutations) {
      if (!(await tx.objectStore('mutations').get(m.id))) {
        // Счётчик попыток — с нуля: в новой очереди правка ещё не отправлялась.
        await tx.objectStore('mutations').put({ ...m, attempts: 0 } as MutationRecord);
      }
    }
    for (const p of legacy.photos) {
      if (!(await tx.objectStore('photos').get(p.id))) await tx.objectStore('photos').put(p);
    }
    await tx.done;
  }, owner);

  rememberTransferred({
    mutations: legacy.mutations.map((m) => m.id),
    photos: legacy.photos.map((p) => p.id),
  });
  return { mutations: legacy.mutations.length, photos: legacy.photos.length };
}

function mergeDraft<T extends DeliveryRecord | ShipmentRecord>(cur: T | undefined, legacy: T): T {
  if (!cur) return legacy;
  return {
    ...cur,
    local: legacy.local ? { ...(cur.local ?? {}), ...legacy.local } : cur.local,
    tombstone: cur.tombstone || legacy.tombstone,
  } as T;
}

// ── Тихий перенос кеша ───────────────────────────────────────────────────

/**
 * При первом открытии базы пользователя: если общая база наполнялась под тем
 * же ключом доступа (тот же человек, та же область доступа), переносим её
 * синхронизированный кеш и курсор — первая синхронизация не холодная.
 *
 * Переносится только кеш: снимки сервера (без локальных правок и пометок
 * удаления), документы, справочники, отправленные фото. Очередь и черновики
 * остаются в общей базе — для них есть явный перенос.
 */
export async function importLegacyCacheIfSameUser(key: string, owner: string): Promise<boolean> {
  const cache = await withLegacyDb(async (dbi) => {
    if (!has(dbi, 'settings')) return null;
    const legacyKey = (await dbi.get('settings', ACCESS_KEY))?.value;
    if (legacyKey !== key) return null;
    const strip = <T extends DeliveryRecord | ShipmentRecord>(r: T): T | null =>
      r.server ? ({ ...r, local: null, tombstone: false } as T) : null;
    const deliveries = has(dbi, 'deliveries')
      ? (await dbi.getAll('deliveries')).map(strip).filter((r): r is DeliveryRecord => !!r)
      : [];
    const shipments = has(dbi, 'shipments')
      ? (await dbi.getAll('shipments')).map(strip).filter((r): r is ShipmentRecord => !!r)
      : [];
    const sourceDocuments = has(dbi, 'source_documents')
      ? await dbi.getAll('source_documents')
      : [];
    const references = has(dbi, 'references') ? await dbi.getAll('references') : [];
    const photos = has(dbi, 'photos') ? (await dbi.getAll('photos')).filter((p) => p.uploaded) : [];
    const cursor = (await dbi.get('settings', CURSOR_KEY))?.value ?? null;
    return { deliveries, shipments, sourceDocuments, references, photos, cursor };
  });
  if (!cache) return false;

  await withDb(async (dbi) => {
    const tx = dbi.transaction(
      ['deliveries', 'shipments', 'source_documents', 'references', 'photos', 'settings'],
      'readwrite',
    );
    // Ничего не перезаписываем: человек мог уже начать работу в новой базе.
    for (const r of cache.deliveries) {
      if (!(await tx.objectStore('deliveries').get(r.id)))
        await tx.objectStore('deliveries').put(r);
    }
    for (const r of cache.shipments) {
      if (!(await tx.objectStore('shipments').get(r.id))) await tx.objectStore('shipments').put(r);
    }
    for (const r of cache.sourceDocuments) {
      if (!(await tx.objectStore('source_documents').get(r.id))) {
        await tx.objectStore('source_documents').put(r);
      }
    }
    for (const r of cache.references) {
      if (!(await tx.objectStore('references').get(r.id)))
        await tx.objectStore('references').put(r);
    }
    for (const p of cache.photos) {
      if (!(await tx.objectStore('photos').get(p.id))) await tx.objectStore('photos').put(p);
    }
    if (cache.cursor !== null && !(await tx.objectStore('settings').get(CURSOR_KEY))) {
      await tx.objectStore('settings').put({ key: CURSOR_KEY, value: cache.cursor });
    }
    await tx.done;
  }, owner);
  return true;
}
