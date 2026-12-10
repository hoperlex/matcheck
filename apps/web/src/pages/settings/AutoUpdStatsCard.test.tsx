// @vitest-environment jsdom
/**
 * «Автокатегоризация УПД — тестовый запуск» (блок admin в «Настройках»).
 *
 * Держим: счётчики документов, строк и затрат из сводки; строка документа — номер, дата,
 * источник, поставщик, состояние (у сбоя — код и попытки в подсказке), строки по итогам только
 * ненулевые; каждая приёмка документа — ссылка на её карточку в новой вкладке; «Требуют
 * внимания» запрашивает `filter=attention`; пустой список и ошибка сервера подписаны.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UpdCategorizationStats } from '@matcheck/contracts';

vi.setConfig({ testTimeout: 30_000 });

const h = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('../../services/api', () => ({
  ApiError: class extends Error {},
  api: { get: h.get },
}));

const { AutoUpdStatsCard } = await import('./AutoUpdStatsCard');

const DELIVERY_A = '11111111-1111-4111-8111-111111111111';
const DELIVERY_B = '22222222-2222-4222-8222-222222222222';

const zeroLines = { classified: 0, lowConfidence: 0, unclassified: 0, service: 0, failed: 0 };

const STATS: UpdCategorizationStats = {
  enabled: true,
  since: '2026-12-11T07:00:00.000Z',
  documents: { notEnrolled: 3, pending: 2, running: 1, done: 40, failed: 1, skipped: 4 },
  lines: { classified: 180, lowConfidence: 12, unclassified: 5, service: 9, failed: 2 },
  calls: 96,
  inputTokens: 123456,
  costUsd: 0.0123,
  lastFinishedAt: '2026-12-11T08:30:00.000Z',
  filter: 'all',
  total: 51,
  recent: [
    {
      docKey: 'edo:aaa',
      kind: 'edo',
      provider: 'diadoc',
      documentNumber: '3010/18',
      documentDate: '2026-12-10',
      supplierName: 'ООО «Огнезащита»',
      receivedAt: '2026-12-11T07:10:00.000Z',
      status: 'done',
      attempts: 0,
      lastErrorCode: null,
      enrolledAt: '2026-12-11T07:11:00.000Z',
      finishedAt: '2026-12-11T07:12:00.000Z',
      calls: 2,
      costUsd: 0.0002,
      lines: { ...zeroLines, classified: 1, lowConfidence: 1, service: 1 },
      deliveries: [
        { id: DELIVERY_A, displayId: 23070 },
        { id: DELIVERY_B, displayId: 23071 },
      ],
    },
    {
      docKey: 'src:bbb',
      kind: 'source',
      provider: 'manual_xml',
      documentNumber: null,
      documentDate: null,
      supplierName: null,
      receivedAt: '2026-12-11T07:20:00.000Z',
      status: 'failed',
      attempts: 5,
      lastErrorCode: 'call_failed',
      enrolledAt: '2026-12-11T07:21:00.000Z',
      finishedAt: '2026-12-11T07:45:00.000Z',
      calls: 0,
      costUsd: 0,
      lines: zeroLines,
      deliveries: [],
    },
  ],
};

function renderCard() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <AutoUpdStatsCard />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** Значение карточки-счётчика по её подписи. */
function statValue(title: string): string {
  const titleEl = screen.getByText(title, { selector: '.ant-statistic-title' });
  const stat = titleEl.closest<HTMLElement>('.ant-statistic')!;
  return stat.querySelector('.ant-statistic-content')!.textContent ?? '';
}

beforeEach(() => {
  h.get.mockReset().mockResolvedValue(STATS);
});
afterEach(() => cleanup());

describe('сводка', () => {
  it('счётчики документов, строк и затрат', async () => {
    renderCard();
    await screen.findByText('Документы');
    expect(h.get).toHaveBeenCalledWith('/admin/upd-categorization/stats?filter=all');
    expect(statValue('ещё не в очереди')).toBe('3');
    expect(statValue('ждут / идут')).toBe('3');
    expect(statValue('готово')).toBe('40');
    expect(statValue('пропущено')).toBe('4');
    expect(statValue('низкая уверенность')).toBe('12');
    expect(statValue('услуга')).toBe('9');
    expect(statValue('вызовов модели')).toBe('96');
    expect(statValue('стоимость')).toBe('$0.0123');
    expect(screen.getByText('включена')).toBeTruthy();
    expect(screen.getByText(/Показано 2 из 51/)).toBeTruthy();
  });

  it('строка документа: реквизиты, итоги строк и ссылки на все приёмки в новой вкладке', async () => {
    renderCard();
    const cell = await screen.findByText(/№ 3010\/18 от 10\.12\.2026/);
    const row = cell.closest<HTMLElement>('tr')!;
    expect(within(row).getByText('ЭДО · Диадок · ООО «Огнезащита»')).toBeTruthy();
    expect(within(row).getByText('готово')).toBeTruthy();
    expect(within(row).getByText('1 уверенно')).toBeTruthy();
    expect(within(row).getByText('1 низкая уверенность')).toBeTruthy();
    expect(within(row).getByText('1 услуга')).toBeTruthy();
    // Нулевые итоги не показываются.
    expect(within(row).queryByText(/не определена/)).toBeNull();
    const links = within(row).getAllByRole('link');
    expect(links.map((a) => a.textContent)).toEqual(['Приёмка 23070', 'Приёмка 23071']);
    expect(links[0]!.getAttribute('href')).toContain(`delivery=${DELIVERY_A}`);
    expect(links[0]!.getAttribute('href')).toContain('type=delivery');
    expect(links[0]!.getAttribute('target')).toBe('_blank');
    expect(links[1]!.getAttribute('href')).toContain(`delivery=${DELIVERY_B}`);
  });

  it('ручная УПД в сбое без номера и без приёмки; код сбоя — в подсказке', async () => {
    renderCard();
    const cell = await screen.findByText('№ без номера');
    const row = cell.closest<HTMLElement>('tr')!;
    expect(within(row).getByText('загружена вручную (XML)')).toBeTruthy();
    expect(within(row).getByText('нет привязки')).toBeTruthy();
    fireEvent.mouseEnter(within(row).getByText('сбой'));
    expect(await screen.findByText(/код: call_failed · попыток: 5/)).toBeTruthy();
  });

  it('«Требуют внимания» запрашивает filter=attention; пустой список подписан', async () => {
    renderCard();
    await screen.findByText('Документы');
    h.get.mockResolvedValue({ ...STATS, filter: 'attention', total: 0, recent: [] });
    fireEvent.click(screen.getByText('Требуют внимания'));
    await waitFor(() =>
      expect(h.get).toHaveBeenCalledWith('/admin/upd-categorization/stats?filter=attention'),
    );
    expect(await screen.findByText('Документов, требующих внимания, нет')).toBeTruthy();
  });

  it('ошибка сервера — текст ошибки', async () => {
    h.get.mockRejectedValue(new Error('Нет доступа'));
    renderCard();
    expect(await screen.findByText('Нет доступа')).toBeTruthy();
  });
});
