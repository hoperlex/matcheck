import { authzRevisionOf, type UserDto } from '@matcheck/contracts';
import { withDb } from '../lib/db';
import { useGlobalFiltersStore } from '../stores/globalFilters';
import { importLegacyCacheIfSameUser } from './legacyQueue';
import { noLocalCacheRole } from '../lib/localCache';

/**
 * Ключ доступа, под которым наполнена локальная база пользователя.
 *
 * С единого входа su10 у каждого пользователя своя база (lib/db.ts:
 * `matcheck:u:<userId>`), поэтому другой человек в том же браузере в неё не
 * заглядывает и ничего в ней не стирает. Ключ остаётся нужен для смены
 * области доступа У ТОГО ЖЕ человека (роль, объект, подрядчик, объекты
 * наблюдателя — всё это меняет authzRevision):
 *
 *  - синхронизированный кеш (снимки сервера, документы, справочники) и курсор
 *    собраны под прежнюю видимость — их сбрасываем, следующая синхронизация
 *    полная. Очередь правок, черновики и неотправленные фото сохраняются: у
 *    инспектора, которого перевели на другой объект, в очереди могут лежать
 *    правки, и стирать их из-за смены объекта нельзя;
 *  - наблюдатель (observer) видит только свои объекты и локальной базой не
 *    пользуется (lib/localCache.ts). Если он участвует в смене с любой стороны,
 *    его база очищается целиком — как и раньше, но теперь только ЕГО база.
 */
const ACCESS_KEY = 'local_access_key';
const CURSOR_KEY = 'sync_cursor';

export function localAccessKeyOf(user: UserDto): string {
  return `${user.id}|${authzRevisionOf(user)}`;
}

/** Ключ роли без локальной базы (наблюдатель, «Пользователь»): её база очищается целиком. */
function isObserverKey(key: string | null): boolean {
  const rev = key?.split('|')[1];
  return !!rev && (rev.startsWith('observer:') || rev.startsWith('member:'));
}

/** Хранилища с данными операций и объектов. Настройки (кроме курсора) не трогаем. */
const DATA_STORES = [
  'deliveries',
  'shipments',
  'source_documents',
  'photos',
  'mutations',
  'references',
] as const;

/**
 * Что сделала сверка ключа:
 *  - `none` — ключ прежний;
 *  - `initialized` — база пользователя открыта впервые (кеш прежней общей
 *    базы перенесён молча, если она была его же, — services/legacyQueue.ts);
 *  - `cache_reset` — смена доступа: кеш и курсор сброшены, очередь цела;
 *  - `wiped` — наблюдатель в переходе: база пользователя очищена целиком.
 */
export type LocalAccessChange = 'none' | 'initialized' | 'cache_reset' | 'wiped';

/**
 * Сверить ключ базы пользователя `user` и при необходимости сбросить кеш или
 * очистить базу. Вызывать до старта фоновой синхронизации. Работает только с
 * базой этого пользователя: если во вкладке уже другой, — LocalDbOwnerError.
 */
export async function reconcileLocalAccess(user: UserDto): Promise<LocalAccessChange> {
  const owner = user.id;
  const next = localAccessKeyOf(user);
  const prev = await withDb(async (dbi) => {
    const row = await dbi.get('settings', ACCESS_KEY);
    return typeof row?.value === 'string' ? row.value : null;
  }, owner);
  if (prev === next) return 'none';

  if (prev === null) {
    // Первое открытие базы этого пользователя. Кеш из прежней общей базы —
    // только если она наполнялась под этим же ключом; иначе холодный старт.
    if (!noLocalCacheRole(user.role)) await importLegacyCacheIfSameUser(next, owner);
    await withDb((dbi) => dbi.put('settings', { key: ACCESS_KEY, value: next }), owner);
    return 'initialized';
  }

  if (noLocalCacheRole(user.role) || isObserverKey(prev)) {
    await withDb(async (dbi) => {
      const tx = dbi.transaction([...DATA_STORES, 'settings'], 'readwrite');
      await Promise.all(DATA_STORES.map((name) => tx.objectStore(name).clear()));
      // Курсор синхронизации — вместе с данными: иначе следующий /sync
      // попросил бы только изменения после старой отметки и не вернул бы
      // очищенное.
      await tx.objectStore('settings').delete(CURSOR_KEY);
      await tx.objectStore('settings').put({ key: ACCESS_KEY, value: next });
      await tx.done;
    }, owner);
    return 'wiped';
  }

  await resetSyncedCache(owner, next);
  return 'cache_reset';
}

/**
 * Сбросить синхронизированный кеш и курсор, сохранив всё неотправленное.
 *
 * Остаются: мутации; записи операций с локальной правкой, пометкой удаления,
 * мутацией в очереди или неотправленным фото (черновики); все фото
 * (неотправленные — единственная копия снимка). Уходят: снимки сервера без локальных правок, документы,
 * справочники и курсор — дальше полная выгрузка под новым доступом.
 *
 * Одна транзакция вместе с записью нового ключа: оборванный на середине сброс
 * повторится при следующем входе, а не оставит кеш под новым ключом.
 */
async function resetSyncedCache(owner: string, nextKey: string): Promise<void> {
  await withDb(async (dbi) => {
    const tx = dbi.transaction(
      [
        'deliveries',
        'shipments',
        'mutations',
        'photos',
        'source_documents',
        'references',
        'settings',
      ],
      'readwrite',
    );
    // Операции, к которым привязано неотправленное: правка в очереди или фото,
    // ждущее отправки (фоновой проход шлёт фото, только когда видит операцию).
    const pendingEntities = new Set(
      (await tx.objectStore('mutations').getAll()).map((m) => m.entityId),
    );
    let photoCursor = await tx.objectStore('photos').openCursor();
    while (photoCursor) {
      if (!photoCursor.value.uploaded) pendingEntities.add(photoCursor.value.deliveryId);
      photoCursor = await photoCursor.continue();
    }
    for (const name of ['deliveries', 'shipments'] as const) {
      const store = tx.objectStore(name);
      let cursor = await store.openCursor();
      while (cursor) {
        const rec = cursor.value;
        const keep = rec.local != null || rec.tombstone || pendingEntities.has(rec.id);
        if (!keep) await cursor.delete();
        cursor = await cursor.continue();
      }
    }
    await tx.objectStore('source_documents').clear();
    await tx.objectStore('references').clear();
    await tx.objectStore('settings').delete(CURSOR_KEY);
    await tx.objectStore('settings').put({ key: ACCESS_KEY, value: nextKey });
    await tx.done;
  }, owner);
}

/**
 * Запомненный фильтр «Объект» (localStorage, общий для всех, кто входил в этом
 * браузере) у наблюдателя сужается до его объектов. Иначе выбор, оставшийся от
 * другого человека, давал бы пустые списки: сервер пересекает фильтр со списком
 * наблюдателя, и чужой объект не вернёт ничего.
 */
export function narrowStickySiteFilter(user: UserDto): void {
  if (user.role !== 'observer') return;
  const allowed = new Set(user.siteIds ?? []);
  const state = useGlobalFiltersStore.getState();
  const next = state.siteIds.filter((id) => allowed.has(id));
  if (next.length !== state.siteIds.length) state.set({ siteIds: next });
}
