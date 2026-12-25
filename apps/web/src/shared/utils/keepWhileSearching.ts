import type { QueryKey } from '@tanstack/react-query';

/**
 * placeholderData для подборов: пока идёт новый поиск, прежний список остаётся на месте (окно
 * показывает его в состоянии загрузки), а не пропадает. Только в пределах той же приёмки и
 * документа — первые `scope` частей ключа: окно живёт между открытиями, и без этой проверки в
 * нём мелькнул бы список другой приёмки.
 */
export function keepWhileSearching(key: QueryKey, scope: number) {
  const scopeOf = (k: QueryKey) => JSON.stringify(k.slice(0, scope));
  return <T>(previous: T | undefined, query?: { queryKey: QueryKey }): T | undefined =>
    query && scopeOf(query.queryKey) === scopeOf(key) ? previous : undefined;
}
