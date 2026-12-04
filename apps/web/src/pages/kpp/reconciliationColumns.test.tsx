// @vitest-environment jsdom
/**
 * Сверка строк УПД в таблице материалов карточки приёмки.
 *
 * Обещания: блок без ЭДО, фото и более полной загрузки — ровно прежний; при
 * ЭДО — колонки «ЭДО» и «Сверка», теги по независимым сравнениям и прямое
 * «факт не менялся после распознавания»; строки, которых нет в распознанном
 * документе, — серые, отдельно и только для чтения; без права ЭДО — ни
 * колонки, ни выводов из ЭДО; выводы идут за текущими значениями формы.
 */
import {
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
import type { TableProps } from 'antd';
import type { ReactNode } from 'react';
import type {
  OperationSourceDocument,
  ReconDocumentSources,
  ReconciliationSources,
} from '@matcheck/contracts';

const get = vi.fn();
vi.mock('../../services/api', () => ({ api: { get } }));

const { OperationItemsSections } = await import('../shared/OperationItemsSections');
const {
  buildReconViews,
  ReconCardLine,
  reconHasDiscrepancy,
  ReconSectionBody,
  reconSectionColumns,
  withReconSummary,
} = await import('./reconciliationColumns');
const { useReconciliationSources } = await import('./useReconciliationSources');

type Row = {
  clientKey: string;
  sourceDocumentId: string | null;
  sourceDocumentItemId: string | null;
  nameRaw: string;
  qtyPlanned: string | null;
  qtyActual: string | null;
  unit: string;
};
type Column = NonNullable<TableProps<Row>['columns']>[number];

const DOC = '00000000-0000-4000-8000-0000000000d1';
const MATCH = '00000000-0000-4000-8000-0000000000e1';

const document_: OperationSourceDocument = {
  id: DOC,
  kind: 'upd',
  status: 'parsed',
  docNumber: '41296',
  docDate: '2026-10-23',
  expectedDate: null,
  totalSum: '1600.00',
  vatSum: '0.00',
  linked: true,
};

// Колонки — как в KppPage: по ключам сверка ставит «ЭДО», «Сверку» и подпись.
const columns: Column[] = [
  { title: 'Название', dataIndex: 'nameRaw', key: 'nameRaw' },
  { title: 'План', key: 'qtyPlanned', width: 110, render: (_: unknown, r: Row) => r.qtyPlanned },
  { title: 'Факт', key: 'qtyActual', width: 130, render: (_: unknown, r: Row) => r.qtyActual },
  { title: 'Ед.', key: 'unit', width: 100, render: (_: unknown, r: Row) => r.unit },
  { title: '', key: 'actions', width: 56, render: () => null },
];

const row = (over: Partial<Row> = {}): Row => ({
  clientKey: 'k1',
  sourceDocumentId: DOC,
  sourceDocumentItemId: 'di-1',
  nameRaw: 'Труба ПНД 32',
  qtyPlanned: '16',
  qtyActual: '16',
  unit: 'м',
  ...over,
});

const docRow = {
  id: 'di-1',
  rowNo: 1,
  nameRaw: 'Труба ПНД 32',
  qty: 16,
  unit: 'м',
  price: 100,
  sum: 1600,
};

type EdoSource = NonNullable<ReconDocumentSources['edo']>;
const edoSource = (rows: EdoSource['rows'], over: Partial<EdoSource> = {}): EdoSource => ({
  matchId: MATCH,
  docNumber: '41296',
  docDate: '2026-10-23',
  identity: 'confirmed',
  identityReasons: [],
  state: 'ready',
  rows,
  shared: null,
  ...over,
});
const edoRow = (over: Partial<EdoSource['rows'][number]> = {}) => ({
  rowNo: 1,
  nameRaw: 'Труба ПНД 32',
  qty: 29,
  unit: 'м',
  price: 100,
  sum: 2900,
  ...over,
});

function sources(
  doc: Partial<ReconDocumentSources> = {},
  top: Partial<ReconciliationSources> = {},
): ReconciliationSources {
  return {
    edoAllowed: true,
    confirmed: false,
    documents: [
      {
        documentId: DOC,
        docNumber: '41296',
        rows: [docRow],
        photos: [],
        photoByNumber: false,
        fuller: null,
        edo: null,
        ...doc,
      },
    ],
    ...top,
  };
}

/** Блоки материалов — так же, как их собирает KppPage. */
function Harness({ src, rows }: { src: ReconciliationSources | null; rows: Row[] }) {
  const views = buildReconViews(src, rows);
  const viewOf = (id: string | undefined) => (id ? views.get(id) : undefined);
  return (
    <OperationItemsSections<Row>
      items={rows}
      documents={[document_]}
      columns={columns}
      cardRender={(r) => (
        <div>
          {r.nameRaw}
          <ReconCardLine view={viewOf(r.sourceDocumentId ?? undefined)} rowKey={r.clientKey} />
        </div>
      )}
      emptyHint="пусто"
      sectionColumns={(section) => reconSectionColumns(columns, viewOf(section.document?.id))}
      sectionLabel={(section, label) => withReconSummary(label, viewOf(section.document?.id))}
      renderSectionBody={(section, table) => {
        const view = viewOf(section.document?.id);
        return view ? <ReconSectionBody view={view} table={table} /> : table;
      }}
    />
  );
}

function renderBlock(src: ReconciliationSources | null, rows: Row[] = [row()]) {
  const utils = render(<Harness src={src} rows={rows} />);
  // Блоки свёрнуты по умолчанию.
  fireEvent.click(screen.getByText(/Материалы · УПД № 41296/));
  return utils;
}

const headers = () => screen.queryAllByRole('columnheader').map((h) => h.textContent ?? '');

function setWidth(px: number) {
  Object.defineProperty(window, 'innerWidth', { value: px, configurable: true, writable: true });
}

beforeEach(() => {
  setWidth(1440);
  get.mockReset();
});
afterEach(cleanup);

describe('блок без ЭДО, фото и более полной загрузки', () => {
  it('таблица прежняя: ни «ЭДО», ни «Сверки», ни сводки', () => {
    renderBlock(sources());
    expect(headers()).toEqual(['Название', 'План', 'Факт', 'Ед.', '']);
    expect(screen.queryByText(/Сверка:/)).toBeNull();
    expect(screen.queryByText('нет в распознанном документе')).toBeNull();
  });

  it('ответа нет (старый сервер, ошибка) — тоже прежняя', () => {
    renderBlock(null);
    expect(headers()).toEqual(['Название', 'План', 'Факт', 'Ед.', '']);
  });

  it('фото есть, но ни одна его строка не сопоставилась — тоже прежняя (24688, УПД 2728)', () => {
    renderBlock(
      sources({
        photos: [[{ rowNo: 1, nameRaw: 'Воздуховод стальной 250х150', qty: 52, unit: 'шт' }]],
      }),
    );
    expect(headers()).toEqual(['Название', 'План', 'Факт', 'Ед.', '']);
    expect(screen.queryByText(/Сверка:/)).toBeNull();
  });
});

describe('ЭДО 29 при распознанных 16 и факте 16', () => {
  it('колонки «ЭДО» за «Фактом» и «Сверка» перед корзиной', () => {
    renderBlock(sources({ edo: edoSource([edoRow()]) }));
    expect(headers()).toEqual(['Название', 'План', 'Факт', 'ЭДО', 'Ед.', 'Сверка', '']);
  });

  it('«Сверка» и корзина закреплены справа: на экране 1366–1440 теги не уезжают за край', () => {
    const view = buildReconViews(sources({ edo: edoSource([edoRow()]) }), [row()]).get(DOC);
    const out = reconSectionColumns(columns, view)!;
    expect(out.columns.filter((c) => c.fixed === 'right').map((c) => c.key)).toEqual([
      'recon-check',
      'actions',
    ]);
    // Корзина не последней — не закрепляем: antd держит закреплённые справа только в хвосте.
    const tail: Column = { title: 'x', key: 'tail', width: 40 };
    const shifted = reconSectionColumns([...columns, tail], view)!;
    expect(shifted.columns.some((c) => c.fixed)).toBe(false);
  });

  it('факт = распознанному: один тег вместо двух, числа не повторяются', () => {
    renderBlock(sources({ edo: edoSource([edoRow()]) }));
    expect(screen.getByText('меньше ЭДО на 13')).toBeTruthy();
    expect(screen.getByText('факт = распознанному')).toBeTruthy();
    // «распознано 16» — то же расхождение, отдельным тегом не дублируется.
    expect(screen.queryByText(/^распознано/)).toBeNull();
    expect(screen.queryByText(/в ЭДО 29/)).toBeNull();
    // Число ЭДО — красным: принято не то, что в юридическом документе.
    const edoCell = screen.getByText('29');
    expect(edoCell.closest('.ant-typography-danger')).not.toBeNull();
  });

  it('числа и пояснение — в подсказке тега', async () => {
    renderBlock(sources({ edo: edoSource([edoRow()]) }));
    fireEvent.mouseEnter(screen.getByText('меньше ЭДО на 13'));
    expect(await screen.findByText('Факт: 16')).toBeTruthy();
    expect(screen.getByText('В ЭДО: 29')).toBeTruthy();
    expect(screen.getByText('Распознано: 16')).toBeTruthy();
    expect(
      screen.getByText('Факт не менялся после распознавания — проверьте, сколько привезли'),
    ).toBeTruthy();
  });

  it('сводка в заголовке: нулевые части не показаны, до МОЛ — «предварительно»', () => {
    renderBlock(sources({ edo: edoSource([edoRow()]) }));
    expect(
      screen.getByText('Сверка: распознано ≠ ЭДО 1 · факт ≠ ЭДО 1 · предварительно'),
    ).toBeTruthy();
  });

  it('факт исправлен в форме — выводы идут за текущим значением', () => {
    const src = sources({ edo: edoSource([edoRow()]) });
    const { rerender } = renderBlock(src);
    rerender(<Harness src={src} rows={[row({ qtyActual: '20' })]} />);
    // Факт правили — расхождения разные, и тегов два.
    expect(screen.getByText('меньше ЭДО на 9')).toBeTruthy();
    expect(screen.getByText('факт изменён в приёмке')).toBeTruthy();
    expect(screen.getByText('распознано 16')).toBeTruthy();

    rerender(<Harness src={src} rows={[row({ qtyActual: '29' })]} />);
    expect(screen.queryByText(/ЭДО на/)).toBeNull();
    // Распознанное по-прежнему расходится с ЭДО — это отдельный вывод.
    expect(screen.getByText('распознано 16')).toBeTruthy();
  });

  it('всё сошлось — «✓», сводка «совпало», после МОЛ без «предварительно»', () => {
    renderBlock(sources({ edo: edoSource([edoRow({ qty: 16, sum: 1600 })]) }, { confirmed: true }));
    expect(screen.getByText('✓')).toBeTruthy();
    expect(screen.getByText('Сверка: совпало 1')).toBeTruthy();
  });

  it('цена не как в ЭДО — отдельный тег', () => {
    renderBlock(sources({ edo: edoSource([edoRow({ qty: 16, price: 110, sum: 1760 })]) }));
    expect(screen.getByText('цена и сумма ≠ ЭДО')).toBeTruthy();
    expect(screen.queryByText(/^распознано/)).toBeNull();
  });
});

describe('строки, которых нет в распознанном документе', () => {
  it('серые, под разделителем, с источником и следом в приёмке', () => {
    const src = sources({
      edo: edoSource([
        edoRow({ qty: 16, sum: 1600 }),
        edoRow({ rowNo: 2, nameRaw: 'Кабель ВВГнг 3х2,5', qty: 100 }),
      ]),
    });
    renderBlock(src, [
      row(),
      // Та же позиция внесена вручную — без происхождения.
      row({
        clientKey: 'k-manual',
        sourceDocumentId: null,
        sourceDocumentItemId: null,
        nameRaw: 'Кабель ВВГнг 3х2,5',
      }),
    ]);
    expect(screen.getByText('нет в распознанном документе')).toBeTruthy();
    const missing = document.querySelector('.recon-missing') as HTMLElement;
    const ghost = within(missing).getByText('Кабель ВВГнг 3х2,5');
    expect(ghost.closest('tr')?.classList.contains('recon-missing-row')).toBe(true);
    expect(ghost.closest('.ant-typography-secondary')).not.toBeNull();
    expect(within(missing).getByText('из ЭДО')).toBeTruthy();
    expect(within(missing).getByText('в приёмке есть (вручную)')).toBeTruthy();
    // Колонки «В приёмке» больше нет — отметка второй строкой в «Откуда».
    expect(within(missing).queryByText('В приёмке')).toBeNull();
    // Строка не в форме: ни поля ввода, ни корзины.
    expect(within(missing).queryByRole('spinbutton')).toBeNull();
    expect(within(missing).queryByRole('button')).toBeNull();
  });

  it('из более полной загрузки — с её подписью; в сводке «нет в документе»', () => {
    renderBlock(
      sources({
        fuller: {
          documentId: '00000000-0000-4000-8000-0000000000f1',
          label: '«УПД 41296.pdf» от 23.10',
          rows: [docRow, { ...docRow, id: 'f-2', rowNo: 2, nameRaw: 'Муфта 32', qty: 4 }],
        },
      }),
    );
    const missing = document.querySelector('.recon-missing') as HTMLElement;
    expect(within(missing).getByText('Муфта 32')).toBeTruthy();
    expect(within(missing).getByText('из загрузки «УПД 41296.pdf» от 23.10')).toBeTruthy();
    expect(screen.getByText('Сверка: нет в документе 1 · предварительно')).toBeTruthy();
  });
});

describe('права и состояние ЭДО', () => {
  it('без права ЭДО — колонки «ЭДО» нет и выводов из ЭДО нет, даже если поле пришло', () => {
    renderBlock(
      sources(
        {
          edo: edoSource([edoRow()]),
          photos: [[{ rowNo: 1, nameRaw: 'Труба ПНД 32', qty: 29, unit: 'м' }]],
        },
        { edoAllowed: false },
      ),
    );
    expect(headers()).not.toContain('ЭДО');
    expect(screen.queryByText(/в ЭДО/)).toBeNull();
    // Фото остаётся: «Сверка» есть, расхождение — подписью под «План».
    expect(headers()).toContain('Сверка');
    expect(screen.getByText('на фото: 29')).toBeTruthy();
  });

  it('пара не подтверждена — предупреждение вместо выводов', () => {
    renderBlock(
      sources({
        edo: edoSource([edoRow()], {
          identity: 'unconfirmed',
          identityReasons: ['ИНН продавца не совпал с поставщиком документа'],
        }),
      }),
    );
    expect(
      screen.getByText(
        'Проверьте привязку УПД из ЭДО: ИНН продавца не совпал с поставщиком документа',
      ),
    ).toBeTruthy();
    expect(headers()).not.toContain('ЭДО');
    expect(screen.queryByText(/^распознано/)).toBeNull();
    expect(screen.queryByText('нет в ЭДО')).toBeNull();
  });

  it('XML не прочитан — «ЭДО недоступно», строки документа не объявлены «нет в ЭДО»', () => {
    renderBlock(sources({ edo: edoSource([], { state: 'unavailable' }) }));
    expect(screen.getByText('ЭДО недоступно — сверка без ЭДО')).toBeTruthy();
    expect(headers()).not.toContain('ЭДО');
    expect(screen.queryByText('нет в ЭДО')).toBeNull();
  });

  it('расхождение — повод раскрыть подблок факта', () => {
    const [withDiff] = buildReconViews(sources({ edo: edoSource([edoRow()]) }), [row()]).values();
    const [clean] = buildReconViews(sources({ edo: edoSource([edoRow({ qty: 16, sum: 1600 })]) }), [
      row(),
    ]).values();
    expect(reconHasDiscrepancy(withDiff)).toBe(true);
    expect(reconHasDiscrepancy(clean)).toBe(false);
  });
});

describe('узкий экран — карточки', () => {
  it('ЭДО и теги строкой под карточкой', () => {
    setWidth(600);
    renderBlock(sources({ edo: edoSource([edoRow()]) }));
    expect(screen.getByText('меньше ЭДО на 13')).toBeTruthy();
    expect(screen.getByText('факт = распознанному')).toBeTruthy();
  });
});

describe('useReconciliationSources', () => {
  function setup(enabled = true) {
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    return renderHook(() => useReconciliationSources('d1', { enabled, revision: 'r1' }), {
      wrapper,
    });
  }

  it('ответ по схеме — источники', async () => {
    get.mockResolvedValue(sources());
    const { result } = setup();
    await waitFor(() => expect(result.current?.documents[0]?.documentId).toBe(DOC));
    expect(get).toHaveBeenCalledWith('/deliveries/d1/reconciliation-sources');
  });

  it('чужой формат — null: карточка остаётся прежней', async () => {
    get.mockResolvedValue({ items: [], total: 0 });
    const { result } = setup();
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(result.current).toBeNull();
  });

  it('выключен — запроса нет', () => {
    const { result } = setup(false);
    expect(get).not.toHaveBeenCalled();
    expect(result.current).toBeNull();
  });
});
