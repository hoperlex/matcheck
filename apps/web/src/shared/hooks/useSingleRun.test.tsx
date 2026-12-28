// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useSingleRun } from './useSingleRun';

describe('useSingleRun', () => {
  it('пока первое нажатие работает, второе пропускается; потом кнопка снова действует', async () => {
    const { result } = renderHook(() => useSingleRun());
    let finish = () => {};
    const run = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const first = result.current(run);
    await result.current(run);
    expect(run).toHaveBeenCalledTimes(1);
    finish();
    await first;
    void result.current(run);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('после ошибки повтор возможен', async () => {
    const { result } = renderHook(() => useSingleRun());
    await expect(result.current(() => Promise.reject(new Error('нет связи')))).rejects.toThrow('нет связи');
    const again = vi.fn(async () => {});
    await result.current(again);
    expect(again).toHaveBeenCalledTimes(1);
  });
});
