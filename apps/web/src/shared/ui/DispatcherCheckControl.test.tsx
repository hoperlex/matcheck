// @vitest-environment jsdom
/**
 * Два этапа диспетчера в карточке: ① «УПД есть» → ② «Проверено».
 *
 * Обещания: право — «Проверка» по приёмкам; ① ставится одним нажатием и
 * снимается через подтверждение, но не при ②; ② недоступна, пока есть
 * причины, и называет их; ② уходит с отпечатком того, что видел диспетчер;
 * «изменено после проверки» видно и ② ставится заново; ② снимается.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import type { DispatcherState } from '@matcheck/contracts';

const can = vi.fn();
vi.mock('../hooks/usePermissions', () => ({
  usePermissions: () => ({ can, hasCapability: () => true, loading: false }),
}));

const api = vi.hoisted(() => ({
  state: null as DispatcherState | null,
  get: vi.fn(),
  patch: vi.fn((_path: string, _body?: unknown) => Promise.resolve({})),
  post: vi.fn((_path: string, _body?: unknown) => Promise.resolve({})),
  delete: vi.fn((_path: string) => Promise.resolve({})),
}));
vi.mock('../../services/api', () => ({
  api: {
    get: (path: string) => {
      api.get(path);
      return Promise.resolve(api.state);
    },
    patch: (...args: unknown[]) => api.patch(...(args as [string, unknown])),
    post: (...args: unknown[]) => api.post(...(args as [string, unknown])),
    delete: (...args: unknown[]) => api.delete(...(args as [string])),
  },
}));

const { DispatcherCheckControl } = await import('./DispatcherCheckControl');

const ID = '11111111-1111-1111-1111-111111111111';
const props = {
  id: ID,
  statusCode: 'confirmed_mol',
  checkedAt: null as string | null,
  checkedByUserEmail: null as string | null,
  pendingDeletion: false,
};

const ready: DispatcherState = {
  stage1: { at: '2026-12-03T07:12:00.000Z', byEmail: 'dispatcher@test' },
  stage2: null,
  fingerprint: 'f1:abc',
  blockers: [],
  warnings: [
    {
      code: 'uncovered_block',
      message: 'Блок «УПД № 77» без УПД из ЭДО или загруженной вручную — его материалы в 1С не уйдут',
    },
  ],
  legalUpds: [{ key: 'manual:1', label: 'УПД № 153 (вручную)', operator: 'manual', state: 'ready' }],
};

function renderWithQuery(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

const button = (name: RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;

beforeEach(() => {
  can.mockReset();
  can.mockReturnValue(true);
  api.state = ready;
  api.get.mockClear();
  api.patch.mockClear();
  api.post.mockClear();
  api.delete.mockClear();
});

afterEach(() => {
  cleanup();
});

describe('DispatcherCheckControl: два этапа', () => {
  it('спрашивает действие review страницы приёмок; без права контрола нет и запросов нет', () => {
    can.mockReturnValue(false);
    const { container } = renderWithQuery(<DispatcherCheckControl {...props} />);
    expect(can).toHaveBeenCalledWith('operations.deliveries', 'review');
    expect(container.textContent).toBe('');
    expect(api.get).not.toHaveBeenCalled();
  });

  it('① ставится одним нажатием', async () => {
    api.state = { ...ready, stage1: null, blockers: [{ code: 'no_stage1', message: 'Сначала отметьте ① «УПД есть»' }] };
    renderWithQuery(<DispatcherCheckControl {...props} />);
    fireEvent.click(button(/① УПД есть/));
    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledWith(`/deliveries/${ID}/dispatcher-check`, { checked: true }),
    );
  });

  it('① снимается только после подтверждения', async () => {
    renderWithQuery(<DispatcherCheckControl {...props} checkedAt="2026-12-03T07:12:00.000Z" />);
    await screen.findByText('диспетчер не отметил').catch(() => undefined);
    fireEvent.click(button(/① УПД есть/));
    expect(api.patch).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'Снять' }));
    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledWith(`/deliveries/${ID}/dispatcher-check`, { checked: false }),
    );
  });

  it('② недоступна, пока есть причины, и называет их', async () => {
    api.state = {
      ...ready,
      blockers: [
        { code: 'no_purpose', message: 'Укажите признак (УПД № 153 (вручную))' },
        { code: 'upd_not_ready', message: 'УПД № 153 (вручную) ещё распознаётся — дождитесь строк' },
      ],
    };
    renderWithQuery(<DispatcherCheckControl {...props} checkedAt="2026-12-03T07:12:00.000Z" />);
    await waitFor(() => expect(api.get).toHaveBeenCalledWith(`/deliveries/${ID}/dispatcher`));
    await waitFor(() => expect(button(/② Проверено/).disabled).toBe(true));
    fireEvent.mouseOver(button(/② Проверено/).parentElement!);
    expect(await screen.findByText(/Укажите признак/)).toBeTruthy();
    expect(await screen.findByText(/ещё распознаётся/)).toBeTruthy();
  });

  it('② — подтверждение с УПД и предупреждениями; уходит отпечаток просмотренного', async () => {
    renderWithQuery(<DispatcherCheckControl {...props} checkedAt="2026-12-03T07:12:00.000Z" />);
    await waitFor(() => expect(button(/② Проверено/).disabled).toBe(false));
    fireEvent.click(button(/② Проверено/));
    expect(await screen.findByText('Отметить «Проверено»? Приёмка уйдёт в 1С')).toBeTruthy();
    expect(screen.getByText(/УПД № 153 \(вручную\)/)).toBeTruthy();
    expect(screen.getByText(/его материалы в 1С не уйдут/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Проверено' }));
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith(`/deliveries/${ID}/dispatcher-verify`, {
        expectedFingerprint: 'f1:abc',
      }),
    );
  });

  it('при ② ① не снять; «изменено после проверки» видно и ② ставится заново', async () => {
    api.state = {
      ...ready,
      stage2: { at: '2026-12-03T08:00:00.000Z', byEmail: 'dispatcher@test', stale: true },
      fingerprint: 'f1:new',
    };
    renderWithQuery(<DispatcherCheckControl {...props} checkedAt="2026-12-03T07:12:00.000Z" />);
    expect(await screen.findByText('Изменено после проверки')).toBeTruthy();
    expect(button(/① УПД есть/).disabled).toBe(true);
    fireEvent.click(button(/② Проверено/));
    fireEvent.click(await screen.findByRole('button', { name: 'Проверено' }));
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith(`/deliveries/${ID}/dispatcher-verify`, {
        expectedFingerprint: 'f1:new',
      }),
    );
  });

  it('свежая ② снимается через подтверждение', async () => {
    api.state = { ...ready, stage2: { at: '2026-12-03T08:00:00.000Z', byEmail: null, stale: false } };
    renderWithQuery(<DispatcherCheckControl {...props} checkedAt="2026-12-03T07:12:00.000Z" />);
    await waitFor(() => expect(button(/② Проверено/).disabled).toBe(false));
    fireEvent.click(button(/② Проверено/));
    expect(await screen.findByText('Снять «Проверено»?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Снять' }));
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith(`/deliveries/${ID}/dispatcher-verify`));
  });

  it('ответ без отпечатка (сбой, старый сервер) — ② не предлагается, карточка не падает', async () => {
    api.state = {} as DispatcherState;
    renderWithQuery(<DispatcherCheckControl {...props} checkedAt="2026-12-03T07:12:00.000Z" />);
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    expect(button(/② Проверено/).disabled).toBe(true);
    expect(button(/① УПД есть/)).toBeTruthy();
  });

  it('неоформленная приёмка — ① неактивна', async () => {
    renderWithQuery(<DispatcherCheckControl {...props} statusCode="draft" />);
    expect(button(/① УПД есть/).disabled).toBe(true);
  });
});
