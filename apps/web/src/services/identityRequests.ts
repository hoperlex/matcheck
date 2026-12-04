import type { IdentityRequestFilter, IdentityRequestListResponse } from '@matcheck/contracts';
import { api } from './api';

/**
 * Заявки на доступ через единый вход su10 (админка). Отдельным модулем, чтобы
 * бейдж вкладки (AdminLayout) не тянул в общий бандл ленивую страницу раздела.
 */
export const IDENTITY_REQUESTS_KEY = ['admin', 'identity-requests'] as const;

export function identityRequestsQueryKey(filter: IdentityRequestFilter) {
  return [...IDENTITY_REQUESTS_KEY, filter] as const;
}

export function fetchIdentityRequests(
  filter: IdentityRequestFilter,
): Promise<IdentityRequestListResponse> {
  return api.get<IdentityRequestListResponse>(`/admin/identity-requests?filter=${filter}`);
}
