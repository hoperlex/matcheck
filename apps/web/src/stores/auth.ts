import { create } from 'zustand';
import type { UserDto } from '@matcheck/contracts';
import { jwtClaims } from '../lib/jwtClaims';

type AuthState = {
  accessToken: string | null;
  user: UserDto | null;
  sessionExpired: boolean;
  /**
   * Продление отложено: вкладка простаивала, и сервер ответил на refresh
   * `sso_idle`. Токена нет, но сессия жива — первое действие человека продлит
   * её (services/session.ts). Пока `idle`, запросы сразу получают транзиентную
   * ApiError(0, 'idle'), синхронизация, поток событий и опрос прав стоят.
   */
  idle: boolean;
  /**
   * `sid` сессии вкладки из access-JWT. Нужен для выхода: сервер гасит только
   * эту сессию и отвечает 409, если в браузере уже вошёл другой. Переживает
   * простой (токен в это время сброшен).
   */
  sessionId: string | null;
  /** Счётчик перезапусков bootstrap: смена значения — AuthProvider входит заново. */
  bootEpoch: number;
  setAccessToken: (token: string | null) => void;
  setUser: (user: UserDto | null) => void;
  setAuth: (token: string, user: UserDto) => void;
  clear: () => void;
  expireSession: () => void;
  /** Ответ `sso_idle`: токен сбросить, сессию и пользователя оставить. */
  markIdle: () => void;
  /**
   * В соседней вкладке вошёл другой человек: забыть пользователя и пройти
   * bootstrap заново. Отличается от clear() тем, что не ведёт на /login.
   */
  restartSession: () => void;
};

function sidOf(token: string | null): string | null {
  return jwtClaims(token)?.sid ?? null;
}

export const useAuthStore = create<AuthState>((set) => ({
  accessToken: null,
  user: null,
  sessionExpired: false,
  idle: false,
  sessionId: null,
  bootEpoch: 0,
  setAccessToken: (accessToken) =>
    set((s) =>
      accessToken
        ? { accessToken, idle: false, sessionId: sidOf(accessToken) ?? s.sessionId }
        : { accessToken },
    ),
  setUser: (user) => set({ user }),
  setAuth: (accessToken, user) =>
    set({ accessToken, user, sessionExpired: false, idle: false, sessionId: sidOf(accessToken) }),
  clear: () =>
    set({ accessToken: null, user: null, sessionExpired: false, idle: false, sessionId: null }),
  expireSession: () =>
    set({ accessToken: null, user: null, sessionExpired: true, idle: false, sessionId: null }),
  markIdle: () => set({ accessToken: null, idle: true }),
  restartSession: () =>
    set((s) => ({
      accessToken: null,
      user: null,
      sessionExpired: false,
      idle: false,
      sessionId: null,
      bootEpoch: s.bootEpoch + 1,
    })),
}));
