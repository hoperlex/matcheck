// @vitest-environment jsdom
/**
 * Блок материалов с привязанной УПД из ЭДО.
 *
 * Обещания: строки ЭДО — сверху и только для чтения; факт приёмки — свёрнутым
 * подблоком, но под рукой, пока строк ЭДО нет (загрузка, сбой); у каждого
 * сбоя своё объяснение и своя кнопка; PDF не предлагается там, где он упадёт; столбец
 * «Категория» — только у документа с автокатегоризацией, в каждом состоянии ячейки, а
 * «Повторить» — только admin и только когда категории не получены.
 */
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps, ReactNode } from 'react';

const apiPost = vi.hoisted(() => vi.fn());
const authState = vi.hoisted(() => ({ role: 'monitor' as string | null }));
const viewport = vi.hoisted(() => ({ breakpoint: 'desktop' as 'desktop' | 'mobile' }));

vi.mock('../../services/api', () => ({
  api: { post: apiPost },
  apiDownload: vi.fn(() => new Promise(() => undefined)),
  saveBlobAsFile: vi.fn(),
  ApiError: class extends Error {
    constructor(
      public status: number,
      public code: string,
      message: string,
    ) {
      super(message);
    }
  },
}));

vi.mock('../../stores/auth', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({ user: authState.role ? { id: 'u1', role: authState.role } : null }),
}));

vi.mock('../../shared/hooks/useBreakpoint', () => ({
  useBreakpoint: () => viewport.breakpoint,
}));

const { DeliveryEdoOnlyBlocks, DeliveryEdoSectionBody, allEdoReady, edoCountLabel, useFactPanels } =
  await import('./DeliveryEdoSectionBody');
const { ApiError } = await import('../../services/api');
type Entry = ComponentProps<typeof DeliveryEdoSectionBody>['entries'][number];

const match: Entry['match'] = {
  id: 'm-41296',
  documentId: 'reg-41296',
  source: 'export',
  docNumber: '41296',
  docDate: '2026-10-23',
  supplierName: 'ООО «Фаворит-Электро»',
  supplierInn: '7701677700',
  totalSum: '14180.40',
  linkedAt: '2026-10-26T10:00:00Z',
  sectionDocumentId: 'paper-41296',
  alsoIn: [],
  alsoInCount: 0,
  operator: 'sbis',
};

const readyData: NonNullable<Entry['data']> = {
  matchId: 'm-41296',
  source: 'export',
  label: { operator: 'sbis', docNumber: '41296', docDate: '2026-10-23', correctionNumber: '1' },
  state: 'ready',
  totals: { totalSum: 14180.4, totalExVat: 11623.28, vatSum: 2557.12 },
  reasons: [],
  items: [
    {
      position: 0,
      lineNo: 1,
      nameRaw: 'Бирка кабельная «У-136» белая REXANT',
      qty: 45,
      unit: 'упак',
      unitCode: '778',
      price: 128.79,
      sumExVat: 5795.55,
      vatRate: 22,
      vatSum: 1275.02,
      sum: 7070.57,
      itemKind: 1,
      productCode: null,
    },
    {
      position: 1,
      lineNo: 2,
      nameRaw: 'Доставка',
      qty: 0,
      unit: 'усл',
      unitCode: null,
      price: 5827.73,
      sumExVat: 5827.73,
      vatRate: 22,
      vatSum: 1282.1,
      sum: 7109.83,
      itemKind: 3,
      productCode: null,
    },
  ],
};

const entry = (over: Partial<Entry> = {}): Entry => ({
  match,
  status: 'done',
  data: readyData,
  refetch: vi.fn(),
  ...over,
});

const failedData = (state: NonNullable<Entry['data']>['state'], reasons: string[] = []) => ({
  ...readyData,
  state,
  totals: null,
  reasons,
  items: [],
});

function wrap(node: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{node}</QueryClientProvider>;
}

function renderBody(props: Partial<ComponentProps<typeof DeliveryEdoSectionBody>> = {}) {
  const handlers = {
    onFactOpenChange: vi.fn(),
    onOpenXml: vi.fn(),
  };
  const view = render(
    wrap(
      <DeliveryEdoSectionBody
        deliveryId="d1"
        entries={[entry()]}
        factTable={<div>таблица факта</div>}
        factRows={[
          { qtyActual: null, qtyPlanned: '45', price: '128.79', vatRate: null, vatSum: '1275.02' },
        ]}
        factCaption="Факт приёмки — распознано со скана (1)"
        factOpen={false}
        photos={[]}
        {...handlers}
        {...props}
      />,
    ),
  );
  return { ...view, ...handlers };
}

