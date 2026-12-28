// @vitest-environment jsdom
/**
 * «Загрузить остатки»:
 *   - новая строка — не ошибка: серым «Заполните: …», сохранить нельзя; красным — только неверное;
 *   - сохранение: тело запроса; отказ не теряет строки, повтор идёт с тем же id;
 *   - ошибка файла — на месте подсказки;
 *   - единица — только из справочника: печатать нельзя, незнакомая из файла не сохраняется;
 *     выбор ставится строкам с тем же написанием и не снимает у них другие ошибки;
 *   - «было» — настоящее, в том числе по объектам, которые загрузка обнулит; пока не пришло — «…».
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WarehouseHolder } from '@matcheck/contracts';

const HOLDER = 'mol:11111111-1111-4111-8111-111111111111';
const D56 = '22222222-2222-4222-8222-222222222222';
const ZIL = '33333333-3333-4333-8333-333333333333';

const m = vi.hoisted(() => ({
  gets: [] as string[],
  posts: [] as { path: string; body: Record<string, unknown> }[],
  uploads: [] as unknown[],
  sites: [] as unknown[],
  wait: null as Promise<void> | null,
  fail: null as string | null,
  parsed: null as unknown,
}));
vi.mock('../../services/api', () => ({
  api: {
    get: async (path: string) => {
      m.gets.push(path);
      if (path.startsWith('/sites')) {
        return { items: [{ id: D56, code: 'Д56', name: 'Дом 56' }, { id: ZIL, code: 'ЗИЛ18', name: 'Зиларт' }], total: 2 };
      }
      if (path.startsWith('/units')) return { items: ['комп', 'м', 'упак', 'шт'].map((code) => ({ id: code, code, name: code })), total: 4 };
      if (path.endsWith('/uploads')) return { items: m.uploads };
      await m.wait;
      return { sites: m.sites };
    },
    post: async (path: string, body: Record<string, unknown>) => {
      m.posts.push({ path, body });
      if (m.fail) throw new Error(m.fail);
      return {};
    },
  },
  apiUploadFile: async () => {
    if (m.parsed) return m.parsed;
    throw new Error('Нет обязательных колонок «Наименование», «Ед.», «Кол-во» — скачайте шаблон');
  },
  apiDownload: async () => ({ blob: new Blob(), filename: '' }),
  saveBlobAsFile: () => undefined,
  ApiError: class extends Error {},
}));

const { HolderUploadModal } = await import('./HolderUploadModal');
const { mskToday } = await import('../../services/warehouses');

const TODAY = mskToday();
const dayBefore = new Date(Date.parse(`${TODAY}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

function open(startDate = '2026-01-01') {
  const onSaved = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <HolderUploadModal
        holder={{ holder: HOLDER, kind: 'mol', id: HOLDER.slice(4), name: 'Тест Отправитель', flag: null } as WarehouseHolder}
        startDate={startDate}
        onClose={() => undefined}
        onSaved={onSaved}
      />
    </QueryClientProvider>,
  );
  return onSaved;
}
const addRow = () => fireEvent.click(screen.getByRole('button', { name: /Строка/ }));
const saveButton = () => screen.getByRole<HTMLButtonElement>('button', { name: /^Сохранить/ });
const tableRow = (n: number) => document.querySelectorAll<HTMLElement>('.ant-table-tbody tr.ant-table-row')[n]!;
const options = () => [
  ...document.querySelectorAll('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option'),
];
const pick = async (select: Element, text: string) => {
  fireEvent.mouseDown(select.querySelector('.ant-select-selector')!);
  const option = await waitFor(() => {
    const found = options().find((o) => o.textContent === text);
    expect(found).toBeTruthy();
    return found!;
  });
  fireEvent.click(option);
};
const unitSelect = (n: number) => tableRow(n).querySelector('input[aria-label="Единица"]')!.closest('.ant-select')!;
const unitShown = (n: number) => unitSelect(n).querySelector('.ant-select-selection-item')?.textContent ?? null;
const fill = async (n: number, name: string, qty: string, site = 'Д56 · Дом 56') => {
  const row = tableRow(n);
  await pick(row.querySelector('.ant-select')!, site);
  fireEvent.change(row.querySelector('input[aria-label="Наименование"]')!, { target: { value: name } });
  const q = row.querySelector('input[aria-label="Количество"]')!;
  fireEvent.change(q, { target: { value: qty } });
  fireEvent.blur(q);
};
const check = () => screen.getByText('Проверка:').closest('.ant-space')!.textContent;

beforeEach(() => {
  Object.assign(m, { gets: [], posts: [], uploads: [], sites: [], wait: null, fail: null, parsed: null });
});
afterEach(cleanup);

describe('«Загрузить остатки»', () => {
  it('новая строка — серая подсказка, а не ошибка; ноль — ошибка; сохранить нельзя в обоих случаях', async () => {
    open();
    addRow();
    expect(screen.getByText('Заполните: объект, наименование, количество').className).toContain('secondary');
    expect(document.querySelector('.matcheck-upload-row-error')).toBeNull();
    expect(screen.getByText('Не заполнено строк: 1')).toBeTruthy();
    expect(saveButton().disabled).toBe(true);

    await fill(0, 'Кабель', '0');
    expect(await screen.findByText('Количество больше нуля')).toBeTruthy();
    expect(screen.getByText('Строк с ошибками: 1')).toBeTruthy();
    expect(document.querySelector('.matcheck-upload-row-error')).toBeTruthy();
    expect(saveButton().disabled).toBe(true);
  });

  it('отказ сервера: строки на месте, ошибка вместо подсказки; повтор — с тем же id и телом', async () => {
    m.fail = 'Нет связи с сервером';
    const onSaved = open();
    addRow();
    await fill(0, ' Кабель ', '100');
    addRow();
    await fill(1, 'Труба', '50');
    await waitFor(() => expect(saveButton().disabled).toBe(false));
    fireEvent.click(saveButton());
    expect(await screen.findByText('Нет связи с сервером')).toBeTruthy();
    expect(screen.queryByText(/Загрузка заменяет все остатки/)).toBeNull();
    expect(document.querySelectorAll('.ant-modal .ant-alert')).toHaveLength(1);
    expect(screen.getAllByLabelText<HTMLInputElement>('Наименование').map((i) => i.value)).toEqual([' Кабель ', 'Труба']);
    expect(onSaved).not.toHaveBeenCalled();

    m.fail = null;
    await waitFor(() => expect(saveButton().className).not.toContain('loading'));
    fireEvent.click(saveButton());
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(m.posts).toHaveLength(2);
    expect(m.posts[1]).toEqual(m.posts[0]);
    const row = { siteId: D56, unit: 'шт', itemKind: 'material', inventoryNumber: null, serialNumber: null, purpose: null };
    expect(m.posts[0]!.body).toMatchObject({
      asOfDate: TODAY,
      fileName: null,
      rows: [
        { ...row, nameRaw: 'Кабель', qty: '100' },
        { ...row, nameRaw: 'Труба', qty: '50' },
      ],
    });
  });

  it('единица — список из справочника, в новой строке сразу «шт»', async () => {
    open();
    addRow();
    await fill(0, 'Кабель', '5');
    expect(unitShown(0)).toBe('шт');
    fireEvent.mouseDown(unitSelect(0).querySelector('.ant-select-selector')!);
    const input = tableRow(0).querySelector<HTMLInputElement>('input[aria-label="Единица"]')!;
    await waitFor(() => expect(options().map((o) => o.textContent)).toEqual(['комп', 'м', 'упак', 'шт']));
    // Напечатанное только ищет в списке: своей единицы из него не получится.
    fireEvent.change(input, { target: { value: 'набор' } });
    await waitFor(() => expect(options()).toHaveLength(0));
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 13 });
    fireEvent.blur(input);
    expect(unitShown(0)).toBe('шт');

    await pick(unitSelect(0), 'м');
    fireEvent.click(saveButton());
    await waitFor(() => expect(m.posts).toHaveLength(1));
    expect(m.posts[0]!.body).toMatchObject({ rows: [{ nameRaw: 'Кабель', unit: 'м', qty: '5' }] });
  });

  it('незнакомая единица файла: сохранить нельзя; выбор — всем таким же строкам, другие ошибки остаются', async () => {
    const unknown = (u: string) => `Единица «${u}» не из справочника — выберите из списка`;
    const line = (rowNo: number, nameRaw: string, unit: string, unitError: string | null, more: string[] = []) => ({
      rowNo,
      siteId: D56,
      siteCode: 'Д56',
      nameRaw,
      unit,
      unitError,
      qty: '2',
      itemKind: 'material',
      inventoryNumber: null,
      serialNumber: null,
      purpose: null,
      errors: [...(unitError ? [unitError] : []), ...more],
    });
    m.parsed = {
      rows: [
        line(2, 'Биты', 'набор', unknown('набор')),
        line(3, 'Труба', 'м', null),
        line(4, 'Свёрла', 'Набор', unknown('Набор'), ['Признак «Свой» не распознан']),
        line(5, 'Краска', 'бочка', unknown('бочка')),
        line(6, 'Ключи', 'набор', unknown('набор')),
      ],
      withErrors: 4,
      sha256: 'a'.repeat(64),
      preview: [],
    };
    open();
    fireEvent.change(document.querySelector('input[type=file]')!, { target: { files: [new File(['x'], 'остатки.xlsx')] } });
    expect(await screen.findByText(`Строка 2: ${unknown('набор')}`)).toBeTruthy();
    expect(screen.getByText('Строк с ошибками: 4')).toBeTruthy();
    // Строки видны раньше, чем кнопка выходит из «загрузки».
    await waitFor(() => expect(saveButton().disabled).toBe(true));
    expect([0, 1, 2, 3, 4].map(unitShown)).toEqual([null, 'м', null, null, null]);

    await pick(unitSelect(0), 'комп');
    await waitFor(() => expect([0, 1, 2, 3, 4].map(unitShown)).toEqual(['комп', 'м', 'комп', null, 'комп']));
    // У «Свёрл» снята только единица: признак из файла человек ещё не исправил.
    expect(tableRow(2).textContent).toContain('Строка 4: Признак «Свой» не распознан');
    expect(tableRow(2).textContent).not.toContain('не из справочника');
    expect(tableRow(4).textContent).toContain('Единица в файле: «набор»');
    expect(screen.getByText('Строк с ошибками: 2')).toBeTruthy();
    expect(saveButton().disabled).toBe(true);

    // Уже выбранные не меняются: «Ключам» — своя единица, «Биты» остаются.
    await pick(unitSelect(4), 'упак');
    await waitFor(() => expect([0, 2, 4].map(unitShown)).toEqual(['комп', 'комп', 'упак']));
    await pick(unitSelect(3), 'шт');
    fireEvent.change(tableRow(2).querySelector('input[aria-label="Наименование"]')!, { target: { value: 'Свёрла' + ' 6 мм' } });
    await waitFor(() => expect(saveButton().disabled).toBe(false));

    m.fail = 'Нет связи с сервером';
    fireEvent.click(saveButton());
    expect(await screen.findByText('Нет связи с сервером')).toBeTruthy();
    m.fail = null;
    await waitFor(() => expect(saveButton().className).not.toContain('loading'));
    fireEvent.click(saveButton());
    await waitFor(() => expect(m.posts).toHaveLength(2));
    expect(m.posts[1]).toEqual(m.posts[0]);
    expect((m.posts[0]!.body.rows as { unit: string }[]).map((r) => r.unit)).toEqual(['комп', 'м', 'комп', 'шт', 'упак']);
  });

  it('файл не разобрался — причина красным на месте подсказки', async () => {
    open();
    const file = new File(['x'], 'остатки.xlsx');
    fireEvent.change(document.querySelector('input[type=file]')!, { target: { files: [file] } });
    const text = await screen.findByText(/Нет обязательных колонок/);
    expect(text.closest('.ant-alert')!.className).toContain('ant-alert-error');
    expect(document.querySelectorAll('.ant-modal .ant-alert')).toHaveLength(1);
  });

  it('«было» — остатки на конец предыдущего дня, в том числе по обнуляемым объектам; пока не пришло — «…»', async () => {
    let done = () => {};
    m.wait = new Promise<void>((r) => (done = r));
    m.sites = [
      { id: D56, code: 'Д56', name: 'Дом 56', positions: 3 },
      { id: ZIL, code: 'ЗИЛ18', name: 'Зиларт', positions: 240 },
    ];
    open();
    addRow();
    await fill(0, 'Кабель', '100');
    await waitFor(() => expect(check()).toBe('Проверка:Д56 — было … → станет 1 поз.'));
    done();
    await waitFor(() => expect(check()).toBe('Проверка:Д56 — было 3 → станет 1 поз.ЗИЛ18 — было 240 → станет 0 поз.'));
    const asked = m.gets.find((g) => g.includes('/warehouses/holders/') && !g.endsWith('/uploads'))!;
    expect(new URLSearchParams(asked.split('?')[1]).get('date')).toBe(dayBefore);
  });

  it('загрузка на ту же дату заменяется — «было» по её строкам; отменённая не в счёт', async () => {
    m.sites = [{ id: ZIL, code: 'ЗИЛ18', name: 'Зиларт', positions: 7 }];
    const upload = (rows: number, cancelledAt: string | null) => ({
      asOfDate: TODAY,
      cancelledAt,
      sites: [{ id: D56, code: 'Д56', name: 'Дом 56', rows }],
    });
    m.uploads = [upload(9, '2026-12-25T10:00:00.000Z'), upload(2, null)];
    open();
    await waitFor(() => expect(check()).toBe('Проверка:Д56 — было 2 → станет 0 поз.'));
  });

  it('в день начала учёта до загрузки ничего не числилось', async () => {
    open(TODAY);
    await waitFor(() => expect(check()).toBe('Проверка:сейчас ничего не числится'));
    expect(m.gets.some((g) => g.includes('/warehouses/holders/') && !g.endsWith('/uploads'))).toBe(false);
  });
});
