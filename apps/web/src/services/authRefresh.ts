// Единый источник обновления access-токена для всего web-клиента.
//
// Раньше refresh дёргали три независимых механизма (bootstrap в AuthProvider,
// проактивный таймер в authScheduler, реактивный 401 в api.ts), каждый со своим
// in-flight guard. Из-за этого два refresh легко уходили с одной и той же
// refresh-cookie одновременно (сон/пробуждение ноутбука, мультивкладка), а сервер
// на каждый /auth/refresh ротирует токен и трактует повторное предъявление уже
// отозванного токена как кражу → инвалидирует ВСЮ сессию (reuse-detection) →
// пользователя выкидывает на логин.
//
// Здесь refresh сведён к одной точке:
//  - единый модульный in-flight дедупит вызовы внутри вкладки;
//  - Web Locks сериализует запрос между вкладками — вторая вкладка стартует
//    refresh только после того, как первая завершилась и её Set-Cookie применился,
//    поэтому каждый refresh видит актуальную cookie и коллизий с ротацией нет.
//
// Таймаут (единый AbortController на ожидание лока И на fetch): без него зависший
// refresh держал бы Web Lock вечно и блокировал refresh во всех вкладках. По
// таймауту — reason:'timeout', sessionDead:false: сессию НЕ убиваем, реактивный
// слой повторит. Ручной AbortController (не AbortSignal.timeout/any): целевой
// клиент — Safari, где AbortSignal.any только с 17.4.

//
// Единый вход su10 добавил исходы (поле `error` тела ответа):
//  - 401 `sso_idle` — вкладка простаивает: НЕ разлогин, продление отложено до
//    первого действия человека (services/session.ts). Сколько секунд простоя —
//    сообщает заголовок x-matcheck-idle-sec (services/userActivity.ts);
//  - 401 `sso_required` | `invalid_refresh` | `no_refresh` — сессия мертва;
//  - 403 `sso_no_access` — в su10 отозван доступ к порталу → /no-access;
//  - 503 `sso_unavailable` | `sso_recheck_pending` (+ Retry-After) — транзиент.

import * as Sentry from '@sentry/react';
import { IDLE_SECONDS_HEADER } from '@matcheck/contracts';
import { CAPABILITIES_HEADER, PORTAL_CAPABILITIES } from './clientCapabilities';
import { idleSeconds } from './userActivity';

const REFRESH_URL = '/api/v1/auth/refresh';
const LOCK_NAME = 'matcheck-auth-refresh';
const REFRESH_TIMEOUT_MS = 10_000;

// Таймаут refresh — редкий и раньше проявлялся вечным спиннером без следа.
// Событие делает следующий инцидент видимым в Sentry, а не только в DevTools.
// stage различает: fetch завис / не дождались чужого Web Lock. No-op без DSN.
function reportRefreshTimeout(stage: 'fetch' | 'lock-wait'): void {
  Sentry.captureMessage('auth_refresh_timeout', {
    level: 'warning',
    tags: { area: 'auth', stage },
  });
}

// Дискриминированный union — вызывающий различает причину неудачи:
//  - sessionDead:true (reason:'unauthorized') — сервер явно сказал «сессия
//    мертва» (401 от /auth/refresh) → пользователя разлогинить;
//  - sessionDead:true (reason:'no_access') — сессия погашена, потому что в su10
//    отозван доступ (403 sso_no_access) → страница «Нет доступа», не вход;
//  - reason:'idle' — простой (401 sso_idle): сессия жива, токен не выдан;
//  - sessionDead:false (timeout/network/rate_limit/server/invalid_response/
//    sso_pending) — транзиент: refresh-cookie ещё валидна, разлогинивать НЕЛЬЗЯ.
export type TransientRefreshReason =
  | 'timeout'
  | 'network'
  | 'rate_limit'
  | 'server'
  | 'invalid_response'
  // 503 sso_unavailable | sso_recheck_pending: сервер перепроверяет доступ в su10.
  | 'sso_pending';

export type RefreshResult =
  | { ok: true; accessToken: string }
  | { ok: false; sessionDead: true; reason: 'unauthorized' }
  | { ok: false; sessionDead: true; reason: 'no_access' }
  | { ok: false; sessionDead: false; reason: 'idle' }
  | {
      ok: false;
      sessionDead: false;
      reason: TransientRefreshReason;
      // Пауза до повтора из Retry-After (503/429), если сервер её прислал.
      retryAfterMs?: number;
    };