beforeEach(() => {
  apiPost.mockReset();
  authState.role = 'monitor';
  viewport.breakpoint = 'desktop';
});
afterEach(cleanup);

describe('DeliveryEdoSectionBody: УПД, загруженная вручную вместо ЭДО', () => {
  const manualMatch: Entry['match'] = { ...match, id: 'm-153', source: 'import', operator: 'manual', docNumber: '153' };
  const manualLabel = { operator: 'manual', docNumber: '153', docDate: '2026-12-02', correctionNumber: null };

  it('подпись — «загруженной вручную», не «из ЭДО»; оригинал — «Открыть файл»', () => {
    renderBody({
      entries: [entry({ match: manualMatch, data: { ...readyData, source: 'import', label: manualLabel } })],
    });
    expect(screen.getByText('По УПД, загруженной вручную, № 153 от 02.12.2026')).toBeTruthy();
    expect(screen.queryByText(/из ЭДО/)).toBeNull();
  });

  it('распознаётся — «Распознаём УПД», факт под рукой', () => {
    renderBody({
      entries: [
        entry({
          match: manualMatch,
          data: { ...failedData('processing'), source: 'import', label: manualLabel },
        }),
      ],
    });
    expect(screen.getByText(/Распознаём УПД/)).toBeTruthy();
    expect(screen.getByText('Факт приёмки — распознано со скана (1)')).toBeTruthy();
  });

  it('не распозналась — совет загрузить заново и кнопка «Открыть файл»', () => {
    const { onOpenXml } = renderBody({
      entries: [
        entry({
          match: manualMatch,
          data: { ...failedData('parse_failed'), source: 'import', label: manualLabel },
        }),
      ],
    });
    expect(screen.getByText('УПД не распозналась')).toBeTruthy();
    fireEvent.click(screen.getByText('Открыть файл'));
    expect(onOpenXml).toHaveBeenCalledWith(manualMatch);
  });
});

describe('DeliveryEdoSectionBody', () => {
  it('строки ЭДО сверху: подпись с оператором и исправлением, метка услуги, нет количества — «—»', () => {
    renderBody();
    expect(
      screen.getByText('По УПД из ЭДО · СБИС № 41296 от 23.10.2026 · исправление № 1'),
    ).toBeTruthy();
    expect(screen.getByText('Бирка кабельная «У-136» белая REXANT')).toBeTruthy();
    expect(screen.getByText('услуга')).toBeTruthy();
    // У строки с ПрТовРаб=1 пометки нет — она одна на весь блок.
    expect(screen.getAllByText(/^(услуга|работа|иное|имущественные права)$/)).toHaveLength(1);
    const deliveryRow = screen.getByText('Доставка').closest('tr')!;
    expect(deliveryRow.textContent).toContain('—');
  });

  it('факт свёрнут, когда велено; его заголовок виден, таблица — нет', () => {
    renderBody({ factOpen: false });
    expect(screen.getByText('Факт приёмки — распознано со скана (1)')).toBeTruthy();
    expect(screen.queryByText('таблица факта')).toBeNull();
  });

  it('факт раскрыт, когда велено; клик по заголовку — выбор человека', () => {
    const { onFactOpenChange } = renderBody({ factOpen: true });
    expect(screen.getByText('таблица факта')).toBeTruthy();
    fireEvent.click(screen.getByText('Факт приёмки — распознано со скана (1)'));
    expect(onFactOpenChange).toHaveBeenCalledWith(false);
  });

  it('сводка: ЭДО и факт рядом, без вердикта', () => {
    renderBody();
    expect(screen.getByText(/^ЭДО: строк 2 · без НДС 11.623,28 ₽ · НДС 2.557,12 ₽$/)).toBeTruthy();
    expect(screen.getByText(/^Факт: строк 1 · без НДС 5.795,55 ₽ · НДС 1.275,02 ₽$/)).toBeTruthy();
    expect(screen.queryByText(/расход|совпал/i)).toBeNull();
  });

  it('загрузка — «Загружаю строки УПД…» и «ЭДО: …»', () => {
    renderBody({ entries: [entry({ status: 'loading', data: null })] });
    expect(screen.getByText('Загружаю строки УПД…')).toBeTruthy();
    // Подпись берётся из привязки, пока ответа нет.
    expect(screen.getByText('По УПД из ЭДО · СБИС № 41296 от 23.10.2026')).toBeTruthy();
    expect(screen.getByText('ЭДО: …')).toBeTruthy();
  });

  it('запрос не дошёл и хранилище не ответило — «Повторить» перечитывает', () => {
    for (const failed of [
      entry({ status: 'error', data: null }),
      entry({ data: failedData('storage_failed') }),
    ]) {
      renderBody({ entries: [failed] });
      expect(screen.getByText('Строки УПД не загрузились')).toBeTruthy();
      fireEvent.click(screen.getByText('Повторить'));
      expect(failed.refetch).toHaveBeenCalledTimes(1);
      expect(screen.queryByText('Открыть файл')).toBeNull();
      cleanup();
    }
  });

  it('файл не разобрался или слишком большой — только «Открыть XML», без PDF', () => {
    for (const [state, text] of [
      ['parse_failed', 'Файл УПД не разобрался'],
      ['too_large', 'УПД слишком большая для карточки'],
    ] as const) {
      const { onOpenXml } = renderBody({ entries: [entry({ data: failedData(state) })] });
      expect(screen.getByText(text)).toBeTruthy();
      expect(screen.queryByText('Открыть файл')).toBeNull();
      fireEvent.click(screen.getByText('Открыть XML'));
      expect(onOpenXml).toHaveBeenCalledWith(match);
      cleanup();
    }
  });

  it('позиции не прочитаны — причины, PDF и XML', () => {
    renderBody({
      entries: [
        entry({
          data: {
            ...failedData('incomplete', ['не прочитана ни одна позиция']),
            totals: readyData.totals,
          },
        }),
      ],
    });
    expect(screen.getByText('В файле УПД не прочитаны позиции')).toBeTruthy();
    expect(screen.getByText('не прочитана ни одна позиция')).toBeTruthy();
    expect(screen.getByText('Открыть файл')).toBeTruthy();
    expect(screen.getByText('Открыть XML')).toBeTruthy();
  });

  it('у карточки импорта PDF не строится — при incomplete только XML', () => {
    renderBody({
      entries: [
        entry({
          match: { ...match, source: 'import' },
          data: { ...failedData('incomplete', ['не прочитана ни одна позиция']), source: 'import' },
        }),
      ],
    });
    expect(screen.queryByText('Открыть файл')).toBeNull();
    expect(screen.getByText('Открыть XML')).toBeTruthy();
  });
});

