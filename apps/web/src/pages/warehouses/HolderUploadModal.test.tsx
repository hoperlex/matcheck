// @vitest-environment jsdom
/**
 * «Загрузить остатки»:
 *   - новая строка — не ошибка: серым «Заполните: …», сохранить нельзя; красным — только неверное;
 *   - сохранение: тело запроса; отказ не теряет строки, повтор идёт с тем же id;
 *   - ошибка файла — на месте подсказки;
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
}));
vi.mock('../../services/api', () => ({
  api: {
    get: async (path: string) => {
      m.gets.push(path);
      if (path.startsWith('/sites')) {
        return { items: [{ id: D56, code: 'Д56', name: 'Дом 56' }, { id: ZIL, code: 'ЗИЛ18', name: 'Зиларт' }], total: 2 };
      }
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
const fill = async (n: number, name: string, qty: string, site = 'Д56 · Дом 56') => {
  const row = document.querySelectorAll<HTMLElement>('.ant-table-tbody tr.ant-table-row')[n]!;
  fireEvent.mouseDown(row.querySelector('.ant-select-selector')!);
  const option = await waitFor(() => {
    const all = [...document.querySelectorAll('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option')];
    const found = all.find((o) => o.textContent === site);
    expect(found).toBeTruthy();
    return found!;
  });
  fireEvent.click(option);
  fireEvent.change(row.querySelector('input[aria-label="Наименование"]')!, { target: { value: name } });
  const q = row.querySelector('input[aria-label="Количество"]')!;
  fireEvent.change(q, { target: { value: qty } });
  fireEvent.blur(q);
};
const check = () => screen.getByText('Проверка:').closest('.ant-space')!.textContent;

beforeEach(() => {
  Object.assign(m, { gets: [], posts: [], uploads: [], sites: [], wait: null, fail: null });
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
