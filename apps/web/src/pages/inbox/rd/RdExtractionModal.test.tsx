// @vitest-environment jsdom
/**
 * Окно «Распознать в RD» (OCR v1 + извлечение OpenRouter): состояния (не настроен, нет
 * прогонов, превью по файлам, ход по файлам, готово), авто-запуск извлечения ровно один раз,
 * «Извлечь заново», четыре вкладки результата, выбор прогона, опрос. Подмена — `services/api`:
 * сервер и сам RD в тестах не нужны, живых вызовов нет.
 */
import {
  act,
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  RdOrExtraction,
  RdRunDetail,
  RdRunResultResponse,
  RdRunsResponse,
} from '@matcheck/contracts';
import {
  ATTEMPT_PAGES,
  BODY_JSON,
  DOC_ID,
  DOC_RESULT,
  RUN_DONE,
  RUN_DRAFT,
  RUN_SENT,
  SHA_A,
  SHA_B,
  VERDICT_NO_PROMPT,
  VERDICT_OK,
  VERDICT_TOO_MANY,
  abandonedAttempt,
  attempt,
  detail,
  doneOcrRequest,
  doneRun,
  failedAttempt,
  multiDraft,
  ocrRequest,
  ocrResult,
  ocrResultPhoto,
  resultResponse,
  runningAttempt,
  sentRun,
  summary,
} from './rdTestFixtures';
import { fmtDateTime, fmtTime } from './rdLabels';
import { sortingClassification } from '../../../components/sorting/sortingTestFixtures';

vi.setConfig({ testTimeout: 30_000 });
// Ожидания `findBy*` / `waitFor` по умолчанию — 1 с: под нагрузкой машины (load 20–30) окно с
// несколькими таблицами рисуется дольше, и тесты падали «Unable to find …» без ошибки в
// логике. Ожидание успеха удлиняется, проверки «этого нет» ждут явными паузами, не таймаутом.
configure({ asyncUtilTimeout: 8_000 });

const apiGet = vi.fn();
const apiPost = vi.fn();
/** Роль человека: окно RD открыто admin и manager, а сортировка строк — только admin. */
const auth = { role: 'admin' };

vi.mock('../../../stores/auth', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({ user: { id: 'u1', role: auth.role } }),
}));

vi.mock('../../../services/api', () => {
  class ApiError extends Error {
    constructor(
      public status: number,
      public code: string,
      message: string,
      public payload?: unknown,
    ) {
      super(message);
    }
  }
  return { ApiError, api: { get: apiGet, post: apiPost } };
});

const { RdExtractionModal, runOptionLabel } = await import('./RdExtractionModal');
const { ApiError } = await import('../../../services/api');
const { rdRunKey } = await import('../../../services/rdExtraction');

interface World {
  runs: RdRunsResponse;
  details: Record<string, RdRunDetail>;
  results: Record<string, RdRunResultResponse>;
}
let world: World;

function setWorld(details: RdRunDetail[], results: Record<string, RdRunResultResponse> = {}) {
  world = {
    runs: { configured: true, configError: null, runs: details.map(summary) },
    details: Object.fromEntries(details.map((d) => [d.id, d])),
    results,
  };
}

const getCalls = (path: string) => apiGet.mock.calls.filter((c) => c[0] === path).length;
const postCalls = (path: string) => apiPost.mock.calls.filter((c) => c[0] === path).length;
const extractPath = (runId: string) => `/admin/rd/runs/${runId}/extract`;

/** Сортировка строк открыта только admin, а он ходит с `?debug=1`: принимаем оба пути. */
const isSortingRun = (url: unknown) => url === '/sorting/run' || url === '/sorting/run?debug=1';

/** Сервер сортировки строк: `POST /sorting/run` отвечает готовым блоком `classification`. */
function serverSorts() {
  apiPost.mockImplementation(async (url: string) => {
    if (!isSortingRun(url)) throw new Error(`unexpected POST ${url}`);
    return { classification: sortingClassification() };
  });
}
const sortingBodies = () => apiPost.mock.calls.filter((c) => isSortingRun(c[0])).map((c) => c[1]);