describe('счётчик заголовка и готовность', () => {
  it('строки готовых УПД; «…» пока грузится; пусто при сбое', () => {
    const second = entry({ match: { ...match, id: 'm2' } });
    expect(edoCountLabel([entry(), second])).toBe(' (4)');
    expect(edoCountLabel([entry(), entry({ status: 'loading', data: null })])).toBe(' (…)');
    expect(edoCountLabel([entry(), entry({ data: failedData('parse_failed') })])).toBe('');
  });

  it('готовы — только если готовы все', () => {
    expect(allEdoReady([entry()])).toBe(true);
    expect(allEdoReady([entry(), entry({ status: 'error', data: null })])).toBe(false);
    expect(allEdoReady([entry({ data: failedData('incomplete') })])).toBe(false);
    expect(allEdoReady([])).toBe(false);
  });
});

describe('useFactPanels — раскрыт ли факт', () => {
  it('без выбора: раскрыт, пока ЭДО не готово, свёрнут, когда готово', () => {
    const { result } = renderHook(() => useFactPanels());
    expect(result.current.isOpen('doc', [entry({ status: 'loading', data: null })])).toBe(true);
    expect(result.current.isOpen('doc', [entry({ status: 'error', data: null })])).toBe(true);
    expect(result.current.isOpen('doc', [entry()])).toBe(false);
  });

  it('выбор человека важнее готовности', () => {
    const { result } = renderHook(() => useFactPanels());
    act(() => result.current.setOpen('doc', false));
    expect(result.current.isOpen('doc', [entry({ status: 'loading', data: null })])).toBe(false);
    act(() => result.current.setOpen('doc', true));
    expect(result.current.isOpen('doc', [entry()])).toBe(true);
    // Выбор — по документу: соседний блок живёт своим правилом.
    expect(result.current.isOpen('other', [entry()])).toBe(false);
  });

  it('новая строка раскрывает факт и у готового ЭДО', () => {
    const { result } = renderHook(() => useFactPanels());
    act(() => result.current.rowAdded('doc'));
    expect(result.current.isOpen('doc', [entry()])).toBe(true);
  });

  it('сверка нашла расхождения — факт раскрыт и у готового ЭДО; выбор человека важнее', () => {
    const { result } = renderHook(() => useFactPanels());
    expect(result.current.isOpen('doc', [entry()], true)).toBe(true);
    expect(result.current.isOpen('doc', [entry()], false)).toBe(false);
    act(() => result.current.setOpen('doc', false));
    expect(result.current.isOpen('doc', [entry()], true)).toBe(false);
  });
});

