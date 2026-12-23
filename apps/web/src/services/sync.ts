import type { SyncDeltaResponse, UserDto } from '@matcheck/contracts';
import { api } from './api';
import { upsertServerSnapshot } from './deliveries';
import { upsertServerSnapshot as upsertShipmentSnapshot } from './shipments';
import { pushPendingMutations, withQueueLock } from './mutationQueue';
import { getDbOwner, getSetting, setSetting, withDb } from '../lib/db';
import { useAuthStore } from '../stores/auth';
import { retryPendingUploads } from './photoPipeline';
import { localCacheEnabled, noLocalCacheRole } from '../lib/localCache';
import { isSessionHold } from './sessionHold';
import { onSessionResumed } from './session';

const CURSOR_KEY = 'sync_cursor';

/**
 * Роли, которым сервер отдаёт GET /api/v1/sync. Зеркалит allow-list на роуте
 * (`app.authorize('admin', 'manager', 'inspector_kpp')` в
 * apps/api/src/routes/sync.ts) — contractor и monitor получают там 403.
 *
 * Запрашивать дельту для запрещённой роли бессмысленно вдвойне: каждый запрос
 * тратит аутентификацию и оставляет запись в unauthorized_access_log, а данных
 * всё равно не приносит. На ОТПРАВКУ правок и фото этот список не влияет —
 * см. syncLoopNeededForRole.
 */
const SYNC_ROLES: readonly UserDto['role'][] = ['admin', 'manager', 'inspector_kpp'];

/** Отдаёт ли сервер роли дельту GET /api/v1/sync. */
export function syncAvailableForRole(role: UserDto['role'] | undefined): boolean {
  return role !== undefined && SYNC_ROLES.includes(role);
}

/**
 * Нужен ли роли фоновый проход: он есть у всех, у кого есть локальная база, —
 * правки и фото в ней ждут отправки независимо от доступа к /sync. Монитору
 * дельта закрыта, но приёмки и фото он создаёт: пока цикл зависел от /sync,
 * фото, добавленные до первого «Сохранить», навсегда оставались в браузере.
 */
export function syncLoopNeededForRole(role: UserDto['role'] | undefined): boolean {
  return role !== undefined && !noLocalCacheRole(role);
}

export async function pullSync(): Promise<void> {
  // Курсор и дельта — одного и того же пользователя: база фиксируется до
  // запроса, и ответ ложится только в неё (запоздалый ответ после смены
  // аккаунта отбрасывается — LocalDbOwnerError из withDb).
  const owner = getDbOwner();
  if (!owner) return;
  const cursor = await getSetting<string>(CURSOR_KEY, owner);
  const qs = cursor ? `?since=${encodeURIComponent(cursor)}` : '';
  const res = await api.get<SyncDeltaResponse>(`/sync${qs}`, { asUser: owner });
  // Ответ мог прийти после смены пользователя или роли во вкладке: наблюдатель
  // локальной базой не пользуется, и запоздалая дельта прежнего доступа не
  // должна туда лечь (lib/localCache.ts).
  if (!localCacheEnabled()) return;
  if (getDbOwner() !== owner) return;
  await upsertServerSnapshot(res.deliveries, owner);
  await upsertShipmentSnapshot(res.shipments, owner);

  await withDb(async (dbi) => {
    const tx = dbi.transaction(['source_documents', 'references'], 'readwrite');
    for (const sd of res.sourceDocuments) {
      await tx.objectStore('source_documents').put(sd);
    }
    for (const cp of res.counterparties) {
      await tx.objectStore('references').put({ ...cp, kind: 'counterparty' });
    }
    for (const m of res.materials) {
      await tx.objectStore('references').put({ ...m, kind: 'material' });
    }
    for (const s of res.sites) {
      await tx.objectStore('references').put({ ...s, kind: 'site' });
    }
    await tx.done;
  }, owner);
  await setSetting(CURSOR_KEY, res.serverNow, owner);
}

/**
 * Идущий проход. Параллельный вызов ПРИСОЕДИНЯЕТСЯ к нему и дожидается конца:
 * прежний вариант возвращался мгновенно, и вызывающий не мог отличить «синк
 * отработал» от «синк даже не начинался». Отправку конкретной мутации ждёт
 * flushMutation (services/mutationQueue.ts).
 */
let running: Promise<void> | null = null;

export function runSync(): Promise<void> {
  if (running) return running;
  const started = withQueueLock(async () => {
    // Нет токена (вход не завершён, сессия кончилась) или вкладка простаивает —
    // правки ждут в базе; первое действие человека продлит сессию и запустит
    // проход (onSessionResumed ниже).
    const auth = useAuthStore.getState();
    if (!auth.accessToken || auth.idle) return;
    try {
      await pushPendingMutations();
      // Получение дельты не должно решать судьбу отправки: роли без /sync её
      // пропускают, а сбой (5xx, сеть) не отменяет отправку фото ниже.
      if (syncAvailableForRole(auth.user?.role)) {
        try {
          await pullSync();
        } catch (err) {
          if (isSessionHold(err)) throw err;
          console.warn('sync pull failed', err);
        }
      }
      // После push часть фото может быть готова к загрузке
      // (delivery теперь существует на сервере — /photos/presign не даст 404).
      await retryPendingUploads();
    } catch (err) {
      if (isSessionHold(err)) {
        // Сессия кончилась (store уже помечен expireSession(), ProtectedRoute
        // редиректит), простой или смена аккаунта — повторять sync незачем.
        return;
      }
      console.warn('sync failed', err);
    }
  }).finally(() => {
    running = null;
  });
  running = started;
  return started;
}

let intervalHandle: number | null = null;

export function startSyncLoop(intervalMs = 60_000): () => void {
  if (intervalHandle) clearInterval(intervalHandle);
  void runSync();
  intervalHandle = window.setInterval(() => {
    // Периодический тик — только для видимой вкладки. GET /api/v1/sync стоит
    // ~20 последовательных SELECT'ов, и забытая открытая вкладка гоняла их
    // каждую минуту весь рабочий день, ничего не показывая пользователю.
    // Возврат к вкладке закрывает onVisibility ниже: данные освежаются сразу,
    // как на вкладку посмотрят, поэтому пропуск тиков не «отстаёт» видимо.
    if (document.visibilityState !== 'visible') return;
    void runSync();
  }, intervalMs);

  const onOnline = () => void runSync();
  const onVisibility = () => {
    if (document.visibilityState === 'visible') void runSync();
  };
  window.addEventListener('online', onOnline);
  document.addEventListener('visibilitychange', onVisibility);
  // Вкладка вышла из простоя (сессия продлена первым действием) — сразу тик.
  const offResumed = onSessionResumed(() => void runSync());

  return () => {
    if (intervalHandle) clearInterval(intervalHandle);
    intervalHandle = null;
    window.removeEventListener('online', onOnline);
    document.removeEventListener('visibilitychange', onVisibility);
    offResumed();
  };
}
