/**
 * Фильтр «Тип» «Истории поступлений» (1c): четыре вида строк. Старые адреса
 * (type=intake|shipment|all) не меняют смысла, а целая сторона уходит на сервер
 * прежним запросом — новое сочетание идёт параметром kinds.
 */
import { describe, expect, it } from 'vitest';
import { movementTypeQuery, readMaterialsFilters, typesParam } from './materialsFilters';

const types = (search: string) =>
  readMaterialsFilters(new URLSearchParams(search), () => null).types;

describe('фильтр «Тип» журнала', () => {
  it('без параметра — всё поступившее, запрос как раньше', () => {
    expect(types('')).toEqual(['intake', 'intake_transfer']);
    expect(movementTypeQuery(types(''))).toEqual({ type: 'intake' });
    expect(typesParam(types(''))).toBeNull();
  });

  it('старые адреса: сторона целиком, all — всё', () => {
    expect(types('type=shipment')).toEqual(['shipment', 'shipment_transfer']);
    expect(movementTypeQuery(types('type=shipment'))).toEqual({ type: 'shipment' });
    expect(types('type=intake,shipment')).toHaveLength(4);
    expect(movementTypeQuery(types('type=intake,shipment'))).toEqual({});
    expect(types('type=all')).toEqual([]);
    expect(movementTypeQuery([])).toEqual({});
    expect(types('type=мусор')).toEqual(['intake', 'intake_transfer']);
  });

  it('новые сочетания — параметр kinds и адрес, который читается обратно', () => {
    const picked = ['intake', 'shipment_transfer'] as const;
    expect(movementTypeQuery([...picked])).toEqual({ kinds: 'intake,shipment_transfer' });
    const param = typesParam([...picked])!;
    expect(param).toBe('intake_plain,shipment_transfer');
    expect(types(`type=${param}`)).toEqual([...picked]);
    expect(typesParam(['shipment', 'shipment_transfer'])).toBe('shipment');
    expect(typesParam([])).toBe('all');
  });
});
