import { useQuery } from '@tanstack/react-query';
import type { AuthConfigResponse } from '@matcheck/contracts';
import { api } from './api';

/**
 * Режим входа портала (`GET /api/v1/public/auth-config`): пароль, оба входа
 * или только единый вход su10, готов ли su10 и адрес его кабинета.
 *
 * Не ответил сервер (или старый API без маршрута) — считаем режим парольным:
 * так страница входа выглядит ровно как до единого входа, а сервер всё равно
 * сам скажет `sso_only`, если пароль для офиса закрыт.
 */
export const PASSWORD_ONLY_CONFIG: AuthConfigResponse = {
  mode: 'password',
  ssoReady: false,
  accountUrl: null,
};

export const AUTH_CONFIG_QUERY_KEY = ['public', 'auth-config'] as const;

export async function fetchAuthConfig(): Promise<AuthConfigResponse> {
  try {
    const res = await api.get<AuthConfigResponse>('/public/auth-config', { timeoutMs: 8_000 });
    if (res && (res.mode === 'password' || res.mode === 'mixed' || res.mode === 'keycloak')) {
      return {
        mode: res.mode,
        ssoReady: res.ssoReady === true,
        accountUrl: typeof res.accountUrl === 'string' ? res.accountUrl : null,
      };
    }
  } catch {
    /* см. комментарий к PASSWORD_ONLY_CONFIG */
  }
  return PASSWORD_ONLY_CONFIG;
}

/** Режим входа для страниц. `config` — null, пока ответ не пришёл. */
export function useAuthConfig(): { config: AuthConfigResponse | null } {
  const q = useQuery({
    queryKey: AUTH_CONFIG_QUERY_KEY,
    queryFn: fetchAuthConfig,
    // Режим меняется переменной окружения и пересозданием API — редко.
    staleTime: 5 * 60_000,
    retry: false,
  });
  return { config: q.data ?? null };
}

/** Включён ли единый вход (оба входа или только su10). */
export function ssoEnabled(config: AuthConfigResponse | null): boolean {
  return !!config && config.mode !== 'password';
}
