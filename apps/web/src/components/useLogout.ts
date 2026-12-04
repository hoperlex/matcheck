import { useCallback, useRef, useState } from 'react';
import { useNavigate, type NavigateFunction } from 'react-router-dom';
import { useAuthStore } from '../stores/auth';
import { currentSessionId, requestLogout, type LogoutOutcome } from '../services/logout';
import { hardNavigate } from '../services/navigation';
import { switchAccount } from '../services/session';

/**
 * Применить подтверждённый исход выхода к вкладке.
 *  - done: локально выходим; SSO-сессия — дальше выход из su10 (полная
 *    навигация на endSessionUrl), парольная — /login;
 *  - session_changed: в браузере уже другой человек — переключаемся на него,
 *    в su10 не уходим.
 */
export function finishLogout(r: LogoutOutcome, navigate: NavigateFunction): void {
  if (r.kind === 'session_changed') {
    switchAccount();
    return;
  }
  if (r.kind !== 'done') return;
  useAuthStore.getState().clear();
  if (r.endSessionUrl) hardNavigate(r.endSessionUrl);
  // «Вы вышли» без автоперехода в su10: в режиме keycloak страница входа
  // иначе сразу увела бы на su10. В режиме password страница та же, что раньше.
  else navigate('/login?state=logged_out', { replace: true });
}

/**
 * Выход с повторами (services/logout.ts). `sid` сессии фиксируется при первой
 * попытке и переиспользуется в «Повторить»: если за это время в браузере
 * вошёл кто-то другой, сервер ответит 409, а не погасит его сессию.
 */
export function useLogout(): {
  // Запрос выхода в полёте (с повторами).
  pending: boolean;
  // Сервер выход так и не подтвердил — «Выход не завершён».
  failed: boolean;
  logout: (opts?: { everywhere?: boolean }) => Promise<void>;
  retry: () => Promise<void>;
} {
  const navigate = useNavigate();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const sidRef = useRef<string | null | undefined>(undefined);
  const everywhereRef = useRef(false);
  const busy = useRef(false);

  const run = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    if (sidRef.current === undefined) sidRef.current = currentSessionId();
    setPending(true);
    let r: LogoutOutcome;
    try {
      r = await requestLogout({ sessionId: sidRef.current, everywhere: everywhereRef.current });
    } finally {
      busy.current = false;
      setPending(false);
    }
    if (r.kind === 'not_confirmed') {
      setFailed(true);
      return;
    }
    sidRef.current = undefined;
    setFailed(false);
    finishLogout(r, navigate);
  }, [navigate]);

  const logout = useCallback(
    async (opts?: { everywhere?: boolean }) => {
      everywhereRef.current = opts?.everywhere === true;
      await run();
    },
    [run],
  );

  return { pending, failed, logout, retry: run };
}