beforeEach(() => {
  apiGet.mockReset().mockImplementation(async (url: string) => {
    if (url === `/admin/rd/source-documents/${DOC_ID}/runs`) return world.runs;
    const result = /^\/admin\/rd\/runs\/([^/]+)\/result$/.exec(url);
    if (result) {
      const r = world.results[result[1]!];
      if (!r) throw new ApiError(404, 'result_not_found', 'У прогона нет сохранённого результата');
      return r;
    }
    const run = /^\/admin\/rd\/runs\/([^/]+)$/.exec(url);
    if (run) {
      const d = world.details[run[1]!];
      if (!d) throw new ApiError(404, 'not_found', 'Прогон не найден');
      return d;
    }
    // Кнопки сортировки во вкладке «Документ»: настройка «включена».
    if (url === '/admin/settings') {
      return {
        updParseMode: 'llm',
        externalService: 'openrouter',
        rdOrModel: null,
        rdOrModelDefault: 'google/gemini-3-flash-preview',
        sortingEnabled: true,
        sortingDecisionModel: 'perplexity/pplx-decider-v1.2',
        sortingCategoryFloor: 0.02,
        sortingCategoryThreshold: 0.6,
        sortingSubcategoryFloor: 0.02,
        sortingSubcategoryThreshold: 0.6,
        sortingConcurrency: 2,
      };
    }
    throw new Error(`unexpected GET ${url}`);
  });
  apiPost.mockReset();
  auth.role = 'admin';
  setWorld([]);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function renderModal(open = true, prepare?: (client: QueryClient) => void) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  prepare?.(client);
  const tree = (o: boolean) => (
    <QueryClientProvider client={client}>
      <RdExtractionModal sourceDocumentId={DOC_ID} open={o} onClose={() => {}} />
    </QueryClientProvider>
  );
  const result = render(tree(open));
  return { ...result, client, setOpen: (o: boolean) => result.rerender(tree(o)) };
}

/** Значение строки «Описания» по её подписи (th → соседний td). Подпись может повторяться в заголовках таблиц — берём `th` «Описания». */
function describedValue(label: string): string {
  const th = Array.from(document.querySelectorAll('.ant-descriptions-item-label')).find(
    (el) => el.textContent === label,
  );
  return th?.nextElementSibling?.textContent ?? '';
}

const headers = (root: ParentNode = document) =>
  Array.from(root.querySelectorAll('.ant-table-thead th'))
    .map((th) => th.textContent ?? '')
    .filter((t) => t !== '');

const activePanel = () => document.querySelector<HTMLElement>('.ant-tabs-tabpane-active')!;
/**
 * «Выбрать все» в шапке позиций «Документа». Колонка отметок появляется, когда пришли
 * настройки (сортировка включена), — ждём её, иначе номера колонок плывут.
 */
const selectAllItems = () =>
  waitFor(() => {
    const box = activePanel().querySelector<HTMLInputElement>(
      '.ant-table-thead input[type=checkbox]',
    );
    if (!box) throw new Error('колонки отметок ещё нет');
    return box;
  });
const extractionRow = () => screen.getByRole('region', { name: 'Извлечение OpenRouter' });
const fileRows = () => screen.getByRole('region', { name: 'Ход по файлам' });

/** Сервер принимает `POST /extract`: записывает попытку в деталь и сырой ответ в результат. */
function serverExtracts(
  runId: string,
  made: RdOrExtraction,
  ocrFiles?: Array<Record<string, unknown>>,
) {
  apiPost.mockImplementation(async (url: string) => {
    if (url !== extractPath(runId)) throw new Error(`unexpected POST ${url}`);
    const prev = world.details[runId]!;
    world.details[runId] = { ...prev, extractions: [...prev.extractions, made] };
    world.results[runId] = resultResponse(
      ocrFiles ?? [ocrResult()],
      [...prev.extractions, made].map((a) => ({
        attemptNo: a.attemptNo,
        responseRaw: a.result === null ? null : JSON.stringify(a.result),
      })),
    );
    return { extraction: made };
  });
}

/** Завершённый прогон, у которого OCR готов, а попыток извлечения ещё не было. */
function readyRun(over: Partial<RdRunDetail> = {}): RdRunDetail {
  return doneRun({ extraction: VERDICT_OK, extractions: [], ...over });
}

describe('окно «Распознать в RD» — открытие', () => {
  it('закрытое окно запросов не делает', async () => {
    renderModal(false);
    await new Promise((r) => setTimeout(r, 30));
    expect(apiGet).not.toHaveBeenCalled();
  });

  it('RD не настроен — причина, без «Собрать превью»', async () => {
    world.runs = { configured: false, configError: 'Не задан токен RD', runs: [] };
    renderModal();
    expect(await screen.findByText('RD не настроен')).toBeTruthy();
    expect(screen.getByText('Не задан токен RD')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Собрать превью' })).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('нет прогонов → «Собрать превью» (долгий таймаут) → превью черновика', async () => {
    const draft = detail();
    apiPost.mockImplementation(async (url: string) => {
      expect(url).toBe(`/admin/rd/source-documents/${DOC_ID}/draft`);
      setWorld([draft]);
      return draft;
    });
    renderModal();

    fireEvent.click(await screen.findByRole('button', { name: 'Собрать превью' }));

    expect(await screen.findByText('rd.example.test')).toBeTruthy();
    const [, , opts] = apiPost.mock.calls[0]!;
    expect(opts.timeoutMs).toBeGreaterThan(20_000);
    expect(apiPost).toHaveBeenCalledTimes(1);
  });
});

describe('окно «Распознать в RD» — превью по файлам', () => {
  it('один файл: хост, состав, проверки, тело POST без изменения содержимого', async () => {
    setWorld([
      detail({
        checks: [
          { code: 'a', ok: true, severity: 'block', message: 'Приём у RD включён' },
          { code: 'b', ok: false, severity: 'warn', message: 'Режим careful не нужен' },
        ],
      }),
    ]);
    renderModal();

    expect(await screen.findByText('rd.example.test')).toBeTruthy();
    // состав
    expect(screen.getByText('upd.pdf')).toBeTruthy();
    expect(screen.getByText('1–2')).toBeTruthy();
    expect(screen.getByText('как есть')).toBeTruthy();
    // проверки: пройденная и предупреждение — разными значками
    expect(screen.getByLabelText('пройдена')).toBeTruthy();
    expect(screen.getByLabelText('предупреждение')).toBeTruthy();
    // тело: с отступами, но то же содержимое
    const pre = screen.getByLabelText('Тело запроса, файл 1');
    expect(pre.textContent).toBe(JSON.stringify(JSON.parse(BODY_JSON), null, 2));
    expect(JSON.parse(pre.textContent ?? '')).toEqual(JSON.parse(BODY_JSON));
    expect((screen.getByRole('button', { name: 'Отправить' }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it('несколько файлов: тело POST каждого файла готовой строкой, проверки по файлам, блок «Извлечение» — доступно', async () => {
    const run = multiDraft(3, {
      checks: [
        {
          code: 'file_ok',
          ok: true,
          severity: 'block',
          message: 'Файл upd.pdf: тип и размер в пределах',
        },
        {
          code: 'file_ok',
          ok: true,
          severity: 'block',
          message: 'Файл page2.jpg: тип и размер в пределах',
        },
        {
          code: 'file_ok',
          ok: true,
          severity: 'block',
          message: 'Файл page3.jpg: тип и размер в пределах',
        },
      ],
    });
    setWorld([run]);
    renderModal();

    await screen.findByText('rd.example.test');
    // состав: три файла
    expect(screen.getAllByText('page2.jpg').length).toBeGreaterThan(0);
    expect(screen.getAllByText('page3.jpg').length).toBeGreaterThan(0);
    // тела POST: у каждого файла своё, байт в байт то, что заморожено сервером (с отступами)
    for (const r of run.ocrRequests) {
      const pre = screen.getByLabelText(`Тело запроса, файл ${r.fileIndex + 1}`);
      expect(pre.textContent).toBe(JSON.stringify(JSON.parse(r.requestBody), null, 2));
      expect(JSON.parse(pre.textContent ?? '').external_request_id).toBe(r.externalRequestId);
    }
    expect(screen.getByText('Файл 2: page2.jpg')).toBeTruthy();
    // проверки по каждому файлу (один код у трёх — дублей ключей нет)
    expect(screen.getByText('Файл page2.jpg: тип и размер в пределах')).toBeTruthy();
    // блок «Извлечение»: вид → промт, модель, листов ≤ 5
    expect(screen.getByText('Извлечение (OpenRouter)')).toBeTruthy();
    expect(describedValue('Вид документа')).toBe('УПД');
    expect(describedValue('Промт')).toBe('upd');
    expect(describedValue('Модель')).toBe('google/gemini-3-flash-preview');
    expect(describedValue('Листов')).toBe('4, максимум 5');
    expect(
      screen.getByText('Когда RD вернёт текст по всем файлам, окно само запустит извлечение'),
    ).toBeTruthy();
  });

  it('вид без промта: причина «для вида X промта нет», отправить OCR можно', async () => {
    setWorld([detail({ extraction: VERDICT_NO_PROMPT })]);
    renderModal();

    expect(
      await screen.findByText('Извлечение недоступно: для вида «накладная (ТН / 1-Т)» промта нет'),
    ).toBeTruthy();
    expect(describedValue('Вид документа')).toBe('накладная (ТН / 1-Т)');
    expect(describedValue('Промт')).toBe('нет');
    expect((screen.getByRole('button', { name: 'Отправить' }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it('листов больше предела: «листов 7, максимум 5», отправить OCR можно', async () => {
    setWorld([detail({ extraction: VERDICT_TOO_MANY })]);
    renderModal();

    expect(await screen.findByText('Извлечение недоступно: листов 7, максимум 5')).toBeTruthy();
    expect(describedValue('Листов')).toBe('7, максимум 5');
    expect((screen.getByRole('button', { name: 'Отправить' }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it('незнакомая причина недоступности и вид документа показываются кодом', async () => {
    setWorld([
      detail({
        extraction: {
          ...VERDICT_NO_PROMPT,
          docKind: 'brand_new_kind',
          reason: 'brand_new_reason',
        },
      }),
    ]);
    renderModal();

    expect(await screen.findByText('Извлечение недоступно: brand_new_reason')).toBeTruthy();
    expect(describedValue('Вид документа')).toBe('brand_new_kind');
  });

  it('превью с причиной — «Отправить» недоступна, причина на экране', async () => {
    setWorld([
      detail({
        canSend: false,
        sendBlockedReason: 'RD не принимает тип «application/xml»',
        files: [],
        ocrRequests: [],
        checks: [{ code: 'mime', ok: false, severity: 'block', message: 'Тип файла не разрешён' }],
      }),
    ]);
    renderModal();

    expect(await screen.findByText(/«Отправить» недоступна: RD не принимает тип/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Отправить' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.getByLabelText('не пройдена')).toBeTruthy();
    expect(screen.getByText(/Состав не собран/)).toBeTruthy();
    expect(screen.getByText('Заявок по файлам нет.')).toBeTruthy();
  });

  it('черновик устарел — предупреждение и «Пересобрать превью»; поля подсказки для RD в превью нет', async () => {
    setWorld([detail({ draftExpired: true })]);
    apiPost.mockImplementation(async () => detail());
    renderModal();

    expect(await screen.findByText('Черновику больше 24 часов')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/Подсказк|hint/i);
    expect(screen.queryByRole('textbox')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Пересобрать превью' }));
    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith(
        `/admin/rd/source-documents/${DOC_ID}/draft`,
        undefined,
        expect.objectContaining({ timeoutMs: expect.any(Number) }),
      ),
    );
  });

  it('«Отправить» — долгий таймаут, потом ход заявки по файлам', async () => {
    setWorld([detail()]);
    apiPost.mockImplementation(async () => {
      const sent = sentRun({ id: RUN_DRAFT });
      world.details[RUN_DRAFT] = sent;
      return sent;
    });
    renderModal();

    fireEvent.click(await screen.findByRole('button', { name: 'Отправить' }));

    expect(await screen.findByText(/Распознавание в RD: завершено файлов 0 из 1/)).toBeTruthy();
    const [url, , opts] = apiPost.mock.calls[0]!;
    expect(url).toBe(`/admin/rd/runs/${RUN_DRAFT}/send`);
    expect(opts.timeoutMs).toBeGreaterThanOrEqual(300_000);
  });

  it('отказ отправки — текст сервера в окне', async () => {
    setWorld([detail()]);
    apiPost.mockRejectedValue(new ApiError(409, 'send_in_progress', 'Уже отправляется'));
    renderModal();

    fireEvent.click(await screen.findByRole('button', { name: 'Отправить' }));

    expect(await screen.findByText('Уже отправляется')).toBeTruthy();
  });

  it('отказ без текста — показывается код сервера, а не «Conflict»', async () => {
    setWorld([detail()]);
    apiPost.mockRejectedValue(new ApiError(409, 'send_in_progress', 'Conflict'));
    renderModal();

    fireEvent.click(await screen.findByRole('button', { name: 'Отправить' }));

    expect(await screen.findByText('Сервер отказал (409, send_in_progress).')).toBeTruthy();
  });

  it('прошлая отправка не удалась — причина из черновика', async () => {
    setWorld([detail({ errorMessage: 'RD занят, повторите через 12 с' })]);
    renderModal();
    expect(await screen.findByText('Прошлая отправка не удалась')).toBeTruthy();
    expect(screen.getByText('RD занят, повторите через 12 с')).toBeTruthy();
  });
});

describe('окно «Распознать в RD» — ход по файлам', () => {
  const soon = () => new Date(Date.now() + 20 * 60_000).toISOString();

  it('строка на файл: состояние по-русски, листов готово из всего, причина ожидания; затем «Извлечение OpenRouter: ждёт OCR»', async () => {
    const next = soon();
    setWorld([
      sentRun({
        files: [
          { ...detail().files[0]!, fileIndex: 0, name: 'a.pdf' },
          { ...detail().files[0]!, fileIndex: 1, name: 'b.jpg' },
          { ...detail().files[0]!, fileIndex: 2, name: 'c.jpg' },
          { ...detail().files[0]!, fileIndex: 3, name: 'd.jpg' },
        ],
        ocrRequests: [
          doneOcrRequest(0),
          ocrRequest(1, {
            phase: 'submitted',
            rdState: 'running',
            lastStatus: {
              state: 'running',
              pages: { total: 3, recognized: 1, failed: 0 },
              waiting_reason: 'inflight_limit',
            },
          }),
          ocrRequest(2, { phase: 'submitted', rdState: 'queued', lastStatus: { state: 'queued' } }),
          ocrRequest(3, { nextSendAt: next, errorCode: 'client_backlog_full' }),
        ],
      }),
    ]);
    renderModal();

    expect(await screen.findByText('Распознавание в RD: завершено файлов 1 из 4')).toBeTruthy();
    const rows = within(fileRows()).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(4);
    expect(within(rows[0]!).getByText('Готово')).toBeTruthy();
    expect(within(rows[0]!).getByText('2 из 2')).toBeTruthy();
    expect(within(rows[1]!).getByText('Идёт распознавание')).toBeTruthy();
    expect(within(rows[1]!).getByText('1 из 3')).toBeTruthy();
    expect(
      within(rows[1]!).getByText(/занят общий потолок распознаваний проекта у RD/),
    ).toBeTruthy();
    expect(within(rows[2]!).getByText('В очереди на распознавание')).toBeTruthy();
    // файл за очередью RD: ждёт места до HH:MM
    expect(within(rows[3]!).getByText(`ждёт места в очереди RD до ${fmtTime(next)}`)).toBeTruthy();
    // извлечение ждёт OCR; запросов на него нет
    expect(within(extractionRow()).getByText('ждёт OCR')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Извлечь/ })).toBeNull();
    expect(postCalls(extractPath(RUN_SENT))).toBe(0);
  });

  it('очередь RD: следующие файлы без кода — тот же текст; иной код — «отправка отложена, повтор в HH:MM» + текст ошибки', async () => {
    const next = soon();
    setWorld([
      sentRun({
        files: [0, 1, 2].map((i) => ({
          ...detail().files[0]!,
          fileIndex: i,
          name: `f${i + 1}.jpg`,
        })),
        ocrRequests: [
          ocrRequest(0, { nextSendAt: next, errorCode: 'rate_limited' }),
          ocrRequest(1, { nextSendAt: next }),
          ocrRequest(2, {
            nextSendAt: next,
            errorCode: 'network_error',
            errorMessage: 'RD не отвечает по сети',
          }),
        ],
      }),
    ]);
    renderModal();

    await screen.findByRole('region', { name: 'Ход по файлам' });
    const queued = `ждёт места в очереди RD до ${fmtTime(next)}`;
    expect(within(fileRows()).getAllByText(queued)).toHaveLength(2);
    expect(
      within(fileRows()).getByText(`отправка отложена, повтор в ${fmtTime(next)}`),
    ).toBeTruthy();
    expect(within(fileRows()).getByText('RD не отвечает по сети')).toBeTruthy();
    expect(within(fileRows()).getByText(/нет связи с RD \(network_error\)/)).toBeTruthy();
  });

  it('частичный результат у failed/canceled с результатом — «только просмотр»; без результата — код ошибки файла', async () => {
    setWorld([
      sentRun({
        phase: 'submitted',
        files: [0, 1].map((i) => ({ ...detail().files[0]!, fileIndex: i, name: `f${i + 1}.jpg` })),
        ocrRequests: [
          doneOcrRequest(0, { rdState: 'failed', errorCode: 'recognition_failed' }),
          doneOcrRequest(1, { rdState: 'failed', errorCode: 'pdf_encrypted', hasResult: false }),
        ],
      }),
    ]);
    renderModal();

    await screen.findByRole('region', { name: 'Ход по файлам' });
    const rows = within(fileRows()).getAllByRole('row').slice(1);
    expect(within(rows[0]!).getByText('частичный результат, только просмотр')).toBeTruthy();
    expect(
      within(rows[0]!).getByText(/ни один лист не распознан \(recognition_failed\)/),
    ).toBeTruthy();
    expect(within(rows[1]!).queryByText('частичный результат, только просмотр')).toBeNull();
    expect(within(rows[1]!).getByText(/PDF защищён паролем \(pdf_encrypted\)/)).toBeTruthy();
  });

  it('незнакомое состояние, причина ожидания и код показываются кодом', async () => {
    setWorld([
      sentRun({
        ocrRequests: [
          ocrRequest(0, {
            phase: 'submitted',
            rdState: 'brand_new_state',
            errorCode: 'brand_new_code',
            lastStatus: { state: 'brand_new_state', waiting_reason: 'brand_new_reason' },
          }),
        ],
      }),
    ]);
    renderModal();

    await screen.findByRole('region', { name: 'Ход по файлам' });
    expect(within(fileRows()).getByText('brand_new_state')).toBeTruthy();
    expect(within(fileRows()).getByText('ожидание: brand_new_reason')).toBeTruthy();
    expect(within(fileRows()).getByText('brand_new_code')).toBeTruthy();
  });

  it('опрос раз в 5 с; завершился — текст OCR и извлечение стартуют сами, опроса больше нет', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const poll = `/admin/rd/runs/${RUN_SENT}`;
    setWorld([sentRun()], { [RUN_SENT]: resultResponse([ocrResult()]) });
    const made = attempt(1);
    serverExtracts(RUN_SENT, made);
    renderModal();

    await screen.findByText(/Распознавание в RD: завершено файлов 0 из 1/);
    expect(getCalls(poll)).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    expect(getCalls(poll)).toBe(2);

    // RD закончил — следующий опрос приносит завершённый прогон с результатом
    world.details[RUN_SENT] = readyRun({ id: RUN_SENT });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    expect(await screen.findByRole('tab', { name: 'Служебное' })).toBeTruthy();
    await waitFor(() => expect(postCalls(extractPath(RUN_SENT))).toBe(1));
    // после ответа извлечения деталь и результат перечитаны, дальше — тишина
    await within(extractionRow()).findByText('готово');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    const polls = getCalls(poll);
    const results = getCalls(`${poll}/result`);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(getCalls(poll)).toBe(polls);
    expect(getCalls(`${poll}/result`)).toBe(results);
    expect(postCalls(extractPath(RUN_SENT))).toBe(1);
  });

  it('«Отменить» — подтверждение и запрос отмены', async () => {
    setWorld([sentRun()]);
    apiPost.mockImplementation(async () => sentRun({ cancelRequestedAt: '2026-12-07T10:06:00Z' }));
    renderModal();

    fireEvent.click(await screen.findByRole('button', { name: 'Отменить' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Отменить заявки' }));

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith(
        `/admin/rd/runs/${RUN_SENT}/cancel`,
        undefined,
        expect.objectContaining({ timeoutMs: 80_000 }),
      ),
    );
  });
});

describe('окно «Распознать в RD» — авто-запуск извлечения', () => {
  const path = extractPath(RUN_DONE);

  it('OCR готов, попыток нет: один POST /extract с таймаутом 300 с; «идёт» → «готово»', async () => {
    setWorld([readyRun()], { [RUN_DONE]: resultResponse() });
    const made = attempt(1);
    let release!: () => void;
    apiPost.mockImplementation(
      (url: string) =>
        new Promise((resolve) => {
          expect(url).toBe(path);
          release = () => {
            world.details[RUN_DONE] = readyRun({ extractions: [made] });
            world.results[RUN_DONE] = resultResponse(
              [ocrResult()],
              [{ attemptNo: 1, responseRaw: JSON.stringify(DOC_RESULT) }],
            );
            resolve({ extraction: made });
          };
        }),
    );
    renderModal();

    await screen.findByRole('tab', { name: 'Служебное' });
    await waitFor(() => expect(postCalls(path)).toBe(1));
    expect(apiPost.mock.calls[0]![2]).toEqual({ timeoutMs: 300_000 });
    // авто-запуск помечен: сервер откажет, если попытка у прогона уже есть
    expect(apiPost.mock.calls[0]![1]).toEqual({ auto: true });
    // пока модель думает: «идёт», кнопка недоступна
    const row = extractionRow();
    expect(within(row).getByText('идёт')).toBeTruthy();
    expect(
      (within(row).getByRole('button', { name: /Извлечь/ }) as HTMLButtonElement).disabled,
    ).toBe(true);

    await act(async () => {
      release();
    });
    expect(await within(row).findByText('готово')).toBeTruthy();
    expect(within(row).getByText(/модель google\/gemini-3-flash-preview/)).toBeTruthy();
    expect(postCalls(path)).toBe(1);
  });

  it('перерисовка и повторное открытие окна второго вызова не дают, даже если деталь ещё не знает о попытке', async () => {
    setWorld([readyRun()], { [RUN_DONE]: resultResponse() });
    // ответ пришёл, а деталь прогона в «базе» попытку пока не показывает — окно всё равно не повторяет
    apiPost.mockResolvedValue({ extraction: attempt(1) });
    const view = renderModal();

    await waitFor(() => expect(postCalls(path)).toBe(1));
    await screen.findByRole('tab', { name: 'Служебное' });
    view.setOpen(true);
    view.setOpen(false);
    view.setOpen(true);
    await screen.findByRole('tab', { name: 'Служебное' });
    await new Promise((r) => setTimeout(r, 100));
    expect(postCalls(path)).toBe(1);
  });

  it('не запускается, если попытки уже есть, извлечение недоступно или OCR готов не по всем файлам', async () => {
    // уже есть попытка
    setWorld([readyRun({ extractions: [attempt(1)] })], {
      [RUN_DONE]: resultResponse([ocrResult()], [{ attemptNo: 1, responseRaw: '{}' }]),
    });
    renderModal();
    await screen.findByRole('tab', { name: 'Служебное' });
    await new Promise((r) => setTimeout(r, 50));
    expect(apiPost).not.toHaveBeenCalled();
    cleanup();

    // вердикт «недоступно»
    setWorld([readyRun({ extraction: VERDICT_TOO_MANY })], { [RUN_DONE]: resultResponse() });
    renderModal();
    await screen.findByRole('tab', { name: 'Служебное' });
    await new Promise((r) => setTimeout(r, 50));
    expect(apiPost).not.toHaveBeenCalled();
    cleanup();

    // OCR готов не по всем файлам
    setWorld([readyRun({ ocrReady: false })], { [RUN_DONE]: resultResponse() });
    renderModal();
    await screen.findByRole('tab', { name: 'Служебное' });
    await new Promise((r) => setTimeout(r, 50));
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('закрытое окно запрос на извлечение не шлёт', async () => {
    setWorld([readyRun()], { [RUN_DONE]: resultResponse() });
    renderModal(false);
    await new Promise((r) => setTimeout(r, 50));
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('409 «извлечение уже идёт» — не ошибка: ждём, опрашиваем деталь, потом показываем готовое; второго вызова нет', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const poll = `/admin/rd/runs/${RUN_DONE}`;
    setWorld([readyRun()], { [RUN_DONE]: resultResponse() });
    apiPost.mockRejectedValue(
      new ApiError(
        409,
        'extraction_in_progress',
        'Извлечение по этому прогону уже идёт — дождитесь результата',
        { error: 'extraction_in_progress' },
      ),
    );
    renderModal();

    await waitFor(() => expect(postCalls(path)).toBe(1));
    expect(
      await screen.findByText('Извлечение по этому прогону уже идёт — ждём результат'),
    ).toBeTruthy();
    expect(screen.queryByText('Извлечение не запущено')).toBeNull();
    expect(screen.queryByText(/Сервер отказал/)).toBeNull();

    // другая вкладка держит живую попытку: деталь покажет её при ближайшем опросе
    world.details[RUN_DONE] = readyRun({ extractions: [runningAttempt(1)] });
    const before = getCalls(poll);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    expect(getCalls(poll)).toBeGreaterThan(before);
    expect(await within(extractionRow()).findByText('идёт')).toBeTruthy();

    // попытка закрылась
    world.details[RUN_DONE] = readyRun({ extractions: [attempt(1)] });
    world.results[RUN_DONE] = resultResponse(
      [ocrResult()],
      [{ attemptNo: 1, responseRaw: JSON.stringify(DOC_RESULT) }],
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    expect(await within(extractionRow()).findByText('готово')).toBeTruthy();
    expect(postCalls(path)).toBe(1);
    // «уже идёт» с экрана ушло
    expect(screen.queryByText('Извлечение по этому прогону уже идёт — ждём результат')).toBeNull();
  });

  it('ответ не дождались (таймаут клиента) — не ошибка, пояснение; попытка найдётся опросом', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    setWorld([readyRun()], { [RUN_DONE]: resultResponse() });
    apiPost.mockRejectedValue(new ApiError(0, 'timeout', 'Превышено время ожидания запроса'));
    renderModal();

    expect(await screen.findByText('Ответ на извлечение не дождались')).toBeTruthy();
    expect(screen.queryByText('Извлечение не запущено')).toBeNull();

    world.details[RUN_DONE] = readyRun({ extractions: [attempt(1)] });
    world.results[RUN_DONE] = resultResponse(
      [ocrResult()],
      [{ attemptNo: 1, responseRaw: JSON.stringify(DOC_RESULT) }],
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    expect(await within(extractionRow()).findByText('готово')).toBeTruthy();
    expect(screen.queryByText('Ответ на извлечение не дождались')).toBeNull();
  });

  it.each([
    [
      409,
      'ocr_not_ready',
      'OCR ещё не готов: файл 2 — RD ещё обрабатывает файл',
      { details: { notReady: [{ fileIndex: 1, reason: 'not_finished' }] } },
    ],
    [422, 'no_prompt_for_kind', 'Активный промт «upd» не найден в справочнике промтов', undefined],
    [422, 'too_many_pages', 'Листов 7, максимум 5', undefined],
    [503, 'creds_missing', 'Ключ OpenRouter не настроен', undefined],
    [503, 'limiter_busy', 'Сервер занят другим извлечением — повторите через минуту', undefined],
  ])(
    'ошибка ворот %i %s — понятный текст, окно живо, «Извлечь» доступна для повтора',
    async (status, code, text, payload) => {
      setWorld([readyRun()], { [RUN_DONE]: resultResponse() });
      apiPost.mockRejectedValue(new ApiError(status, code, text, { error: code, ...payload }));
      renderModal();

      expect(await screen.findByText('Извлечение не запущено')).toBeTruthy();
      expect(screen.getByText(text)).toBeTruthy();
      // автоповтора нет, но ручной есть
      await new Promise((r) => setTimeout(r, 50));
      expect(postCalls(path)).toBe(1);
      expect(
        (within(extractionRow()).getByRole('button', { name: 'Извлечь' }) as HTMLButtonElement)
          .disabled,
      ).toBe(false);
      expect(screen.getByRole('tab', { name: 'Служебное' })).toBeTruthy();
    },
  );
});

describe('окно «Распознать в RD» — «Извлечь заново»', () => {
  const path = extractPath(RUN_DONE);

  it('новая попытка: второй вызов, прежняя сохраняется, «Документ» показывает свежую', async () => {
    const first = attempt(1);
    setWorld([readyRun({ extractions: [first] })], {
      [RUN_DONE]: resultResponse(
        [ocrResult()],
        [{ attemptNo: 1, responseRaw: JSON.stringify(DOC_RESULT) }],
      ),
    });
    serverExtracts(RUN_DONE, attempt(2, { result: { ...DOC_RESULT, docNumber: '124' } }));
    renderModal();

    const button = await screen.findByRole('button', { name: 'Извлечь заново' });
    expect(postCalls(path)).toBe(0);
    fireEvent.click(button);

    await waitFor(() => expect(postCalls(path)).toBe(1));
    expect(apiPost.mock.calls[0]![2]).toEqual({ timeoutMs: 300_000 });
    // «Извлечь заново» — без `auto`: новая попытка, даже когда прежняя есть
    expect(apiPost.mock.calls[0]![1]).toBeUndefined();
    expect(await within(extractionRow()).findByText('Попыток: 2')).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: 'Документ' }));
    expect(await within(activePanel()).findByText('124')).toBeTruthy();
    // прежняя попытка в выборе
    fireEvent.mouseDown(
      within(activePanel()).getByRole('combobox', { name: 'Попытка извлечения' }),
    );
    expect(
      await screen.findByTitle(new RegExp(`^№1 — готово · ${fmtDateTime(first.startedAt)}`)),
    ).toBeTruthy();
  });

  it('пока попытка идёт — кнопка недоступна; аренда истекла (рестарт сервера) — «оборвана» и кнопка доступна', async () => {
    setWorld([readyRun({ extractions: [runningAttempt(1)] })], { [RUN_DONE]: resultResponse() });
    renderModal();
    await screen.findByRole('tab', { name: 'Служебное' });
    expect(within(extractionRow()).getByText('идёт')).toBeTruthy();
    expect(
      (within(extractionRow()).getByRole('button', { name: 'Извлечь заново' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    cleanup();

    const dead = abandonedAttempt(1);
    setWorld([readyRun({ extractions: [dead] })], { [RUN_DONE]: resultResponse() });
    renderModal();
    await screen.findByRole('tab', { name: 'Служебное' });
    expect(within(extractionRow()).getByText('оборвана')).toBeTruthy();
    expect(
      (within(extractionRow()).getByRole('button', { name: 'Извлечь заново' }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
    // автозапуска у прогона с попыткой нет
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('попытка с ошибкой output_truncated — это итог: ошибка и текст на строке, в «Документе» нет результата, повтор доступен', async () => {
    setWorld([readyRun({ extractions: [failedAttempt(1)] })], {
      [RUN_DONE]: resultResponse([ocrResult()], [{ attemptNo: 1, responseRaw: '{"choices":[]}' }]),
    });
    renderModal();

    await screen.findByRole('tab', { name: 'Служебное' });
    const row = extractionRow();
    expect(within(row).getByText('ошибка')).toBeTruthy();
    // причина — одной строкой: подпись кода и код; текст сервера её не повторяет
    expect(
      within(row).getByText('ответ модели обрезан (лимит вывода) (output_truncated)'),
    ).toBeTruthy();
    expect(within(row).queryByText('Ответ модели обрезан: finish_reason = length')).toBeNull();
    expect(
      (within(row).getByRole('button', { name: 'Извлечь заново' }) as HTMLButtonElement).disabled,
    ).toBe(false);
    // «Документ»: нет результата попытки, причина на месте
    fireEvent.click(screen.getByRole('tab', { name: 'Документ' }));
    expect(await within(activePanel()).findByText('У попытки №1 нет результата')).toBeTruthy();
    expect(within(activePanel()).getAllByText(/output_truncated/).length).toBeGreaterThan(0);
    // «Служебное»: итог и finish_reason в таблице попыток; текст сервера — в раскрытии попытки
    fireEvent.click(screen.getByRole('tab', { name: 'Служебное' }));
    expect(within(activePanel()).getByText('ошибка: output_truncated')).toBeTruthy();
    expect(within(activePanel()).getByText('length')).toBeTruthy();
    fireEvent.click(activePanel().querySelector<HTMLElement>('.ant-table-row-expand-icon')!);
    expect(
      await within(activePanel()).findByText('Ответ модели обрезан: finish_reason = length'),
    ).toBeTruthy();
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('незнакомый код ошибки попытки показывается кодом', async () => {
    setWorld(
      [
        readyRun({
          extractions: [failedAttempt(1, { errorCode: 'brand_new_code', errorMessage: null })],
        }),
      ],
      { [RUN_DONE]: resultResponse() },
    );
    renderModal();
    await screen.findByRole('tab', { name: 'Служебное' });
    expect(within(extractionRow()).getByText('brand_new_code')).toBeTruthy();
  });

  it('есть удачная и неудачная попытки: строка — итог последней (ошибка) с отсылкой к удачной', async () => {
    setWorld([readyRun({ extractions: [attempt(1), failedAttempt(2)] })], {
      [RUN_DONE]: resultResponse(),
    });
    renderModal();
    await screen.findByRole('tab', { name: 'Служебное' });
    const row = extractionRow();
    expect(within(row).getByText('ошибка')).toBeTruthy();
    expect(
      within(row).getByText('Есть удачная попытка — результат на вкладке «Документ».'),
    ).toBeTruthy();
    // «Документ» по умолчанию — последняя УДАЧНАЯ (№1)
    fireEvent.click(screen.getByRole('tab', { name: 'Документ' }));
    expect(await within(activePanel()).findByText(/Попытка №1/)).toBeTruthy();
  });
});

describe('окно «Распознать в RD» — завершённый прогон без извлечения', () => {
  it('извлечение недоступно (листов 7, максимум 5): причина на строке, OCR виден, вызова нет', async () => {
    setWorld([readyRun({ extraction: VERDICT_TOO_MANY })], { [RUN_DONE]: resultResponse() });
    renderModal();

    await screen.findByRole('tab', { name: 'Служебное' });
    const row = extractionRow();
    expect(within(row).getByText('недоступно')).toBeTruthy();
    expect(within(row).getByText('листов 7, максимум 5')).toBeTruthy();
    expect(within(row).queryByRole('button')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Текст OCR' }));
    expect(await screen.findByLabelText('Текст листа 1')).toBeTruthy();
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('вид без промта: «для вида «…» промта нет», OCR виден', async () => {
    setWorld([readyRun({ extraction: VERDICT_NO_PROMPT })], { [RUN_DONE]: resultResponse() });
    renderModal();
    await screen.findByRole('tab', { name: 'Служебное' });
    expect(
      within(extractionRow()).getByText('для вида «накладная (ТН / 1-Т)» промта нет'),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Документ' }));
    expect(await within(activePanel()).findByText('Извлечение ещё не выполнялось.')).toBeTruthy();
  });

  it('ocrReady = false: у файла частичный результат (failed) — «частичный результат, только просмотр», вызова нет, текст виден с пометкой', async () => {
    const run = readyRun({
      ocrReady: false,
      files: [
        { ...detail().files[0]!, fileIndex: 0, name: 'a.pdf' },
        { ...detail().files[0]!, fileIndex: 1, name: 'b.jpg' },
      ],
      ocrRequests: [
        doneOcrRequest(0),
        doneOcrRequest(1, { rdState: 'failed', errorCode: 'recognition_failed' }),
      ],
    });
    setWorld([run], { [RUN_DONE]: resultResponse([ocrResult(), ocrResultPhoto()]) });
    renderModal();

    await screen.findByRole('tab', { name: 'Служебное' });
    const row = extractionRow();
    expect(within(row).getByText('недоступно')).toBeTruthy();
    expect(
      within(row).getByText(
        /Файл 2: Ошибка; .*recognition_failed.*; частичный результат, только просмотр/,
      ),
    ).toBeTruthy();
    expect(within(row).queryByText(/Файл 1:/)).toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: 'Текст OCR' }));
    expect(await screen.findByText('Частичный результат: файл не дошёл до конца')).toBeTruthy();
    expect(screen.getByLabelText('Текст листа 3')).toBeTruthy();
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('ocrReady = false, результата нет ни у одного файла — ошибка прогона и код файла, /result не запрашивается', async () => {
    setWorld([
      doneRun({
        hasResult: false,
        rdState: 'failed',
        errorCode: 'ocr_incomplete',
        errorMessage: 'Без результата OCR файлы: 1 из 1',
        ocrReady: false,
        ocrRequests: [
          doneOcrRequest(0, {
            rdState: 'failed',
            hasResult: false,
            errorCode: 'too_many_pages',
            errorMessage: 'листов больше предела RD',
          }),
        ],
      }),
    ]);
    apiPost.mockImplementation(async () => detail());
    renderModal();

    expect(await screen.findByText('Прогон завершён без результата')).toBeTruthy();
    expect(screen.getAllByText(/у части файлов нет результата OCR/).length).toBeGreaterThan(0);
    expect(
      screen.getByText(/ocr_incomplete/, { selector: '.ant-alert-description div' }),
    ).toBeTruthy();
    expect(screen.getAllByText('Без результата OCR файлы: 1 из 1').length).toBeGreaterThan(0);
    // причина по файлу — в «Заявках по файлам» и на строке извлечения
    expect(
      screen.getAllByText(/листов больше допустимого \(too_many_pages\)/).length,
    ).toBeGreaterThan(0);
    expect(within(extractionRow()).getByText(/Файл 1: Ошибка/)).toBeTruthy();
    expect(getCalls(`/admin/rd/runs/${RUN_DONE}/result`)).toBe(0);
    expect(apiPost).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Новый прогон' }));
    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith(
        `/admin/rd/source-documents/${DOC_ID}/draft`,
        undefined,
        expect.anything(),
      ),
    );
  });

  it('отменённый прогон без результата — «Заявки отменены»', async () => {
    setWorld([
      doneRun({
        hasResult: false,
        rdState: 'canceled',
        ocrReady: false,
        ocrRequests: [doneOcrRequest(0, { rdState: 'canceled', hasResult: false })],
      }),
    ]);
    renderModal();
    expect(await screen.findByText('Заявки отменены, результата нет')).toBeTruthy();
  });
});

// ───────────────────────────── вкладки результата ─────────────────────────────

/** Многофайловый прогон: файл 1 — текст и пустой лист; файл 2 — текст и лист `missing`. */
function multiFileWorld(
  attempts: RdOrExtraction[] = [attempt(1)],
  over: Partial<RdRunDetail> = {},
) {
  const second = ocrResultPhoto({
    page_count: 2,
    pages: [
      {
        page_index: 0,
        status: 'recognized',
        markdown: 'Итого к оплате 12000,50\n\nДиректор Иванов',
        text: 'Итого к оплате 12000,50',
        blank: false,
        reason: null,
        layout: null,
        executors: [{ phase: 'ocr', endpoint_id: 'ep-3', kind: 'chandra' }],
      },
      {
        page_index: 1,
        status: 'missing',
        markdown: null,
        text: null,
        blank: false,
        reason: 'page_render_failed',
        layout: null,
        executors: [],
      },
    ],
  });
  const run = readyRun({
    files: [
      { ...detail().files[0]!, fileIndex: 0, name: 'upd.pdf', sha256: SHA_A },
      { ...detail().files[0]!, fileIndex: 1, name: 'page2.jpg', sha256: SHA_B, pages: [1, 2] },
    ],
    ocrRequests: [doneOcrRequest(0), doneOcrRequest(1)],
    extractions: attempts,
    ...over,
  });
  setWorld([run], {
    [RUN_DONE]: resultResponse(
      [ocrResult(), second],
      attempts.map((a) => ({
        attemptNo: a.attemptNo,
        responseRaw: a.result === null ? null : JSON.stringify(a.result),
      })),
    ),
  });
  return { run, second };
}

describe('окно «Распознать в RD» — вкладки результата', () => {
  it('четыре вкладки; «Служебное»: заявки по файлам, листы со сквозным номером, попытки извлечения', async () => {
    multiFileWorld();
    renderModal();

    for (const name of ['Служебное', 'Текст OCR', 'Документ', 'JSON']) {
      expect(await screen.findByRole('tab', { name })).toBeTruthy();
    }
    const panel = activePanel();
    // прогон
    expect(describedValue('OCR готов к извлечению')).toBe('да');
    // заявки по файлам: request_id, X-Request-ID, sha256 у нас / у RD, модель и профиль из результата
    const requests = within(panel).getByText('Заявки по файлам').closest('section')!;
    const reqRows = within(requests).getAllByRole('row').slice(1);
    expect(reqRows).toHaveLength(2);
    expect(within(reqRows[0]!).getByText('dococr_1')).toBeTruthy();
    expect(within(reqRows[0]!).getByText('x-req-77')).toBeTruthy();
    expect(within(reqRows[0]!).getByText('Готово')).toBeTruthy();
    expect(within(reqRows[0]!).getByText('совпадает')).toBeTruthy();
    expect(within(reqRows[0]!).getByText('chandra-ocr-2')).toBeTruthy();
    expect(within(reqRows[0]!).getByText('text.document')).toBeTruthy();
    expect(within(reqRows[1]!).getByText('dococr_2')).toBeTruthy();
    expect(within(reqRows[1]!).getByText('x-req-78')).toBeTruthy();
    // sha256 — коротко, с копированием; полного значения в таблице нет
    expect(within(requests).getAllByText('aaaaaaaaaaaa…').length).toBe(2);
    expect(requests.textContent).not.toContain(SHA_A);

    // листы: сквозной номер, файл, status, blank, reason, исполнители
    const pages = within(panel)
      .getByText(/Листов всего: 4/)
      .closest('section')!;
    const pageRows = within(pages).getAllByRole('row').slice(1);
    expect(pageRows.map((r) => within(r).getAllByRole('cell')[0]!.textContent)).toEqual([
      '1',
      '2',
      '3',
      '4',
    ]);
    expect(within(pageRows[1]!).getByText('да')).toBeTruthy(); // blank
    expect(within(pageRows[1]!).getByText(/ocr: chandra @ ep-2/)).toBeTruthy();
    expect(within(pageRows[2]!).getByText('2: page2.jpg, лист 1')).toBeTruthy();
    expect(within(pageRows[3]!).getByText('результата нет')).toBeTruthy();
    expect(
      within(pageRows[3]!).getByText('лист не отрисовался у RD (page_render_failed)'),
    ).toBeTruthy();

    // попытки извлечения
    const attemptsSection = within(panel)
      .getByText('Извлечение OpenRouter: попытки')
      .closest('section')!;
    expect(within(attemptsSection).getByText('готово')).toBeTruthy();
    expect(within(attemptsSection).getByText('google/gemini-3-flash-preview')).toBeTruthy();
    expect(within(attemptsSection).getByText('upd')).toBeTruthy();
    expect(within(attemptsSection).getByText('stop')).toBeTruthy();
  });

  it('«Служебное → попытка»: раскрытие — листы с OCR-статусом, расхождение числа листов, ступень сжатия, попытки модели', async () => {
    multiFileWorld();
    renderModal();
    await screen.findByRole('tab', { name: 'Служебное' });

    const attemptsSection = within(activePanel())
      .getByText('Извлечение OpenRouter: попытки')
      .closest('section')!;
    fireEvent.click(attemptsSection.querySelector<HTMLElement>('.ant-table-row-expand-icon')!);

    expect(await screen.findByText('Число листов OCR не совпало с отрисованными')).toBeTruthy();
    expect(screen.getByText('Файл 1: отрисовано листов 2, в OCR 1')).toBeTruthy();
    expect(screen.getByText('JPEG, качество 80, масштаб 0.8')).toBeTruthy();
    expect(screen.getByText('текста нет — только картинка')).toBeTruthy();
    expect(screen.getByText('листа нет в результате RD (not_in_result)')).toBeTruthy();
    expect(screen.getAllByText('1654×2339')).toHaveLength(2);
    expect(screen.getByText('Листы, ушедшие в модель')).toBeTruthy();
    expect(screen.getByText('Попытки модели')).toBeTruthy();
  });

  it('метка листов другой версии (pages.v) — показан JSON, а не разбор', async () => {
    multiFileWorld([attempt(1, { pages: { ...ATTEMPT_PAGES, v: 2 } })]);
    renderModal();
    await screen.findByRole('tab', { name: 'Служебное' });

    const attemptsSection = within(activePanel())
      .getByText('Извлечение OpenRouter: попытки')
      .closest('section')!;
    fireEvent.click(attemptsSection.querySelector<HTMLElement>('.ant-table-row-expand-icon')!);

    expect(
      await screen.findByText('Метка листов другой версии (v=2): разбор отключён, показан JSON.'),
    ).toBeTruthy();
    expect(screen.getByLabelText('JSON метки листов').textContent).toContain('"bodyBytes": 900000');
    expect(screen.queryByText('Листы, ушедшие в модель')).toBeNull();
  });

  it('«Текст OCR»: лист за листом, сквозная нумерация, markdown как текст моноширинно; пустой лист и missing — пометкой; layout не рисуется', async () => {
    const { run } = multiFileWorld();
    renderModal();
    fireEvent.click(await screen.findByRole('tab', { name: 'Текст OCR' }));

    const md1 = String((ocrResult().pages as Array<{ markdown: string }>)[0]!.markdown);
    const pre1 = await screen.findByLabelText('Текст листа 1');
    expect(pre1.textContent).toBe(md1);
    expect(pre1.tagName).toBe('PRE');
    expect(pre1.style.fontFamily).toContain('monospace');
    // файл 2 продолжает нумерацию
    const panel = within(activePanel());
    expect(screen.getByLabelText('Текст листа 3').textContent).toBe(
      'Итого к оплате 12000,50\n\nДиректор Иванов',
    );
    expect(panel.getByText('Файл 2: page2.jpg')).toBeTruthy();
    expect(panel.getByText('файл 2, лист 1')).toBeTruthy();
    // пустой лист (blank) — не пустота, а пометка; missing — причина и пометка
    expect(screen.queryByLabelText('Текст листа 2')).toBeNull();
    expect(panel.getByText('Лист пустой: RD не нашёл на нём текста.')).toBeTruthy();
    expect(panel.getByText('пустой лист')).toBeTruthy();
    expect(screen.queryByLabelText('Текст листа 4')).toBeNull();
    expect(
      panel.getByText('Текста нет: такой лист модель извлечения читает по картинке.'),
    ).toBeTruthy();
    expect(panel.getByText('лист не отрисовался у RD (page_render_failed)')).toBeTruthy();
    // разметка layout не показывается
    expect(document.body.textContent).not.toContain('LAYOUT_MARKER');
    expect(run.ocrRequests).toHaveLength(2);
  });

  it('«Текст OCR»: «Копировать» лист и «Копировать весь текст» — в буфер уходит ровно markdown', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    multiFileWorld();
    renderModal();
    fireEvent.click(await screen.findByRole('tab', { name: 'Текст OCR' }));
    await screen.findByLabelText('Текст листа 1');

    fireEvent.click(screen.getByRole('button', { name: 'Копировать лист 3' }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith('Итого к оплате 12000,50\n\nДиректор Иванов'),
    );
    // у пустого листа и у листа без текста кнопки нет
    expect(screen.queryByRole('button', { name: 'Копировать лист 2' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Копировать лист 4' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Копировать весь текст' }));
    const md1 = (ocrResult().pages as Array<{ markdown: string }>)[0]!.markdown;
    await waitFor(() =>
      expect(writeText).toHaveBeenLastCalledWith(
        `${md1}\n\nИтого к оплате 12000,50\n\nДиректор Иванов`,
      ),
    );
  });

  it('«Текст OCR»: результат другой версии схемы — предупреждение, не пустота', async () => {
    setWorld([readyRun({ extractions: [attempt(1)] })], {
      [RUN_DONE]: resultResponse([
        { schema_version: 'rdweb.document_ocr.result.v2', pages: [{ page_index: 0 }] },
      ]),
    });
    renderModal();

    const serviceTab = await screen.findByRole('tab', { name: /Служебное/ });
    // у вкладок с неразобранной частью — значок предупреждения
    expect(within(serviceTab).getByLabelText('warning')).toBeTruthy();
    expect(
      within(screen.getByRole('tab', { name: /Текст OCR/ })).getByLabelText('warning'),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /Текст OCR/ }));
    expect(
      await screen.findByText(
        /Версия схемы результата — rdweb\.document_ocr\.result\.v2, а не rdweb\.document_ocr\.result\.v1/,
      ),
    ).toBeTruthy();
    // JSON этого файла доступен
    fireEvent.click(screen.getByRole('tab', { name: 'JSON' }));
    fireEvent.click(await screen.findByText(/Ответ RD: файл 1/));
    expect((await screen.findByLabelText('JSON ответа RD, файл 1')).textContent).toContain(
      'rdweb.document_ocr.result.v2',
    );
  });

  it('«Документ»: шапка и позиции как вернула модель — без форматирования и правок; «—» у пустых значений', async () => {
    multiFileWorld();
    renderModal();
    fireEvent.click(await screen.findByRole('tab', { name: 'Документ' }));

    expect(
      await within(activePanel()).findByText(/Попытка №1, модель google\/gemini-3-flash-preview/),
    ).toBeTruthy();
    expect(describedValue('Номер')).toBe('123');
    expect(describedValue('Дата')).toBe('2026-11-01');
    expect(describedValue('Сумма')).toBe('12000.5');
    expect(describedValue('НДС')).toBe('2000.08');
    expect(describedValue('Уверенность (confidence)')).toBe('0.93');
    expect(describedValue('Всего наименований')).toBe('2');
    expect(describedValue('Поставщик')).toBe('ООО «Акме»ИНН 7701234567 · КПП 770101001');
    expect(describedValue('Покупатель')).toBe('ООО «СУ-10»ИНН 7702345678 · КПП —');
    expect(describedValue('Грузополучатель')).toContain('в графе напечатано: он же');

    // позиции — таблицей в порядке ответа (первая колонка — отметки «На сортировку»)
    await selectAllItems();
    const table = activePanel().querySelectorAll<HTMLElement>('.ant-table-wrapper')[0]!;
    expect(headers(table)).toEqual([
      '№',
      'Наименование',
      'Кол-во',
      'Ед.',
      'Цена',
      'Сумма',
      'Ставка НДС',
      'Сумма НДС',
    ]);
    const rows = within(table).getAllByRole('row').slice(1);
    const cells = (r: HTMLElement) =>
      within(r)
        .getAllByRole('cell')
        .map((c) => c.textContent);
    expect(cells(rows[0]!).slice(1)).toEqual([
      '1',
      'Цемент М500',
      '10',
      'меш',
      '500',
      '6000',
      '20',
      '1000',
    ]);
    // null — «—», ноль — «0»
    expect(cells(rows[1]!).slice(1)).toEqual(['2', 'Песок', '—', 'шт', '—', '0', '—', '—']);
  });

  it('«Документ»: переключатель попытки; по умолчанию — последняя удачная; неудачная показывает причину', async () => {
    multiFileWorld([
      attempt(1),
      attempt(2, { result: { ...DOC_RESULT, docNumber: '124' } }),
      failedAttempt(3),
    ]);
    renderModal();
    fireEvent.click(await screen.findByRole('tab', { name: 'Документ' }));

    // по умолчанию №2: последняя УДАЧНАЯ, хотя последняя вообще — №3
    expect(await within(activePanel()).findByText('124')).toBeTruthy();
    const select = () =>
      within(activePanel()).getByRole('combobox', { name: 'Попытка извлечения' });

    fireEvent.mouseDown(select());
    fireEvent.click(await screen.findByTitle(/^№1 — готово/));
    expect(await within(activePanel()).findByText('123')).toBeTruthy();
    expect(within(activePanel()).queryByText('124')).toBeNull();

    fireEvent.mouseDown(select());
    fireEvent.click(await screen.findByTitle(/^№3 — ошибка: output_truncated/));
    expect(await within(activePanel()).findByText('У попытки №3 нет результата')).toBeTruthy();
    expect(within(activePanel()).getByText(/ответ модели обрезан/)).toBeTruthy();
  });

  it('«Документ»: ответ модели с кривыми частями — предупреждение у вкладки, остальное на месте', async () => {
    multiFileWorld([
      attempt(1, { result: { ...DOC_RESULT, supplier: 'ООО', items: [{ nameRaw: 'А' }, 5] } }),
    ]);
    renderModal();

    const tab = await screen.findByRole('tab', { name: /Документ/ });
    expect(within(tab).getByLabelText('warning')).toBeTruthy();
    fireEvent.click(tab);
    expect(
      await within(activePanel()).findByText('Часть ответа модели не разобралась'),
    ).toBeTruthy();
    expect(within(activePanel()).getByText('А')).toBeTruthy();
    expect(describedValue('Номер')).toBe('123');
  });

  it('«На сортировку»: строки — позиции OpenRouter (наименование, единица) → POST /sorting/run; «Назад» — выбор сохраняется', async () => {
    multiFileWorld();
    serverSorts();
    renderModal();
    fireEvent.click(await screen.findByRole('tab', { name: 'Документ' }));
    await within(activePanel()).findByText('Цемент М500');

    const sort = () => screen.getByRole('button', { name: /На сортировку/ }) as HTMLButtonElement;
    await waitFor(() => expect(sort().textContent).toBe('На сортировку (0)'));
    expect(sort().disabled).toBe(true);

    // «выбрать все» в шапке таблицы позиций
    fireEvent.click(await selectAllItems());
    expect(sort().textContent).toBe('На сортировку (2)');
    fireEvent.click(sort());

    expect(await screen.findByText('Выбрано позиций: 2.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /На сортировку/ })).toBeNull();
    expect(sortingBodies()).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Сортировать' }));

    // строки — из позиций модели, не из таблиц RD; ключ — попытка и номер позиции в ответе
    await waitFor(() => expect(sortingBodies()).toHaveLength(1));
    expect(sortingBodies()[0]).toEqual({
      rows: [
        { rowKey: 'rd:1:0', name: 'Цемент М500', unit: 'меш' },
        { rowKey: 'rd:1:1', name: 'Песок', unit: 'шт' },
      ],
    });
    expect(await screen.findByLabelText('JSON ответа сортировки')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Назад' }));
    expect(await within(activePanel()).findByText('Цемент М500')).toBeTruthy();
    expect(sort().textContent).toBe('На сортировку (2)');
  });

  it('manager: окно RD и позиции есть, а кнопок и отметок сортировки нет; настройки не запрашиваются', async () => {
    auth.role = 'manager';
    multiFileWorld();
    serverSorts();
    renderModal();
    fireEvent.click(await screen.findByRole('tab', { name: 'Документ' }));
    await within(activePanel()).findByText('Цемент М500');
    await new Promise((r) => setTimeout(r, 100));

    expect(screen.queryByRole('button', { name: 'Сортировать строки' })).toBeNull();
    expect(screen.queryByRole('button', { name: /На сортировку/ })).toBeNull();
    expect(activePanel().querySelector('input[type=checkbox]')).toBeNull();
    expect(getCalls('/admin/settings')).toBe(0);
    expect(sortingBodies()).toHaveLength(0);
  });

  it('«Сортировать строки»: все позиции выбранной попытки разом', async () => {
    multiFileWorld();
    serverSorts();
    renderModal();
    fireEvent.click(await screen.findByRole('tab', { name: 'Документ' }));
    await within(activePanel()).findByText('Цемент М500');
    fireEvent.click(await screen.findByRole('button', { name: 'Сортировать строки' }));

    expect(await screen.findByText('Все позиции документа: 2.')).toBeTruthy();
    await waitFor(() => expect(sortingBodies()).toHaveLength(1));
    expect(
      (sortingBodies()[0] as { rows: { rowKey: string }[] }).rows.map((r) => r.rowKey),
    ).toEqual(['rd:1:0', 'rd:1:1']);
    expect(await screen.findByLabelText('JSON ответа сортировки')).toBeTruthy();
  });

  it('«JSON»: сырой ответ OpenRouter выбранной попытки и сырые ответы RD по файлам; «Копировать»', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    multiFileWorld([attempt(1), attempt(2, { result: { ...DOC_RESULT, docNumber: '124' } })]);
    renderModal();
    fireEvent.click(await screen.findByRole('tab', { name: 'JSON' }));

    // по умолчанию раскрыт ответ модели последней удачной попытки (№2)
    const orPre = await screen.findByLabelText('JSON ответа OpenRouter, попытка 2');
    expect(orPre.textContent).toBe(JSON.stringify({ ...DOC_RESULT, docNumber: '124' }, null, 2));
    fireEvent.click(
      screen.getByRole('button', { name: 'Копировать JSON ответа OpenRouter, попытка 2' }),
    );
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(orPre.textContent));

    // переключатель попытки меняет ответ
    fireEvent.mouseDown(
      within(activePanel()).getByRole('combobox', { name: 'Попытка извлечения' }),
    );
    fireEvent.click(await screen.findByTitle(/^№1 — готово/));
    expect((await screen.findByLabelText('JSON ответа OpenRouter, попытка 1')).textContent).toBe(
      JSON.stringify(DOC_RESULT, null, 2),
    );

    // RD по файлам — по клику
    expect(screen.queryByLabelText('JSON ответа RD, файл 2')).toBeNull();
    fireEvent.click(screen.getByText(/Ответ RD: файл 2 \(page2\.jpg\)/));
    const rdPre = await screen.findByLabelText('JSON ответа RD, файл 2');
    expect(rdPre.textContent).toContain('"status": "missing"');
    expect(rdPre.textContent).toContain('"brand_new_rd_field"');
  });

  it('«JSON»: у попытки без вызова сырого ответа нет — пояснение; у файла без результата — «результата нет»', async () => {
    setWorld([readyRun({ extractions: [failedAttempt(1, { llmCallId: null })] })], {
      [RUN_DONE]: resultResponse([null, ocrResult()], [{ attemptNo: 1, responseRaw: null }]),
    });
    renderModal();
    fireEvent.click(await screen.findByRole('tab', { name: 'JSON' }));

    expect(await screen.findByText(/Сырого ответа нет: вызов не дошёл до модели/)).toBeTruthy();
    fireEvent.click(screen.getByText(/Ответ RD: файл 1/));
    expect(await screen.findByText('Результата OCR у файла нет.')).toBeTruthy();
  });
});

describe('окно «Распознать в RD» — выбор прогона', () => {
  it('в шапке выбор прогона; смена показывает другой прогон', async () => {
    const draft = detail();
    const done = readyRun({ extractions: [attempt(1)] });
    setWorld([draft, done], { [RUN_DONE]: resultResponse() });
    renderModal();

    // по умолчанию — последний (черновик)
    expect(await screen.findByText('rd.example.test')).toBeTruthy();
    expect(screen.queryByRole('tab', { name: 'Служебное' })).toBeNull();
    fireEvent.mouseDown(screen.getByRole('combobox'));
    fireEvent.click(await screen.findByTitle(`${fmtDateTime(done.createdAt)} · Готово`));

    expect(await screen.findByRole('tab', { name: 'Служебное' })).toBeTruthy();
    expect(screen.queryByText('rd.example.test')).toBeNull();
  });
});

describe('окно «Распознать в RD» — сбои и опрос', () => {
  const poll = `/admin/rd/runs/${RUN_SENT}`;
  const timeout = () => new ApiError(0, 'timeout', 'Превышено время ожидания запроса');

  it('опрос идёт с длинным таймаутом: сервер в нём ходит в RD', async () => {
    setWorld([sentRun()]);
    renderModal();
    await screen.findByText(/Распознавание в RD:/);
    const call = apiGet.mock.calls.find((c) => c[0] === poll)!;
    expect(call[1]).toEqual({ timeoutMs: 210_000 });
  });

  it('таймаут опроса — «RD долго отвечает», опрос продолжается и выправляется сам', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    setWorld([sentRun()]);
    renderModal();
    await screen.findByText(/Распознавание в RD:/);

    const base = apiGet.getMockImplementation()!;
    apiGet.mockImplementationOnce(async (url: string) => {
      if (url === poll) throw timeout();
      return base(url);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    expect(await screen.findByText('RD долго отвечает — продолжаем ждать.')).toBeTruthy();
    // прогресс при этом на месте, а текст про «запрос мог дойти до RD» — только у отправки
    expect(screen.getByText(/Распознавание в RD:/)).toBeTruthy();
    expect(document.body.textContent).not.toContain('мог дойти');
    const callsAfterError = getCalls(poll);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    expect(getCalls(poll)).toBe(callsAfterError + 1);
    await waitFor(() =>
      expect(screen.queryByText('RD долго отвечает — продолжаем ждать.')).toBeNull(),
    );
  });

  it('первая загрузка прогона с таймаутом не требует «Повторить» — повтор через 5 с', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    setWorld([sentRun()]);
    const base = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (url: string) => {
      if (url === poll && getCalls(poll) === 1) throw timeout();
      return base(url);
    });
    renderModal();

    expect(await screen.findByText('RD долго отвечает — продолжаем ждать.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Повторить' })).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    expect(await screen.findByText(/Распознавание в RD: завершено файлов 0 из 1/)).toBeTruthy();
  });

  it('закрыли окно — опрос прекратился', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    setWorld([sentRun()]);
    const view = renderModal();
    await screen.findByText(/Распознавание в RD:/);
    const before = getCalls(poll);

    view.setOpen(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(getCalls(poll)).toBe(before);
  });

  it('404 при опросе — прогон убран из списка, «Отправить» не показывается', async () => {
    setWorld([detail()]);
    const base = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (url: string) => {
      if (url === `/admin/rd/runs/${RUN_DRAFT}`) {
        // как на сервере: черновик удалён — из списка он тоже исчез
        world.runs = { ...world.runs, runs: [] };
        throw new ApiError(404, 'not_found', 'Прогон не найден');
      }
      return base(url);
    });
    renderModal();

    expect(await screen.findByText(/Прогон не найден: его заменили или удалили/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Отправить' })).toBeNull();
    expect(await screen.findByRole('button', { name: 'Собрать превью' })).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
  });
});

describe('окно «Распознать в RD» — сообщения об ошибках', () => {
  it('503 от сервера с русским текстом — показывается он, а не общий', async () => {
    setWorld([detail()]);
    apiPost.mockRejectedValue(new ApiError(503, 'rd_busy', 'RD занят, повторите через 12 с'));
    renderModal();

    fireEvent.click(await screen.findByRole('button', { name: 'Отправить' }));

    expect(await screen.findByText('RD занят, повторите через 12 с')).toBeTruthy();
    expect(screen.queryByText(/Сервер сейчас занят/)).toBeNull();
  });

  it('причина отказа показывается один раз: плашка и «прошлая отправка» не дублируют текст', async () => {
    const reason = 'RD занят, повторите через 12 с';
    setWorld([detail()]);
    apiPost.mockImplementation(async () => {
      // сервер записал причину в черновик, и перечитанный прогон её несёт
      world.details[RUN_DRAFT] = detail({ errorMessage: reason });
      throw new ApiError(503, 'rd_busy', reason);
    });
    renderModal();

    fireEvent.click(await screen.findByRole('button', { name: 'Отправить' }));

    expect(await screen.findByText('Прошлая отправка не удалась')).toBeTruthy();
    expect(screen.getAllByText(reason)).toHaveLength(1);
  });

  it('ошибка, пришедшая после закрытия окна, при повторном открытии не показывается', async () => {
    setWorld([detail()]);
    let fail!: (e: Error) => void;
    apiPost.mockImplementation(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    );
    const view = renderModal();

    fireEvent.click(await screen.findByRole('button', { name: 'Отправить' }));
    await waitFor(() => expect(apiPost).toHaveBeenCalled());
    view.setOpen(false);
    await act(async () => {
      fail(new ApiError(409, 'send_in_progress', 'Уже отправляется'));
    });
    view.setOpen(true);

    expect(await screen.findByRole('button', { name: 'Отправить' })).toBeTruthy();
    expect(screen.queryByText('Уже отправляется')).toBeNull();
  });
});

describe('окно «Распознать в RD» — RD не настроен, но прогоны есть', () => {
  it('причина сверху; результат прошлого прогона доступен, «Новый прогон» нет', async () => {
    setWorld([readyRun({ extractions: [attempt(1)] })], { [RUN_DONE]: resultResponse() });
    world.runs = { ...world.runs, configured: false, configError: 'Не задан токен RD' };
    renderModal();

    expect(await screen.findByText('RD не настроен')).toBeTruthy();
    expect(screen.getByText('Не задан токен RD')).toBeTruthy();
    expect(await screen.findByRole('tab', { name: 'Служебное' })).toBeTruthy();
    expect(screen.getByRole('combobox')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Новый прогон' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Собрать превью' })).toBeNull();
  });

  it('черновик читается, но «Отправить» и «Пересобрать превью» не показываются', async () => {
    setWorld([detail()]);
    world.runs = { ...world.runs, configured: false, configError: 'Не задан токен RD' };
    renderModal();

    expect(await screen.findByText('rd.example.test')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Отправить' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Пересобрать превью' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Удалить черновик' })).toBeTruthy();
  });
});

describe('окно «Распознать в RD» — проверки с одним кодом', () => {
  it('блокировки по одной на файл с одним кодом выводятся без дублей ключей', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    setWorld([
      detail({
        canSend: false,
        sendBlockedReason: 'RD не принимает тип',
        checks: [
          {
            code: 'unsupported_type',
            ok: false,
            severity: 'block',
            message: 'Файл a.xlsx: тип не принимается',
          },
          {
            code: 'unsupported_type',
            ok: false,
            severity: 'block',
            message: 'Файл b.xlsx: тип не принимается',
          },
        ],
      }),
    ]);
    renderModal();

    expect(await screen.findByText('Файл a.xlsx: тип не принимается')).toBeTruthy();
    expect(screen.getByText('Файл b.xlsx: тип не принимается')).toBeTruthy();
    const keyWarnings = errors.mock.calls.filter((c) => String(c[0]).includes('same key'));
    expect(keyWarnings).toHaveLength(0);
    errors.mockRestore();
  });
});

describe('окно «Распознать в RD» — своя пересборка не путается с «удалили в другой вкладке»', () => {
  const NEW_ID = '66666666-6666-4666-8666-666666666666';
  const draftPath = `/admin/rd/runs/${RUN_DRAFT}`;

  it('пока идёт пересборка, черновик не опрашивается, а плашки «Прогон не найден» нет', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    setWorld([detail()]);
    let finish!: (d: RdRunDetail) => void;
    apiPost.mockImplementation(
      () =>
        new Promise<RdRunDetail>((resolve) => {
          finish = resolve;
        }),
    );
    renderModal();

    fireEvent.click(await screen.findByRole('button', { name: 'Пересобрать превью' }));
    await waitFor(() => expect(apiPost).toHaveBeenCalled());
    // сервер уже удалил старый черновик и ещё отменяет его заявки в RD: опрос получил бы 404
    delete world.details[RUN_DRAFT];
    const before = getCalls(draftPath);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(11_000);
    });
    expect(getCalls(draftPath)).toBe(before);
    expect(screen.queryByText(/Прогон не найден/)).toBeNull();

    const fresh = detail({ id: NEW_ID });
    setWorld([fresh]);
    await act(async () => {
      finish(fresh);
    });
    expect(await screen.findByText('rd.example.test')).toBeTruthy();
    expect(screen.queryByText(/Прогон не найден/)).toBeNull();
  });

  it('404 на опросе, начатом до нажатия, при своей пересборке плашку не ставит', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    setWorld([detail()]);
    const base = apiGet.getMockImplementation()!;
    let failPoll!: () => void;
    let held = false;
    apiGet.mockImplementation((url: string) => {
      if (url === draftPath && getCalls(draftPath) >= 2 && !held) {
        held = true;
        return new Promise((_, reject) => {
          failPoll = () => reject(new ApiError(404, 'run_not_found', 'Прогон не найден'));
        });
      }
      return base(url);
    });
    let finish!: (d: RdRunDetail) => void;
    apiPost.mockImplementation(
      () =>
        new Promise<RdRunDetail>((resolve) => {
          finish = resolve;
        }),
    );
    renderModal();
    await screen.findByText('rd.example.test');

    // очередной опрос ушёл и ждёт ответа
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    await waitFor(() => expect(held).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'Пересобрать превью' }));
    await waitFor(() => expect(apiPost).toHaveBeenCalled());
    // опрос вернулся с 404 уже во время нашей пересборки; сервер уже убрал старый черновик и из списка
    world.runs = { ...world.runs, runs: [] };
    await act(async () => {
      failPoll();
      // react-query рассылает результат отложенно — даём ему дойти до экрана
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(screen.queryByText(/Прогон не найден/)).toBeNull();

    const fresh = detail({ id: NEW_ID });
    setWorld([fresh]);
    await act(async () => {
      finish(fresh);
    });
    expect(await screen.findByText('rd.example.test')).toBeTruthy();
    expect(screen.queryByText(/Прогон не найден/)).toBeNull();
  });
});

describe('окно «Распознать в RD» — сборка оборвалась по таймауту, а сервер её довёл', () => {
  const NEW_ID = '66666666-6666-4666-8666-666666666666';

  it('404 старого черновика — не «другая вкладка»: список перечитывается, встаёт новейший, текст таймаута остаётся', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const old = detail();
    const fresh = detail({ id: NEW_ID, createdAt: '2026-12-07T11:00:00.000Z' });
    setWorld([old]);
    const base = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (url: string) => {
      if (url === `/admin/rd/runs/${RUN_DRAFT}` && !world.details[RUN_DRAFT]) {
        // сервер собрал новый черновик и удалил старый; список теперь отдаёт новый
        setWorld([fresh]);
        throw new ApiError(404, 'run_not_found', 'Прогон не найден');
      }
      return base(url);
    });
    apiPost.mockImplementation(async () => {
      delete world.details[RUN_DRAFT]; // сервер удалил старый черновик, ответить веб не дождался
      throw new ApiError(0, 'timeout', 'Превышено время ожидания запроса');
    });
    renderModal();

    fireEvent.click(await screen.findByRole('button', { name: 'Пересобрать превью' }));
    expect(
      await screen.findByText('Сборка превью заняла слишком много времени. Повторите попытку.'),
    ).toBeTruthy();

    // опрос старого черновика получает 404
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    await waitFor(() => expect(getCalls(`/admin/rd/runs/${NEW_ID}`)).toBeGreaterThan(0));
    // в выборе новейший прогон, без плашки про «другую вкладку»; текст таймаута сборки на месте
    expect(screen.queryByText(/другой вкладке/)).toBeNull();
    expect(
      screen.getByText('Сборка превью заняла слишком много времени. Повторите попытку.'),
    ).toBeTruthy();
    expect(await screen.findByText('rd.example.test')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Отправить' })).toBeTruthy();
  });

  it('без своей оборванной операции 404 по-прежнему даёт плашку «другая вкладка»', async () => {
    setWorld([detail()]);
    const base = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (url: string) => {
      if (url === `/admin/rd/runs/${RUN_DRAFT}`) {
        world.runs = { ...world.runs, runs: [] };
        throw new ApiError(404, 'run_not_found', 'Прогон не найден');
      }
      return base(url);
    });
    renderModal();

    expect(await screen.findByText(/другой вкладке/)).toBeTruthy();
  });
});

describe('окно «Распознать в RD» — отправка из другой вкладки', () => {
  it('идёт чужая отправка: «Пересобрать превью» и «Удалить черновик» недоступны', async () => {
    setWorld([detail({ canSend: false, sendInProgress: true })]);
    renderModal();

    expect(await screen.findByText('Уже отправляется — дождитесь результата.')).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Пересобрать превью' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole('button', { name: 'Удалить черновик' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('5xx без тела на отправке — «Отправка могла дойти до RD», а не «Сервер отказал»', async () => {
    setWorld([detail()]);
    apiPost.mockRejectedValue(new ApiError(502, 'http_error', 'HTTP 502'));
    renderModal();

    fireEvent.click(await screen.findByRole('button', { name: 'Отправить' }));

    expect(
      await screen.findByText('Отправка могла дойти до RD — обновите окно через минуту.'),
    ).toBeTruthy();
    expect(screen.queryByText(/Сервер отказал/)).toBeNull();
  });
});

describe('окно «Распознать в RD» — живость попытки по leaseLive сервера', () => {
  const path = extractPath(RUN_DONE);

  it('срок аренды в прошлом, но сервер её продлевает (leaseLive) — «идёт», кнопка недоступна; срок в будущем, но leaseLive = false — «оборвана», кнопка доступна', async () => {
    const lagging = runningAttempt(1, {
      leaseUntil: new Date(Date.now() - 3_600_000).toISOString(),
      leaseLive: true,
    });
    setWorld([readyRun({ extractions: [lagging] })], { [RUN_DONE]: resultResponse() });
    renderModal();
    await screen.findByRole('tab', { name: 'Служебное' });
    expect(within(extractionRow()).getByText('идёт')).toBeTruthy();
    expect(within(extractionRow()).queryByText('оборвана')).toBeNull();
    expect(
      (within(extractionRow()).getByRole('button', { name: 'Извлечь заново' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    cleanup();

    const lost = runningAttempt(1, {
      leaseUntil: new Date(Date.now() + 3_600_000).toISOString(),
      leaseLive: false,
    });
    setWorld([readyRun({ extractions: [lost] })], { [RUN_DONE]: resultResponse() });
    renderModal();
    await screen.findByRole('tab', { name: 'Служебное' });
    expect(within(extractionRow()).getByText('оборвана')).toBeTruthy();
    expect(
      (within(extractionRow()).getByRole('button', { name: 'Извлечь заново' }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
    expect(postCalls(path)).toBe(0);
  });

  it('опрос завершённого прогона идёт, пока сервер говорит leaseLive, и прекращается, когда попытка брошена', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const poll = `/admin/rd/runs/${RUN_DONE}`;
    const lagging = runningAttempt(1, {
      leaseUntil: new Date(Date.now() - 3_600_000).toISOString(),
      leaseLive: true,
    });
    setWorld([readyRun({ extractions: [lagging] })], { [RUN_DONE]: resultResponse() });
    renderModal();
    const row = await screen.findByRole('region', { name: 'Извлечение OpenRouter' });
    expect(await within(row).findByText('идёт')).toBeTruthy();

    // срок по часам браузера давно прошёл, но попытка жива — деталь опрашивается
    const before = getCalls(poll);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    expect(getCalls(poll)).toBeGreaterThan(before);

    // сервер аренду потерял — «оборвана», опрос остановился
    world.details[RUN_DONE] = readyRun({ extractions: [abandonedAttempt(1)] });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    expect(await within(extractionRow()).findByText('оборвана')).toBeTruthy();
    const stopped = getCalls(poll);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16_000);
    });
    expect(getCalls(poll)).toBe(stopped);
  });
});

describe('окно «Распознать в RD» — авто-запуск: серверная защита «один раз на прогон»', () => {
  const path = extractPath(RUN_DONE);

  it('409 «уже была попытка» на авто-запуск — не ошибка: деталь перечитывается тихо, попытка появляется, второго вызова нет', async () => {
    const poll = `/admin/rd/runs/${RUN_DONE}`;
    setWorld([readyRun()], { [RUN_DONE]: resultResponse() });
    apiPost.mockImplementation(async () => {
      // другая вкладка успела раньше: у прогона уже есть удачная попытка
      world.details[RUN_DONE] = readyRun({ extractions: [attempt(1)] });
      world.results[RUN_DONE] = resultResponse(
        [ocrResult()],
        [{ attemptNo: 1, responseRaw: JSON.stringify(DOC_RESULT) }],
      );
      throw new ApiError(
        409,
        'extraction_already_attempted',
        'У прогона уже есть попытка извлечения',
        { error: 'extraction_already_attempted' },
      );
    });
    renderModal();

    await waitFor(() => expect(postCalls(path)).toBe(1));
    // авто-запуск идёт с пометкой `auto: true`
    expect(apiPost.mock.calls[0]![1]).toEqual({ auto: true });
    expect(await within(extractionRow()).findByText('готово')).toBeTruthy();
    expect(getCalls(poll)).toBeGreaterThan(1);
    // ни плашки ошибки, ни текста сервера
    expect(screen.queryByText('Извлечение не запущено')).toBeNull();
    expect(screen.queryByText(/У прогона уже есть попытка извлечения/)).toBeNull();
    await new Promise((r) => setTimeout(r, 50));
    expect(postCalls(path)).toBe(1);
  });

  it('перезапрос детали упал: в кэше устаревшее «попыток нет» — авто-запуска нет (свежесть по успеху последнего запроса, а не по !isFetching)', async () => {
    const poll = `/admin/rd/runs/${RUN_DONE}`;
    setWorld([readyRun()], { [RUN_DONE]: resultResponse() });
    const base = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (url: string, ...rest: unknown[]) => {
      if (url === poll) throw new ApiError(500, 'http_error', 'HTTP 500');
      return base(url, ...rest);
    });
    // деталь уже в кэше, но давняя: окно перезапрашивает её при открытии — и перезапрос падает
    renderModal(true, (client) =>
      client.setQueryData(rdRunKey(RUN_DONE), readyRun(), { updatedAt: Date.now() - 60_000 }),
    );

    expect(await screen.findByText('Состояние обновится при следующем опросе.')).toBeTruthy();
    expect(getCalls(poll)).toBe(1);
    await screen.findByRole('tab', { name: 'Служебное' });
    await new Promise((r) => setTimeout(r, 100));
    // кнопка «Извлечь» есть и доступна, но сама она не нажата
    expect(
      (within(extractionRow()).getByRole('button', { name: 'Извлечь' }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
    expect(apiPost).not.toHaveBeenCalled();
  });
});

describe('окно «Распознать в RD» — честный текст про закрытие окна', () => {
  const twoFiles = [0, 1].map((i) => ({
    ...detail().files[0]!,
    fileIndex: i,
    name: `f${i + 1}.jpg`,
  }));

  it('все файлы у RD: принятые RD файлы распознаются без окна, результат заберётся при открытии; предупреждения о неотправленных нет', async () => {
    setWorld([
      sentRun({
        files: twoFiles,
        ocrRequests: [
          ocrRequest(0, { phase: 'submitted', rdRequestId: 'dococr_a', rdState: 'running' }),
          ocrRequest(1, { phase: 'submitted', rdRequestId: 'dococr_b', rdState: 'queued' }),
        ],
      }),
    ]);
    renderModal();

    expect(await screen.findByText(/распознает и без окна/)).toBeTruthy();
    expect(screen.getByText(/результат заберётся при следующем открытии окна/)).toBeTruthy();
    // старое обещание «прогон доработает» — неверное для досылки, его нет
    expect(screen.queryByText(/прогон доработает/)).toBeNull();
    expect(screen.queryByText('Не закрывайте окно, пока все файлы не отправлены')).toBeNull();
  });

  it('есть неотправленный файл: «не закрывайте окно» — уходит, только пока окно открыто', async () => {
    setWorld([
      sentRun({
        files: twoFiles,
        ocrRequests: [
          ocrRequest(0, { phase: 'submitted', rdRequestId: 'dococr_a', rdState: 'running' }),
          ocrRequest(1),
        ],
      }),
    ]);
    renderModal();

    expect(
      await screen.findByText('Не закрывайте окно, пока все файлы не отправлены'),
    ).toBeTruthy();
    expect(
      screen.getByText(/Неотправленных файлов: 1\. Они уходят в RD, только пока окно открыто/),
    ).toBeTruthy();
    // заявка у RD не заведена — про сгорание речи нет
    expect(screen.queryByText(/сгорает у RD/)).toBeNull();
  });

  it('неотправленный файл уже заведён в RD (сбой загрузки): заявка сгорает через ~20 минут', async () => {
    setWorld([
      sentRun({
        files: twoFiles,
        ocrRequests: [
          ocrRequest(0, { phase: 'submitted', rdRequestId: 'dococr_a', rdState: 'running' }),
          ocrRequest(1, { rdRequestId: 'dococr_b', errorCode: 'upload_failed' }),
        ],
      }),
    ]);
    renderModal();

    expect(
      await screen.findByText('Не закрывайте окно, пока все файлы не отправлены'),
    ).toBeTruthy();
    expect(screen.getByText(/сгорает у RD примерно через 20 минут/)).toBeTruthy();
  });
});

describe('окно «Распознать в RD» — файл закрыт без терминального состояния RD', () => {
  it('в ходе по файлам: «закрыт: <подпись кода>», а не «ждём первый ответ RD» и не «Идёт распознавание»', async () => {
    setWorld([
      sentRun({
        files: [0, 1, 2].map((i) => ({
          ...detail().files[0]!,
          fileIndex: i,
          name: `f${i + 1}.jpg`,
        })),
        ocrRequests: [
          ocrRequest(0, {
            phase: 'submitted',
            rdState: 'running',
            lastStatus: { state: 'running' },
          }),
          // отказ RD при создании заявки: состояния RD нет
          ocrRequest(1, {
            phase: 'finished',
            errorCode: 'unsupported_media_type',
            errorMessage: 'RD не принимает этот тип',
          }),
          // потерянная заявка: код записан, а состояние осталось прежним
          ocrRequest(2, {
            phase: 'finished',
            rdState: 'running',
            errorCode: 'request_not_found',
          }),
        ],
      }),
    ]);
    renderModal();

    await screen.findByRole('region', { name: 'Ход по файлам' });
    const rows = within(fileRows()).getAllByRole('row').slice(1);
    expect(within(rows[0]!).getByText('Идёт распознавание')).toBeTruthy();
    expect(within(rows[1]!).getByText('закрыт: тип файла RD не принимает')).toBeTruthy();
    expect(within(rows[1]!).getByText('RD не принимает этот тип')).toBeTruthy();
    expect(within(rows[1]!).queryByText('отправлена, ждём первый ответ RD')).toBeNull();
    expect(within(rows[2]!).getByText('закрыт: заявка у RD не найдена')).toBeTruthy();
    expect(within(rows[2]!).queryByText('Идёт распознавание')).toBeNull();
    // «завершено файлов» считает закрытые — оба
    expect(screen.getByText('Распознавание в RD: завершено файлов 2 из 3')).toBeTruthy();
  });

  it('у завершённого прогона в списке «OCR готов не по всем файлам» закрытый файл — тоже «закрыт: …»', async () => {
    setWorld(
      [
        doneRun({
          ocrReady: false,
          hasResult: true,
          files: [0, 1].map((i) => ({
            ...detail().files[0]!,
            fileIndex: i,
            name: `f${i + 1}.jpg`,
          })),
          ocrRequests: [
            doneOcrRequest(0),
            ocrRequest(1, { phase: 'finished', rdState: null, errorCode: 'file_changed' }),
          ],
        }),
      ],
      { [RUN_DONE]: resultResponse([ocrResult(), null]) },
    );
    renderModal();

    await screen.findByRole('tab', { name: 'Служебное' });
    const row = extractionRow();
    expect(
      within(row).getByText(/Файл 2: закрыт: файл изменился после сборки превью/),
    ).toBeTruthy();
    expect(within(row).queryByText(/ждём первый ответ RD/)).toBeNull();
  });
});

describe('окно «Распознать в RD» — «Документ» показывает ответ модели без схемы УПД', () => {
  /** Ответ, который схема УПД переписала бы: пустая единица, мусор в `pricing`/`itemsCount`, snake-ключи. */
  const RAW_RESULT = {
    docNumber: '5',
    pricing: 'yes',
    itemsCount: '12 наименований',
    extraNote: 'лишний ключ',
    confidence: 0.8,
    items: [
      { nameRaw: 'Кабель', rowNo: '1а', unit: null, qty: 3, price: 10, sum: 30 },
      { name_raw: 'Труба', unit: '', vat_rate: 20, vat_sum: 5, qty: 1 },
    ],
  };

  it('шапка и позиции — как пришли: «yes», «12 наименований», единица пуста (не «шт»), snake-ключи прочитаны', async () => {
    multiFileWorld([attempt(1, { result: RAW_RESULT })]);
    renderModal();
    fireEvent.click(await screen.findByRole('tab', { name: 'Документ' }));
    await within(activePanel()).findByText('Кабель');

    expect(describedValue('Номер')).toBe('5');
    expect(describedValue('Цены в документе')).toBe('yes');
    expect(describedValue('Всего наименований')).toBe('12 наименований');
    expect(describedValue('Уверенность (confidence)')).toBe('0.8');

    await selectAllItems();
    const table = activePanel().querySelectorAll<HTMLElement>('.ant-table-wrapper')[0]!;
    const rows = within(table).getAllByRole('row').slice(1);
    const cells = (r: HTMLElement) =>
      within(r)
        .getAllByRole('cell')
        .map((c) => c.textContent);
    // единица null и '' — «—», не «шт»; name_raw / vat_rate / vat_sum из snake-ключей
    expect(cells(rows[0]!).slice(1)).toEqual(['1а', 'Кабель', '3', '—', '10', '30', '—', '—']);
    expect(cells(rows[1]!).slice(1)).toEqual(['—', 'Труба', '1', '—', '—', '—', '20', '5']);
    // ни одной подстановки схемы
    expect(within(table).queryByText('шт')).toBeNull();
  });

  it('«На сортировку»: единица пуста — строка уходит с единицей null', async () => {
    multiFileWorld([attempt(1, { result: RAW_RESULT })]);
    serverSorts();
    renderModal();
    fireEvent.click(await screen.findByRole('tab', { name: 'Документ' }));
    await within(activePanel()).findByText('Кабель');

    fireEvent.click(await selectAllItems());
    fireEvent.click(screen.getByRole('button', { name: /На сортировку/ }));

    expect(await screen.findByText('Выбрано позиций: 2.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Сортировать' }));
    await waitFor(() => expect(sortingBodies()).toHaveLength(1));
    // null и '' — «нет единицы» (null), name_raw — из snake-ключа
    expect(sortingBodies()[0]).toEqual({
      rows: [
        { rowKey: 'rd:1:0', name: 'Кабель', unit: null },
        { rowKey: 'rd:1:1', name: 'Труба', unit: null },
      ],
    });
  });
});

describe('окно «Распознать в RD» — «Служебное»: ключи заявок файлов', () => {
  it('в таблице заявок — external_request_id каждого файла (…:f0, …:f1), у прогона — «Префикс ключей заявок»', async () => {
    multiFileWorld();
    renderModal();
    await screen.findByRole('tab', { name: 'Служебное' });

    const panel = activePanel();
    const requests = within(panel).getByText('Заявки по файлам').closest('section')!;
    expect(headers(requests)).toContain('external_request_id');
    const reqRows = within(requests).getAllByRole('row').slice(1);
    const prefix = `matcheck:sd:${DOC_ID}:${RUN_DRAFT}`;
    expect(within(reqRows[0]!).getByText(`${prefix}:f0`)).toBeTruthy();
    expect(within(reqRows[1]!).getByText(`${prefix}:f1`)).toBeTruthy();
    // ключ прогона RD не видел — он подписан префиксом, а не «нашим external_request_id»
    expect(describedValue('Префикс ключей заявок')).toBe(prefix);
    expect(within(panel).queryByText('Наш external_request_id')).toBeNull();
  });
});

describe('окно «Распознать в RD» — раунд 2: вёрстка и тексты по скриншотам', () => {
  /** Таблица панели «Служебное» по заголовку её раздела. */
  const sectionTable = (title: string) =>
    within(activePanel()).getByText(title).closest('section')!;

  it('В-1: широкие таблицы окна — натуральная ширина колонок и горизонтальная прокрутка (width: max-content)', async () => {
    multiFileWorld();
    renderModal();
    await screen.findByRole('tab', { name: 'Служебное' });

    for (const title of ['Заявки по файлам', 'Листы', 'Извлечение OpenRouter: попытки']) {
      const table = sectionTable(title).querySelector<HTMLElement>('.ant-table-content > table')!;
      expect(table.style.width, title).toBe('max-content');
      expect(
        sectionTable(title).querySelector<HTMLElement>('.ant-table-content')!.style.overflowX,
        title,
      ).toBe('auto');
    }
    // таблица попыток внутри раскрытия попытки
    fireEvent.click(
      sectionTable('Извлечение OpenRouter: попытки').querySelector<HTMLElement>(
        '.ant-table-row-expand-icon',
      )!,
    );
    await screen.findByText('Листы, ушедшие в модель');
    for (const t of document.querySelectorAll<HTMLElement>(
      '.ant-table-expanded-row .ant-table-content > table',
    )) {
      expect(t.style.width).toBe('max-content');
    }

    // позиции «Документа»
    fireEvent.click(screen.getByRole('tab', { name: 'Документ' }));
    await within(activePanel()).findByText('Цемент М500');
    expect(
      activePanel().querySelector<HTMLElement>('.ant-table-content > table')!.style.width,
    ).toBe('max-content');
  });

  it('В-1: результат сортировки — таблица прокручивается вбок, а не вылезает за панель', async () => {
    multiFileWorld();
    serverSorts();
    renderModal();
    fireEvent.click(await screen.findByRole('tab', { name: 'Документ' }));
    await within(activePanel()).findByText('Цемент М500');
    fireEvent.click(await screen.findByRole('button', { name: 'Сортировать строки' }));
    await screen.findByLabelText('JSON ответа сортировки');

    // `scroll.x: true`: колонки сжимаются до минимумов, дальше — прокрутка (TableLookStyle
    // режет `.ant-table-container` без неё)
    const content = activePanel().querySelector<HTMLElement>('.ant-table-content')!;
    expect(content.style.overflowX).toBe('auto');
  });

  it('В-2: «Текст OCR», лист без результата — причина и пояснение отдельными строками, не склеены', async () => {
    multiFileWorld();
    renderModal();
    fireEvent.click(await screen.findByRole('tab', { name: 'Текст OCR' }));
    const note = await within(activePanel()).findByText(/Текста нет: такой лист/);
    // пояснение — в своём блоке: в нём нет причины («…(page_render_failed)»), с которой оно склеивалось
    expect(note.closest('div')!.textContent).toBe(
      'Текста нет: такой лист модель извлечения читает по картинке.',
    );
    // пустой лист — то же
    const blank = within(activePanel()).getByText('Лист пустой: RD не нашёл на нём текста.');
    expect(blank.closest('div')!.textContent).toBe('Лист пустой: RD не нашёл на нём текста.');
  });

  it('В-3: «Документ» — «в графе напечатано» отдельной строкой, не после «—»', async () => {
    multiFileWorld();
    renderModal();
    fireEvent.click(await screen.findByRole('tab', { name: 'Документ' }));
    const raw = await within(activePanel()).findByText(/в графе напечатано: он же/);
    expect(raw.closest('div')!.textContent).toBe('в графе напечатано: он же');
    // стороны нет — «—» остаётся на своей строке
    expect(describedValue('Грузополучатель')).toBe('—в графе напечатано: он же');
  });

  it('В-4: строка извлечения — причина одной строкой; в ходе по файлам код и текст не повторяются', async () => {
    // извлечение: подпись кода и код — один раз
    setWorld([readyRun({ extractions: [failedAttempt(1)] })], { [RUN_DONE]: resultResponse() });
    renderModal();
    await screen.findByRole('tab', { name: 'Служебное' });
    const row = extractionRow();
    expect(within(row).getAllByText(/output_truncated/)).toHaveLength(1);
    expect(within(row).queryByText(/finish_reason = length/)).toBeNull();
    cleanup();

    // у кода без подписи текст сервера — единственное объяснение и остаётся на строке
    setWorld(
      [
        readyRun({
          extractions: [
            failedAttempt(1, { errorCode: 'brand_new_code', errorMessage: 'что-то новое' }),
          ],
        }),
      ],
      { [RUN_DONE]: resultResponse() },
    );
    renderModal();
    await screen.findByRole('tab', { name: 'Служебное' });
    expect(within(extractionRow()).getByText('brand_new_code')).toBeTruthy();
    expect(within(extractionRow()).getByText('что-то новое')).toBeTruthy();
    cleanup();

    // ход по файлам: текст «Хранилище RD временно недоступно» не повторяет подпись кода
    setWorld([
      sentRun({
        ocrRequests: [
          ocrRequest(0, {
            errorCode: 'storage_unavailable',
            errorMessage: 'Хранилище RD временно недоступно',
            nextSendAt: new Date(Date.now() + 60_000).toISOString(),
          }),
        ],
      }),
    ]);
    renderModal();
    await screen.findByRole('region', { name: 'Ход по файлам' });
    expect(
      within(fileRows()).getAllByText(/хранилище RD временно недоступно \(storage_unavailable\)/i),
    ).toHaveLength(1);
    expect(within(fileRows()).queryByText('Хранилище RD временно недоступно')).toBeNull();
  });

  it('В-5: заголовки «Листы» и «Попытки» по-русски; технические идентификаторы остаются; «Цены в документе» по-русски', async () => {
    multiFileWorld();
    renderModal();
    await screen.findByRole('tab', { name: 'Служебное' });

    expect(headers(sectionTable('Листы'))).toEqual([
      'Лист',
      'Файл',
      'Статус',
      'Пустой',
      'Причина',
      'Исполнители',
    ]);
    expect(headers(sectionTable('Извлечение OpenRouter: попытки'))).toContain(
      'Завершение (finish_reason)',
    );
    // идентификаторы RD не переводим
    const requestHeaders = headers(sectionTable('Заявки по файлам'));
    for (const id of [
      'external_request_id',
      'request_id у RD',
      'X-Request-ID',
      'sha256 у нас',
      'sha256 у RD',
      'Модель RD (model_id)',
      'Профиль промта (prompt_profile_id)',
    ]) {
      expect(requestHeaders, id).toContain(id);
    }

    fireEvent.click(screen.getByRole('tab', { name: 'Документ' }));
    await within(activePanel()).findByText('Цемент М500');
    expect(describedValue('Цены в документе')).toBe('напечатаны (printed)');
  });

  it('В-6: выбор попытки не шире контейнера — на 390 px остаётся внутри окна', async () => {
    multiFileWorld();
    renderModal();
    fireEvent.click(await screen.findByRole('tab', { name: 'Документ' }));
    const select = (
      await within(activePanel()).findByRole('combobox', {
        name: 'Попытка извлечения',
      })
    ).closest<HTMLElement>('.ant-select')!;
    // ширина ограничена экраном (в jsdom значение `min(…)` разбирается криво, но `100vw` в нём есть)
    expect(select.style.width).toContain('100vw - 96px');
    expect(select.style.minWidth).toBe('');
  });

  it('Ф-4: файл completed с результатом, но не разобран — не зелёный «Готово»: в ходе «результат не разобран», в списке причин он назван', async () => {
    const unparsed = doneOcrRequest(0, { errorCode: 'result_schema_unsupported' });
    // ход (прогон ещё идёт — второй файл в работе)
    setWorld([
      sentRun({
        files: [0, 1].map((i) => ({ ...detail().files[0]!, fileIndex: i, name: `f${i + 1}.jpg` })),
        ocrRequests: [
          unparsed,
          ocrRequest(1, {
            phase: 'submitted',
            rdState: 'running',
            lastStatus: { state: 'running' },
          }),
        ],
      }),
    ]);
    renderModal();
    await screen.findByRole('region', { name: 'Ход по файлам' });
    const rows = within(fileRows()).getAllByRole('row').slice(1);
    expect(
      within(rows[0]!).getByText(/результат не разобран: RD отдал результат другой версии схемы/),
    ).toBeTruthy();
    expect(within(rows[0]!).queryByText('Готово')).toBeNull();
    cleanup();

    // завершённый прогон: единственный негодный файл — список причин не пустой
    setWorld(
      [
        doneRun({
          ocrReady: false,
          errorCode: 'ocr_incomplete',
          rdState: null,
          ocrRequests: [unparsed],
        }),
      ],
      { [RUN_DONE]: resultResponse([ocrResult()]) },
    );
    renderModal();
    await screen.findByRole('tab', { name: 'Служебное' });
    const row = extractionRow();
    expect(within(row).getByText('недоступно')).toBeTruthy();
    expect(
      within(row).getByText(
        /Файл 1: результат не разобран: RD отдал результат другой версии схемы/,
      ),
    ).toBeTruthy();
  });
});

describe('подпись прогона в выборе', () => {
  const base = summary(doneRun());

  it('завершён с результатом — состояние RD; «готово, часть листов не распознана» — своя подпись', () => {
    expect(base.hasResult).toBe(true);
    expect(runOptionLabel(base)).toContain('Готово');
    expect(runOptionLabel({ ...base, rdState: 'completed_with_issues' })).toContain(
      'Готово, часть листов не распознана',
    );
  });

  it('завершён без результата — не «Готово»: по hasResult, а не по errorCode', () => {
    const withCode = runOptionLabel({
      ...base,
      hasResult: false,
      errorCode: 'result_fetch_failed',
    });
    expect(withCode).toContain('ошибка: не удалось забрать результат у RD');
    expect(withCode).not.toContain('Готово');
    const noResult = runOptionLabel({ ...base, hasResult: false });
    expect(noResult).toContain('без результата');
    expect(noResult).not.toContain('Готово');
  });

  it('отменённый нами без результата (errorCode: null, как отдаёт сервер) — «отменена», не «результат есть»', () => {
    const canceled = { ...base, rdState: 'canceled', errorCode: null, hasResult: false };
    const label = runOptionLabel(canceled);
    expect(label).toContain('отменена');
    expect(label).not.toContain('результат есть');
    // отмена после публикации результата — результат есть
    expect(runOptionLabel({ ...canceled, hasResult: true })).toContain('отменена, результат есть');
  });

  it('результат не у всех файлов (ocr_incomplete) — «у части файлов нет результата OCR», а не «Готово»', () => {
    const partial = { ...base, rdState: null, errorCode: 'ocr_incomplete', hasResult: true };
    const label = runOptionLabel(partial);
    expect(label).toContain('у части файлов нет результата OCR');
    expect(label).not.toContain('Готово');
    expect(label).not.toContain('завершён');
    // сервер прежней версии сводил такой прогон в completed_with_issues
    const old = runOptionLabel({ ...partial, rdState: 'completed_with_issues' });
    expect(old).toContain('у части файлов нет результата OCR');
    expect(old).not.toContain('Готово');
  });

  it('failed с частичным результатом — «ошибка, частичный результат»; фазы черновика и отправки — по фазе', () => {
    expect(runOptionLabel({ ...base, rdState: 'failed', hasResult: true })).toContain(
      'ошибка, частичный результат',
    );
    expect(
      runOptionLabel({ ...base, rdState: 'canceled', errorCode: 'job_canceled', hasResult: false }),
    ).toContain('отменена');
    expect(runOptionLabel({ ...base, phase: 'draft', rdState: null })).toContain('черновик');
    expect(runOptionLabel({ ...base, phase: 'submitted', rdState: 'running' })).toContain(
      'Идёт распознавание',
    );
    expect(runOptionLabel({ ...base, phase: 'submitted', rdState: 'queued' })).toContain(
      'В очереди на распознавание',
    );
  });
});

describe('sha256 в таблицах — коротко, с полным значением и копированием', () => {
  const short = 'aaaaaaaaaaaa…';

  it('превью: первые 12 символов и «…», полное значение в подсказке, копирование есть', async () => {
    setWorld([detail()]);
    renderModal();

    expect(await screen.findByText(short)).toBeTruthy();
    // длинная строка не раздувает строку таблицы: полного значения в ней нет, оно — в подсказке
    // (в теле запроса ниже sha256 по-прежнему целиком — это то, что уйдёт в RD)
    expect(document.querySelector('.ant-table')!.textContent).not.toContain(SHA_A);
    expect(screen.getAllByTitle(SHA_A).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Копировать sha256' })).toBeTruthy();
  });

  it('«Служебное → Заявки по файлам»: обе колонки коротко, «совпадает» — по полным значениям', async () => {
    setWorld([readyRun({ extractions: [attempt(1)] })], { [RUN_DONE]: resultResponse() });
    renderModal();
    await screen.findByRole('tab', { name: /Служебное/ });

    expect(screen.getAllByText(short)).toHaveLength(2);
    expect(document.body.textContent).not.toContain(SHA_A);
    expect(screen.getAllByRole('button', { name: 'Копировать sha256' })).toHaveLength(2);
    expect(screen.getByText('совпадает')).toBeTruthy();
  });

  it('хеши с одинаковым началом, но разным хвостом — «НЕ совпадает»', async () => {
    const other = `${SHA_A.slice(0, 12)}${'b'.repeat(52)}`;
    const req = doneOcrRequest(0);
    setWorld(
      [
        readyRun({
          extractions: [attempt(1)],
          ocrRequests: [
            {
              ...req,
              lastStatus: {
                ...(req.lastStatus as object),
                file: { file_name: 'upd.pdf', sha256: other },
              },
            },
          ],
        }),
      ],
      { [RUN_DONE]: resultResponse() },
    );
    renderModal();
    await screen.findByRole('tab', { name: /Служебное/ });

    // в таблице обе записи выглядят одинаково, а вердикт — по полным значениям
    expect(screen.getAllByText(short)).toHaveLength(2);
    expect(screen.getByText('НЕ совпадает')).toBeTruthy();
  });

  it('RD sha256 не сообщил — «RD не сообщил», не «не совпадает»; без кнопки копирования', async () => {
    const req = doneOcrRequest(0);
    setWorld(
      [
        readyRun({
          extractions: [attempt(1)],
          ocrRequests: [
            { ...req, lastStatus: { state: 'completed', file: { file_name: 'upd.pdf' } } },
          ],
        }),
      ],
      { [RUN_DONE]: resultResponse() },
    );
    renderModal();
    await screen.findByRole('tab', { name: /Служебное/ });

    expect(screen.getAllByRole('button', { name: 'Копировать sha256' })).toHaveLength(1);
    expect(screen.getByText('RD не сообщил')).toBeTruthy();
    expect(screen.queryByText('НЕ совпадает')).toBeNull();
  });
});
