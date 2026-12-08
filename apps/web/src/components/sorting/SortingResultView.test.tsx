// @vitest-environment jsdom
/**
 * Окно результата сортировки строк («Группы (бета)»): сводка, JSON с «Копировать», таблица
 * (сортировка по заголовкам, фильтр по статусу, русские подписи, альтернативы по названию),
 * Alert при `partial`/`error`, вкладка «Отладка» — есть у admin и нет у manager.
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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SORTING_DEBUG, sortingClassification } from './sortingTestFixtures';

vi.setConfig({ testTimeout: 30_000 });
configure({ asyncUtilTimeout: 8_000 });

const state = vi.hoisted(() => ({ role: 'manager' }));
vi.mock('../../stores/auth', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({ user: { id: 'u1', role: state.role } }),
}));

const { SortingResultView } = await import('./SortingResultView');

beforeEach(() => {
  state.role = 'manager';
});
afterEach(() => cleanup());

/** Строки данных таблицы результата (без скрытой строки замера колонок `scroll.x`). */
function tableRows(root: ParentNode = document): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>('.ant-table-tbody tr.ant-table-row'));
}
/** Колонка по номеру в видимых строках. */
const column = (index: number, root?: ParentNode) =>
  tableRows(root).map((tr) => tr.querySelectorAll('td')[index]!.textContent);
/** Заголовок колонки (в шапке, не в строке замера). */
const header = (title: string) =>
  Array.from(document.querySelectorAll<HTMLElement>('.ant-table-thead th')).find(
    (th) => th.textContent === title,
  )!;

