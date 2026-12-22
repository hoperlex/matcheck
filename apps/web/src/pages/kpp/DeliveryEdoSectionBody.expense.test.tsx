// @vitest-environment jsdom
/**
 * Вид строк УПД из ЭДО в карточке приёмки: «доп. услуга: <вид>», правка диспетчера, «Тип УПД ▾».
 *
 * Обещания: метка «доп. услуга: …» стоит вместо «услуга/работа» по ПрТовРаб (прежняя метка — только
 * там, где сервер вида не прислал); у метки подсказка об источнике и «В 1С пока уходит обычной
 * строкой УПД»; меню — только у тех, кто ставит ② (роль из allow-list маршрута и review), и только
 * у разобранной УПД с версией документа; выбор уходит в PUT с `documentVersion`, после записи
 * перечитываются строки, состояние ②, сверка и «Факт по всем»; 409 `document_changed` — строки
 * перечитаны и человек предупреждён; итог блока — документ как был, ниже разбивка по строкам;
 * заголовок — тип УПД.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { message } from 'antd';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { ComponentProps } from 'react';
import type { LineExpense } from '@matcheck/contracts';
import { formatDateTimeRu } from '../../shared/utils/formatRu';

const apiPut = vi.hoisted(() => vi.fn());
const authState = vi.hoisted(() => ({ role: 'manager' as string | null }));

vi.mock('../../services/api', () => ({
  api: { put: apiPut, post: vi.fn() },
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

vi.mock('../../shared/hooks/useBreakpoint', () => ({ useBreakpoint: () => 'desktop' }));

const { DeliveryEdoOnlyBlocks, DeliveryEdoSectionBody } = await import('./DeliveryEdoSectionBody');
const { ExpenseDocumentMenu } = await import('./ExpenseControls');
const { ApiError } = await import('../../services/api');
const { usePermissionsStore } = await import('../../stores/permissions');
const { defaultPermissions } = await import('../../shared/utils/permissions');

type Entry = ComponentProps<typeof DeliveryEdoSectionBody>['entries'][number];
type Data = NonNullable<Entry['data']>;
type Item = Data['items'][number];

const MATCH: Entry['match'] = {
  id: 'm-41296',
  documentId: 'reg-41296',
  source: 'export',
  docNumber: '41296',
  docDate: '2026-10-23',
  supplierName: 'ООО «Фаворит-Электро»',
  supplierInn: '7701677700',
  totalSum: '14180.40',
  linkedAt: '2026-10-26T10:00:00Z',
  sectionDocumentId: null,
  alsoIn: [],
  alsoInCount: 0,
  operator: 'sbis',
};

const MARK_AT = '2026-12-21T12:00:00.000Z';

const expense = (key: string, over: Partial<LineExpense> = {}): LineExpense => ({
  key,
  auto: null,
  mark: null,
  effective: null,
  ...over,
});

const line = (
  position: number,
  name: string,
  sumExVat: number | null,
  over: Partial<Item> = {},
): Item => ({
  position,
  lineNo: position + 1,
  nameRaw: name,
  qty: 1,
  unit: 'шт',
  unitCode: null,
  price: sumExVat,
  sumExVat,
  vatRate: 22,
  vatSum: null,
  sum: null,
  itemKind: 1,
  productCode: null,
  expense: expense(`p${position}`),
  ...over,
});

/** Материал и доставка (по признаку XML) — приёмка 22778 в миниатюре. */
const delivery = (): Item =>
  line(1, 'Доставка автобетоносмесителем', 5827.73, {
    itemKind: 3,
    expense: expense('p1', {
      auto: { kind: 'delivery', source: 'xml' },
      effective: { kind: 'delivery', source: 'xml' },
    }),
  });

const baseData = (over: Partial<Data> = {}): Data => ({
  matchId: MATCH.id,
  source: 'export',
  label: { operator: 'sbis', docNumber: '41296', docDate: '2026-10-23', correctionNumber: null },
  state: 'ready',
  totals: { totalSum: 14180.4, totalExVat: 11623.28, vatSum: 2557.12 },
  reasons: [],
  items: [line(0, 'Бирка кабельная «У-136» белая', 5795.55), delivery()],
  documentVersion: 'sha-1',
  composition: 'mixed',
  marksVersion: 'mv-1',
  ...over,
});

