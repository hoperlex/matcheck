/**
 * Продление сессии вкладки и его последствия — в одном месте.
 *
 * refreshAccessToken (authRefresh.ts) только ходит в сеть и стор не трогает.
 * Здесь решается, что делать с исходом, одинаково для всех путей продления:
 * реактивный 401 в api.ts и apiDownload, проактивный таймер authScheduler,
 * пробуждение после простоя.
 *
 * Главное новое — сверка `sub` нового токена с пользователем на экране. Cookie
 * refresh общая для всех вкладок браузера: если в соседней вошёл другой
 * человек, продление молча выдало бы ЕГО токен, и экран первого отправил бы
 * свои правки от чужого имени. Расхождение = смена аккаунта: исходный запрос
 * не повторяем, кэш запросов и стор сбрасываем, база переключается сама
 * (services/localDbOwner.ts), bootstrap проходит заново.
 */

import { useAuthStore } from '../stores/auth';
import { jwtClaims } from '../lib/jwtClaims';
import { refreshAccessToken, type TransientRefreshReason } from './authRefresh';
import { hardNavigate } from './navigation';
import { onUserActivity } from './userActivity';

export type SessionRefreshOutcome =
  | { kind: 'ok'; accessToken: string }
  // В браузере вошёл другой человек — вкладка переключается на него.
  | { kind: 'switched' }
  // Простой: токен сброшен, сессия жива, продление — по первому действию.
  | { kind: 'idle' }
  // Сессия мертва: expireSession() сделан, ProtectedRoute уведёт на вход.
  | { kind: 'dead' }
  // В su10 отозван доступ: вкладка уходит на /no-access.
  | { kind: 'no_access' }
  | { kind: 'transient'; reason: TransientRefreshReason; retryAfterMs?: number };

// ── Смена аккаунта ────────────────────────────────────────────────────────

const accountSwitchListeners = new Set<() => void>();

/** Подписка на смену аккаунта во вкладке (QueryProvider чистит кэш запросов). */
export function onAccountSwitch(listener: () => void): () => void {
  accountSwitchListeners.add(listener);
  return () => accountSwitchListeners.delete(listener);
}

/**
 * Переключить вкладку на того, кто сейчас вошёл в браузере. Повторный вызов,
 * пока переключение идёт (пользователь уже сброшен), ничего не делает.
 */
export function switchAccount(): void {
  const st = useAuthStore.getState();
  if (!st.user) return;
  for (const listener of accountSwitchListeners) {
    try {
      listener();
    } catch {
      // Подписчик не должен мешать переключению.
    }
  }
  st.restartSession();
}

/**
 * Доступ к порталу в su10 отозван — сессия уже погашена сервером. Локальные
 * данные остаются в базе пользователя: вернётся доступ — уйдут от его имени.
 */
export function enterNoAccess(): void {
  useAuthStore.getState().clear();
  hardNavigate('/no-access', { replace: true });
}

// ── Продление ─────────────────────────────────────────────────────────────

/**
 * Продлить сессию вкладки и применить исход к стору.
 *
 * Пользователя запоминаем ДО запроса: ответ мог прийти, когда во вкладке уже
 * сменили аккаунт, и тогда свежий токен нельзя класть в стор — запрос,
 * ждущий продления, повторился бы с ним от имени другого человека.
 */
export async function refreshSession(): Promise<SessionRefreshOutcome> {
  const expectedUser = useAuthStore.getState().user?.id ?? null;
  const r = await refreshAccessToken();
  const st = useAuthStore.getState();
  if (r.ok) {
    const sub = jwtClaims(r.accessToken)?.sub;
    if (expectedUser && sub && sub !== expectedUser) {
      switchAccount();
      return { kind: 'switched' };
    }
    if (expectedUser && st.user?.id !== expectedUser) return { kind: 'switched' };
    st.setAccessToken(r.accessToken);
    return { kind: 'ok', accessToken: r.accessToken };
  }
  if (r.reason === 'no_access') {
    enterNoAccess();
    return { kind: 'no_access' };
  }
  if (r.sessionDead) {
    st.expireSession();
    return { kind: 'dead' };
  }
  if (r.reason === 'idle') {
    // Сессия жива — пользователя не трогаем, только токен.
    if (st.user) st.markIdle();
    return { kind: 'idle' };
  }
  return { kind: 'transient', reason: r.reason, retryAfterMs: r.retryAfterMs };
}

// ── Пробуждение после простоя ─────────────────────────────────────────────

const resumeListeners = new Set<() => void>();

/** Подписка на «вкладка снова в работе после простоя» (тик синхронизации). */
export function onSessionResumed(listener: () => void): () => void {
  resumeListeners.add(listener);
  return () => resumeListeners.delete(listener);
}

// Пауза между попытками пробуждения: движение мыши сигналит раз в секунду, и
// при лежащей сети каждое — новый refresh.
const RESUME_COOLDOWN_MS = 5_000;
let resuming: Promise<void> | null = null;
let lastResumeAttemptAt = 0;

/**
 * Первое действие человека после простоя продлевает сессию. Вызывается из
 * обработчика активности — вне замков refresh и фото, поэтому ни один запрос
 * не ждёт пробуждения внутри себя.
 */
export function resumeFromIdle(now: number = Date.now()): Promise<void> | null {
  const st = useAuthStore.getState();
  if (!st.idle || !st.user) return null;
  if (resuming) return resuming;
  if (now - lastResumeAttemptAt < RESUME_COOLDOWN_MS) return null;
  lastResumeAttemptAt = now;
  resuming = (async () => {
    const r = await refreshSession();
    if (r.kind !== 'ok') return;
    for (const listener of resumeListeners) {
      try {
        listener();
      } catch {
        // Подписчик не должен мешать остальным.
      }
    }
  })().finally(() => {
    resuming = null;
  });
  return resuming;
}

/** Для тестов: сбросить паузу между попытками пробуждения. */
export function resetResumeCooldownForTest(): void {
  lastResumeAttemptAt = 0;
}

onUserActivity(() => {
  void resumeFromIdle();
});
