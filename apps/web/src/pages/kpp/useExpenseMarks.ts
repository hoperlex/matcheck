import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { message } from 'antd';
import type { DocumentExpensesResponse, ExpenseKind, ExpenseMark } from '@matcheck/contracts';
import { ApiError, api } from '../../services/api';
import { usePermissions } from '../../shared/hooks/usePermissions';
import { dispatcherStateKey } from '../../shared/ui/DispatcherCheckControl';
import { isDispatcherRole } from '../../shared/utils/dispatcherRoles';
import { useAuthStore } from '../../stores/auth';
import { edoItemsQueryKey } from './useDeliveryEdoItems';
import { edoSharedQueryKey } from './useDeliveryEdoShared';
import { RECONCILIATION_SOURCES_KEY } from './useReconciliationSources';

/**
 * Правка вида строк УПД приёмки: «доп. услуга» или «материал» (план
 * temp/upd-additional-expenses, выпуск B3).
 *
 *   PUT …/edo-matches/:matchId/items/:key/expense — одна строка;
 *   PUT …/edo-matches/:matchId/expense-all        — вся УПД («Тип УПД»).
 *
 * Правка — свойство документа, не приёмки: после записи перечитывается всё, что её показывает.
 */

/**
 * Может ли человек править вид строк: те же, кто ставит ② (роль из allow-list маршрутов
 * диспетчера и ячейка «Проверка» по приёмкам) — иначе меню отвечало бы 403.
 */
export function useCanMarkExpenses(): boolean {
  const role = useAuthStore((s) => s.user?.role);
  const { can } = usePermissions();
  return isDispatcherRole(role) && can('operations.deliveries', 'review');
}

export type ExpenseWrite =
  | {
      kind: 'line';
      matchId: string;
      documentVersion: string;
      /** Ключ строки из `expense.key`. */
      key: string;
      /** null — «как определено автоматически». */
      mark: ExpenseMark | null;
    }
  | {
      kind: 'all';
      matchId: string;
      documentVersion: string;
      action: 'expenses' | 'materials' | 'auto';
      /** Вид для действия `expenses`; по умолчанию сервер берёт «Доставка». */
      expenseKind?: ExpenseKind;
    };

/**
 * Что перечитать после записи. Строки этой привязки — активный запрос (карточка открыта).
 * Остальное — свежесть правки там, где её видно:
 *  - состояние ② (причина `only_expenses`, версии правок);
 *  - сверка блока (УПД «только доп. услуги» из неё исключается);
 *  - «Факт по всем» — та же УПД в других приёмках.
 * Строки той же УПД у других приёмок здесь не трогаем: сервер шлёт `delivery_updated` каждой
 * приёмке документа, а открытая карточка перечитывает строки по этому событию и по версии правок
 * (`invalidateEdoItemsOnMarksChange`, `isEdoItemsRefreshableOnUpdate`).
 */
export function refreshAfterExpenseWrite(
  client: QueryClient,
  deliveryId: string,
  matchId: string,
): void {
  void client.invalidateQueries({ queryKey: edoItemsQueryKey(deliveryId, matchId), exact: true });
  void client.invalidateQueries({ queryKey: dispatcherStateKey(deliveryId) });
  void client.invalidateQueries({ queryKey: [RECONCILIATION_SOURCES_KEY, deliveryId] });
  void client.invalidateQueries({ queryKey: edoSharedQueryKey(deliveryId) });
}

function writeExpense(deliveryId: string, write: ExpenseWrite): Promise<DocumentExpensesResponse> {
  const base = `/deliveries/${deliveryId}/edo-matches/${write.matchId}`;
  if (write.kind === 'line') {
    return api.put<DocumentExpensesResponse>(
      `${base}/items/${encodeURIComponent(write.key)}/expense`,
      { documentVersion: write.documentVersion, mark: write.mark },
    );
  }
  return api.put<DocumentExpensesResponse>(`${base}/expense-all`, {
    documentVersion: write.documentVersion,
    action: write.action,
    ...(write.expenseKind ? { kind: write.expenseKind } : {}),
  });
}

/**
 * Запись правки. Успех — `refreshAfterExpenseWrite`. 409 `document_changed` (УПД
 * перераспознали или правку сделали в другой вкладке) — строки перечитываются, диспетчеру
 * сказано повторить правку по свежим строкам.
 */
export function useExpenseMarks(deliveryId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (write: ExpenseWrite) => writeExpense(deliveryId, write),
    onSuccess: (_response, write) => refreshAfterExpenseWrite(client, deliveryId, write.matchId),
    onError: (error, write) => {
      if (error instanceof ApiError && error.status === 409 && error.code === 'document_changed') {
        message.warning('УПД изменилась — строки обновлены. Проверьте их и повторите правку');
        void client.invalidateQueries({
          queryKey: edoItemsQueryKey(deliveryId, write.matchId),
          exact: true,
        });
        void client.invalidateQueries({ queryKey: dispatcherStateKey(deliveryId) });
        return;
      }
      message.error(error instanceof Error ? error.message : 'Не удалось сохранить правку');
    },
  });
}
