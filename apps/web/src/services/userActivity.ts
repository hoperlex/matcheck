/**
 * Последнее действие человека во вкладке.
 *
 * Сервер продлевает SSO-сессию, только пока человек работает: refresh несёт
 * заголовок `x-matcheck-idle-sec` (сколько секунд вкладка простаивает), и при
 * долгом простое отвечает `sso_idle` — не разлогин, а пауза до первого
 * действия (services/session.ts). Парольные сессии заголовок игнорируют.
 *
 * Здесь нет таймеров и ожиданий: модуль только запоминает время и зовёт
 * подписчиков. Продление после простоя запускает подписчик — вне замков
 * refresh и фото.
 */

let lastActivityAt = Date.now();
const listeners = new Set<() => void>();

/** Сколько целых секунд человек ничего не делал во вкладке. */
export function idleSeconds(now: number = Date.now()): number {
  return Math.max(0, Math.floor((now - lastActivityAt) / 1000));
}

/** Отметить действие человека и сообщить подписчикам. */
export function noteUserActivity(now: number = Date.now()): void {
  lastActivityAt = now;
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // Подписчик не должен ломать обработку события ввода.
    }
  }
}

export function onUserActivity(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Для тестов: задать момент последнего действия без вызова подписчиков. */
export function setLastActivityForTest(at: number): void {
  lastActivityAt = at;
}

// Действия, которые считаем присутствием человека. Движение мыши — тоже:
// человек читает таблицу, ничего не нажимая. Частые события прореживаем —
// подписчикам хватает одного сигнала в секунду.
const THROTTLE_MS = 1_000;
let lastSignalAt = 0;

function onDomActivity(): void {
  const now = Date.now();
  if (now - lastSignalAt < THROTTLE_MS) {
    lastActivityAt = now;
    return;
  }
  lastSignalAt = now;
  noteUserActivity(now);
}

if (typeof window !== 'undefined') {
  const opts: AddEventListenerOptions = { capture: true, passive: true };
  for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart', 'mousemove', 'focus']) {
    window.addEventListener(type, onDomActivity, opts);
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) onDomActivity();
  });
}
