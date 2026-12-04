import { useQuery } from '@tanstack/react-query';
import { ReconciliationSourcesSchema, type ReconciliationSources } from '@matcheck/contracts';
import { api } from '../../services/api';

/**
 * Префикс ключа источников сверки. SSE-инвалидация (services/invalidation.ts)
 * сбрасывает его по `delivery_updated` и `source_document_updated`: сверку
 * меняют и сама приёмка (статус, привязки, факт соседей по общей УПД), и
 * повторное распознавание документа.
 */
export const RECONCILIATION_SOURCES_KEY = 'delivery-reconciliation-sources';

export const reconciliationSourcesQueryKey = (deliveryId: string | null, revision: string) =>
  [RECONCILIATION_SOURCES_KEY, deliveryId, revision] as const;

/**
 * Источники сверки строк УПД в карточке приёмки
 * (`GET /deliveries/:id/reconciliation-sources`): строки распознанного
 * документа, фото, более полная загрузка того же УПД и ЭДО (только при праве).
 *
 * Выводов сервер не считает: их считает `reconcileDocument` в браузере по
 * текущей форме — иначе рядом с только что набранным фактом висели бы выводы
 * по сохранённому.
 *
 * `revision` — отпечаток карточки (updatedAt, документы, привязки ЭДО). Он в
 * ключе запроса: опрос карточки раз в 5 с увидит изменение и при молчащем
 * SSE, и источники перечитаются. Пока идёт перечитка, на экране прежний ответ
 * той же приёмки — колонки не мигают.
 *
 * Ответ проверяется схемой: старый сервер (маршрута ещё нет), отказ по правам
 * или чужой формат — это `null`, и карточка остаётся ровно прежней. Повторов
 * нет: сверка — подсказка, а не данные, ради которых стоит ждать.
 */
export function useReconciliationSources(
  deliveryId: string | null,
  opts: { enabled: boolean; revision: string },
): ReconciliationSources | null {
  const query = useQuery({
    queryKey: reconciliationSourcesQueryKey(deliveryId, opts.revision),
    queryFn: async () => {
      const raw = await api.get<unknown>(`/deliveries/${deliveryId}/reconciliation-sources`);
      const parsed = ReconciliationSourcesSchema.safeParse(raw);
      if (!parsed.success) throw new Error('reconciliation-sources: неожиданный формат ответа');
      return parsed.data;
    },
    enabled: !!deliveryId && opts.enabled,
    // Прежний ответ — только своей приёмки: при переходе к другой карточке
    // чужая сверка не должна мелькнуть ни на миг.
    placeholderData: (prev, prevQuery) =>
      prevQuery?.queryKey[1] === deliveryId ? prev : undefined,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
  if (!opts.enabled || !deliveryId) return null;
  return query.data ?? null;
}