describe('предупреждение сверки над фактом', () => {
  it('видно и при свёрнутом факте', () => {
    renderBody({ factOpen: false, notice: <div>Проверьте привязку УПД из ЭДО: дата</div> });
    expect(screen.getByText('Проверьте привязку УПД из ЭДО: дата')).toBeTruthy();
    expect(screen.queryByText('таблица факта')).toBeNull();
  });
});

describe('DeliveryEdoOnlyBlocks — УПД без блока бумажного документа', () => {
  it('свой блок на каждую УПД, раскрыт сразу; свёрнутый человеком не раскрывается снова', () => {
    const props = {
      deliveryId: 'd1',
      entries: [entry({ match: { ...match, sectionDocumentId: null } })],
      photos: [],
      onOpenXml: vi.fn(),
    };
    const view = render(wrap(<DeliveryEdoOnlyBlocks {...props} />));
    const title = 'Материалы · УПД № 41296 из ЭДО · СБИС (2)';
    const isOpen = () =>
      screen
        .getByText(title)
        .closest('.ant-collapse-item')!
        .classList.contains('ant-collapse-item-active');
    expect(isOpen()).toBe(true);
    expect(screen.getByText('Бирка кабельная «У-136» белая REXANT')).toBeTruthy();

    fireEvent.click(screen.getByText(title));
    expect(isOpen()).toBe(false);
    // Перерисовка с тем же составом (опрос карточки) блок не раскрывает.
    view.rerender(wrap(<DeliveryEdoOnlyBlocks {...props} entries={[...props.entries]} />));
    expect(isOpen()).toBe(false);
  });

  it('без УПД — ничего', () => {
    const { container } = render(
      wrap(<DeliveryEdoOnlyBlocks deliveryId="d1" entries={[]} photos={[]} onOpenXml={vi.fn()} />),
    );
    expect(container.textContent).toBe('');
  });
});

describe('УПД на несколько приёмок', () => {
  const shared = {
    matchId: 'm-41296',
    count: 2,
    deliveries: [
      {
        deliveryId: 'd2',
        displayId: 23420,
        arrivedAt: null,
        scope: 'section' as const,
        otherEdoInScope: false,
        rows: [{ qtyActual: '10', qtyPlanned: null, price: '100', vatRate: null, vatSum: '200' }],
      },
      {
        deliveryId: 'd3',
        displayId: 23422,
        arrivedAt: null,
        scope: 'delivery' as const,
        otherEdoInScope: false,
        rows: [{ qtyActual: '5', qtyPlanned: null, price: null, vatRate: null, vatSum: null }],
      },
    ],
  };
  // Деньги форматируются с неразрывными пробелами — сравниваем по обычным.
  const plain = (text: string | null) => (text ?? '').replace(/[\u00a0\u202f]/g, ' ');
  const lineOf = () => plain(screen.getByText(/^УПД на 3 приёмки/).textContent);

  it('в блоке: эта и соседи, итог ЭДО этой УПД и факт всех приёмок; без соседей строки нет', () => {
    renderBody({ shared: new Map([['m-41296', shared]]) });
    // Факт: эта (45 × 128,79) + сосед (10 × 100); у третьей строки нет цены.
    expect(lineOf()).toBe(
      'УПД на 3 приёмки: эта, 23420, 23422 · ЭДО: без НДС 11 623,28 ₽ · Факт по всем: строк 3 · без НДС 6 795,55 ₽ (у 1 строки нет цены) · НДС 1 475,02 ₽ (у 1 строки нет НДС)',
    );
    cleanup();
    renderBody({ shared: new Map() });
    expect(screen.queryByText(/^УПД на/)).toBeNull();
  });

  it('другая УПД в той же области — пометка, что факт блока общий', () => {
    renderBody({
      shared: new Map([
        [
          'm-41296',
          {
            ...shared,
            deliveries: [{ ...shared.deliveries[0]!, otherEdoInScope: true }],
            count: 1,
          },
        ],
      ]),
    });
    expect(screen.getByText(/^УПД на 2 приёмки/).textContent).toContain(
      'в блоке есть другая УПД — факт блока посчитан целиком',
    );
  });

  it('УПД ко всей приёмке: факт — все позиции формы', () => {
    render(
      wrap(
        <DeliveryEdoOnlyBlocks
          deliveryId="d1"
          entries={[entry({ match: { ...match, sectionDocumentId: null } })]}
          photos={[]}
          onOpenXml={vi.fn()}
          shared={
            new Map([['m-41296', { ...shared, count: 1, deliveries: [shared.deliveries[0]!] }]])
          }
          factRows={[{ qtyActual: '1', qtyPlanned: null, price: '1', vatRate: null, vatSum: '0' }]}
        />,
      ),
    );
    expect(plain(screen.getByText(/^УПД на 2 приёмки/).textContent)).toContain(
      'Факт по всем: строк 2 · без НДС 1 001,00 ₽ · НДС 200,00 ₽',
    );
  });
});

