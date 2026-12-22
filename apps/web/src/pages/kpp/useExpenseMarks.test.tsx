// @vitest-environment jsdom
/**
 * Запись правки вида строк: что перечитывается после неё.
 *
 * Обещания: строки этой привязки, состояние ②, сверка блока и «Факт по всем» — перечитываются;
 * строки соседних привязок этой приёмки и ЛЮБЫЕ строки других приёмок в кэше не трогаются (не та
 * УПД — лишнее чтение хранилища; строки той же УПД у другой приёмки обновит `delivery_updated`
 * и версия правок); `staleTime: Infinity` строк при этом не меняется.
 */
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../services/api', () => ({ api: {}, ApiError: class extends Error {} }));

const { refreshAfterExpenseWrite } = await import('./useExpenseMarks');

const state = (client: QueryClient, key: readonly unknown[]) => client.getQueryState(key);

describe('refreshAfterExpenseWrite', () => {
  it('сбрасывает строки привязки, ②, сверку и «Факт по всем»; строки чужих приёмок не трогает', () => {
    const client = new QueryClient();
    const keys = {
      thisMatch: ['delivery-edo-items', 'd1', 'm1'],
      siblingMatch: ['delivery-edo-items', 'd1', 'm2'],
      otherDelivery: ['delivery-edo-items', 'd2', 'm9'],
      dispatcher: ['deliveries', 'd1', 'dispatcher'],
      otherDispatcher: ['deliveries', 'd2', 'dispatcher'],
      recon: ['delivery-reconciliation-sources', 'd1', 'rev-7'],
      otherRecon: ['delivery-reconciliation-sources', 'd2', 'rev-1'],
      shared: ['delivery-edo-matches', 'd1', 'shared'],
    };
    for (const key of Object.values(keys)) client.setQueryData(key, { cached: true });

    refreshAfterExpenseWrite(client, 'd1', 'm1');

    expect(state(client, keys.thisMatch)?.isInvalidated).toBe(true);
    expect(state(client, keys.dispatcher)?.isInvalidated).toBe(true);
    expect(state(client, keys.recon)?.isInvalidated).toBe(true);
    expect(state(client, keys.shared)?.isInvalidated).toBe(true);
    // строки другой приёмки (та же УПД или нет — не знаем): не трогаем, их обновит событие приёмки
    expect(state(client, keys.otherDelivery)?.isInvalidated).toBe(false);
    // другая привязка этой приёмки — другая УПД: правка её не касается
    expect(state(client, keys.siblingMatch)?.isInvalidated).toBe(false);
    expect(state(client, keys.otherDispatcher)?.isInvalidated).toBe(false);
    expect(state(client, keys.otherRecon)?.isInvalidated).toBe(false);
  });
});
