// @vitest-environment jsdom
/**
 * Окно результата сортировки строк («Группы (бета)»), два захода (план
 * `temp/material-groups/plan-two-pass.md`, ред. 3, раздел 8 «Окно результата»): сводка, JSON с
 * «Копировать», таблица (категория и подкатегория со своей уверенностью, итог строки с
 * подсказкой причины, альтернативы захода 1 в колонке и захода 2 — в подсказке подкатегории,
 * сортировка по %, фильтр по статусу), Alert при `partial`/`error`, вкладка «Отладка» — есть у
 * admin и нет у остальных ролей (сам экран открыт только admin: роль не-admin нужна, чтобы
 * проверить, что сырые вызовы OpenRouter ему не показываются).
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
import type { Classification, ClassificationItem } from '@matcheck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ARMATURA,
  BETON_RASTVOR,
  RASTVOR,
  SANTEKHNIKA,
  SETKA,
  SORTING_DEBUG,
  classificationItem,
  classificationStep,
  sortingClassification,
} from './sortingTestFixtures';

vi.setConfig({ testTimeout: 30_000 });
configure({ asyncUtilTimeout: 8_000 });

const state = vi.hoisted(() => ({ role: 'observer' }));
vi.mock('../../stores/auth', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({ user: { id: 'u1', role: state.role } }),
}));

const { SortingResultView } = await import('./SortingResultView');

beforeEach(() => {
  state.role = 'observer';
});
afterEach(() => cleanup());

/** Строки данных таблицы результата (без скрытой строки замера колонок `scroll.x`). */
function tableRows(root: ParentNode = document): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>('.ant-table-tbody tr.ant-table-row'));
}
/** Колонки таблицы по номеру. */
const COL = { n: 0, text: 1, unit: 2, category: 3, subcategory: 4, status: 5, alternatives: 6 };
/** Колонка по номеру в видимых строках. */
const column = (index: number, root?: ParentNode) =>
  tableRows(root).map((tr) => tr.querySelectorAll('td')[index]!.textContent);
/** Ячейка строки (по порядку на экране). */
const cell = (row: number, col: number) => tableRows()[row]!.querySelectorAll('td')[col]!;
/** Наводит на содержимое ячейки — у ячеек заходов подсказка висит на нём. */
const hoverCell = (row: number, col: number) =>
  fireEvent.mouseEnter(cell(row, col).firstElementChild as HTMLElement);
/** Наводит на метку итога строки. */
const hoverStatus = (row: number) =>
  fireEvent.mouseEnter(cell(row, COL.status).querySelector<HTMLElement>('.ant-tag')!);
/** Заголовок колонки (в шапке, не в строке замера). */
const header = (title: string) =>
  Array.from(document.querySelectorAll<HTMLElement>('.ant-table-thead th')).find(
    (th) => th.textContent === title,
  )!;

/** Ответ из своих строк; сводку считает по итогам строк, как сервер. */
function withItems(
  items: ClassificationItem[],
  over: Partial<Classification> = {},
): Classification {
  const count = (s: ClassificationItem['status']) => items.filter((i) => i.status === s).length;
  return sortingClassification({
    items,
    summary: {
      total: items.length,
      classified: count('classified'),
      lowConfidence: count('low_confidence'),
      unclassified: count('unclassified'),
      errors: count('error'),
    },
    ...over,
  });
}