describe('столбец «Категория» (автокатегоризация)', () => {
  type Item = NonNullable<Entry['data']>['items'][number];
  type Categorization = NonNullable<NonNullable<Entry['data']>['categorization']>;

  const ref = (code: string, name: string, confidence: number | null = 0.93) => ({
    code,
    name,
    confidence,
  });
  const doc = (state: Categorization['state']): Categorization => ({
    state,
    finishedAt: state === 'pending' ? null : '2026-12-09T10:00:00Z',
    directoryVersion: 'v1',
  });
  /** Строка УПД с заданными полями категории; наименование — по номеру, чтобы искать строку. */
  const row = (n: number, over: Partial<Item>): Item => ({
    ...readyData.items[0]!,
    position: n - 1,
    lineNo: n,
    nameRaw: `Материал ${n}`,
    ...over,
  });
  const withCategories = (
    items: Item[],
    /** `'absent'` — в ответе нет самого поля (старый сервер). */
    categorization: Categorization | null | 'absent' = doc('done'),
  ): Entry =>
    entry({
      data: {
        ...readyData,
        items,
        ...(categorization === 'absent' ? {} : { categorization }),
      },
    });
  const cellOf = (name: string) => within(screen.getByText(name).closest('tr')!);
  const headers = () => screen.queryAllByRole('columnheader').map((th) => th.textContent);

  it('у старого документа столбца нет: categorization null и поля нет вовсе', () => {
    const classified = row(1, {
      categoryStatus: 'classified',
      category: ref('izolyatsiya', 'ИЗОЛЯЦИЯ'),
    });
    for (const old of [
      withCategories([classified], null),
      withCategories([classified], 'absent'),
    ]) {
      renderBody({ entries: [old] });
      expect(headers()).not.toContain('Категория');
      expect(screen.queryByText('ИЗОЛЯЦИЯ')).toBeNull();
      cleanup();
    }
    // Без полей категории вообще (старый сервер при выкатке по частям) — то же самое.
    renderBody();
    expect(headers()).not.toContain('Категория');
  });

  it('у документа с автокатегоризацией столбец есть — последним', () => {
    renderBody({
      entries: [withCategories([row(1, { categoryStatus: 'pending' })], doc('pending'))],
    });
    const cols = headers().filter(Boolean);
    expect(cols[cols.length - 1]).toBe('Категория');
  });

  it('уверенно: «КАТЕГОРИЯ / ПОДКАТЕГОРИЯ», без метки', () => {
    renderBody({
      entries: [
        withCategories([
          row(1, {
            categoryStatus: 'classified',
            category: ref('elektro', 'ЭЛЕКТРОМАТЕРИАЛЫ'),
            subcategory: ref('kabel', 'КАБЕЛЬ, ПРОВОД'),
            subcategorySkipped: null,
          }),
        ]),
      ],
    });
    expect(cellOf('Материал 1').getByText('ЭЛЕКТРОМАТЕРИАЛЫ / КАБЕЛЬ, ПРОВОД')).toBeTruthy();
    expect(screen.queryByText('низкая уверенность')).toBeNull();
    expect(screen.queryByText(/подкатегория: не определена/)).toBeNull();
  });

  it('у категории нет подкатегорий — только категория, без пояснения', () => {
    renderBody({
      entries: [
        withCategories([
          row(1, {
            categoryStatus: 'classified',
            category: ref('krepezh', 'КРЕПЁЖ'),
            subcategory: null,
            subcategorySkipped: 'no_subcategories',
          }),
        ]),
      ],
    });
    expect(cellOf('Материал 1').getByText('КРЕПЁЖ')).toBeTruthy();
    expect(screen.queryByText(/подкатегория: не определена/)).toBeNull();
  });

  it('подкатегория не найдена — категория и приглушённая строка «подкатегория: не определена»', () => {
    renderBody({
      entries: [
        withCategories([
          row(1, {
            categoryStatus: 'classified',
            category: ref('izolyatsiya', 'ИЗОЛЯЦИЯ, УТЕПЛИТЕЛИ, ОГНЕБИОЗАЩИТА'),
            subcategory: null,
            subcategorySkipped: null,
          }),
        ]),
      ],
    });
    const cell = cellOf('Материал 1');
    expect(cell.getByText('ИЗОЛЯЦИЯ, УТЕПЛИТЕЛИ, ОГНЕБИОЗАЩИТА')).toBeTruthy();
    expect(cell.getByText('подкатегория: не определена')).toBeTruthy();
  });

  it('низкая уверенность: жёлтая метка, в подсказке вероятности категории и подкатегории', async () => {
    renderBody({
      entries: [
        withCategories([
          row(1, {
            categoryStatus: 'low_confidence',
            categoryReason: 'below_threshold',
            category: ref('santehnika', 'САНТЕХНИКА', 0.42),
            subcategory: ref('truby', 'ТРУБЫ', 0.55),
            subcategorySkipped: null,
          }),
        ]),
      ],
    });
    const cell = cellOf('Материал 1');
    expect(cell.getByText('САНТЕХНИКА / ТРУБЫ')).toBeTruthy();
    const tag = cell.getByText('низкая уверенность');
    expect(tag.closest('.ant-tag')?.className).toContain('ant-tag-gold');

    fireEvent.mouseEnter(tag);
    expect(await screen.findByText('Категория: 42 %')).toBeTruthy();
    expect(screen.getByText('Подкатегория: 55 %')).toBeTruthy();
    expect(screen.queryByText(/склонялась/)).toBeNull();
  });

  it('none_preferred: в подсказке «модель склонялась к „нет подходящего“»; нет вероятности — так и сказано', async () => {
    renderBody({
      entries: [
        withCategories([
          row(1, {
            categoryStatus: 'low_confidence',
            categoryReason: 'none_preferred',
            category: ref('santehnika', 'САНТЕХНИКА', null),
            subcategory: null,
            subcategorySkipped: 'no_subcategories',
          }),
        ]),
      ],
    });
    fireEvent.mouseEnter(screen.getByText('низкая уверенность'));
    expect(await screen.findByText('модель склонялась к «нет подходящего»')).toBeTruthy();
    expect(screen.getByText('Категория: вероятность не получена')).toBeTruthy();
    expect(screen.queryByText(/^Подкатегория:/)).toBeNull();
  });

  it('остальные состояния: не определена, определяется…, не получены, услуга', () => {
    renderBody({
      entries: [
        withCategories(
          [
            row(1, { categoryStatus: 'unclassified', categoryReason: 'none' }),
            row(2, { categoryStatus: 'pending' }),
            row(3, { categoryStatus: 'failed', categoryReason: 'call_failed' }),
            row(4, { categoryStatus: 'service', categoryReason: 'service' }),
          ],
          doc('pending'),
        ),
      ],
    });
    expect(cellOf('Материал 1').getByText('не определена')).toBeTruthy();
    expect(cellOf('Материал 2').getByText('определяется…')).toBeTruthy();
    expect(cellOf('Материал 3').getByText('не получены')).toBeTruthy();
    expect(cellOf('Материал 4').getByText('— услуга, без категории')).toBeTruthy();
  });

  it('строка без результата: пока документ в работе — «определяется…», у закрытого (done, skipped) — «не определялась»', () => {
    const lines = [row(1, { categoryStatus: 'pending' })];
    for (const [state, text] of [
      ['pending', 'определяется…'],
      ['done', 'не определялась'],
      ['skipped', 'не определялась'],
    ] as const) {
      renderBody({ entries: [withCategories(lines, doc(state))] });
      expect(cellOf('Материал 1').getByText(text)).toBeTruthy();
      // противоположной надписи нет: закрытый документ не обещает результат, которого не будет
      expect(
        screen.queryByText(text === 'определяется…' ? 'не определялась' : 'определяется…'),
      ).toBeNull();
      cleanup();
    }
  });

  it('то же в мобильной карточке', () => {
    viewport.breakpoint = 'mobile';
    renderBody({ entries: [withCategories([row(1, { categoryStatus: 'pending' })], doc('done'))] });
    expect(screen.getByText('не определялась')).toBeTruthy();
    expect(screen.queryByText('определяется…')).toBeNull();
  });

  it('not_categorized при непустой categorization по контракту не бывает — ячейка пустая, без падения', () => {
    renderBody({
      entries: [withCategories([row(1, { categoryStatus: 'not_categorized' })])],
    });
    expect(headers()).toContain('Категория');
    const cells = screen.getByText('Материал 1').closest('tr')!.querySelectorAll('td');
    expect(cells[cells.length - 1]!.textContent).toBe('');
  });

  it('мобильная карточка показывает категорию; у старого документа — нет', () => {
    viewport.breakpoint = 'mobile';
    renderBody({
      entries: [
        withCategories([
          row(1, {
            categoryStatus: 'classified',
            category: ref('elektro', 'ЭЛЕКТРОМАТЕРИАЛЫ'),
            subcategory: ref('kabel', 'КАБЕЛЬ, ПРОВОД'),
            subcategorySkipped: null,
          }),
          row(2, { categoryStatus: 'service', categoryReason: 'service' }),
        ]),
      ],
    });
    expect(screen.getByText('ЭЛЕКТРОМАТЕРИАЛЫ / КАБЕЛЬ, ПРОВОД')).toBeTruthy();
    expect(screen.getByText('— услуга, без категории')).toBeTruthy();
    expect(screen.queryByRole('columnheader')).toBeNull();
    cleanup();

    renderBody({
      entries: [
        withCategories(
          [row(1, { categoryStatus: 'classified', category: ref('elektro', 'ЭЛЕКТРОМАТЕРИАЛЫ') })],
          null,
        ),
      ],
    });
    expect(screen.getByText('Материал 1')).toBeTruthy();
    expect(screen.queryByText('ЭЛЕКТРОМАТЕРИАЛЫ')).toBeNull();
  });

  it('УПД без блока бумажного документа: столбец тот же', () => {
    const only = withCategories([
      row(1, {
        categoryStatus: 'classified',
        category: ref('krepezh', 'КРЕПЁЖ'),
        subcategorySkipped: 'no_subcategories',
      }),
    ]);
    render(
      wrap(
        <DeliveryEdoOnlyBlocks
          deliveryId="d1"
          entries={[{ ...only, match: { ...match, sectionDocumentId: null } }]}
          photos={[]}
          onOpenXml={vi.fn()}
        />,
      ),
    );
    expect(headers()).toContain('Категория');
    expect(screen.getByText('КРЕПЁЖ')).toBeTruthy();
  });
});

