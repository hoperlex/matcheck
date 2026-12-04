import { setDbOwner } from '../lib/db';
import { useAuthStore } from '../stores/auth';

/**
 * Владелец локальной базы (IndexedDB) — пользователь вкладки.
 *
 * Подписка синхронная: база переключается в тот же момент, когда в сторе
 * меняется пользователь, — раньше, чем экран нового человека успеет в неё
 * заглянуть. Выход и смена аккаунта (user → null) закрывают прежнюю базу.
 *
 * Активируется импортом модуля (его делает AuthProvider.tsx), как и
 * authScheduler/permissionsScheduler.
 */
setDbOwner(useAuthStore.getState().user?.id ?? null);
useAuthStore.subscribe((state, prev) => {
  const next = state.user?.id ?? null;
  if (next !== (prev.user?.id ?? null)) setDbOwner(next);
});
