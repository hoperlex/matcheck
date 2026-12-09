import { describe, expect, it } from 'vitest';
import { MAX_ATTEMPTS, retryDelayMinutes } from '../src/domain/upd-categorization/store.js';

describe('расписание повторов автокатегоризации', () => {
  it('после неудач №1…№4 ждём 1, 2, 5 и 10 минут', () => {
    expect([1, 2, 3, 4].map(retryDelayMinutes)).toEqual([1, 2, 5, 10]);
  });

  it('после пятой неудачи повторов нет', () => {
    expect(MAX_ATTEMPTS).toBe(5);
    expect(retryDelayMinutes(5)).toBeNull();
    expect(retryDelayMinutes(6)).toBeNull();
  });

  it('не бывает паузы без неудачи: нулевой и отрицательный счёт считаются первой неудачей', () => {
    expect(retryDelayMinutes(0)).toBe(1);
    expect(retryDelayMinutes(-3)).toBe(1);
  });
});
