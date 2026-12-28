import { useQuery } from '@tanstack/react-query';
import { transfersApi, transfersKeys } from '../../services/transfers';
import { useAuthStore } from '../../stores/auth';

/**
 * Живых событий (/events) у «Пользователя» и «Мониторинга» нет: перемещения у них
 * перечитываются раз в минуту и при возврате на вкладку браузера. Остальным список
 * обновляет событие.
 */
export function useTransfersRefetchInterval(): number | false {
  const role = useAuthStore((s) => s.user?.role);
  return role === 'member' || role === 'monitor' ? 60_000 : false;
}

/** Сколько перемещений ждут подтверждения этим пользователем: вкладка и меню. */
export function useAwaitingMyApproval(enabled: boolean): number {
  const refetchInterval = useTransfersRefetchInterval();
  const q = useQuery({
    queryKey: transfersKeys.list({ bucket: 'active', limit: 1 }),
    queryFn: () => transfersApi.list({ bucket: 'active', limit: 1 }),
    enabled,
    staleTime: 30_000,
    refetchInterval,
  });
  return q.data?.awaitingMyApproval ?? 0;
}
