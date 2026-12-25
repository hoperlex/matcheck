/** Прежний список подбора остаётся только на время нового поиска в той же приёмке и документе. */
import { describe, expect, it } from 'vitest';
import { keepWhileSearching } from './keepWhileSearching';

describe('keepWhileSearching', () => {
  const list = { items: [1] };
  const keep = keepWhileSearching(['candidates', 'd1', null, 'новый поиск', 20], 3);

  it('сменились поиск или страница — прежний список остаётся', () => {
    expect(keep(list, { queryKey: ['candidates', 'd1', null, '', 0] })).toBe(list);
  });

  it('другая приёмка, другой документ или первый запрос — не показывается', () => {
    expect(keep(list, { queryKey: ['candidates', 'd2', null, 'новый поиск', 20] })).toBeUndefined();
    expect(keep(list, { queryKey: ['candidates', 'd1', 'doc', 'новый поиск', 20] })).toBeUndefined();
    expect(keep(undefined, undefined)).toBeUndefined();
  });
});
