// @vitest-environment jsdom
/**
 * Окно «Группы (бета)»: кнопка «Перезапустить» шлёт тот же запрос ещё раз — и после
 * результата, и после ошибки; пока запрос идёт, она занята; без запроса — недоступна.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { SortingRunRequest } from '@matcheck/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SortingRun } from './SortingOutcome';
import { sortingClassification } from './sortingTestFixtures';

vi.setConfig({ testTimeout: 30_000 });

vi.mock('../../stores/auth', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({ user: { id: 'u1', role: 'manager' } }),
}));

const { SortingModal } = await import('./SortingOutcome');

afterEach(() => cleanup());

const REQUEST: SortingRunRequest = {
  target: { kind: 'source_document', id: '00000000-0000-0000-0000-000000000001' },
};

/** Подставная мутация: нужные поля состояния и `mutate`. */
function fakeRun(state: Partial<SortingRun>): SortingRun {
  return {
    isPending: false,
    error: null,
    data: undefined,
    variables: REQUEST,
    mutate: vi.fn(),
    ...state,
  } as unknown as SortingRun;
}

function renderModal(run: SortingRun) {
  render(<SortingModal open run={run} onClose={() => undefined} afterClose={() => undefined} />);
  return screen.getByRole('button', { name: /Перезапустить/ });
}

describe('«Перезапустить» в окне «Группы (бета)»', () => {
  it('после результата — тот же запрос ещё раз', () => {
    const run = fakeRun({ data: { classification: sortingClassification() } });
    fireEvent.click(renderModal(run));
    expect(run.mutate).toHaveBeenCalledTimes(1);
    expect(run.mutate).toHaveBeenCalledWith(REQUEST);
  });

  it('после ошибки сервера — тоже', () => {
    const run = fakeRun({ error: new Error('Сбой') });
    fireEvent.click(renderModal(run));
    expect(run.mutate).toHaveBeenCalledWith(REQUEST);
  });

  it('пока запрос идёт — кнопка занята и запрос не повторяет', () => {
    const run = fakeRun({ isPending: true });
    const button = renderModal(run);
    expect(button.className).toContain('ant-btn-loading');
    fireEvent.click(button);
    expect(run.mutate).not.toHaveBeenCalled();
  });

  it('запроса ещё не было — кнопка недоступна', () => {
    const run = fakeRun({ variables: undefined });
    expect((renderModal(run) as HTMLButtonElement).disabled).toBe(true);
  });
});