describe('сводка и таблица', () => {
  it('сводка: счёт по итогам, модель, категорий / подкатегорий, границы двух заходов, вызовы по заходам', () => {
    render(<SortingResultView classification={sortingClassification()} />);
    const summary = screen.getByRole('group', { name: 'Сводка сортировки' });
    const text = summary.textContent ?? '';
    for (const part of [
      'всего: 8',
      'уверенно: 3',
      'низкая уверенность: 2',
      'не определено: 2',
      'ошибки: 1',
      'модель решений: perplexity/pplx-decider-v1.2',
      'категорий / подкатегорий: 31 / 80',
      'категория: отсечка 2 %, порог 60 %',
      'подкатегория: отсечка 2 %, порог 60 %',
      'вызовов: 2 (категории 1, подкатегории 1)',
      'токенов: 4\u00a0830',
      'стоимость: $0,00016',
      'время: 1,4 с',
    ]) {
      expect(text, part).toContain(part);
    }
    expect(text).not.toMatch(/эмбеддинг|K:/);
  });

  it('колонки и строки: категория и подкатегория со своим %, итог строки, «—» где нет значения', () => {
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
      'Статус',
      'Альтернативы',
    ]);
    expect(column(COL.n)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8']);
    expect(column(COL.category)).toEqual([
      'БЕТОН, РАСТВОР, ПУСКОВАЯ СМЕСЬ 96 %',
      'АРМАТУРА 88 %',
      'БЕТОН, РАСТВОР, ПУСКОВАЯ СМЕСЬ 90 %',
      'ОЗЕЛЕНЕНИЕ 15 %',
      'ниже отсечки: СЕТКА 1 %',
      'ошибка',
      'САНТЕХНИКА 92 %',
      '—',
    ]);
    expect(column(COL.subcategory)).toEqual([
      'БЕТОН 93 %',
      '— подкатегорий нет',
      'РАСТВОР 41 %',
      '— подкатегорий нет',
      '—',
      '—',
      'нет подходящей',
      '—',
    ]);
    expect(column(COL.status)).toEqual([
      'уверенно',
      'уверенно',
      'низкая уверенность',
      'низкая уверенность',
      'не определено',
      'ошибка',
      'уверенно',
      'не определено',
    ]);
    // «низкая уверенность» шага — процент жёлтой меткой; «уверенно» — без метки
    expect(cell(2, COL.subcategory).querySelector('.ant-tag-gold')?.textContent).toBe('41 %');
    expect(cell(3, COL.category).querySelector('.ant-tag-gold')?.textContent).toBe('15 %');
    expect(cell(0, COL.category).querySelector('.ant-tag')).toBeNull();
    // пустое наименование и нет единицы — «—»
    expect(cell(7, COL.text).textContent).toBe('—');
    expect(cell(5, COL.unit).textContent).toBe('—');
    // колонки «Уверенность» больше нет — у каждого захода свой %
    expect(head).not.toContain('Уверенность');
  });

  it('альтернативы захода 1 в колонке: известный код — названием (из ответа), незнакомый — кодом; с процентом', () => {
    render(<SortingResultView classification={sortingClassification()} />);
    expect(cell(0, COL.alternatives).textContent).toBe('АРМАТУРА 2 %');
    expect(cell(1, COL.alternatives).textContent).toBe('metalloprokat 9 %');
    expect(cell(2, COL.alternatives).textContent).toBe('—');
  });

  it('подсказка ячейки подкатегории: код, причина шага с порогом, альтернативы захода 2', async () => {
    render(<SortingResultView classification={sortingClassification()} />);
    hoverCell(2, COL.subcategory);
    expect(await screen.findByText('Код: rastvor')).toBeTruthy();
    expect(screen.getByText('уверенность ниже порога 60 % (сравнение до округления)')).toBeTruthy();
    // известный код — названием, незнакомый — кодом
    expect(screen.getByText('Альтернативы: БЕТОН 33 %, suhie_smesi 12 %')).toBeTruthy();
  });

  it('причина итога — подсказкой по-русски, с заходом, к которому она относится', async () => {
    render(<SortingResultView classification={sortingClassification()} />);
    hoverStatus(2);
    expect(
      await screen.findByText(
        'подкатегория: уверенность ниже порога 60 % (сравнение до округления)',
      ),
    ).toBeTruthy();
    hoverStatus(5);
    expect(await screen.findByText('категория: в ответе модели нет этой строки')).toBeTruthy();
    hoverStatus(7);
    expect(await screen.findByText('пустое наименование — в модель не отправлялось')).toBeTruthy();
  });

  it('итог «уверенно» — без подсказки, даже если подкатегория не определена', async () => {
    render(<SortingResultView classification={sortingClassification()} />);
    hoverStatus(6);
    await new Promise((r) => setTimeout(r, 200));
    expect(document.querySelector('.ant-tooltip')).toBeNull();
  });

  it('сортировка по заголовкам: наименование, категория и подкатегория по % (без % — ниже любого), статус', () => {
    render(<SortingResultView classification={sortingClassification()} />);

    fireEvent.click(header('Наименование'));
    expect(column(COL.text)).toEqual([
      'Анкер клиновой 10х100',
      'Арматура А500С d12',
      'Бетон В25 П4 F150 W6',
      'Газон рулонный',
      'Кран шаровой 1/2" ВВ',
      'Раствор кладочный М150',
      'Услуги манипулятора',
      '—',
    ]);

    // категория: у «ниже отсечки» — % кандидата (1 %), у ошибки и пустой строки % нет
    fireEvent.click(header('Категория'));
    expect(column(COL.n)).toEqual(['6', '8', '5', '4', '2', '3', '7', '1']);
    fireEvent.click(header('Категория'));
    expect(column(COL.n)).toEqual(['1', '7', '3', '2', '4', '5', '6', '8']);

    fireEvent.click(header('Подкатегория'));
    fireEvent.click(header('Подкатегория'));
    expect(column(COL.n)).toEqual(['1', '3', '2', '4', '5', '6', '7', '8']);

    fireEvent.click(header('Статус'));
    expect(column(COL.status)).toEqual([
      'уверенно',
      'уверенно',
      'уверенно',
      'низкая уверенность',
      'низкая уверенность',
      'не определено',
      'не определено',
      'ошибка',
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

    await waitFor(() => expect(column(COL.n)).toEqual(['3', '4', '6']));
  });

  it('статус ok — без предупреждения; partial — Alert «завершилась с ошибками» с текстом ошибки сервера', () => {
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
    expect(
      screen.getByText(
        'Сортировка завершилась с ошибками. Полученные результаты показаны в таблице.',
      ),
    ).toBeTruthy();
    expect(screen.getByText('OpenRouter ответил 502 на часть 2')).toBeTruthy();
    expect(screen.queryByText('Часть строк осталась без ответа')).toBeNull();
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

describe('исходы двух заходов в ячейках', () => {
  it('заход 2 упал у всех строк: итог «ошибка», категории в ячейках есть, баннер partial', async () => {
    const failedPass2 = (n: number, text: string, category: { code: string; name: string }) =>
      classificationItem({
        n,
        text,
        status: 'error',
        reason: 'call_failed',
        group: category,
        category: classificationStep({ choice: category, confidence: 0.9 }),
        subcategory: classificationStep({ status: 'error', reason: 'call_failed' }),
      });
    render(
      <SortingResultView
        classification={withItems(
          [
            failedPass2(1, 'Бетон В25 П4 F150 W6', BETON_RASTVOR),
            failedPass2(2, 'Кран шаровой 1/2" ВВ', SANTEKHNIKA),
          ],
          {
            status: 'partial',
            error: { code: 'call_failed', message: 'OpenRouter ответил 502 на заход 2, часть 1' },
          },
        )}
      />,
    );
    const alert = document.querySelector<HTMLElement>('.ant-alert-warning')!;
    expect(alert.textContent).toContain(
      'Сортировка завершилась с ошибками. Полученные результаты показаны в таблице.',
    );
    expect(alert.textContent).toContain('OpenRouter ответил 502 на заход 2, часть 1');
    expect(column(COL.status)).toEqual(['ошибка', 'ошибка']);
    expect(column(COL.category)).toEqual([
      'БЕТОН, РАСТВОР, ПУСКОВАЯ СМЕСЬ 90 %',
      'САНТЕХНИКА 90 %',
    ]);
    expect(column(COL.subcategory)).toEqual(['ошибка', 'ошибка']);
    expect(screen.getByRole('group', { name: 'Сводка сортировки' }).textContent).toContain(
      'ошибки: 2',
    );
    hoverStatus(0);
    expect(await screen.findByText('подкатегория: вызов модели не удался')).toBeTruthy();
  });

  it('обе границы — «сравнение до округления»: 2 % у отсечки 2 % и 60 % у порога 60 %', async () => {
    // Сервер сравнивает до округления (0,01996 < 0,02; 0,59996 < 0,6), а в ответ кладёт
    // округлённое до 4 знаков: 0,02 и 0,6.
    render(
      <SortingResultView
        classification={withItems([
          classificationItem({
            n: 1,
            text: 'Доставка',
            status: 'unclassified',
            reason: 'below_floor',
            category: classificationStep({
              status: 'unclassified',
              candidate: { ...SETKA, confidence: 0.02 },
              noneConfidence: 0.95,
              reason: 'below_floor',
            }),
            subcategorySkipped: 'category_not_assigned',
          }),
          classificationItem({
            n: 2,
            text: 'Арматура А500С d12',
            status: 'low_confidence',
            reason: 'below_threshold',
            group: ARMATURA,
            category: classificationStep({
              status: 'low_confidence',
              choice: ARMATURA,
              confidence: 0.6,
              reason: 'below_threshold',
            }),
            subcategorySkipped: 'no_subcategories',
          }),
        ])}
      />,
    );
    expect(column(COL.category)).toEqual(['ниже отсечки: СЕТКА 2 %', 'АРМАТУРА 60 %']);
    expect(screen.getByRole('group', { name: 'Сводка сортировки' }).textContent).toContain(
      'категория: отсечка 2 %, порог 60 %',
    );

    hoverCell(0, COL.category);
    expect(
      await screen.findByText('вероятность ниже отсечки 2 % (сравнение до округления)'),
    ).toBeTruthy();
    expect(screen.getByText('Код: setka')).toBeTruthy();
    expect(screen.getByText('«нет подходящего»: 95 %')).toBeTruthy();

    hoverStatus(0);
    expect(
      await screen.findByText('категория: вероятность ниже отсечки 2 % (сравнение до округления)'),
    ).toBeTruthy();
    hoverStatus(1);
    expect(
      await screen.findByText('категория: уверенность ниже порога 60 % (сравнение до округления)'),
    ).toBeTruthy();
  });

  it('none_preferred: категория назначена с жёлтой меткой, подсказка «модель склонялась к „нет подходящего“»', async () => {
    render(<SortingResultView classification={sortingClassification()} />);
    // строка 4 «Газон рулонный»: модель выбрала «нет подходящего», категория прошла отсечку
    expect(cell(3, COL.category).textContent).toBe('ОЗЕЛЕНЕНИЕ 15 %');
    expect(cell(3, COL.status).textContent).toBe('низкая уверенность');
    hoverStatus(3);
    expect(
      await screen.findByText('категория: модель склонялась к «нет подходящего»'),
    ).toBeTruthy();
    hoverCell(3, COL.category);
    expect(await screen.findByText('«нет подходящего»: 80 %')).toBeTruthy();
  });

  it('категория без подкатегорий: «— подкатегорий нет», итог по категории, subgroup — null', () => {
    render(<SortingResultView classification={sortingClassification()} />);
    // строка 2 «Арматура»
    expect(cell(1, COL.category).textContent).toBe('АРМАТУРА 88 %');
    expect(cell(1, COL.subcategory).textContent).toBe('— подкатегорий нет');
    expect(cell(1, COL.status).textContent).toBe('уверенно');
    const parsed = JSON.parse(screen.getByLabelText('JSON ответа сортировки').textContent!) as {
      classification: { items: ClassificationItem[] };
    };
    const item = parsed.classification.items[1]!;
    expect(item.subcategorySkipped).toBe('no_subcategories');
    expect(item.subgroup).toBeNull();
  });

  it('ниже отсечки на обоих заходах: кандидат с % в ячейке, граница своего захода в подсказке, сортировка по % кандидата', async () => {
    const c = withItems(
      [
        // заход 1 ниже отсечки — строка «не определено», заход 2 не шёл
        classificationItem({
          n: 1,
          text: 'Услуги манипулятора',
          status: 'unclassified',
          reason: 'below_floor',
          category: classificationStep({
            status: 'unclassified',
            candidate: { ...SETKA, confidence: 0.01 },
            reason: 'below_floor',
          }),
          subcategorySkipped: 'category_not_assigned',
        }),
        // заход 2 ниже отсечки — остаётся категория, итог «уверенно»
        classificationItem({
          n: 2,
          text: 'Раствор кладочный М150',
          group: BETON_RASTVOR,
          category: classificationStep({ choice: BETON_RASTVOR, confidence: 0.95 }),
          subcategory: classificationStep({
            status: 'unclassified',
            candidate: { ...RASTVOR, confidence: 0.08 },
            reason: 'below_floor',
          }),
        }),
        classificationItem({
          n: 3,
          text: 'Арматура А500С d12',
          group: ARMATURA,
          category: classificationStep({ choice: ARMATURA, confidence: 0.99 }),
          subcategorySkipped: 'no_subcategories',
        }),
      ],
      {
        classifier: {
          ...sortingClassification().classifier,
          thresholds: {
            category: { floor: 0.02, lowConfidence: 0.6 },
            subcategory: { floor: 0.1, lowConfidence: 0.6 },
          },
        },
      },
    );
    render(<SortingResultView classification={c} />);
    expect(column(COL.category)).toEqual([
      'ниже отсечки: СЕТКА 1 %',
      'БЕТОН, РАСТВОР, ПУСКОВАЯ СМЕСЬ 95 %',
      'АРМАТУРА 99 %',
    ]);
    expect(column(COL.subcategory)).toEqual([
      '—',
      'ниже отсечки: РАСТВОР 8 %',
      '— подкатегорий нет',
    ]);
    expect(column(COL.status)).toEqual(['не определено', 'уверенно', 'уверенно']);
    expect(screen.getByRole('group', { name: 'Сводка сортировки' }).textContent).toContain(
      'подкатегория: отсечка 10 %, порог 60 %',
    );

    hoverCell(1, COL.subcategory);
    expect(
      await screen.findByText('вероятность ниже отсечки 10 % (сравнение до округления)'),
    ).toBeTruthy();
    expect(screen.getByText('Код: rastvor')).toBeTruthy();

    // подкатегория по убыванию: «ниже отсечки» с 8 % — выше строк без %
    fireEvent.click(header('Подкатегория'));
    fireEvent.click(header('Подкатегория'));
    expect(column(COL.n)).toEqual(['2', '1', '3']);
  });

  it('«нет подходящей» и «модель отказалась» на обоих заходах', () => {
    render(
      <SortingResultView
        classification={withItems([
          classificationItem({
            n: 1,
            status: 'unclassified',
            reason: 'refusal',
            category: classificationStep({ status: 'unclassified', reason: 'refusal' }),
            subcategorySkipped: 'category_not_assigned',
          }),
          classificationItem({
            n: 2,
            status: 'unclassified',
            reason: 'none',
            category: classificationStep({ status: 'unclassified', reason: 'none' }),
            subcategorySkipped: 'category_not_assigned',
          }),
          classificationItem({
            n: 3,
            group: SANTEKHNIKA,
            category: classificationStep({ choice: SANTEKHNIKA, confidence: 0.9 }),
            subcategory: classificationStep({ status: 'unclassified', reason: 'refusal' }),
          }),
        ])}
      />,
    );
    expect(column(COL.category)).toEqual([
      'модель отказалась',
      'нет подходящей',
      'САНТЕХНИКА 90 %',
    ]);
    expect(column(COL.subcategory)).toEqual(['—', '—', 'модель отказалась']);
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
    expect(parsed.classification.items.map((i) => String(i.n))).toEqual(column(COL.n));
  });
});

describe('вкладка «Отладка»', () => {
  it('не-admin: вкладок нет — только результат', () => {
    state.role = 'observer';
    render(<SortingResultView classification={sortingClassification()} />);
    expect(screen.queryByRole('tab', { name: 'Отладка' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Результат' })).toBeNull();
    expect(screen.getByLabelText('JSON ответа сортировки')).toBeTruthy();
  });

  it('admin: «Результат» | «Отладка»; вызовы обоих заходов, тела по раскрытию, учёт без эмбеддингов и шорт-листов', async () => {
    state.role = 'admin';
    render(<SortingResultView classification={sortingClassification({ debug: SORTING_DEBUG })} />);
    expect(screen.getByRole('tab', { name: 'Результат' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Отладка' }));

    expect(await screen.findByText('Вызовы OpenRouter (2)')).toBeTruthy();
    expect(screen.getByText('№1 · решения · категории · часть 1')).toBeTruthy();
    expect(screen.getByText('№2 · решения · подкатегории · часть 1')).toBeTruthy();
    expect(screen.getAllByText('HTTP 200')).toHaveLength(2);

    // тела — по раскрытию панели
    expect(screen.queryByLabelText('JSON запроса, вызов 2')).toBeNull();
    fireEvent.click(screen.getByText('№2 · решения · подкатегории · часть 1'));
    const req = await screen.findByLabelText('JSON запроса, вызов 2');
    expect(req.textContent).toContain('"state"');
    expect(req.textContent).toContain('"rastvor"');
    expect(screen.getByLabelText('JSON ответа, вызов 2').textContent).toContain('"probabilities"');
    expect(screen.getAllByText('perplexity/pplx-decider-v1.2-20261120').length).toBeGreaterThan(0);

    // шорт-листов больше нет
    expect(screen.queryByText(/Шорт-лист/)).toBeNull();

    // учёт вызова: вызовы по заходам, размер справочника, границы двух заходов
    const usage = screen.getByText('Учёт вызова').closest<HTMLElement>('.ant-descriptions')!;
    const text = usage.textContent ?? '';
    for (const part of [
      'Вызовов Decisions2 (категории 1, подкатегории 1)',
      'Категорий31',
      'Подкатегорий80',
      'Категория: отсечка0,02',
      'Категория: порог уверенности0,6',
      'Подкатегория: отсечка0,02',
      'Подкатегория: порог уверенности0,6',
      'Версия справочника',
    ]) {
      expect(text, part).toContain(part);
    }
    expect(text).not.toMatch(/эмбеддинг|K \(вариантов|Действующих вариантов/);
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
