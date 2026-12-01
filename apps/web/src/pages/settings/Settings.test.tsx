// @vitest-environment jsdom
/**
 * «Настройки»: блок «Внешний сервис» и подсказка для RD (заготовка).
 *
 * Держим: RD в переключателе недоступен и подписан; подсказка сохраняется
 * отдельным запросом, в котором ТОЛЬКО `rdPromptHint` (иначе «Сохранить» подсказки
 * молча переписал бы «Способ распознавания»), и наоборот; пустое поле — снятие
 * подсказки (null); без права правки поля и кнопка недоступны.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  canEdit: true,
  get: vi.fn(),
  put: vi.fn(),
}));

vi.mock('../../services/api', () => ({
  ApiError: class extends Error {},
  api: { get: h.get, put: h.put },
}));
vi.mock('../../shared/hooks/usePermissions', () => ({
  usePermissions: () => ({
    can: (page: string, action: string) =>
      page === 'admin.settings' && action === 'edit' ? h.canEdit : true,
    hasCapability: () => true,
    loading: false,
  }),
}));
// Нужны остальным карточкам страницы, к теме не относятся.
vi.mock('../../lib/db', () => ({
  getSetting: async () => undefined,
  setSetting: async () => undefined,
}));
vi.mock('../../services/sync', () => ({ runSync: async () => undefined }));
vi.mock('../../lib/usePwaInstall', () => ({
  usePwaInstall: () => ({ canInstall: false, promptInstall: async () => 'unavailable' }),
}));

const { default: SettingsPage } = await import('./Settings');

const SETTINGS = { updParseMode: 'llm', externalService: 'openrouter', rdPromptHint: null };
const HINT_LABEL = 'Подсказка для RD (prompt_hint)';

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <SettingsPage />
    </QueryClientProvider>,
  );
}

const hintBox = () => screen.getByRole('textbox', { name: HINT_LABEL }) as HTMLTextAreaElement;
/** «Сохранить» именно карточки «Внешний сервис» (такая же кнопка есть у «Хранения данных»). */
const hintSave = () =>
  within(hintBox().closest<HTMLElement>('.ant-card')!).getByRole('button', { name: 'Сохранить' });

async function ready() {
  renderPage();
  await screen.findByRole('textbox', { name: HINT_LABEL });
}

beforeEach(() => {
  h.canEdit = true;
  h.get.mockReset().mockResolvedValue(SETTINGS);
  h.put.mockReset().mockResolvedValue(SETTINGS);
});
afterEach(() => cleanup());

describe('Внешний сервис', () => {
  it('OpenRouter выбран, RD недоступен и подписан', async () => {
    await ready();
    expect((screen.getByRole('radio', { name: 'OpenRouter' }) as HTMLInputElement).checked).toBe(
      true,
    );
    const rd = screen.getByRole('radio', { name: /^RD/ }) as HTMLInputElement;
    expect(rd.disabled).toBe(true);
    expect(rd.checked).toBe(false);
    expect(screen.getByText(/RD не подключён, сортировка не готова/)).toBeTruthy();
  });

  it('смена сервиса шлёт только externalService и берёт ответ PUT в кэш', async () => {
    h.get.mockResolvedValueOnce({ ...SETTINGS, externalService: 'rd' });
    h.put.mockResolvedValue({ ...SETTINGS, externalService: 'openrouter' });
    h.get.mockRejectedValue(new Error('network'));
    await ready();
    const openrouter = screen.getByRole('radio', { name: 'OpenRouter' }) as HTMLInputElement;
    await waitFor(() => expect(openrouter.checked).toBe(false));
    fireEvent.click(openrouter);
    await waitFor(() => expect(h.put).toHaveBeenCalledTimes(1));
    expect(h.put).toHaveBeenCalledWith('/admin/settings', { externalService: 'openrouter' });
    await waitFor(() =>
      expect((screen.getByRole('radio', { name: 'OpenRouter' }) as HTMLInputElement).checked).toBe(
        true,
      ),
    );
  });

  it('клик по недоступному RD запроса не шлёт', async () => {
    await ready();
    fireEvent.click(screen.getByRole('radio', { name: /^RD/ }));
    expect(h.put).not.toHaveBeenCalled();
  });

  it('объяснение к подсказке на месте', async () => {
    await ready();
    expect(
      screen.getByText(
        'Уточнение к промту RD, без данных документов; смена подсказки — новый прогон.',
      ),
    ).toBeTruthy();
  });
});