describe('сводка и таблица', () => {
  it('сводка: счёт по статусам, модели, K, порог, вызовы, токены, стоимость, время', () => {
    render(<SortingResultView classification={sortingClassification()} />);
    const summary = screen.getByRole('group', { name: 'Сводка сортировки' });
    const text = summary.textContent ?? '';
    for (const part of [
      'всего: 6',
      'уверенно: 3',
      'низкая уверенность: 1',
      'не определено: 1',
      'ошибки: 1',
      'модель решений: perplexity/pplx-decider-v1.2',
      'эмбеддинги: google/gemini-embedding-001',
      'K: 8',
      'порог: 0,6',
      'вызовов: 2',
      'токенов: 1 830',
      'стоимость: $0,00006',
      'время: 1,4 с',
    ]) {
      expect(text, part).toContain(part);
    }
  });

  it('колонки и строки: русские статусы, уверенность в %, подкатегория категории без подкатегорий — «—»', () => {
    render(<SortingResultView classification={sortingClassification()} />);
    const head = Array.from(document.querySelectorAll('.ant-table-thead th'))
      .map((th) => th.textContent)
      .filter((t) => t);
    expect(head).toEqual([
      '№',
      'Наименование',
      'Ед. изм.',
      'Категория',
      'Подкатегория',
      'Уверенность',
      'Статус',
      'Альтернативы',
    ]);
    expect(column(0)).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(column(5)).toEqual(['93 %', '88 %', '41 %', '97 %', '—', '—']);
    expect(column(6)).toEqual([
      'уверенно',
      'уверенно',
      'низкая уверенность',
      'уверенно',
      'не определено',
      'ошибка',
    ]);
    const rows = tableRows();
    // категория без подкатегорий: group = subgroup → подкатегории нет
    expect(rows[3]!.querySelectorAll('td')[3]!.textContent).toBe('ОЗЕЛЕНЕНИЕ');
    expect(rows[3]!.querySelectorAll('td')[4]!.textContent).toBe('—');
    // нет единицы — «—»
    expect(rows[5]!.querySelectorAll('td')[2]!.textContent).toBe('—');
  });

  it('альтернативы: известный код — названием (из ответа), незнакомый — кодом; с процентом', () => {
    render(<SortingResultView classification={sortingClassification()} />);
    const alt = tableRows()[2]!.querySelectorAll('td')[7]!;
    expect(alt.textContent).toContain('БЕТОН 33 %');
    expect(alt.textContent).toContain('suhie_smesi 12 %');
  });

  it('причина статуса — подсказкой по-русски', async () => {
    render(<SortingResultView classification={sortingClassification()} />);
    fireEvent.mouseEnter(within(tableRows()[2]!).getByText('низкая уверенность'));
    expect(await screen.findByText('уверенность ниже порога')).toBeTruthy();
  });

  it('сортировка по заголовкам: наименование, уверенность (без уверенности — ниже любой), статус, категория', () => {
    render(<SortingResultView classification={sortingClassification()} />);

    fireEvent.click(header('Наименование'));
    expect(column(1)).toEqual([
      'Анкер клиновой 10х100',
      'Арматура А500С d12',
      'Бетон В25 П4 F150 W6',
      'Газон рулонный',
      'Раствор кладочный М150',
      'Услуги манипулятора',
    ]);
    fireEvent.click(header('Наименование'));
    expect(column(1)[0]).toBe('Услуги манипулятора');

    fireEvent.click(header('Уверенность'));
    expect(column(5)).toEqual(['—', '—', '41 %', '88 %', '93 %', '97 %']);
    fireEvent.click(header('Уверенность'));
    expect(column(5)).toEqual(['97 %', '93 %', '88 %', '41 %', '—', '—']);

    fireEvent.click(header('Статус'));
    expect(column(6)).toEqual([
      'уверенно',
      'уверенно',
      'уверенно',
      'низкая уверенность',
      'не определено',
      'ошибка',
    ]);

    fireEvent.click(header('Категория'));
    expect(column(3).slice(0, 3)).toEqual([
      'БЕТОН, РАСТВОР, ПУСКОВАЯ СМЕСЬ',
      'БЕТОН, РАСТВОР, ПУСКОВАЯ СМЕСЬ',
      'МЕТАЛЛОПРОКАТ',
    ]);
  });

  it('фильтр по статусу: только статусы из ответа; выбор оставляет нужные строки', async () => {
    render(<SortingResultView classification={sortingClassification()} />);
    const statusTh = header('Статус');
    fireEvent.click(statusTh.querySelector<HTMLElement>('.ant-table-filter-trigger')!);

    const dropdown = await waitFor(() => {
      const d = document.querySelector<HTMLElement>('.ant-table-filter-dropdown');
      if (!d) throw new Error('нет выпадающего фильтра');
      return d;
    });
    const options = Array.from(dropdown.querySelectorAll('.ant-dropdown-menu-item')).map(
      (li) => li.textContent,
    );
    expect(options).toEqual(['уверенно', 'низкая уверенность', 'не определено', 'ошибка']);

    fireEvent.click(within(dropdown).getByText('низкая уверенность'));
    fireEvent.click(within(dropdown).getByText('ошибка'));
    fireEvent.click(within(dropdown).getByRole('button', { name: /OK|ОК/ }));

    await waitFor(() => expect(column(0)).toEqual(['3', '6']));
  });

  it('статус ok — без предупреждения; partial — Alert с текстом ошибки сервера', () => {
    const { rerender } = render(<SortingResultView classification={sortingClassification()} />);
    expect(document.querySelector('.ant-alert')).toBeNull();
    rerender(
      <SortingResultView
        classification={sortingClassification({
          status: 'partial',
          error: { code: 'call_failed', message: 'OpenRouter ответил 502 на часть 2' },
        })}
      />,
    );
    expect(screen.getByText('Часть строк осталась без ответа')).toBeTruthy();
    expect(screen.getByText('OpenRouter ответил 502 на часть 2')).toBeTruthy();
  });

  it('статус error — Alert ошибки', () => {
    render(
      <SortingResultView
        classification={sortingClassification({
          status: 'error',
          error: { code: 'call_failed', message: 'Таймаут Decisions' },
        })}
      />,
    );
    const alert = document.querySelector<HTMLElement>('.ant-alert-error')!;
    expect(alert.textContent).toContain('ни одна строка не получила ответа');
    expect(alert.textContent).toContain('Таймаут Decisions');
  });
});

