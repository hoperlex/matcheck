// @vitest-environment jsdom
/**
 * Значок этапов диспетчера в столбце «Статус»: ① — контур, ② — заливка,
 * ② устарела — оранжевая; ничего не стоит — ничего не рисуем.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { DISPATCHER_STALE_COLOR, DispatcherStatusIcon } from './operationStatusIcon';

afterEach(cleanup);

describe('DispatcherStatusIcon', () => {
  it('ничего не стоит — пусто', () => {
    const { container } = render(<DispatcherStatusIcon checkedAt={null} />);
    expect(container.innerHTML).toBe('');
  });

  it('① «УПД есть»', () => {
    render(<DispatcherStatusIcon checkedAt="2026-12-03T07:00:00Z" />);
    expect(screen.getByLabelText('Диспетчер: УПД есть')).toBeTruthy();
  });

  it('② «Проверено» важнее ①; устарела — оранжевая', () => {
    const { rerender } = render(
      <DispatcherStatusIcon checkedAt="2026-12-03T07:00:00Z" verifiedAt="2026-12-03T08:00:00Z" />,
    );
    expect(screen.getByLabelText('Диспетчер: проверено')).toBeTruthy();
    rerender(
      <DispatcherStatusIcon checkedAt="2026-12-03T07:00:00Z" verifiedAt="2026-12-03T08:00:00Z" verifiedStale />,
    );
    const stale = screen.getByLabelText('Диспетчер: изменено после проверки');
    expect((stale as HTMLElement).style.color).toBe('rgb(250, 140, 22)');
    expect(DISPATCHER_STALE_COLOR).toBe('#fa8c16');
  });
});