const entry = (data: Data | null = baseData(), over: Partial<Entry> = {}): Entry => ({
  match: MATCH,
  status: data ? 'done' : 'loading',
  data,
  refetch: vi.fn(),
  ...over,
});

let client: QueryClient;
let invalidate: MockInstance<QueryClient['invalidateQueries']>;

function wrap(node: JSX.Element) {
  return <QueryClientProvider client={client}>{node}</QueryClientProvider>;
}

function renderBody(entries: Entry[] = [entry()]) {
  return render(
    wrap(
      <DeliveryEdoSectionBody
        deliveryId="d1"
        entries={entries}
        factTable={<div>таблица факта</div>}
        factRows={[]}
        factCaption="Факт приёмки"
        factOpen={false}
        onFactOpenChange={vi.fn()}
        photos={[]}
        onOpenXml={vi.fn()}
      />,
    ),
  );
}

function renderOnly(entries: Entry[] = [entry()]) {
  return render(
    wrap(
      <DeliveryEdoOnlyBlocks deliveryId="d1" entries={entries} photos={[]} onOpenXml={vi.fn()} />,
    ),
  );
}

/** Деньги — с неразрывными пробелами: сравниваем по обычным. */
const plain = (text: string | null) => (text ?? '').replace(/[\u00a0\u202f]/g, ' ');

/** Выбрать пункт открытого меню (закрытые меню остаются в DOM скрытыми — берём последнее). */
async function pick(text: string) {
  await waitFor(() =>
    expect(screen.getAllByRole('menuitem', { hidden: true }).length).toBeGreaterThan(0),
  );
  const nodes = screen.getAllByText(text);
  fireEvent.click(nodes[nodes.length - 1]!);
}

const invalidatedKeys = () =>
  invalidate.mock.calls.map((call) => JSON.stringify((call[0] as { queryKey: unknown }).queryKey));