describe('«Повторить» категоризацию', () => {
  const failedEntry = (over: Partial<Entry> = {}): Entry =>
    entry({
      data: {
        ...readyData,
        items: readyData.items.map((item) => ({
          ...item,
          categoryStatus: 'failed' as const,
          categoryReason: 'call_failed',
          category: null,
          subcategory: null,
          subcategorySkipped: null,
        })),
        categorization: {
          state: 'failed',
          finishedAt: '2026-12-09T10:00:00Z',
          directoryVersion: null,
        },
      },
      ...over,
    });
  const retryButton = () => screen.queryByRole('button', { name: 'Повторить' });
  const retryUrl = '/deliveries/d1/edo-matches/m-41296/categorization/retry';

  it('admin и failed: кнопка одна на блок; клик — POST по привязке и перечитывание строк', async () => {
    authState.role = 'admin';
    apiPost.mockResolvedValue({ categorization: { state: 'pending' } });
    const failed = failedEntry();
    renderBody({ entries: [failed] });

    // у двух строк — «не получены», а кнопка одна
    expect(screen.getAllByText('не получены')).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: 'Повторить' })).toHaveLength(1);

    fireEvent.click(retryButton()!);
    await waitFor(() => expect(failed.refetch).toHaveBeenCalledTimes(1));
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(apiPost.mock.calls[0]![0]).toBe(retryUrl);
  });

  it.each(['manager', 'monitor', 'inspector_kpp', 'observer', null])(
    '%s: кнопки нет, хотя категории не получены',
    (role) => {
      authState.role = role;
      renderBody({ entries: [failedEntry()] });
      expect(screen.getAllByText('не получены')).toHaveLength(2);
      expect(retryButton()).toBeNull();
    },
  );

  it.each(['done', 'pending', 'skipped'] as const)('admin, но документ %s: кнопки нет', (state) => {
    authState.role = 'admin';
    const entryData = failedEntry().data!;
    renderBody({
      entries: [
        entry({
          data: {
            ...entryData,
            categorization: { state, finishedAt: null, directoryVersion: null },
          },
        }),
      ],
    });
    expect(retryButton()).toBeNull();
  });

  it('admin, у документа нет categorization: кнопки нет', () => {
    authState.role = 'admin';
    renderBody();
    expect(retryButton()).toBeNull();
  });

  it('кнопка занята, пока строки не перечитаны: второе нажатие до обновления не уходит на сервер', async () => {
    authState.role = 'admin';
    apiPost.mockResolvedValue({ categorization: { state: 'pending' } });
    let finishRefetch: () => void = () => undefined;
    const refetch = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishRefetch = resolve;
        }),
    );
    renderBody({ entries: [failedEntry({ refetch })] });
    // У занятой кнопки antd меняет доступное имя («loading Повторить») — ищем по тексту.
    const button = () => screen.getByText('Повторить').closest('button')!;
    const isLoading = () => button().classList.contains('ant-btn-loading');
    expect(isLoading()).toBe(false);

    fireEvent.click(retryButton()!);
    await waitFor(() => expect(refetch).toHaveBeenCalledTimes(1));
    // Ответ повтора пришёл, а строки ещё «не получены»: кнопка остаётся занятой.
    expect(isLoading()).toBe(true);
    fireEvent.click(button());
    expect(apiPost).toHaveBeenCalledTimes(1);

    await act(async () => finishRefetch());
    await waitFor(() => expect(isLoading()).toBe(false));
  });

  it('409 с сообщением сервера — показываем его, строки перечитываются, кнопка остаётся', async () => {
    authState.role = 'admin';
    apiPost.mockRejectedValue(
      new ApiError(
        409,
        'categorization_not_failed',
        'Повторить можно только после сбоя определения категорий',
      ),
    );
    const failed = failedEntry();
    renderBody({ entries: [failed] });
    fireEvent.click(retryButton()!);
    expect(
      await screen.findByText('Повторить можно только после сбоя определения категорий'),
    ).toBeTruthy();
    // Состояние документа уже другое — показать актуальное.
    expect(failed.refetch).toHaveBeenCalledTimes(1);
    expect(retryButton()).toBeTruthy();
  });

  it('409 без сообщения («Conflict» от api.ts) — своё объяснение', async () => {
    authState.role = 'admin';
    apiPost.mockRejectedValue(new ApiError(409, 'conflict', 'Conflict'));
    renderBody({ entries: [failedEntry()] });
    fireEvent.click(retryButton()!);
    expect(await screen.findByText('Повтор уже запущен или не нужен')).toBeTruthy();
    expect(screen.queryByText('Conflict')).toBeNull();
  });

  it('404 в реальной форме тела (`{ error: "not_found" }`, «HTTP 404») — «Привязка УПД не найдена»', async () => {
    authState.role = 'admin';
    apiPost.mockRejectedValue(new ApiError(404, 'not_found', 'HTTP 404'));
    const failed = failedEntry();
    renderBody({ entries: [failed] });
    fireEvent.click(retryButton()!);
    expect(await screen.findByText('Привязка УПД не найдена — обновите карточку')).toBeTruthy();
    expect(screen.queryByText('HTTP 404')).toBeNull();
    expect(failed.refetch).not.toHaveBeenCalled();
  });

  it('сеть и 5xx — общий текст без «HTTP 500»; строки не перечитываются', async () => {
    authState.role = 'admin';
    apiPost.mockRejectedValueOnce(new ApiError(500, 'http_error', 'HTTP 500'));
    const failed = failedEntry();
    renderBody({ entries: [failed] });
    fireEvent.click(retryButton()!);
    expect(await screen.findByText('Не удалось повторить — попробуйте ещё раз')).toBeTruthy();
    expect(screen.queryByText('HTTP 500')).toBeNull();

    apiPost.mockRejectedValueOnce(new Error('network'));
    fireEvent.click(retryButton()!);
    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('Не удалось повторить — попробуйте ещё раз')).toBeTruthy();
    expect(failed.refetch).not.toHaveBeenCalled();
  });

  it('категории не получены, но файл УПД не прочитан: «Повторить» одна и перечитывает файл, а не категории', () => {
    authState.role = 'admin';
    const failed = failedEntry({
      data: {
        ...failedData('storage_failed'),
        categorization: {
          state: 'failed',
          finishedAt: '2026-12-09T10:00:00Z',
          directoryVersion: null,
        },
      },
    });
    renderBody({ entries: [failed] });
    expect(screen.getByText('Строки УПД не загрузились')).toBeTruthy();
    expect(screen.queryByText('Категории строк не получены')).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Повторить' })).toHaveLength(1);

    fireEvent.click(retryButton()!);
    expect(failed.refetch).toHaveBeenCalledTimes(1);
    expect(apiPost).not.toHaveBeenCalled();
  });
});

describe('ширина таблицы со столбцом «Категория»', () => {
  const tableStyle = () =>
    document.querySelector<HTMLTableElement>('.ant-table-content table, .ant-table table')?.style;

  it('со столбцом — минимальная ширина и прокрутка вбок, чтобы наименование не сжималось', () => {
    renderBody({
      entries: [
        entry({
          data: {
            ...readyData,
            categorization: { state: 'done', finishedAt: null, directoryVersion: null },
            items: readyData.items.map((item) => ({
              ...item,
              categoryStatus: 'unclassified' as const,
            })),
          },
        }),
      ],
    });
    expect(screen.getAllByText('Категория').length).toBeGreaterThan(0);
    expect(tableStyle()?.width).toBe('1210px');
  });

  it('без столбца таблица как раньше — без своей ширины', () => {
    renderBody();
    expect(tableStyle()?.width).toBeFalsy();
  });
});
