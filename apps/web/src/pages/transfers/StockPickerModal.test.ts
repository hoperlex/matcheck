/** «Выбрать из остатков»: строки «у подрядчика» и «на хранении», что выбрать нельзя. */
import { describe, expect, it, vi } from 'vitest';
import type { WarehousePosition } from '@matcheck/contracts';

vi.mock('../../services/api', () => ({ api: {}, ApiError: class extends Error {} }));
const { draftFromPosition, stockKey, stockRows, takenKey } = await import('./StockPickerModal');

const KS = 'contractor:cccccccc-0000-4000-8000-000000000001';
const pos = (patch: Partial<WarehousePosition> = {}): WarehousePosition => ({
  key: 'n:кожух|шт|',
  holder: { holder: KS, kind: 'contractor', id: KS.slice(11), name: 'ООО "КС"', flag: null },
  site: { id: 'a', code: 'Д56', name: 'Дом 56' },
  name: 'Кожух',
  unit: 'шт',
  itemKind: 'material',
  types: [],
  inventoryNumber: null,
  purpose: 'realization',
  qty: '12',
  free: { qty: '7', available: '6' },
  stored: { qty: '5', available: '5' },
  opening: null,
  received: null,
  transferIn: null,
  transferOut: null,
  correction: null,
  inTransit: [],
  shortages: [],
  reserved: '1',
  available: '11',
  ...patch,
});
const brief = (rows: ReturnType<typeof stockRows>) => rows.map((r) => [r.part, r.blocked]);

describe('строки остатков', () => {
  it('со склада — обе части позиции подрядчика; от самого подрядчика — только «у него»', () => {
    expect(brief(stockRows([pos()], true, new Set()))).toEqual([['free', null], ['stored', null]]);
    expect(brief(stockRows([pos()], false, new Set()))).toEqual([['free', null]]);
  });

  it('сдано на хранение без прихода: свободное в минусе не предлагается, хранение — да', () => {
    const p = pos({ qty: '0', free: { qty: '-12', available: '-12' }, stored: { qty: '12', available: '12' } });
    expect(brief(stockRows([p], true, new Set()))).toEqual([['stored', null]]);
  });

  it('нельзя выбрать: уже в заявке, всё занято, подрядчика нет в справочнике', () => {
    const taken = new Set([stockKey(KS, 'n:кожух|шт|', 'stored')]);
    expect(brief(stockRows([pos()], true, taken))).toEqual([['free', null], ['stored', 'Уже в заявке']]);
    const busy = pos({ free: { qty: '7', available: '0' }, stored: { qty: '0', available: '0' } });
    expect(brief(stockRows([busy], true, new Set()))).toEqual([['free', 'Всё уже в других заявках или в пути']]);
    const op = pos({ holder: { ...pos().holder, kind: 'contractor_op' }, stored: { qty: '0', available: '0' } });
    expect(stockRows([op], true, new Set())[0]!.blocked).toMatch(/нет в справочнике/);
  });

  it('строка заявки берёт доступное своей части и помнит, чья она', () => {
    const stored = draftFromPosition(pos(), { part: 'stored', central: true });
    expect(stored).toMatchObject({ qty: '5', holder: KS, fromStorage: true, sourceKey: 'n:кожух|шт|' });
    const free = draftFromPosition(pos());
    expect(free).toMatchObject({ qty: '6', available: '6' });
    expect(free.holder).toBeUndefined();
    // Ключ «уже в заявке» у строк с держателем и без него совпадает с ключом выбора.
    expect(takenKey(stored, 'central')).toBe(stockKey(KS, 'n:кожух|шт|', 'stored'));
    expect(takenKey(free, KS)).toBe(stockKey(KS, 'n:кожух|шт|', 'free'));
  });
});