describe('Подсказка для RD', () => {
  it('показывает сохранённое значение; «Сохранить» неактивна, пока не правили', async () => {
    h.get.mockResolvedValue({ ...SETTINGS, rdPromptHint: 'Номер договора ищи в шапке' });
    await ready();
    await waitFor(() => expect(hintBox().value).toBe('Номер договора ищи в шапке'));
    expect((hintSave() as HTMLButtonElement).disabled).toBe(true);
  });

  it('счётчик и потолок: maxLength 2000, счёт идёт по тексту', async () => {
    await ready();
    expect(hintBox().maxLength).toBe(2000);
    expect(screen.getByTestId('rd-hint-counter').textContent).toBe('0 / 2000');
    fireEvent.change(hintBox(), { target: { value: 'абвгд' } });
    expect(screen.getByTestId('rd-hint-counter').textContent).toBe('5 / 2000');
  });

  it('сохранение шлёт ТОЛЬКО rdPromptHint', async () => {
    await ready();
    fireEvent.change(hintBox(), { target: { value: 'Номер договора — в шапке' } });
    fireEvent.click(hintSave());
    await waitFor(() => expect(h.put).toHaveBeenCalledTimes(1));
    expect(h.put).toHaveBeenCalledWith('/admin/settings', {
      rdPromptHint: 'Номер договора — в шапке',
    });
  });

  it('пустое поле — снятие подсказки: rdPromptHint = null', async () => {
    h.get.mockResolvedValue({ ...SETTINGS, rdPromptHint: 'была' });
    await ready();
    await waitFor(() => expect(hintBox().value).toBe('была'));
    fireEvent.change(hintBox(), { target: { value: '  ' } });
    fireEvent.click(hintSave());
    await waitFor(() => expect(h.put).toHaveBeenCalledTimes(1));
    expect(h.put).toHaveBeenCalledWith('/admin/settings', { rdPromptHint: null });
  });

  it('после успешного сохранения кнопка снова неактивна, поле показывает серверное значение', async () => {
    await ready();
    fireEvent.change(hintBox(), { target: { value: 'новая' } });
    h.put.mockResolvedValue({ ...SETTINGS, rdPromptHint: 'новая' });
    fireEvent.click(hintSave());
    await waitFor(() => expect((hintSave() as HTMLButtonElement).disabled).toBe(true));
    expect(hintBox().value).toBe('новая');
  });

  it('ответ PUT кладётся в кэш: перечитывание упало или не отвечает — в поле новый текст', async () => {
    h.get.mockResolvedValueOnce({ ...SETTINGS, rdPromptHint: 'старая' });
    h.put.mockResolvedValue({ ...SETTINGS, rdPromptHint: 'новая' });
    // Любое повторное чтение настроек — сбой сети: страница не должна откатить поле.
    h.get.mockRejectedValue(new Error('network'));
    await ready();
    await waitFor(() => expect(hintBox().value).toBe('старая'));
    fireEvent.change(hintBox(), { target: { value: 'новая' } });
    fireEvent.click(hintSave());
    await waitFor(() => expect((hintSave() as HTMLButtonElement).disabled).toBe(true));
    expect(hintBox().value).toBe('новая');
    // ...и не откатывается позже, когда повторное чтение (если оно было) отработало.
    await new Promise((r) => setTimeout(r, 50));
    expect(hintBox().value).toBe('новая');
  });

  it('отказ сервера: набранный текст остаётся, можно повторить', async () => {
    h.put.mockRejectedValue(new Error('Подсказка для RD длиннее 2000 символов'));
    await ready();
    fireEvent.change(hintBox(), { target: { value: 'длинная' } });
    fireEvent.click(hintSave());
    await waitFor(() => expect(h.put).toHaveBeenCalledTimes(1));
    await waitFor(() => expect((hintSave() as HTMLButtonElement).disabled).toBe(false));
    expect(hintBox().value).toBe('длинная');
  });
});

describe('Способ распознавания не смешивается с подсказкой', () => {
  it('смена способа шлёт только updParseMode', async () => {
    await ready();
    fireEvent.change(hintBox(), { target: { value: 'черновик подсказки, не сохранён' } });
    fireEvent.click(screen.getByRole('radio', { name: /Локально/ }));
    await waitFor(() => expect(h.put).toHaveBeenCalledTimes(1));
    expect(h.put).toHaveBeenCalledWith('/admin/settings', { updParseMode: 'local' });
  });
});

describe('права', () => {
  it('без права правки поле, «Сохранить» и переключатели недоступны', async () => {
    h.canEdit = false;
    h.get.mockResolvedValue({ ...SETTINGS, rdPromptHint: 'есть' });
    await ready();
    await waitFor(() => expect(hintBox().value).toBe('есть'));
    expect(hintBox().disabled).toBe(true);
    expect((hintSave() as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('radio', { name: 'OpenRouter' }) as HTMLInputElement).disabled).toBe(
      true,
    );
  });
});
