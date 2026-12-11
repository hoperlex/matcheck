// @vitest-environment jsdom
/**
 * «Настройки»: блок «Внешний сервис» и модель OpenRouter для окна RD.
 *
 * Держим: RD в переключателе недоступен и подписан; модель сохраняется отдельным
 * запросом, в котором ТОЛЬКО `rdOrModel` (иначе «Сохранить» модели молча переписал бы
 * «Способ распознавания»), и наоборот; пустое поле — снятие настройки (null);
 * placeholder — модель по умолчанию из ответа; поля «Подсказка для RD» больше нет;
 * без права правки поле и кнопка недоступны.
 *
 * «Сортировка строк (бета)»: «Включена» сохраняется сразу и только своим полем; модель
 * решений, отсечка и порог уверенности категории и подкатегории, параллельность — кнопкой
 * «Сохранить», в PUT только изменённые поля; пустая модель — по умолчанию; очищенное число не
 * сохраняется; отсечка выше порога того же захода не сохраняется; отказ сервера — его текст;
 * полей эмбеддингов и K нет; без права правки всё недоступно.
 *
 * «Автокатегоризация УПД приёмок»: переключатель сохраняется сразу и шлёт только
 * `autoUpdEnabled` (в «Сохранить» не входит); первое включение (даты ещё нет) — через
 * подтверждение, что дата фиксируется один раз и старые УПД не категоризируются; выключение —
 * тоже через подтверждение (② приёмок с УПД, привязанными за паузу, придётся поставить
 * заново); повторное включение при уже запомненной дате — без подтверждения; подсказка зависит
 * от даты и при выключенной функции предупреждает о ②; без права правки переключатель недоступен.
 *
 * «Автокатегоризация УПД — тестовый запуск» (сводка): только у admin; у manager блока и запроса
 * сводки нет (маршрут ему закрыт).
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatDateTimeRu } from '../../shared/utils/formatRu';
import { useAuthStore } from '../../stores/auth';

// Страница целиком и несколько правок полей подряд: под нагрузкой машины 5 с по умолчанию мало.
vi.setConfig({ testTimeout: 30_000 });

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
  sortingEnabled: true,
  sortingDecisionModel: 'perplexity/pplx-decider-v1.2',
  sortingCategoryFloor: 0.02,
  sortingCategoryThreshold: 0.6,
  sortingSubcategoryFloor: 0.02,
  sortingSubcategoryThreshold: 0.6,
  sortingConcurrency: 2,
  autoUpdEnabled: false,
  autoUpdSince: null as string | null,
};
const MODEL_LABEL = 'Модель OpenRouter для окна RD';

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <SettingsPage />
      </MemoryRouter>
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
  useAuthStore.setState({ user: null });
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

describe('Сортировка строк (бета)', () => {
  const card = () => screen.getByText('Сортировка строк (бета)').closest<HTMLElement>('.ant-card')!;
  const save = () => within(card()).getByRole('button', { name: 'Сохранить' }) as HTMLButtonElement;
  const box = (name: string) => within(card()).getByRole('textbox', { name }) as HTMLInputElement;
  const num = (name: string) =>
    within(card()).getByRole('spinbutton', { name }) as HTMLInputElement;
  const toggle = () =>
    within(card()).getByRole('switch', { name: 'Сортировка строк включена' }) as HTMLButtonElement;

  async function sortingReady() {
    renderPage();
    await screen.findByText('Сортировка строк (бета)');
    await waitFor(() => expect(box('Модель решений').value).toBe(SETTINGS.sortingDecisionModel));
  }

  const FLOOR_FIELDS = ['Категория: отсечка', 'Подкатегория: отсечка'];
  const THRESHOLD_FIELDS = ['Категория: порог уверенности', 'Подкатегория: порог уверенности'];

  it('действующие значения в полях, подсказки «по умолчанию …»; «Сохранить» неактивна', async () => {
    h.get.mockResolvedValue({
      ...SETTINGS,
      sortingCategoryFloor: 0.05,
      sortingSubcategoryThreshold: 0.7,
    });
    await sortingReady();
    expect(toggle().getAttribute('aria-checked')).toBe('true');
    expect(num('Категория: отсечка').value).toBe('0,05');
    expect(num('Категория: порог уверенности').value).toBe('0,60');
    expect(num('Подкатегория: отсечка').value).toBe('0,02');
    expect(num('Подкатегория: порог уверенности').value).toBe('0,70');
    expect(num('Параллельность').value).toBe('2');
    for (const name of [...FLOOR_FIELDS, ...THRESHOLD_FIELDS]) {
      expect(num(name).getAttribute('aria-valuemin'), name).toBe('0');
      expect(num(name).getAttribute('aria-valuemax'), name).toBe('1');
    }
    expect(num('Параллельность').getAttribute('aria-valuemax')).toBe('4');
    expect(within(card()).getByText(/По умолчанию perplexity\/pplx-decider-v1\.2/)).toBeTruthy();
    // подсказки: отсечка — ниже не назначается, порог — ниже «низкая уверенность»
    expect(
      within(card()).getByText('Ниже — категория не назначается, 0–1. По умолчанию 0,02.'),
    ).toBeTruthy();
    expect(
      within(card()).getByText(
        'Ниже — подкатегория не назначается, остаётся категория, 0–1. По умолчанию 0,02.',
      ),
    ).toBeTruthy();
    expect(
      within(card()).getAllByText('Ниже — «низкая уверенность», 0–1. По умолчанию 0,6.'),
    ).toHaveLength(2);
    expect(save().disabled).toBe(true);
  });

  it('полей эмбеддингов, K и единого «Порога уверенности» нет', async () => {
    await sortingReady();
    expect(within(card()).queryByRole('textbox', { name: /эмбеддинг/i })).toBeNull();
    expect(within(card()).queryByText(/эмбеддинг/i)).toBeNull();
    expect(within(card()).queryByRole('spinbutton', { name: /^K/ })).toBeNull();
    expect(within(card()).queryByRole('spinbutton', { name: 'Порог уверенности' })).toBeNull();
    expect(within(card()).getAllByRole('textbox')).toHaveLength(1);
    expect(within(card()).getAllByRole('spinbutton')).toHaveLength(5);
  });

  it('«Включена» сохраняется сразу и шлёт только sortingEnabled; ответ PUT — в кэш', async () => {
    h.put.mockResolvedValue({ ...SETTINGS, sortingEnabled: false });
    await sortingReady();
    fireEvent.click(toggle());
    await waitFor(() => expect(h.put).toHaveBeenCalledTimes(1));
    expect(h.put).toHaveBeenCalledWith('/admin/settings', { sortingEnabled: false });
    await waitFor(() => expect(toggle().getAttribute('aria-checked')).toBe('false'));
  });

  it('«Сохранить» шлёт только изменённые поля; после ответа — снова неактивна', async () => {
    await sortingReady();
    fireEvent.change(num('Категория: отсечка'), { target: { value: '0,05' } });
    fireEvent.change(num('Подкатегория: порог уверенности'), { target: { value: '0,7' } });
    fireEvent.change(box('Модель решений'), { target: { value: '  typesafe/jev-1.14 ' } });
    expect(save().disabled).toBe(false);
    h.put.mockResolvedValue({
      ...SETTINGS,
      sortingCategoryFloor: 0.05,
      sortingSubcategoryThreshold: 0.7,
      sortingDecisionModel: 'typesafe/jev-1.14',
    });
    fireEvent.click(save());
    await waitFor(() => expect(h.put).toHaveBeenCalledTimes(1));
    expect(h.put).toHaveBeenCalledWith('/admin/settings', {
      sortingDecisionModel: 'typesafe/jev-1.14',
      sortingCategoryFloor: 0.05,
      sortingSubcategoryThreshold: 0.7,
    });
    await waitFor(() => expect(save().disabled).toBe(true));
    expect(box('Модель решений').value).toBe('typesafe/jev-1.14');
    expect(num('Категория: отсечка').value).toBe('0,05');
    expect(num('Подкатегория: порог уверенности').value).toBe('0,70');
  });

  it('все четыре границы сохраняются', async () => {
    await sortingReady();
    fireEvent.change(num('Категория: отсечка'), { target: { value: '0,03' } });
    fireEvent.change(num('Категория: порог уверенности'), { target: { value: '0,55' } });
    fireEvent.change(num('Подкатегория: отсечка'), { target: { value: '0,1' } });
    fireEvent.change(num('Подкатегория: порог уверенности'), { target: { value: '0,65' } });
    fireEvent.click(save());
    await waitFor(() => expect(h.put).toHaveBeenCalledTimes(1));
    expect(h.put).toHaveBeenCalledWith('/admin/settings', {
      sortingCategoryFloor: 0.03,
      sortingCategoryThreshold: 0.55,
      sortingSubcategoryFloor: 0.1,
      sortingSubcategoryThreshold: 0.65,
    });
  });

  it('отсечка выше порога того же захода — ошибка у поля, «Сохранить» недоступна', async () => {
    await sortingReady();
    fireEvent.change(num('Подкатегория: отсечка'), { target: { value: '0,7' } });
    expect(within(card()).getByText('Отсечка выше порога уверенности')).toBeTruthy();
    expect(save().disabled).toBe(true);
    // другой заход не задет: ошибка одна
    expect(within(card()).getAllByText('Отсечка выше порога уверенности')).toHaveLength(1);
    // порог подняли — пара согласована, сохраняется
    fireEvent.change(num('Подкатегория: порог уверенности'), { target: { value: '0,8' } });
    await waitFor(() =>
      expect(within(card()).queryByText('Отсечка выше порога уверенности')).toBeNull(),
    );
    expect(save().disabled).toBe(false);
    fireEvent.click(save());
    await waitFor(() => expect(h.put).toHaveBeenCalledTimes(1));
    expect(h.put).toHaveBeenCalledWith('/admin/settings', {
      sortingSubcategoryFloor: 0.7,
      sortingSubcategoryThreshold: 0.8,
    });
  });

  it('отсечка, равная порогу, — допустима', async () => {
    await sortingReady();
    fireEvent.change(num('Категория: отсечка'), { target: { value: '0,6' } });
    expect(within(card()).queryByText('Отсечка выше порога уверенности')).toBeNull();
    expect(save().disabled).toBe(false);
  });

  it('пустая модель — значение по умолчанию', async () => {
    h.get.mockResolvedValue({ ...SETTINGS, sortingDecisionModel: 'qwen/qwen3-decider' });
    renderPage();
    await screen.findByText('Сортировка строк (бета)');
    await waitFor(() => expect(box('Модель решений').value).toBe('qwen/qwen3-decider'));
    fireEvent.change(box('Модель решений'), { target: { value: ' ' } });
    fireEvent.click(save());
    await waitFor(() => expect(h.put).toHaveBeenCalledTimes(1));
    expect(h.put).toHaveBeenCalledWith('/admin/settings', {
      sortingDecisionModel: 'perplexity/pplx-decider-v1.2',
    });
  });

  it('правка, вернувшая прежнее значение, — не изменение; очищенное число не сохраняется', async () => {
    await sortingReady();
    fireEvent.change(num('Параллельность'), { target: { value: '3' } });
    expect(save().disabled).toBe(false);
    fireEvent.change(num('Параллельность'), { target: { value: '2' } });
    expect(save().disabled).toBe(true);
    fireEvent.change(num('Категория: отсечка'), { target: { value: '' } });
    expect(save().disabled).toBe(true);
  });

  it('отказ сервера (пара не сошлась по действующим значениям): его текст, набранное остаётся, можно повторить', async () => {
    const serverText =
      'Отсечка (0.5) должна быть не выше порога уверенности (0.4), оба — от 0 до 1';
    h.put.mockRejectedValue(new Error(serverText));
    await sortingReady();
    fireEvent.change(num('Категория: отсечка'), { target: { value: '0,5' } });
    fireEvent.click(save());
    await waitFor(() => expect(h.put).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(serverText)).toBeTruthy();
    await waitFor(() => expect(save().disabled).toBe(false));
    expect(num('Категория: отсечка').value).toBe('0,50');
  });

  it('без права правки — переключатель, поля и «Сохранить» недоступны', async () => {
    h.canEdit = false;
    await sortingReady();
    expect(toggle().disabled).toBe(true);
    expect(box('Модель решений').disabled).toBe(true);
    for (const name of [...FLOOR_FIELDS, ...THRESHOLD_FIELDS, 'Параллельность']) {
      expect(num(name).disabled, name).toBe(true);
    }
    expect(save().disabled).toBe(true);
  });
});

describe('Автокатегоризация УПД приёмок', () => {
  const SINCE = '2026-12-09T11:30:00.000Z';
  const HINT_NEW =
    'При первом включении запомнится дата: категоризироваться будут только УПД, привязанные к приёмкам после неё';
  const hintSince = () =>
    `Категоризируются УПД, привязанные к приёмкам с ${formatDateTimeRu(SINCE)}`;
  const hintPaused = () =>
    `Выключена: привязанные УПД ждут. После включения категоризируются УПД, привязанные к приёмкам с ${formatDateTimeRu(SINCE)}, — в том числе за время паузы. ②, поставленные за паузу на приёмки с такими УПД, после включения придётся поставить заново.`;
  const card = () => screen.getByText('Сортировка строк (бета)').closest<HTMLElement>('.ant-card')!;
  const auto = () =>
    within(card()).getByRole('switch', {
      name: 'Автокатегоризация УПД приёмок',
    }) as HTMLButtonElement;
  const save = () => within(card()).getByRole('button', { name: 'Сохранить' }) as HTMLButtonElement;
  const CONFIRM_TITLE = 'Включить автокатегоризацию УПД?';
  const DISABLE_TITLE = 'Выключить автокатегоризацию?';
  const DISABLE_TEXT =
    'УПД, привязанные за паузу, будут ждать. После включения ②, поставленные за паузу на приёмки с такими УПД, придётся поставить заново.';

  async function autoReady() {
    renderPage();
    await screen.findByText('Сортировка строк (бета)');
    await waitFor(() => expect(auto()).toBeTruthy());
  }

  it('даты нет: переключатель выключен, подсказка про запоминание даты', async () => {
    await autoReady();
    expect(auto().getAttribute('aria-checked')).toBe('false');
    expect(within(card()).getByText(HINT_NEW)).toBeTruthy();
    expect(within(card()).queryByText(/^Категоризируются УПД/)).toBeNull();
  });

  it('дата есть: подсказка называет её; переключатель отражает состояние', async () => {
    h.get.mockResolvedValue({ ...SETTINGS, autoUpdEnabled: true, autoUpdSince: SINCE });
    await autoReady();
    expect(auto().getAttribute('aria-checked')).toBe('true');
    expect(within(card()).getByText(hintSince())).toBeTruthy();
    expect(within(card()).queryByText(HINT_NEW)).toBeNull();
  });

  it('дата есть, функция выключена: подсказка говорит, что привязанные УПД ждут и обработаются после включения', async () => {
    h.get.mockResolvedValue({ ...SETTINGS, autoUpdEnabled: false, autoUpdSince: SINCE });
    await autoReady();
    expect(auto().getAttribute('aria-checked')).toBe('false');
    expect(within(card()).getByText(hintPaused())).toBeTruthy();
    expect(within(card()).queryByText(hintSince())).toBeNull();
    expect(within(card()).queryByText(HINT_NEW)).toBeNull();
  });

  it('первое включение: сначала подтверждение, запрос не уходит; «Отмена» — ничего не меняется', async () => {
    await autoReady();
    fireEvent.click(auto());
    expect(await screen.findByText(CONFIRM_TITLE)).toBeTruthy();
    expect(screen.getByText(/запоминается один раз и дальше не меняется/)).toBeTruthy();
    expect(screen.getByText(/УПД, привязанные раньше, категоризироваться не будут/)).toBeTruthy();
    expect(h.put).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Отмена' }));
    // antd прячет закрытое окно классом, а не убирает из дерева
    await waitFor(() =>
      expect(
        screen
          .getByText(CONFIRM_TITLE)
          .closest('.ant-popover')!
          .classList.contains('ant-popover-hidden'),
      ).toBe(true),
    );
    expect(h.put).not.toHaveBeenCalled();
    expect(auto().getAttribute('aria-checked')).toBe('false');
  });

  it('первое включение после подтверждения шлёт ровно { autoUpdEnabled: true }; ответ PUT — в кэш (дата в подсказке)', async () => {
    h.put.mockResolvedValue({ ...SETTINGS, autoUpdEnabled: true, autoUpdSince: SINCE });
    await autoReady();
    fireEvent.click(auto());
    await screen.findByText(CONFIRM_TITLE);
    fireEvent.click(screen.getByRole('button', { name: 'Включить' }));
    await waitFor(() => expect(h.put).toHaveBeenCalledTimes(1));
    expect(h.put).toHaveBeenCalledWith('/admin/settings', { autoUpdEnabled: true });
    expect(await within(card()).findByText(hintSince())).toBeTruthy();
    expect(auto().getAttribute('aria-checked')).toBe('true');
    expect(await screen.findByText('Автокатегоризация УПД включена')).toBeTruthy();
  });

  it('дата уже запомнена: повторное включение без подтверждения, тело — только autoUpdEnabled', async () => {
    h.get.mockResolvedValue({ ...SETTINGS, autoUpdEnabled: false, autoUpdSince: SINCE });
    h.put.mockResolvedValue({ ...SETTINGS, autoUpdEnabled: true, autoUpdSince: SINCE });
    await autoReady();
    expect(within(card()).getByText(hintPaused())).toBeTruthy();
    fireEvent.click(auto());
    await waitFor(() => expect(h.put).toHaveBeenCalledTimes(1));
    expect(h.put).toHaveBeenCalledWith('/admin/settings', { autoUpdEnabled: true });
    expect(screen.queryByText(CONFIRM_TITLE)).toBeNull();
    await waitFor(() => expect(auto().getAttribute('aria-checked')).toBe('true'));
    // дата прежняя
    expect(await within(card()).findByText(hintSince())).toBeTruthy();
  });

  it('выключение: сначала подтверждение с последствием для ②, запрос не уходит; «Отмена» — функция остаётся включённой', async () => {
    h.get.mockResolvedValue({ ...SETTINGS, autoUpdEnabled: true, autoUpdSince: SINCE });
    await autoReady();
    fireEvent.click(auto());
    expect(await screen.findByText(DISABLE_TITLE)).toBeTruthy();
    expect(screen.getByText(DISABLE_TEXT)).toBeTruthy();
    expect(screen.queryByText(CONFIRM_TITLE)).toBeNull();
    expect(h.put).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Отмена' }));
    await waitFor(() =>
      expect(
        screen
          .getByText(DISABLE_TITLE)
          .closest('.ant-popover')!
          .classList.contains('ant-popover-hidden'),
      ).toBe(true),
    );
    expect(h.put).not.toHaveBeenCalled();
    expect(auto().getAttribute('aria-checked')).toBe('true');
  });

  it('выключение после подтверждения: тело { autoUpdEnabled: false }, подсказка «выключена» с прежней датой и предупреждением о ②', async () => {
    h.get.mockResolvedValue({ ...SETTINGS, autoUpdEnabled: true, autoUpdSince: SINCE });
    h.put.mockResolvedValue({ ...SETTINGS, autoUpdEnabled: false, autoUpdSince: SINCE });
    await autoReady();
    fireEvent.click(auto());
    await screen.findByText(DISABLE_TITLE);
    fireEvent.click(screen.getByRole('button', { name: 'Выключить' }));
    await waitFor(() => expect(h.put).toHaveBeenCalledTimes(1));
    expect(h.put).toHaveBeenCalledWith('/admin/settings', { autoUpdEnabled: false });
    await waitFor(() => expect(auto().getAttribute('aria-checked')).toBe('false'));
    expect(await within(card()).findByText(hintPaused())).toBeTruthy();
    expect(await screen.findByText('Автокатегоризация УПД выключена')).toBeTruthy();
  });

  it('переключатель не входит в «Сохранить»: он не включает кнопку и не попадает в её тело', async () => {
    h.get.mockResolvedValue({ ...SETTINGS, autoUpdEnabled: true, autoUpdSince: SINCE });
    h.put.mockResolvedValueOnce({ ...SETTINGS, autoUpdEnabled: false, autoUpdSince: SINCE });
    await autoReady();
    fireEvent.click(auto());
    await screen.findByText(DISABLE_TITLE);
    fireEvent.click(screen.getByRole('button', { name: 'Выключить' }));
    await waitFor(() => expect(h.put).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(auto().getAttribute('aria-checked')).toBe('false'));
    expect(save().disabled).toBe(true);
    // правка поля и «Сохранить» — в теле только это поле
    h.put.mockResolvedValueOnce({
      ...SETTINGS,
      autoUpdEnabled: false,
      autoUpdSince: SINCE,
      sortingConcurrency: 3,
    });
    fireEvent.change(within(card()).getByRole('spinbutton', { name: 'Параллельность' }), {
      target: { value: '3' },
    });
    fireEvent.click(save());
    await waitFor(() => expect(h.put).toHaveBeenCalledTimes(2));
    expect(h.put).toHaveBeenLastCalledWith('/admin/settings', { sortingConcurrency: 3 });
  });

  it('отказ сервера: его текст, переключатель остаётся как был', async () => {
    h.put.mockRejectedValue(new Error('Нужна роль admin'));
    await autoReady();
    fireEvent.click(auto());
    await screen.findByText(CONFIRM_TITLE);
    fireEvent.click(screen.getByRole('button', { name: 'Включить' }));
    expect(await screen.findByText('Нужна роль admin')).toBeTruthy();
    await waitFor(() => expect(auto().disabled).toBe(false));
    expect(auto().getAttribute('aria-checked')).toBe('false');
  });

  it('без права правки переключатель недоступен: подтверждения и запроса нет', async () => {
    h.canEdit = false;
    await autoReady();
    expect(auto().disabled).toBe(true);
    fireEvent.click(auto());
    expect(screen.queryByText(CONFIRM_TITLE)).toBeNull();
    expect(screen.queryByText(DISABLE_TITLE)).toBeNull();
    expect(h.put).not.toHaveBeenCalled();
  });
});

describe('Автокатегоризация УПД — тестовый запуск', () => {
  const STATS_TITLE = 'Автокатегоризация УПД — тестовый запуск';
  const statsCalls = () =>
    h.get.mock.calls.filter(([url]) => String(url).startsWith('/admin/upd-categorization/stats'));

  it('manager: блока сводки нет, сводку не запрашивает', async () => {
    useAuthStore.setState({ user: { role: 'manager' } as never });
    await ready();
    expect(screen.queryByText(STATS_TITLE)).toBeNull();
    expect(statsCalls()).toHaveLength(0);
  });

  it('admin: блок сводки есть и запрашивает сводку', async () => {
    useAuthStore.setState({ user: { role: 'admin' } as never });
    h.get.mockImplementation(async (url: string) =>
      url.startsWith('/admin/upd-categorization/stats')
        ? {
            enabled: false,
            since: null,
            documents: { notEnrolled: 0, pending: 0, running: 0, done: 0, failed: 0, skipped: 0 },
            lines: { classified: 0, lowConfidence: 0, unclassified: 0, service: 0, failed: 0 },
            calls: 0,
            inputTokens: 0,
            costUsd: 0,
            lastFinishedAt: null,
            filter: 'all',
            total: 0,
            recent: [],
          }
        : SETTINGS,
    );
    await ready();
    expect(await screen.findByText(STATS_TITLE)).toBeTruthy();
    expect(await screen.findByText('Очередь пуста')).toBeTruthy();
    expect(statsCalls()).toEqual([['/admin/upd-categorization/stats?filter=all']]);
  });
});