describe('JSON', () => {
  it('ответ API с отступами — без поля debug; «Копировать» кладёт ровно его в буфер и сообщает', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    state.role = 'admin';
    const c = sortingClassification({ debug: SORTING_DEBUG });
    render(<SortingResultView classification={c} />);

    const pre = screen.getByLabelText('JSON ответа сортировки');
    const { debug: _debug, ...rest } = c;
    expect(pre.textContent).toBe(JSON.stringify({ classification: rest }, null, 2));
    expect(pre.textContent).not.toContain('"debug"');

    fireEvent.click(screen.getByRole('button', { name: 'Копировать JSON ответа сортировки' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(pre.textContent));
    expect(await screen.findByText('JSON скопирован')).toBeTruthy();
  });

  it('буфер недоступен — сообщение об ошибке', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<SortingResultView classification={sortingClassification()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Копировать JSON ответа сортировки' }));
    expect(await screen.findByText('Не удалось скопировать')).toBeTruthy();
  });

  it('таблица строится из того же JSON: каждая строка ответа — строка таблицы', () => {
    render(<SortingResultView classification={sortingClassification()} />);
    const parsed = JSON.parse(screen.getByLabelText('JSON ответа сортировки').textContent!) as {
      classification: { items: { n: number }[] };
    };
    expect(parsed.classification.items.map((i) => String(i.n))).toEqual(column(0));
  });
});

describe('вкладка «Отладка»', () => {
  it('manager: вкладок нет — только результат', () => {
    state.role = 'manager';
    render(<SortingResultView classification={sortingClassification()} />);
    expect(screen.queryByRole('tab', { name: 'Отладка' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Результат' })).toBeNull();
    expect(screen.getByLabelText('JSON ответа сортировки')).toBeTruthy();
  });

  it('admin: «Результат» | «Отладка»; вызовы, тела по раскрытию, шорт-листы, учёт', async () => {
    state.role = 'admin';
    render(<SortingResultView classification={sortingClassification({ debug: SORTING_DEBUG })} />);
    expect(screen.getByRole('tab', { name: 'Результат' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Отладка' }));

    expect(await screen.findByText('Вызовы OpenRouter (2)')).toBeTruthy();
    expect(screen.getByText('№1 · эмбеддинги · строки · часть 1')).toBeTruthy();
    expect(screen.getByText('№2 · решения · строки · часть 1')).toBeTruthy();
    expect(screen.getAllByText('HTTP 200')).toHaveLength(2);

    // тела — по раскрытию панели
    expect(screen.queryByLabelText('JSON запроса, вызов 2')).toBeNull();
    fireEvent.click(screen.getByText('№2 · решения · строки · часть 1'));
    const req = await screen.findByLabelText('JSON запроса, вызов 2');
    expect(req.textContent).toContain('"state"');
    expect(screen.getByLabelText('JSON ответа, вызов 2').textContent).toContain('"probabilities"');
    expect(screen.getByText('perplexity/pplx-decider-v1.2-20261120')).toBeTruthy();

    // шорт-листы: номер строки, ключ, наименование из результата, варианты с расстоянием
    expect(screen.getByText('Шорт-листы (2)')).toBeTruthy();
    const shortlist = screen.getByText('Шорт-листы (2)').closest('section')!;
    const rows = tableRows(shortlist);
    expect(rows).toHaveLength(2);
    expect(rows[1]!.textContent).toContain('sdi:0003');
    expect(rows[1]!.textContent).toContain('Раствор кладочный М150');
    expect(rows[1]!.textContent).toContain('suhie_smesi');
    expect(rows[1]!.textContent).toContain('0.198');

    // учёт вызова
    expect(screen.getByText('Учёт вызова')).toBeTruthy();
    expect(screen.getByText('Версия справочника')).toBeTruthy();
  });

  it('admin, но сервер не прислал debug — пояснение вместо вызовов', async () => {
    state.role = 'admin';
    render(<SortingResultView classification={sortingClassification()} />);
    await act(async () => {
      fireEvent.click(screen.getByRole('tab', { name: 'Отладка' }));
    });
    expect(await screen.findByText('Сервер не прислал отладку')).toBeTruthy();
    expect(screen.queryByText(/Вызовы OpenRouter/)).toBeNull();
  });
});
