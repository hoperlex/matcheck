// @vitest-environment jsdom
/**
 * Окно «Распознать в RD»: состояния (не настроен, нет прогонов, превью, идёт,
 * готово, не v2), выбор прогона, таблицы результата, опрос. Подмена —
 * `services/api`: сервер (Б3) и сам RD в тестах не нужны.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RdRunDetail, RdRunsResponse } from '@matcheck/contracts';
import {
  BODY_JSON,
  DOC_ID,
  RESULT_V2,
  RUN_DONE,
  RUN_DRAFT,
  RUN_SENT,
  SHA_A,
  SHA_B,
  detail,
  doneRun,
  sentRun,
  summary,
} from './rdTestFixtures';
import { fmtDateTime } from './rdLabels';

vi.setConfig({ testTimeout: 30_000 });

const apiGet = vi.fn();
const apiPost = vi.fn();

vi.mock('../../../services/api', () => {
  class ApiError extends Error {
    constructor(
      public status: number,
      public code: string,
      message: string,
    ) {
      super(message);
    }
  }
  return { ApiError, api: { get: apiGet, post: apiPost } };
});

const { RdExtractionModal, runOptionLabel } = await import('./RdExtractionModal');
const { ApiError } = await import('../../../services/api');

interface World {
  runs: RdRunsResponse;
  details: Record<string, RdRunDetail>;
  results: Record<string, string>;
}
let world: World;

function setWorld(details: RdRunDetail[], results: Record<string, string> = {}) {
  world = {
    runs: { configured: true, configError: null, runs: details.map(summary) },
    details: Object.fromEntries(details.map((d) => [d.id, d])),
    results,
  };
}

const getCalls = (path: string) => apiGet.mock.calls.filter((c) => c[0] === path).length;

beforeEach(() => {
  apiGet.mockReset().mockImplementation(async (url: string) => {
    if (url === `/admin/rd/source-documents/${DOC_ID}/runs`) return world.runs;
    const result = /^\/admin\/rd\/runs\/([^/]+)\/result$/.exec(url);
    if (result) return { resultRaw: world.results[result[1]!], resultEtag: 'etag' };
    const run = /^\/admin\/rd\/runs\/([^/]+)$/.exec(url);
    if (run) {
      const d = world.details[run[1]!];
      if (!d) throw new ApiError(404, 'not_found', 'Прогон не найден');
      return d;
    }
    throw new Error(`unexpected GET ${url}`);
  });
  apiPost.mockReset();
  setWorld([]);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function renderModal(open = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (o: boolean) => (
    <QueryClientProvider client={client}>
      <RdExtractionModal sourceDocumentId={DOC_ID} open={o} onClose={() => {}} />
    </QueryClientProvider>
  );
  const result = render(tree(open));
  return { ...result, setOpen: (o: boolean) => result.rerender(tree(o)) };
}

/** Значение строки «Описания» по её подписи (th → соседний td). */
function describedValue(label: string): string {
  const th = screen.getByText(label).closest('th');
  return th?.nextElementSibling?.textContent ?? '';
}

const headers = (root: ParentNode = document) =>
  Array.from(root.querySelectorAll('.ant-table-thead th'))
    .map((th) => th.textContent ?? '')
    .filter((t) => t !== '');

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

