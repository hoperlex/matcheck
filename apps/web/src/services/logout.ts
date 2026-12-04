/**
 * Выход из портала.
 *
 * Сервер гасит только сессию, из которой начат выход: веб передаёт её `sid`
 * (из access-JWT вкладки, запоминается между повторами). Исходы:
 *  - 200 `{ ok, endSessionUrl? }` — сессия погашена. Если она была SSO, дальше
 *    выход из su10 (`endSessionUrl`, полная навигация), иначе — /login;
 *  - 409 `session_changed` — в браузере уже вошёл другой человек: ничего не
 *    погашено, в su10 НЕ уходим (вышли бы его), вкладка переключается на него;
 *  - 401 — сервер сессию не знает (уже погашена, cookie нет): выходим локально;
 *  - сеть, таймаут, 5xx, 429 — до трёх попыток. Не подтвердилось — «Выход не
 *    завершён» и в su10 не уходим: иначе su10 закрылся бы, а сессия портала
 *    осталась бы жива на общем компьютере.
 *
 * Голый fetch, а не api.ts: тот на 401 пошёл бы продлевать сессию, которую мы
 * как раз гасим.
 */

import { useAuthStore } from '../stores/auth';
import { jwtClaims } from '../lib/jwtClaims';
import { CAPABILITIES_HEADER, PORTAL_CAPABILITIES } from './clientCapabilities';

const LOGOUT_URL = '/api/v1/auth/logout';
const TIMEOUT_MS = 10_000;
const DEFAULT_DELAYS_MS = [1_000, 2_000] as const;

export type LogoutOutcome =
  | { kind: 'done'; endSessionUrl?: string }
  | { kind: 'session_changed' }
  | { kind: 'not_confirmed' };

type Attempt = LogoutOutcome | { kind: 'retry' };

/** sid сессии вкладки: из стора (переживает простой) или из текущего токена. */
export function currentSessionId(): string | null {
  const st = useAuthStore.getState();
  return st.sessionId ?? jwtClaims(st.accessToken)?.sid ?? null;
}

async function attemptLogout(sessionId: string | null, everywhere: boolean): Promise<Attempt> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    [CAPABILITIES_HEADER]: PORTAL_CAPABILITIES,
  };
  // Bearer — если токен ещё жив: сервер сверит его sid с sessionId. Истёкший
  // не шлём, сессию опознаёт refresh-cookie.
  const token = useAuthStore.getState().accessToken;
  const exp = jwtClaims(token)?.exp;
  if (token && (exp === undefined || exp * 1000 > Date.now() + 5_000)) {
    headers.Authorization = `Bearer ${token}`;
  }
  const body: { sessionId?: string; everywhere?: boolean } = {};
  if (sessionId) body.sessionId = sessionId;
  if (everywhere) body.everywhere = true;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(LOGOUT_URL, {
      method: 'POST',
      credentials: 'include',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch {
    return { kind: 'retry' };
  } finally {
    clearTimeout(timer);
  }

  if (res.ok) {
    let endSessionUrl: string | undefined;
    try {
      const json = (await res.json()) as { endSessionUrl?: unknown };
      // Только путь своего сайта: `//host` и `/\host` браузер понял бы как
      // чужой адрес.
      const url = json?.endSessionUrl;
      if (typeof url === 'string' && /^\/(?![/\\])/.test(url)) endSessionUrl = url;
    } catch {
      /* тело не обязательно */
    }
    return { kind: 'done', endSessionUrl };
  }
  if (res.status === 409) {
    let code: unknown = null;
    try {
      code = ((await res.json()) as { error?: unknown })?.error;
    } catch {
      /* ignore */
    }
    if (code === 'session_changed') return { kind: 'session_changed' };
    return { kind: 'not_confirmed' };
  }
  if (res.status === 401) return { kind: 'done' };
  if (res.status === 429 || res.status >= 500) return { kind: 'retry' };
  // Прочие 4xx (403 csrf_origin, 400) — сервер отказал: сессия жива.
  return { kind: 'not_confirmed' };
}

/**
 * Попросить сервер погасить сессию `sessionId`. До трёх попыток на сетевых и
 * серверных сбоях; паузы — `delaysMs` (в тестах — нули).
 */
export async function requestLogout(opts: {
  sessionId: string | null;
  everywhere?: boolean;
  delaysMs?: readonly number[];
}): Promise<LogoutOutcome> {
  const delays = opts.delaysMs ?? DEFAULT_DELAYS_MS;
  for (let i = 0; i <= delays.length; i += 1) {
    const r = await attemptLogout(opts.sessionId, opts.everywhere === true);
    if (r.kind !== 'retry') return r;
    if (i < delays.length) await new Promise((resolve) => setTimeout(resolve, delays[i]));
  }
  return { kind: 'not_confirmed' };
}
