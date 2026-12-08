/**
 * Окно RD, Э3б: ограничитель извлечения OpenRouter (`or-limiter.ts`) — одна активная задача,
 * очередь из двух, всё сверх — `LimiterBusyError`; бронь отделена от ожидания слота.
 */
import { describe, expect, it } from 'vitest';
import { LimiterBusyError, rdOrSlot, reserveRdOrSlot } from '../src/domain/rd/or-limiter.js';

const gate = () => {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
};
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

describe('ограничитель извлечения OR', () => {
  it('одна активная, две в очереди, четвёртая — LimiterBusyError; потом всё освобождается', async () => {
    const g = gate();
    const order: number[] = [];
    const run = (n: number) =>
      rdOrSlot(async () => {
        order.push(n);
        await g.promise;
      });
    const jobs = [run(1), run(2), run(3)];
    await tick();
    expect(rdOrSlot.stats()).toEqual({ active: 1, queued: 2 });
    expect(order).toEqual([1]);
    await expect(rdOrSlot(async () => 'x')).rejects.toBeInstanceOf(LimiterBusyError);
    expect(() => reserveRdOrSlot()).toThrow(LimiterBusyError);

    g.open();
    await Promise.all(jobs);
    expect(order).toEqual([1, 2, 3]);
    expect(rdOrSlot.stats()).toEqual({ active: 0, queued: 0 });
  });

  it('слот передаётся ожидающему из рук в руки: новая задача не проскакивает мимо очереди', async () => {
    const g = gate();
    const first = rdOrSlot(() => g.promise);
    const second = reserveRdOrSlot(); // в очереди
    g.open();
    await first;
    // Слот уже у второго — свободного нет, новая бронь встаёт в очередь, а не становится активной.
    expect(rdOrSlot.stats()).toEqual({ active: 1, queued: 0 });
    const third = reserveRdOrSlot();
    expect(rdOrSlot.stats()).toEqual({ active: 1, queued: 1 });
    await second.ready;
    second.release();
    await third.ready;
    third.release();
    expect(rdOrSlot.stats()).toEqual({ active: 0, queued: 0 });
  });

  it('отпущенный ожидающий билет освобождает место в очереди, release повторно безвреден', async () => {
    const holder = reserveRdOrSlot();
    const w1 = reserveRdOrSlot();
    const w2 = reserveRdOrSlot();
    expect(() => reserveRdOrSlot()).toThrow(LimiterBusyError);
    w1.release();
    w1.release();
    expect(rdOrSlot.stats()).toEqual({ active: 1, queued: 1 });
    const w3 = reserveRdOrSlot(); // место появилось
    holder.release();
    await w2.ready;
    w2.release();
    await w3.ready;
    w3.release();
    expect(rdOrSlot.stats()).toEqual({ active: 0, queued: 0 });
  });

  it('ошибка задачи слот не теряет', async () => {
    await expect(
      rdOrSlot(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(rdOrSlot.stats()).toEqual({ active: 0, queued: 0 });
  });
});