describe('окно «Распознать в RD» — превью', () => {
  it('хост, состав, проверки, тело запроса без изменения содержимого', async () => {
    setWorld([
      detail({
        checks: [
          { code: 'a', ok: true, severity: 'block', message: 'Приём у RD включён' },
          { code: 'b', ok: false, severity: 'warn', message: 'Версия схемы не v2' },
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
    const pre = screen.getByLabelText('Тело запроса');
    expect(pre.textContent).toBe(JSON.stringify(JSON.parse(BODY_JSON), null, 2));
    expect(JSON.parse(pre.textContent ?? '')).toEqual(JSON.parse(BODY_JSON));
    // «Отправить» доступна
    expect((screen.getByRole('button', { name: 'Отправить' }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it('превью с причиной — «Отправить» недоступна, причина на экране', async () => {
    setWorld([
      detail({
        canSend: false,
        sendBlockedReason: 'RD не принимает тип «application/xml»',
        files: [],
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
  });

  it('подсказка сменилась и черновик устарел — предупреждения и «Пересобрать превью»', async () => {
    setWorld([detail({ promptHintChanged: true, draftExpired: true })]);
    apiPost.mockImplementation(async () => detail());
    renderModal();

    expect(await screen.findByText('Черновику больше 24 часов')).toBeTruthy();
    expect(screen.getByText(/Подсказка в «Настройках» изменилась/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Пересобрать превью' }));
    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith(
        `/admin/rd/source-documents/${DOC_ID}/draft`,
        undefined,
        expect.objectContaining({ timeoutMs: expect.any(Number) }),
      ),
    );
  });

  it('«Отправить» — долгий таймаут, потом ход заявки', async () => {
    setWorld([detail()]);
    apiPost.mockImplementation(async () => {
      const sent = sentRun({ id: RUN_DRAFT });
      world.details[RUN_DRAFT] = sent;
      return sent;
    });
    renderModal();

    fireEvent.click(await screen.findByRole('button', { name: 'Отправить' }));

    expect(await screen.findByText(/Заявка в RD: Идёт распознавание/)).toBeTruthy();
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

describe('окно «Распознать в RD» — ход заявки', () => {
  it('состояние, этап, причина ожидания, срок и execution по мере этапов', async () => {
    setWorld([
      sentRun({
        lastStatus: {
          ...(sentRun().lastStatus as object),
          execution: {
            queued_at: '2026-11-30T10:05:05+00:00',
            started_at: null,
            completed_at: null,
            total_sec: null,
            pool_wait_sec: 0.0,
            queue_wait_sec: null,
            stages: [{ name: 'render', sec: 3.0 }],
            models: [],
          },
        },
      }),
    ]);
    renderModal();

    expect(await screen.findByText(/Заявка в RD: Идёт распознавание/)).toBeTruthy();
    expect(screen.getByText('Распознавание текста (OCR)')).toBeTruthy();
    expect(screen.getByText('ждёт место в нашей квоте: у нас одна заявка разом')).toBeTruthy();
    expect(describedValue('Срок обработки до')).toBe(fmtDateTime('2026-11-30T12:05:00+00:00'));
    // execution: пришёл только этап render; всего и очередь — «—», а не 0; ожидание квоты — настоящий 0,0
    expect(screen.getByText('Отрисовка листов')).toBeTruthy();
    expect(screen.getByText('3,0 с')).toBeTruthy();
    expect(describedValue('Всего')).toBe('—');
    expect(describedValue('Ожидание очереди')).toBe('—');
    expect(describedValue('Ожидание квоты')).toBe('0,0 с');
    expect(describedValue('Служебные переходы RD')).toBe('—');
  });

  it('незнакомое состояние, этап и причина показываются кодом', async () => {
    setWorld([
      sentRun({
        rdState: 'brand_new_state',
        lastStatus: {
          state: 'brand_new_state',
          progress: { run_kind: 'brand_new_kind' },
          waiting_reason: 'brand_new_reason',
        },
      }),
    ]);
    renderModal();

    expect(await screen.findByText(/Заявка в RD: brand_new_state/)).toBeTruthy();
    expect(screen.getByText('brand_new_kind')).toBeTruthy();
    expect(screen.getByText('brand_new_reason')).toBeTruthy();
  });

  it('все причины ожидания переведены', async () => {
    const reasons = [
      'inflight_limit',
      'render_capacity',
      'intake_closed',
      'route_unavailable',
      'document_job_active',
    ];
    for (const reason of reasons) {
      cleanup();
      setWorld([sentRun({ lastStatus: { state: 'uploaded', waiting_reason: reason } })]);
      renderModal();
      await screen.findByText(/Заявка в RD:/);
      expect(screen.queryByText(reason)).toBeNull();
    }
  });

  it('опрос раз в 5 с, пока прогон идёт; завершился — результат один раз и опроса больше нет', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const poll = `/admin/rd/runs/${RUN_SENT}`;
    setWorld([sentRun()], { [RUN_SENT]: JSON.stringify(RESULT_V2) });
    renderModal();

    await screen.findByText(/Заявка в RD: Идёт распознавание/);
    expect(getCalls(poll)).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    expect(getCalls(poll)).toBe(2);

    // RD закончил — следующий опрос приносит завершённый прогон с результатом
    world.details[RUN_SENT] = doneRun({ id: RUN_SENT });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    expect(await screen.findByRole('tab', { name: 'Служебное' })).toBeTruthy();
    const pollsAfterFinish = getCalls(poll);
    expect(getCalls(`${poll}/result`)).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(getCalls(poll)).toBe(pollsAfterFinish);
    expect(getCalls(`${poll}/result`)).toBe(1);
  });

  it('«Отменить» — подтверждение и запрос отмены', async () => {
    setWorld([sentRun()]);
    apiPost.mockImplementation(async () => sentRun({ cancelRequestedAt: '2026-11-30T10:06:00Z' }));
    renderModal();

    fireEvent.click(await screen.findByRole('button', { name: 'Отменить' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Отменить заявку' }));

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith(
        `/admin/rd/runs/${RUN_SENT}/cancel`,
        undefined,
        expect.objectContaining({ timeoutMs: 80_000 }),
      ),
    );
  });
});

describe('окно «Распознать в RD» — результат', () => {
  beforeEach(() => {
    setWorld([doneRun()], { [RUN_DONE]: JSON.stringify(RESULT_V2) });
  });

  it('четыре вкладки; в «Служебном» — прогон, файлы с сверкой sha256, выполнение, листы', async () => {
    renderModal();

    for (const name of ['Служебное', 'Документ', 'Таблицы', 'JSON']) {
      expect(await screen.findByRole('tab', { name })).toBeTruthy();
    }
    expect(screen.getByText('x-req-77')).toBeTruthy();
    expect(screen.getByText('dex_done')).toBeTruthy();
    // файл: наш sha256 против content_sha256 RD
    expect(screen.getByText('совпадает')).toBeTruthy();
    // выполнение: «Всего» и «Сколько шло» берутся из одного total_sec
    expect(screen.getAllByText('95,0 с')).toHaveLength(2);
    expect(screen.getByText('Служебные переходы RD')).toBeTruthy();
    expect(screen.getByText('19,0 с')).toBeTruthy();
    expect(screen.getByText('chandra-ocr-2')).toBeTruthy();
    // листы: не распознан лист 2, причина — незнакомый код, значения null — «—»
    expect(screen.getByText(/Листов всего: 2\. Не распознаны листы: 2$/)).toBeTruthy();
    const failedRow = screen.getByText('отказ: brand_new_code').closest('tr')!;
    expect(within(failedRow).getAllByText('—').length).toBeGreaterThanOrEqual(4);
    expect(within(failedRow).getByText('лист пустой')).toBeTruthy();
  });

  it('текст OCR — в раскрытии листа; null — объяснение, а не пустота', async () => {
    renderModal();
    await screen.findByRole('tab', { name: 'Служебное' });

    const expanders = document.querySelectorAll<HTMLElement>('.ant-table-row-expand-icon');
    expect(expanders).toHaveLength(2);
    fireEvent.click(expanders[0]!);
    expect(await screen.findByText('Текст OCR первого листа')).toBeTruthy();
    fireEvent.click(expanders[1]!);
    expect(
      await screen.findByText('OCR не дал текста, модель читала только картинку'),
    ).toBeTruthy();
  });

  it('у файла RD не сообщил sha256 — «RD не сообщил», не «не совпадает»', async () => {
    const two = JSON.stringify({
      ...RESULT_V2,
      content_sha256: null,
      files: [
        { file_index: 0, file_name: 'a.jpg', content_sha256: null, page_count: null },
        { file_index: 1, file_name: 'b.jpg', content_sha256: SHA_B, page_count: 1 },
      ],
    });
    const base = detail();
    setWorld(
      [
        doneRun({
          files: [
            { ...base.files[0]!, fileIndex: 0, name: 'a.jpg' },
            { ...base.files[0]!, fileIndex: 1, name: 'b.jpg', sha256: SHA_B },
          ],
          lastStatus: null,
        }),
      ],
      { [RUN_DONE]: two },
    );
    renderModal();
    await screen.findByRole('tab', { name: 'Служебное' });

    expect(screen.getByText('RD не сообщил')).toBeTruthy();
    expect(screen.getByText('совпадает')).toBeTruthy();
    expect(screen.queryByText('НЕ совпадает')).toBeNull();
  });

  it('«Документ»: заголовок и поля «Наименование · Содержание · Лист»', async () => {
    renderModal();
    fireEvent.click(await screen.findByRole('tab', { name: 'Документ' }));

    expect(await screen.findByText('УПД № 123 от 01.11.2026')).toBeTruthy();
    expect(screen.getByText('Грузоотправитель')).toBeTruthy();
    expect(screen.getByText('№ Д-15 от 10.10.2026')).toBeTruthy();
    const panel = document.querySelector<HTMLElement>('.ant-tabs-tabpane-active')!;
    expect(headers(panel)).toEqual(['Наименование', 'Содержание', 'Лист']);
    // лист = page_index + 1
    const row = screen.getByText('Договор').closest('tr')!;
    expect(within(row).getByText('2')).toBeTruthy();
  });

  it('«Таблицы»: колонки по индексу — строка длиннее шапки, повторяющиеся и пустые заголовки', async () => {
    renderModal();
    fireEvent.click(await screen.findByRole('tab', { name: 'Таблицы' }));

    await screen.findByText(/Таблица 1: без названия, лист 1/);
    const panel = document.querySelector<HTMLElement>('.ant-tabs-tabpane-active')!;
    const tables = panel.querySelectorAll<HTMLElement>('.ant-table-wrapper');
    expect(tables).toHaveLength(2);

    // повторяющиеся «Наименование» — обе колонки на месте; пустая и лишняя — «(без шапки) №k»
    expect(headers(tables[0]!)).toEqual([
      '№',
      'Наименование',
      'Наименование',
      '(без шапки) №4',
      '(без шапки) №5',
    ]);
    expect(headers(tables[1]!)).toEqual(['Всего']);

    const body = tables[0]!.querySelector('.ant-table-tbody')!;
    expect(within(body as HTMLElement).getByText('лишняя ячейка')).toBeTruthy();
    // вторая строка короче шапки — недостающие ячейки «—»
    const shortRow = within(body as HTMLElement)
      .getByText('Песок')
      .closest('tr')!;
    expect(within(shortRow).getAllByText('—')).toHaveLength(3);
  });

  it('«Таблицы»: галочки, «выбрать все», «На сортировку (N)» → панель → «Назад»', async () => {
    renderModal();
    fireEvent.click(await screen.findByRole('tab', { name: 'Таблицы' }));
    await screen.findByText(/Таблица 1: без названия/);

    const sort = () => screen.getByRole('button', { name: /На сортировку/ }) as HTMLButtonElement;
    expect(sort().textContent).toBe('На сортировку (0)');
    expect(sort().disabled).toBe(true);

    const panel = document.querySelector<HTMLElement>('.ant-tabs-tabpane-active')!;
    const firstTable = panel.querySelectorAll<HTMLElement>('.ant-table-wrapper')[0]!;
    // «выбрать все» в шапке таблицы
    fireEvent.click(
      firstTable.querySelector<HTMLInputElement>('.ant-table-thead input[type=checkbox]')!,
    );
    expect(sort().textContent).toBe('На сортировку (2)');
    // строка второй таблицы
    const secondTable = panel.querySelectorAll<HTMLElement>('.ant-table-wrapper')[1]!;
    fireEvent.click(
      secondTable.querySelector<HTMLInputElement>('.ant-table-tbody input[type=checkbox]')!,
    );
    expect(sort().textContent).toBe('На сортировку (3)');

    fireEvent.click(sort());
    expect(await screen.findByText('Превью запроса на сортировку')).toBeTruthy();
    expect(screen.getByText('Выбрано строк: 3.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /На сортировку/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Назад' }));
    expect(await screen.findByText(/Таблица 1: без названия/)).toBeTruthy();
    // выбор сохранился
    expect(sort().textContent).toBe('На сортировку (3)');
  });

  it('«JSON»: с отступами и «Копировать»', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderModal();
    fireEvent.click(await screen.findByRole('tab', { name: 'JSON' }));

    const pretty = JSON.stringify(RESULT_V2, null, 2);
    await waitFor(() => expect(document.body.textContent).toContain('"brand_new_rd_field"'));
    fireEvent.click(screen.getByRole('button', { name: 'Копировать' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(pretty));
  });

  it('не v2 — только вкладка JSON с предупреждением', async () => {
    setWorld([doneRun()], {
      [RUN_DONE]: JSON.stringify({ schema_version: 'rdweb.document_extraction.v3', title: 'X' }),
    });
    renderModal();

    expect(await screen.findByRole('tab', { name: 'JSON' })).toBeTruthy();
    expect(screen.getByText(/rdweb\.document_extraction\.v3, а не v2/)).toBeTruthy();
    expect(screen.queryByRole('tab', { name: 'Документ' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Таблицы' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Служебное' })).toBeNull();
  });

  it('часть результата не разобралась — предупреждение у вкладки, остальное на месте', async () => {
    setWorld([doneRun()], {
      [RUN_DONE]: JSON.stringify({ ...RESULT_V2, execution: { total_sec: 'много' } }),
    });
    renderModal();

    // у вкладки с неразобранной частью — значок предупреждения
    const serviceTab = await screen.findByRole('tab', { name: /Служебное/ });
    expect(within(serviceTab).getByLabelText('warning')).toBeTruthy();
    expect(screen.getByText('Часть служебных данных не разобралась')).toBeTruthy();
    // таблицы целы
    fireEvent.click(screen.getByRole('tab', { name: 'Таблицы' }));
    expect(await screen.findByText(/Таблица 1: без названия/)).toBeTruthy();
  });

  it('завершён без результата — ошибка и «Новый прогон», результат не запрашивается', async () => {
    setWorld([
      doneRun({
        hasResult: false,
        rdState: 'failed',
        errorCode: 'too_many_pages',
        errorMessage: 'файл 2 (b.jpg): слишком много листов',
        lastStatus: null,
      }),
    ]);
    apiPost.mockImplementation(async () => detail());
    renderModal();

    expect(await screen.findByText('Прогон завершён без результата')).toBeTruthy();
    expect(
      screen.getAllByText(/листов больше допустимого \(too_many_pages\)/).length,
    ).toBeGreaterThan(0);
    expect(screen.getAllByText('файл 2 (b.jpg): слишком много листов').length).toBeGreaterThan(0);
    expect(getCalls(`/admin/rd/runs/${RUN_DONE}/result`)).toBe(0);

    fireEvent.click(screen.getByRole('button', { name: 'Новый прогон' }));
    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith(
        `/admin/rd/source-documents/${DOC_ID}/draft`,
        undefined,
        expect.anything(),
      ),
    );
  });
});

describe('окно «Распознать в RD» — выбор прогона', () => {
  it('в шапке выбор прогона; смена показывает другой прогон', async () => {
    const draft = detail();
    const done = doneRun();
    setWorld([draft, done], { [RUN_DONE]: JSON.stringify(RESULT_V2) });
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

// ───────────────────────────── круг 1 судейства ─────────────────────────────

describe('окно «Распознать в RD» — сбои и опрос', () => {
  const poll = `/admin/rd/runs/${RUN_SENT}`;
  const timeout = () => new ApiError(0, 'timeout', 'Превышено время ожидания запроса');

  it('опрос идёт с длинным таймаутом: сервер в нём ходит в RD', async () => {
    setWorld([sentRun()]);
    renderModal();
    await screen.findByText(/Заявка в RD:/);
    const call = apiGet.mock.calls.find((c) => c[0] === poll)!;
    expect(call[1]).toEqual({ timeoutMs: 210_000 });
  });

  it('таймаут опроса — «RD долго отвечает», опрос продолжается и выправляется сам', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    setWorld([sentRun()]);
    renderModal();
    await screen.findByText(/Заявка в RD:/);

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
    expect(screen.getByText(/Заявка в RD:/)).toBeTruthy();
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
    expect(await screen.findByText(/Заявка в RD: Идёт распознавание/)).toBeTruthy();
  });

  it('закрыли окно — опрос прекратился', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    setWorld([sentRun()]);
    const view = renderModal();
    await screen.findByText(/Заявка в RD:/);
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
    setWorld([doneRun()], { [RUN_DONE]: JSON.stringify(RESULT_V2) });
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

describe('окно «Распознать в RD» — этап без названия', () => {
  it('показывается «(без названия)», а выброшенный этап не уходит в «служебные переходы»', async () => {
    setWorld([doneRun()], {
      [RUN_DONE]: JSON.stringify({
        ...RESULT_V2,
        execution: {
          ...RESULT_V2.execution,
          total_sec: 10,
          pool_wait_sec: 0,
          stages: [{ sec: 1 }, 'мусор', { name: 'ocr', sec: 2 }],
        },
      }),
    });
    renderModal();

    await screen.findByRole('tab', { name: /Служебное/ });
    expect(screen.getByText('(без названия)')).toBeTruthy();
    expect(describedValue('Служебные переходы RD')).toBe('—');
  });
});

describe('окно «Распознать в RD» — своя пересборка не путается с «удалили в другой вкладке»', () => {
  const NEW_ID = '66666666-6666-4666-8666-666666666666';
  const draftPath = `/admin/rd/runs/${RUN_DRAFT}`;

  it('пока идёт пересборка, черновик не опрашивается, а плашки «Прогон не найден» нет', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    setWorld([detail({ rdRequestId: 'dex_old' })]);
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
    // сервер уже удалил старый черновик и ещё отменяет его заявку в RD: опрос получил бы 404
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
    setWorld([detail({ rdRequestId: 'dex_old' })]);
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
    // опрос вернулся с 404 уже во время нашей пересборки
    // сервер уже убрал старый черновик и из списка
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
    const old = detail({ rdRequestId: 'dex_old' });
    const fresh = detail({ id: NEW_ID, createdAt: '2026-11-30T11:00:00.000Z' });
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

describe('подпись прогона в выборе', () => {
  const base = summary(doneRun());

  it('завершён с результатом — состояние RD', () => {
    expect(base.hasResult).toBe(true);
    expect(runOptionLabel(base)).toContain('Готово');
  });

  it('завершён без результата — не «Готово»: по hasResult, а не по errorCode', () => {
    // после пяти неудачных GET /result состояние RD остаётся completed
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

  it('отменённый с кодом ошибки без результата — «отменена»; фазы черновика и отправки — по фазе', () => {
    expect(
      runOptionLabel({ ...base, rdState: 'canceled', errorCode: 'job_canceled', hasResult: false }),
    ).toContain('отменена');
    expect(runOptionLabel({ ...base, phase: 'draft', rdState: null })).toContain('черновик');
    expect(runOptionLabel({ ...base, phase: 'submitted', rdState: 'running' })).toContain(
      'Идёт распознавание',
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

  it('«Служебное → Файлы»: обе колонки коротко, «совпадает» — по полным значениям', async () => {
    setWorld([doneRun()], { [RUN_DONE]: JSON.stringify(RESULT_V2) });
    renderModal();
    await screen.findByRole('tab', { name: /Служебное/ });

    expect(screen.getAllByText(short)).toHaveLength(2);
    expect(document.body.textContent).not.toContain(SHA_A);
    expect(screen.getAllByRole('button', { name: 'Копировать sha256' })).toHaveLength(2);
    expect(screen.getByText('совпадает')).toBeTruthy();
  });

  it('хеши с одинаковым началом, но разным хвостом — «НЕ совпадает»', async () => {
    const other = `${SHA_A.slice(0, 12)}${'b'.repeat(52)}`;
    setWorld([doneRun()], {
      [RUN_DONE]: JSON.stringify({
        ...RESULT_V2,
        files: [{ file_index: 0, file_name: 'upd.pdf', content_sha256: other, page_count: 2 }],
      }),
    });
    renderModal();
    await screen.findByRole('tab', { name: /Служебное/ });

    // в таблице обе записи выглядят одинаково, а вердикт — по полным значениям
    expect(screen.getAllByText(short)).toHaveLength(2);
    expect(screen.getByText('НЕ совпадает')).toBeTruthy();
  });

  it('нет значения — «—», без кнопки копирования', async () => {
    setWorld([doneRun({ lastStatus: null })], {
      [RUN_DONE]: JSON.stringify({
        ...RESULT_V2,
        content_sha256: null,
        files: [{ file_index: 0, file_name: 'upd.pdf', content_sha256: null, page_count: 2 }],
      }),
    });
    renderModal();
    await screen.findByRole('tab', { name: /Служебное/ });

    expect(screen.getAllByRole('button', { name: 'Копировать sha256' })).toHaveLength(1);
    expect(screen.getByText('RD не сообщил')).toBeTruthy();
  });
});

describe('«Служебное → Листы»: номера нераспознанных листов', () => {
  const withFailed = (pages: Record<string, unknown>) =>
    setWorld([doneRun()], { [RUN_DONE]: JSON.stringify({ ...RESULT_V2, pages }) });

  it('несколько листов — номера через запятую, с 1', async () => {
    withFailed({ total: 5, failed: [1, 2, 4] });
    renderModal();
    expect(await screen.findByText('Листов всего: 5. Не распознаны листы: 2, 3, 5')).toBeTruthy();
  });

  it('таких листов нет — «Не распознанных листов нет», а не «нет» после «Не распознаны»', async () => {
    withFailed({ total: 2, failed: [] });
    renderModal();
    expect(await screen.findByText('Листов всего: 2. Не распознанных листов нет')).toBeTruthy();
    expect(screen.queryByText(/Не распознаны листы/)).toBeNull();
  });

  it('RD список не прислал — «—», а не «нет»', async () => {
    withFailed({ total: 2 });
    renderModal();
    expect(await screen.findByText('Листов всего: 2. Не распознаны листы: —')).toBeTruthy();
  });
});