beforeEach(() => {
  apiPut.mockReset();
  apiPut.mockResolvedValue({});
  authState.role = 'manager';
  usePermissionsStore.getState().clear();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  invalidate = vi.spyOn(client, 'invalidateQueries');
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('метка вида строки', () => {
  it('«доп. услуга: <вид>» вместо «услуга» по ПрТовРаб; у материала метки нет', () => {
    renderBody();
    expect(screen.getByText('доп. услуга: доставка')).toBeTruthy();
    expect(screen.queryByText('услуга')).toBeNull();
    // Материал — без метки; у права на правку — только маленькая «▾».
    const material = screen.getByText('Бирка кабельная «У-136» белая').closest('tr')!;
    expect(material.textContent).not.toContain('доп. услуга');
  });

  it('сервер вида не прислал (старый) — прежняя метка по ПрТовРаб и ни одного меню', () => {
    const old = baseData({
      items: [line(0, 'Доставка', 100, { itemKind: 3, expense: undefined })],
      documentVersion: undefined,
      composition: undefined,
      marksVersion: undefined,
    });
    renderBody([entry(old)]);
    expect(screen.getByText('услуга')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Вид строки' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Тип УПД/ })).toBeNull();
  });

  it('вид не «доп. услуга» (ПрТовРаб 5 «иное»): прежняя метка остаётся', () => {
    renderBody([entry(baseData({ items: [line(0, 'Что-то', 100, { itemKind: 5 })] }))]);
    expect(screen.getByText('иное')).toBeTruthy();
  });

  it('подсказка: «авто: по признаку XML» и «В 1С пока уходит обычной строкой УПД»', async () => {
    renderBody();
    fireEvent.mouseOver(screen.getByText('доп. услуга: доставка'));
    expect(await screen.findByText('авто: по признаку XML')).toBeTruthy();
    expect(screen.getByText('В 1С пока уходит обычной строкой УПД')).toBeTruthy();
  });

  it('подсказка: «авто: по названию» — вид по началу названия', async () => {
    const rule = line(0, 'Погрузка поддонов', 300, {
      expense: expense('p0', {
        auto: { kind: 'loading', source: 'rule' },
        effective: { kind: 'loading', source: 'rule' },
      }),
    });
    renderBody([entry(baseData({ items: [rule] }))]);
    fireEvent.mouseOver(screen.getByText('доп. услуга: погрузка / разгрузка'));
    expect(await screen.findByText('авто: по названию')).toBeTruthy();
  });

  it('подсказка: «вручную: <кто>, <когда>»', async () => {
    const manual = line(0, 'Резка листа', 300, {
      expense: expense('p0', {
        mark: { mark: 'processing', by: 'Иванов И.И.', at: MARK_AT },
        effective: { kind: 'processing', source: 'manual' },
      }),
    });
    renderBody([entry(baseData({ items: [manual] }))]);
    fireEvent.mouseOver(screen.getByText('доп. услуга: резка и обработка'));
    expect(
      await screen.findByText(`вручную: Иванов И.И., ${formatDateTimeRu(MARK_AT)}`),
    ).toBeTruthy();
  });

  it('правка «Это материал» поверх услуги по XML: метка «материал» и автоматический вид в подсказке', async () => {
    const back = line(0, 'Доставка (вернули в материал)', 300, {
      itemKind: 3,
      expense: expense('p0', {
        auto: { kind: 'delivery', source: 'xml' },
        mark: { mark: 'material', by: 'Петров П.П.', at: MARK_AT },
        effective: null,
      }),
    });
    renderBody([entry(baseData({ items: [back] }))]);
    // Метки «услуга» по ПрТовРаб нет: она спорила бы с правкой.
    expect(screen.queryByText('услуга')).toBeNull();
    fireEvent.mouseOver(screen.getByText('материал'));
    expect(
      await screen.findByText(`вручную: Петров П.П., ${formatDateTimeRu(MARK_AT)} — это материал`),
    ).toBeTruthy();
    expect(screen.getByText('Автоматически: доп. услуга: доставка')).toBeTruthy();
  });
});

describe('правка строки', () => {
  it('меню у метки: вид → PUT строки с documentVersion, потом перечитываются все, кто её показывает', async () => {
    renderBody();
    fireEvent.click(screen.getByText('доп. услуга: доставка'));
    await pick('Погрузка / разгрузка');
    await waitFor(() =>
      expect(apiPut).toHaveBeenCalledWith('/deliveries/d1/edo-matches/m-41296/items/p1/expense', {
        documentVersion: 'sha-1',
        mark: 'loading',
      }),
    );
    await waitFor(() => expect(invalidatedKeys().length).toBeGreaterThanOrEqual(4));
    const keys = invalidatedKeys();
    // строки этой привязки, состояние ②, сверка блока, «Факт по всем»; строки других приёмок не сбрасываются
    expect(keys).toContain(JSON.stringify(['delivery-edo-items', 'd1', 'm-41296']));
    expect(keys).toContain(JSON.stringify(['deliveries', 'd1', 'dispatcher']));
    expect(keys).toContain(JSON.stringify(['delivery-reconciliation-sources', 'd1']));
    expect(keys).toContain(JSON.stringify(['delivery-edo-matches', 'd1', 'shared']));
    expect(keys).not.toContain(JSON.stringify(['delivery-edo-items']));
  });

  it('«Это материал» и «Как определено автоматически» шлют mark: material и mark: null', async () => {
    const marked = line(0, 'Резка листа', 300, {
      expense: expense('p0', {
        auto: { kind: 'processing', source: 'rule' },
        mark: { mark: 'delivery', by: null, at: MARK_AT },
        effective: { kind: 'delivery', source: 'manual' },
      }),
    });
    renderBody([entry(baseData({ items: [marked] }))]);
    fireEvent.click(screen.getByText('доп. услуга: доставка'));
    await pick('Это материал');
    await waitFor(() =>
      expect(apiPut).toHaveBeenLastCalledWith(
        '/deliveries/d1/edo-matches/m-41296/items/p0/expense',
        { documentVersion: 'sha-1', mark: 'material' },
      ),
    );
    await waitFor(() => expect(screen.getByText('доп. услуга: доставка')).toBeTruthy());
    fireEvent.click(screen.getByText('доп. услуга: доставка'));
    await pick('Как определено автоматически');
    await waitFor(() =>
      expect(apiPut).toHaveBeenLastCalledWith(
        '/deliveries/d1/edo-matches/m-41296/items/p0/expense',
        { documentVersion: 'sha-1', mark: null },
      ),
    );
  });

  it('у материала — маленькая «▾»: выбор вида делает его доп. услугой', async () => {
    renderBody();
    // Материал (p0) и доставка (p1): «▾» только у материала, у доставки меню — сама метка.
    const arrows = screen.getAllByRole('button', { name: 'Вид строки' });
    expect(arrows.some((el) => el.tagName === 'BUTTON')).toBe(true);
    fireEvent.click(arrows.find((el) => el.tagName === 'BUTTON')!);
    await pick('Покраска');
    await waitFor(() =>
      expect(apiPut).toHaveBeenCalledWith('/deliveries/d1/edo-matches/m-41296/items/p0/expense', {
        documentVersion: 'sha-1',
        mark: 'painting',
      }),
    );
  });

  it('409 document_changed: строки перечитаны, диспетчер предупреждён, ② и сверка не трогаются', async () => {
    const warn = vi.spyOn(message, 'warning').mockImplementation(() => ({}) as never);
    apiPut.mockRejectedValue(
      new ApiError(409, 'document_changed', 'УПД изменилась — обновите карточку'),
    );
    renderBody();
    fireEvent.click(screen.getByText('доп. услуга: доставка'));
    await pick('Прочая услуга');
    await waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
    expect(String(warn.mock.calls[0]![0])).toContain('УПД изменилась');
    const keys = invalidatedKeys();
    expect(keys).toContain(JSON.stringify(['delivery-edo-items', 'd1', 'm-41296']));
    expect(keys).not.toContain(JSON.stringify(['delivery-reconciliation-sources', 'd1']));
  });

  it('другой отказ (403) — текст ошибки сервера, строки не перечитываются', async () => {
    const error = vi.spyOn(message, 'error').mockImplementation(() => ({}) as never);
    apiPut.mockRejectedValue(new ApiError(403, 'permission_denied', 'Нет права'));
    renderBody();
    fireEvent.click(screen.getByText('доп. услуга: доставка'));
    await pick('Покраска');
    await waitFor(() => expect(error).toHaveBeenCalledWith('Нет права'));
    expect(invalidatedKeys()).toEqual([]);
  });
});

describe('кто видит меню', () => {
  const noMenus = () => {
    expect(screen.queryByRole('button', { name: 'Вид строки' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Тип УПД/ })).toBeNull();
  };

  it('менеджер, монитор и admin с review — меню есть', () => {
    for (const role of ['manager', 'monitor', 'admin']) {
      authState.role = role;
      renderOnly();
      expect(screen.getAllByRole('button', { name: 'Вид строки' }).length).toBeGreaterThan(0);
      expect(screen.getByRole('button', { name: /^Тип УПД/ })).toBeTruthy();
      cleanup();
    }
  });

  it('роль без review (инспектор КПП): метка и подсказка есть, меню нет', () => {
    authState.role = 'inspector_kpp';
    renderOnly();
    expect(screen.getByText('доп. услуга: доставка')).toBeTruthy();
    noMenus();
  });

  it('менеджер, у которого ячейку «Проверка» сняли, меню не видит', () => {
    const perms = defaultPermissions('manager');
    perms.pages['operations.deliveries'].review = false;
    usePermissionsStore.getState().set('u1', perms);
    renderOnly();
    expect(screen.getByText('доп. услуга: доставка')).toBeTruthy();
    noMenus();
  });

  it('строки не разобраны или нет версии документа — меню нет', () => {
    renderOnly([entry(baseData({ documentVersion: null }))]);
    noMenus();
    cleanup();
    renderOnly([entry(baseData({ state: 'incomplete', reasons: ['нет позиций'], items: [] }))]);
    noMenus();
  });
});

describe('«Тип УПД ▾» — вся УПД', () => {
  it('«Вся УПД — доп. услуги»: PUT expense-all, вид «Доставка»', async () => {
    renderOnly();
    fireEvent.click(screen.getByRole('button', { name: /^Тип УПД/ }));
    await pick('Вся УПД — доп. услуги');
    await waitFor(() =>
      expect(apiPut).toHaveBeenCalledWith('/deliveries/d1/edo-matches/m-41296/expense-all', {
        documentVersion: 'sha-1',
        action: 'expenses',
        kind: 'delivery',
      }),
    );
    await waitFor(() =>
      expect(invalidatedKeys()).toContain(JSON.stringify(['deliveries', 'd1', 'dispatcher'])),
    );
  });

  it('«Вся УПД — материалы»: без вида; «Как определено автоматически» — только если есть правки', async () => {
    renderOnly();
    fireEvent.click(screen.getByRole('button', { name: /^Тип УПД/ }));
    await pick('Вся УПД — материалы');
    await waitFor(() =>
      expect(apiPut).toHaveBeenCalledWith('/deliveries/d1/edo-matches/m-41296/expense-all', {
        documentVersion: 'sha-1',
        action: 'materials',
      }),
    );
    // Правок нет — «как автоматически» недоступно.
    fireEvent.click(screen.getByRole('button', { name: /^Тип УПД/ }));
    await waitFor(() =>
      expect(screen.getAllByRole('menuitem', { hidden: true }).length).toBeGreaterThan(0),
    );
    const autos = screen.getAllByText('Как определено автоматически');
    expect(autos[autos.length - 1]!.closest('li')!.className).toContain('disabled');
  });

  it('есть правки — «Как определено автоматически» снимает правки документа', async () => {
    const marked = line(0, 'Резка листа', 300, {
      expense: expense('p0', {
        mark: { mark: 'material', by: null, at: MARK_AT },
        effective: null,
      }),
    });
    renderOnly([entry(baseData({ items: [marked] }))]);
    fireEvent.click(screen.getByRole('button', { name: /^Тип УПД/ }));
    await pick('Как определено автоматически');
    await waitFor(() =>
      expect(apiPut).toHaveBeenCalledWith('/deliveries/d1/edo-matches/m-41296/expense-all', {
        documentVersion: 'sha-1',
        action: 'auto',
      }),
    );
  });

  it('у блока скана с несколькими УПД кнопка называет номер УПД', () => {
    render(wrap(<ExpenseDocumentMenu deliveryId="d1" entry={entry()} withNumber />));
    expect(screen.getByRole('button', { name: /^Тип УПД № 41296/ })).toBeTruthy();
  });
});

describe('итог блока: разбивка по строкам', () => {
  it('итог документа как был, ниже — «По строкам … в т. ч. материалы … · доп. услуги …»', () => {
    renderBody();
    expect(screen.getByText(/^ЭДО: строк 2 · без НДС 11.623,28 ₽ · НДС 2.557,12 ₽$/)).toBeTruthy();
    expect(plain(screen.getByText(/^По строкам:/).textContent)).toBe(
      'По строкам: без НДС 11 623,28 ₽ · в т. ч. материалы 5 795,55 ₽ · доп. услуги 5 827,73 ₽',
    );
    // Строки сходятся с итогом — пометки нет.
    expect(screen.queryByText(/не сходится/)).toBeNull();
  });

  it('неизвестная сумма строки — не ноль: пометка у своей группы', () => {
    const unknown = baseData({
      items: [line(0, 'Бирка', 5795.55), line(1, 'Кабель', null), { ...delivery(), position: 2 }],
      totals: { totalSum: 1, totalExVat: 11623.28, vatSum: 0 },
    });
    renderBody([entry(unknown)]);
    expect(plain(screen.getByText(/^По строкам:/).textContent)).toBe(
      'По строкам: без НДС 11 623,28 ₽ (у 1 строки нет суммы без НДС) · в т. ч. материалы 5 795,55 ₽ (у 1 строки нет суммы без НДС) · доп. услуги 5 827,73 ₽',
    );
    // Сумма строк неполная — расхождением с итогом не объявляем.
    expect(screen.queryByText(/не сходится/)).toBeNull();
  });

  it('сумма строк не сходится с итогом документа — пометка с разницей', () => {
    renderBody([entry(baseData({ totals: { totalSum: 1, totalExVat: 12000, vatSum: 0 } }))]);
    expect(plain(screen.getByText(/не сходится/).textContent)).toBe(
      '⚠ сумма строк не сходится с итогом УПД без НДС: разница 376,72 ₽',
    );
  });

  it('все строки — материалы: доп. услуги 0,00 ₽ (известный ноль, не «—»)', () => {
    renderBody([
      entry(baseData({ items: [line(0, 'Бирка', 11623.28)], composition: 'materials' })),
    ]);
    expect(plain(screen.getByText(/^По строкам:/).textContent)).toBe(
      'По строкам: без НДС 11 623,28 ₽ · в т. ч. материалы 11 623,28 ₽ · доп. услуги 0,00 ₽',
    );
  });

  it('у строк нет сумм без НДС (ручная УПД) — разбивки нет, а не «без НДС — …»', () => {
    renderBody([
      entry(
        baseData({
          items: [line(0, 'Бирка', null), { ...delivery(), sumExVat: null }],
          totals: { totalSum: null, totalExVat: null, vatSum: null },
        }),
      ),
    ]);
    expect(screen.queryByText(/^По строкам:/)).toBeNull();
    cleanup();
    renderOnly([entry(baseData({ items: [line(0, 'Бирка', null)] }))]);
    expect(screen.queryByText(/^По строкам:/)).toBeNull();
  });

  it('старый сервер (нет вида строк): разбивки нет', () => {
    renderBody([entry(baseData({ items: [line(0, 'Бирка', 5795.55, { expense: undefined })] }))]);
    expect(screen.queryByText(/^По строкам:/)).toBeNull();
  });

  it('УПД блока ещё грузится — разбивки нет, как и «ЭДО: …»', () => {
    renderBody([entry(baseData()), entry(null, { match: { ...MATCH, id: 'm-2' } })]);
    expect(screen.getByText('ЭДО: …')).toBeTruthy();
    expect(screen.queryByText(/^По строкам:/)).toBeNull();
  });

  it('блок УПД из ЭДО без блока скана: разбивка под таблицей', () => {
    renderOnly();
    expect(plain(screen.getByText(/^По строкам:/).textContent)).toContain('доп. услуги 5 827,73 ₽');
  });
});

describe('заголовок блока УПД из ЭДО — тип УПД', () => {
  const only = (composition: Data['composition'], items?: Item[]) =>
    entry(baseData({ composition, ...(items ? { items } : {}) }));

  it.each([
    ['materials', 'УПД с материалами · УПД № 41296 из ЭДО · СБИС (2)'],
    ['mixed', 'Материалы + доп. услуги · УПД № 41296 из ЭДО · СБИС (2)'],
    ['expenses_only', 'УПД с доп. услугами · УПД № 41296 из ЭДО · СБИС (2)'],
    ['unknown', 'Материалы · УПД № 41296 из ЭДО · СБИС (2)'],
    ['empty', 'Материалы · УПД № 41296 из ЭДО · СБИС (2)'],
  ] as const)('%s → «%s»', (composition, title) => {
    renderOnly([only(composition)]);
    expect(screen.getByText(title)).toBeTruthy();
  });

  it('сервер состава не прислал — прежний «Материалы»', () => {
    renderOnly([only(undefined)]);
    expect(screen.getByText('Материалы · УПД № 41296 из ЭДО · СБИС (2)')).toBeTruthy();
  });

  it('УПД, загруженная вручную: тип тоже в заголовке', () => {
    const manual = entry(
      baseData({
        composition: 'expenses_only',
        source: 'import',
        label: { operator: 'manual', docNumber: '153', docDate: null, correctionNumber: null },
      }),
      { match: { ...MATCH, operator: 'manual', source: 'import', docNumber: '153' } },
    );
    renderOnly([manual]);
    expect(screen.getByText('УПД с доп. услугами · УПД № 153 · вручную (2)')).toBeTruthy();
  });
});
