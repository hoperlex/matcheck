// @vitest-environment jsdom
/**
 * «Настройки»: блок «Внешний сервис» и модель OpenRouter для окна RD.
 *
 * Держим: RD в переключателе недоступен и подписан; модель сохраняется отдельным
 * запросом, в котором ТОЛЬКО `rdOrModel` (иначе «Сохранить» модели молча переписал бы
 * «Способ распознавания»), и наоборот; пустое поле — снятие настройки (null);
 * placeholder — модель по умолчанию из ответа; поля «Подсказка для RD» больше нет;
 * без права правки поле и кнопка недоступны.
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

const DEFAULT_MODEL = 'google/gemini-3-flash-preview';
const SETTINGS = {
  updParseMode: 'llm',
  externalService: 'openrouter',
  rdOrModel: null,
  rdOrModelDefault: DEFAULT_MODEL,
};
const MODEL_LABEL = 'Модель OpenRouter для окна RD';

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <SettingsPage />
    </QueryClientProvider>,
  );
}

const modelBox = () => screen.getByRole('textbox', { name: MODEL_LABEL }) as HTMLInputElement;
/** «Сохранить» именно карточки «Внешний сервис» (такая же кнопка есть у «Хранения данных»). */
const modelSave = () =>
  within(modelBox().closest<HTMLElement>('.ant-card')!).getByRole('button', { name: 'Сохранить' });

async function ready() {
  renderPage();
  await screen.findByRole('textbox', { name: MODEL_LABEL });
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

  it('пояснение к модели на месте, поля «Подсказка для RD» нет', async () => {
    await ready();
    expect(screen.getByText(/Пусто — по умолчанию/)).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: /Подсказка для RD/ })).toBeNull();
    expect(screen.queryByText(/prompt_hint/)).toBeNull();
  });
});

describe('Модель OpenRouter для окна RD', () => {
  it('пусто: в поле ничего, placeholder — модель по умолчанию из ответа; «Сохранить» неактивна', async () => {
    h.get.mockResolvedValue({ ...SETTINGS, rdOrModelDefault: 'vendor/default-model' });
    await ready();
    await waitFor(() => expect(modelBox().placeholder).toBe('vendor/default-model'));
    expect(modelBox().value).toBe('');
    expect((modelSave() as HTMLButtonElement).disabled).toBe(true);
  });

  it('показывает сохранённое значение; «Сохранить» неактивна, пока не правили', async () => {
    h.get.mockResolvedValue({ ...SETTINGS, rdOrModel: 'anthropic/claude-haiku-5.5' });
    await ready();
    await waitFor(() => expect(modelBox().value).toBe('anthropic/claude-haiku-5.5'));
    expect((modelSave() as HTMLButtonElement).disabled).toBe(true);
  });

  it('потолок: maxLength 200', async () => {
    await ready();
    expect(modelBox().maxLength).toBe(200);
  });

  it('сохранение шлёт ТОЛЬКО rdOrModel (без пробелов по краям)', async () => {
    await ready();
    fireEvent.change(modelBox(), { target: { value: '  qwen/qwen3.8-flash ' } });
    fireEvent.click(modelSave());
    await waitFor(() => expect(h.put).toHaveBeenCalledTimes(1));
    expect(h.put).toHaveBeenCalledWith('/admin/settings', { rdOrModel: 'qwen/qwen3.8-flash' });
  });

  it('пустое поле — снятие настройки: rdOrModel = null', async () => {
    h.get.mockResolvedValue({ ...SETTINGS, rdOrModel: 'была/модель' });
    await ready();
    await waitFor(() => expect(modelBox().value).toBe('была/модель'));
    fireEvent.change(modelBox(), { target: { value: '  ' } });
    fireEvent.click(modelSave());
    await waitFor(() => expect(h.put).toHaveBeenCalledTimes(1));
    expect(h.put).toHaveBeenCalledWith('/admin/settings', { rdOrModel: null });
  });

  it('после успешного сохранения кнопка снова неактивна, поле показывает серверное значение', async () => {
    await ready();
    fireEvent.change(modelBox(), { target: { value: 'new/model' } });
    h.put.mockResolvedValue({ ...SETTINGS, rdOrModel: 'new/model' });
    fireEvent.click(modelSave());
    await waitFor(() => expect((modelSave() as HTMLButtonElement).disabled).toBe(true));
    expect(modelBox().value).toBe('new/model');
  });

  it('ответ PUT кладётся в кэш: перечитывание упало или не отвечает — в поле новое значение', async () => {
    h.get.mockResolvedValueOnce({ ...SETTINGS, rdOrModel: 'old/model' });
    h.put.mockResolvedValue({ ...SETTINGS, rdOrModel: 'new/model' });
    // Любое повторное чтение настроек — сбой сети: страница не должна откатить поле.
    h.get.mockRejectedValue(new Error('network'));
    await ready();
    await waitFor(() => expect(modelBox().value).toBe('old/model'));
    fireEvent.change(modelBox(), { target: { value: 'new/model' } });
    fireEvent.click(modelSave());
    await waitFor(() => expect((modelSave() as HTMLButtonElement).disabled).toBe(true));
    expect(modelBox().value).toBe('new/model');
    // ...и не откатывается позже, когда повторное чтение (если оно было) отработало.
    await new Promise((r) => setTimeout(r, 50));
    expect(modelBox().value).toBe('new/model');
  });

  it('отказ сервера: набранное остаётся, можно повторить', async () => {
    h.put.mockRejectedValue(new Error('Id модели OpenRouter должен быть вида vendor/model'));
    await ready();
    fireEvent.change(modelBox(), { target: { value: 'без-слэша' } });
    fireEvent.click(modelSave());
    await waitFor(() => expect(h.put).toHaveBeenCalledTimes(1));
    await waitFor(() => expect((modelSave() as HTMLButtonElement).disabled).toBe(false));
    expect(modelBox().value).toBe('без-слэша');
  });
});

describe('Способ распознавания не смешивается с моделью', () => {
  it('смена способа шлёт только updParseMode', async () => {
    await ready();
    fireEvent.change(modelBox(), { target: { value: 'черновик/модели, не сохранён' } });
    fireEvent.click(screen.getByRole('radio', { name: /Локально/ }));
    await waitFor(() => expect(h.put).toHaveBeenCalledTimes(1));
    expect(h.put).toHaveBeenCalledWith('/admin/settings', { updParseMode: 'local' });
  });
});

describe('права', () => {
  it('без права правки поле, «Сохранить» и переключатели недоступны', async () => {
    h.canEdit = false;
    h.get.mockResolvedValue({ ...SETTINGS, rdOrModel: 'есть/модель' });
    await ready();
    await waitFor(() => expect(modelBox().value).toBe('есть/модель'));
    expect(modelBox().disabled).toBe(true);
    expect((modelSave() as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('radio', { name: 'OpenRouter' }) as HTMLInputElement).disabled).toBe(
      true,
    );
  });
});
