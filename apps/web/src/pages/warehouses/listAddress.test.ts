import { describe, expect, it } from 'vitest';
import { clearToolsPatch, patchAddress, readPositions, readToolsState, toolsPatch } from './listAddress';

const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Moscow' });
const read = (qs: string) => readPositions(new URLSearchParams(qs));

describe('адрес списков «Складов»', () => {
  it('единицы — повтором, остальное — как у других списков; null и пусто снимают', () => {
    const next = patchAddress(new URLSearchParams('unit=шт&q=а&page=3&tab=items'), { unit: ['м²', 'л, канистра'], q: null, page: undefined });
    expect(next.getAll('unit')).toEqual(['м²', 'л, канистра']);
    expect([next.get('q'), next.get('page'), next.get('tab')]).toEqual([null, '3', 'items']);
    expect(patchAddress(next, { unit: [] }).has('unit')).toBe(false);
  });

  it('условия и сортировка действуют только там, где есть их столбец', () => {
    const only = 'only=negative,reserved,received';
    expect(read(only)).toMatchObject({ isCurrent: true, only: ['negative', 'reserved'] });
    expect(read(`${only}&date=2026-01-10`)).toMatchObject({ isCurrent: false, only: ['negative'] });
    expect(read(`${only}&from=2026-01-01&to=${today}`)).toMatchObject({ isPeriod: true, only: ['negative', 'received'] });
    expect(read('sort=available').sort).toBe('available');
    expect(read('sort=available&date=2026-01-10').sort).toBeUndefined();
    expect(read('sort=opening').sort).toBeUndefined();
    expect(read('sort=нет_такого&order=desc').sort).toBeUndefined();
  });

  it('воронки людей и объектов: состояние из адреса и обратно; общие с полями — не дублируются', () => {
    const params = new URLSearchParams('f_last=приёмка&f_last=получено&sort=positions&order=desc&site=1');
    expect(readToolsState(params, 'name')).toEqual({
      sort: { key: 'positions', order: 'descend' },
      filters: { last: ['приёмка', 'получено'] },
    });
    expect(readToolsState(new URLSearchParams(), 'name').sort).toEqual({ key: 'name', order: 'ascend' });
    const change = (filters: object, sorter: object, action: 'filter' | 'sort' | 'paginate') =>
      toolsPatch(new Set(['name', 'sites']), {}, filters as never, sorter as never, { action, currentDataSource: [] });
    expect(change({ last: ['приёмка'], out: null, sites: ['x'] }, {}, 'filter')).toEqual({ page: null, f_last: ['приёмка'], f_out: [] });
    expect(change({}, { columnKey: 'out', order: 'descend' }, 'sort')).toEqual({ sort: 'out', order: 'desc', page: null });
    expect(change({}, { columnKey: 'out' }, 'sort')).toEqual({ sort: null, order: null, page: null });
    expect(clearToolsPatch(params)).toEqual({ f_last: null });
  });
});
