/**
 * Сортировка строк по справочнику «Категории материалов» (бета, план
 * `temp/material-groups/plan.md`, ред. 7, разделы 6–8; два захода — `plan-two-pass.md`,
 * ред. 3): `POST /sorting/run` и настройка «включена» из `GET /admin/settings`.
 *
 * Ничего не сохраняется: ответ живёт только в состоянии мутации окна и пропадает с его
 * закрытием. Вызов — по нажатию, без повторов (у мутаций react-query повторов нет).
 */
import { useMutation, useQuery } from '@tanstack/react-query';
import type { AppSettings, SortingRunRequest, SortingRunResponse } from '@matcheck/contracts';
import { useAuthStore } from '../stores/auth';
import { api } from './api';

/**
 * Документ до 25 строк — до двух последовательных вызовов Decisions: заход 1 (категории), затем
 * заход 2 (подкатегории); у сервера до 60 с на попытку, с повторами на 429/5xx. Длинный
 * документ — по частям. Дефолтные 20 с оборвали бы штатный ответ; обычный ответ — секунды.
 *
 * 300 с остаются и после перехода на два захода (план `temp/material-groups/plan-two-pass.md`,
 * ред. 3, раздел 10): в худшем случае, когда оба захода исчерпали повторы, часть занимает
 * ~400 с — окно покажет таймаут, «Перезапустить» повторит запрос. Не поднимаем: ответ может
 * обрезать и обратный прокси боевого домена.
 */
export const SORTING_TIMEOUT_MS = 300_000;

/** Тот же ключ, что у страницы «Настройки»: настройки берутся из общего кэша. */
export const APP_SETTINGS_KEY = ['admin-settings'] as const;

/**
 * Роли, которым открыта сортировка: только admin (решение владельца 08.12 — «Группы (бета)» —
 * пробный прогон, менеджеру его не показываем; сервер остальным отвечает 403).
 */
export function canUseSorting(role: string | null | undefined): boolean {
  return role === 'admin';
}

/**
 * Включена ли сортировка в «Настройках». Пока настройки не пришли или не загрузились —
 * `false`: кнопки не показываются. `enabled: false` — запроса нет (роль без доступа к
 * настройкам получила бы 403).
 */
export function useSortingEnabled(enabled = true): boolean {
  const q = useQuery({
    queryKey: APP_SETTINGS_KEY,
    queryFn: () => api.get<AppSettings>('/admin/settings'),
    enabled,
  });
  return enabled && q.data?.sortingEnabled === true;
}

/**
 * `POST /sorting/run`. У admin — с `?debug=1` (вкладка «Отладка»); любая другая роль поля
 * `debug` не получает, даже если бы передала флаг (а сам маршрут им закрыт — см. `canUseSorting`).
 */
export function useSortingRun() {
  const role = useAuthStore((s) => s.user?.role ?? null);
  const path = role === 'admin' ? '/sorting/run?debug=1' : '/sorting/run';
  return useMutation({
    mutationFn: (body: SortingRunRequest) =>
      api.post<SortingRunResponse>(path, body, { timeoutMs: SORTING_TIMEOUT_MS }),
  });
}