/** Поле `error` тела ответа; пустое или нечитаемое тело — null. */
async function errorCodeOf(res: Response): Promise<string | null> {
  try {
    const body = (await res.json()) as { error?: unknown };
    return typeof body?.error === 'string' ? body.error : null;
  } catch {
    return null;
  }
}

function retryAfterMsOf(res: Response): number | undefined {
  const raw = res.headers.get('Retry-After');
  if (!raw) return undefined;
  const sec = Number(raw);
  return Number.isFinite(sec) && sec >= 0 ? Math.round(sec * 1000) : undefined;
}

let inFlight: Promise<RefreshResult> | null = null;

async function doNetworkRefresh(signal: AbortSignal): Promise<RefreshResult> {
  let res: Response;
  try {
    res = await fetch(REFRESH_URL, {
      method: 'POST',
      credentials: 'include',
      signal,
      headers: {
        [CAPABILITIES_HEADER]: PORTAL_CAPABILITIES,
        // Секунды простоя — по ним сервер решает, продлевать ли SSO-сессию.
        [IDLE_SECONDS_HEADER]: String(idleSeconds()),
      },
    });
  } catch (err) {
    // Abort (таймаут) отличаем от прочих сетевых сбоев — оба транзиентны.
    const aborted = err instanceof DOMException && err.name === 'AbortError';
    if (aborted) reportRefreshTimeout('fetch');
    return { ok: false, sessionDead: false, reason: aborted ? 'timeout' : 'network' };
  }
  if (res.ok) {
    try {
      const { accessToken } = (await res.json()) as { accessToken: string };
      if (accessToken) return { ok: true, accessToken };
    } catch {
      /* тело не распарсилось */
    }
    return { ok: false, sessionDead: false, reason: 'invalid_response' };
  }
  // 401 → сессия действительно мертва, кроме простоя; 403 sso_no_access →
  // доступ отозван; 429 → лимит; 503 sso_* → перепроверка; прочее → server.
  if (res.status === 401) {
    const code = await errorCodeOf(res);
    if (code === 'sso_idle') return { ok: false, sessionDead: false, reason: 'idle' };
    return { ok: false, sessionDead: true, reason: 'unauthorized' };
  }
  if (res.status === 403) {
    const code = await errorCodeOf(res);
    if (code === 'sso_no_access') return { ok: false, sessionDead: true, reason: 'no_access' };
    return { ok: false, sessionDead: false, reason: 'server' };
  }
  const retryAfterMs = retryAfterMsOf(res);
  const extra = retryAfterMs !== undefined ? { retryAfterMs } : {};
  if (res.status === 429) return { ok: false, sessionDead: false, reason: 'rate_limit', ...extra };
  if (res.status === 503) {
    const code = await errorCodeOf(res);
    if (code === 'sso_unavailable' || code === 'sso_recheck_pending') {
      return { ok: false, sessionDead: false, reason: 'sso_pending', ...extra };
    }
  }
  return { ok: false, sessionDead: false, reason: 'server', ...extra };
}

async function refreshUnderLock(): Promise<RefreshResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REFRESH_TIMEOUT_MS);
  try {
    // navigator.locks есть во всех современных Chromium/Firefox/Safari 15.4+.
    // signal прерывает И ожидание лока (чужая вкладка зависла), И сам fetch.
    // Fallback (без блокировки) сохраняет single-flight внутри вкладки.
    if (typeof navigator !== 'undefined' && navigator.locks?.request) {
      return await navigator.locks.request(
        LOCK_NAME,
        { mode: 'exclusive', signal: controller.signal },
        () => doNetworkRefresh(controller.signal),
      );
    }
    return await doNetworkRefresh(controller.signal);
  } catch {
    // AbortError от locks.request (не дождались лока за таймаут) — транзиент.
    reportRefreshTimeout('lock-wait');
    return { ok: false, sessionDead: false, reason: 'timeout' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Обновить access-токен. Все вызовы, пришедшие пока запрос в полёте, получают
 * один и тот же промис (один сетевой refresh на вкладку, сериализованный между
 * вкладками через Web Locks). Стор здесь НЕ трогаем — вызывающий код сам решает,
 * что делать с результатом (setAccessToken / expireSession / ретрай).
 */
export function refreshAccessToken(): Promise<RefreshResult> {
  if (!inFlight) {
    inFlight = refreshUnderLock().finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
}
