// @vitest-environment jsdom
/**
 * Блок «Что изменится» не мерцает (замечание владельца 24.12.2026):
 *   • пока считается новый расчёт, прежний стоит на месте — вместе с «Доступно», подсказкой
 *     под строкой и запретом отправки при нехватке;
 *   • фоновая сверка остатков на вид не влияет; обрыв связи при ней — тоже, отказ сервера
 *     показывается;
 *   • у другого отправителя остаток другой: прежние «Доступно» и подсказка не переносятся.
 * Окно не скачет при выборе полей (замечание владельца 24.12.2026): размер постоянный, галочка
 * «Через Центральный склад» на месте сразу, ошибка отправки — у кнопок.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TransferPreview, TransferPreviewResponse } from '@matcheck/contracts';
import { FX } from './transferCard.fixture';

type Reply = { res: (v: TransferPreviewResponse) => void; rej: (e: unknown) => void; body: TransferPreview };
const server = vi.hoisted(() => ({
  /** Ответить сразу; null — расчёт «висит» до ручного ответа из waiting. */
  auto: null as null | ((body: unknown) => unknown),
  waiting: [] as unknown[],
  sideListFails: false,
  createFails: false,
}));
const waiting = server.waiting as Reply[];

vi.mock('../../services/api', () => {
  class ApiError extends Error {
    constructor(
      public status: number,
      public code: string,
      message: string,
    ) {
      super(message);
    }
  }
  return {
    ApiError,
    api: {
      get: async (path: string) => {
        if (path.startsWith('/warehouses/sites/')) {
          if (server.sideListFails) throw new ApiError(500, 'internal', 'Ошибка сервера');
          const h = (m: { id: string; name: string }) => ({
            holder: `mol:${m.id}`, kind: 'mol', id: m.id, name: m.name, flag: null, positions: 1, assets: 0, stored: 0, siteKind: null,
          });
          return { started: true, startDate: '2026-12-18', date: '2026-12-24', site: FX.siteA, mols: [h(FX.molA), h(FX.molB)], contractors: [], otherMols: [] };
        }
        return { items: path.startsWith('/sites') ? [FX.siteA] : [], total: 0 };
      },
      post: (path: string, body: unknown) => {
        if (server.createFails && path === '/transfers') return Promise.reject(new ApiError(422, 'validation', 'Отказ сервера'));
        if (!path.endsWith('/preview')) return Promise.resolve({});
        if (server.auto) return Promise.resolve().then(() => server.auto!(body));
        return new Promise((res, rej) => server.waiting.push({ res, rej, body }));
      },
    },
    apiDownload: async () => ({ blob: new Blob(), filename: '' }),
    apiUploadFile: async () => ({}),
    saveBlobAsFile: () => undefined,
  };
});
vi.mock('../../shared/hooks/usePermissions', () => ({
  usePermissions: () => ({ can: () => true, canView: () => true }),
}));

const { ApiError } = await import('../../services/api');
const { TransferFormModal } = await import('./TransferFormModal');

/** Ответ сервера: у отправителя числится 10. */
const reply = (body: unknown): TransferPreviewResponse => {
  const b = body as TransferPreview;
  const item = b.items[0]!;
  const after = String(10 - Number(item.qty));
  return {
    sameSite: true,
    lines: [
      {
        lineNo: 1,
        status: Number(item.qty) > 10 ? 'not_enough' : 'ok',
        sourceKey: 'p1',
        available: '10',
        purpose: null,
        types: [],
        candidates: [],
      },
    ],
    changes: [
      {
        holder: { kind: 'mol', id: FX.molA.id, name: FX.molA.name },
        site: FX.siteA,
        name: item.nameRaw,
        unit: item.unit,
        purpose: null,
        qty: { before: '10', after, delta: `-${item.qty}` },
        stored: null,
      },
    ],
  } as unknown as TransferPreviewResponse;
};

let client: QueryClient;
function renderForm(qty = '2') {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <TransferFormModal
        editing={null}
        initial={{
          fromSiteId: FX.siteA.id,
          from: `mol:${FX.molA.id}`,
          to: `mol:${FX.molB.id}`,
          items: [
            { key: 'l1', itemKind: 'material', nameRaw: 'Кабель', unit: 'м', qty, inventoryNumber: null, serialNumber: null, comment: null },
          ],
        }}
        onClose={() => undefined}
        onSaved={() => undefined}
      />
    </QueryClientProvider>,
  );
}
const block = () => screen.queryByTestId('transfer-changes');
const setQty = (v: string) => fireEvent.change(screen.getByRole('spinbutton', { name: 'Передать' }), { target: { value: v } });
const send = () => screen.getByRole('button', { name: 'Отправить на согласование' }) as HTMLButtonElement;
const available = () => screen.getByRole('spinbutton', { name: 'Передать' }).closest('tr')!.children[4]!.textContent;
const pause = (ms: number) => act(() => new Promise((r) => setTimeout(r, ms)));

beforeEach(() => {
  server.auto = reply;
  server.sideListFails = false;
  server.createFails = false;
  waiting.length = 0;
});
afterEach(() => cleanup());

describe('«Что изменится» стоит на месте', () => {
  it('ввод количества: таблица, «Доступно» и подсказка остаются до нового расчёта', async () => {
    renderForm();
    await waitFor(() => expect(block()?.textContent).toContain('10 → 8'));
    expect(available()).toBe('10');
    expect(screen.getByText('Нашли в остатках')).toBeTruthy();
    server.auto = null;

    setQty('3');
    const same = () => {
      expect(block()?.textContent).toContain('10 → 8');
      expect(available()).toBe('10');
      expect(screen.getByText('Нашли в остатках')).toBeTruthy();
    };
    same();
    await waitFor(() => expect(waiting).toHaveLength(1), { timeout: 2000 });
    same();
    // Пока ответа нет, расчёт прежний — это видно, но не сразу: короткий пересчёт не бледнеет.
    expect(block()!.style.opacity).toBe('0.6');
    expect(block()!.style.transition).toContain('0.3s');
    await act(async () => waiting[0]!.res(reply(waiting[0]!.body)));
    await waitFor(() => expect(block()?.textContent).toContain('10 → 7'));
    expect(block()!.style.opacity).toBe('1');
  });

  it('количество стёрли, чтобы вписать новое, — таблица не сменяется подсказкой', async () => {
    renderForm();
    await waitFor(() => expect(block()?.textContent).toContain('10 → 8'));
    setQty('');
    await pause(600);
    expect(block()?.textContent).toContain('10 → 8');
    expect(send().disabled).toBe(true);
    setQty('4');
    await waitFor(() => expect(block()?.textContent).toContain('10 → 6'), { timeout: 2000 });
  });

  it('нехватка: кнопка закрыта и во время пересчёта, открывается по ответу', async () => {
    renderForm('15');
    await waitFor(() => expect(screen.getByText('Доступно 10, указано 15')).toBeTruthy());
    expect(send().disabled).toBe(true);
    server.auto = null;
    setQty('12');
    await waitFor(() => expect(waiting).toHaveLength(1), { timeout: 2000 });
    expect(screen.getByText('Доступно 10, указано 15')).toBeTruthy();
    expect(send().disabled).toBe(true);
    setQty('5');
    await waitFor(() => expect(waiting).toHaveLength(2), { timeout: 2000 });
    expect(send().disabled).toBe(true);
    await act(async () => waiting[1]!.res(reply(waiting[1]!.body)));
    await waitFor(() => expect(send().disabled).toBe(false));
  });

  it('фоновая сверка не видна; новый остаток попадает в таблицу', async () => {
    renderForm();
    await waitFor(() => expect(block()?.textContent).toContain('10 → 8'));
    server.auto = null;
    act(() => void client.refetchQueries({ type: 'active', predicate: (q) => q.queryKey.includes('preview') }));
    await waitFor(() => expect(waiting).toHaveLength(1));
    await pause(400);
    expect(block()!.style.opacity).toBe('1');
    const next = reply(waiting[0]!.body);
    next.changes[0]!.qty = { before: '6', after: '4', delta: '-2' };
    await act(async () => waiting[0]!.res(next));
    await waitFor(() => expect(block()?.textContent).toContain('6 → 4'));
  });

  it('обрыв связи при сверке не заменяет таблицу, отказ сервера показывается', async () => {
    renderForm();
    await waitFor(() => expect(block()?.textContent).toContain('10 → 8'));
    const again = async (err: unknown) => {
      server.auto = () => {
        throw err;
      };
      await act(() => client.refetchQueries({ type: 'active', predicate: (q) => q.queryKey.includes('preview') }));
    };
    await again(new ApiError(0, 'network_error', 'Нет связи'));
    expect(block()?.textContent).toContain('10 → 8');
    expect(screen.queryByText('Нет связи')).toBeNull();
    await again(new ApiError(400, 'mol_not_found', 'МОЛ не найден'));
    expect(await screen.findByText('МОЛ не найден')).toBeTruthy();
    expect(block()).toBeNull();
  });

  it('другой отправитель: прежние «Доступно» и подсказка не переносятся', async () => {
    renderForm();
    await waitFor(() => expect(available()).toBe('10'));
    server.auto = null;
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'От кого' }));
    fireEvent.click(await screen.findByText(FX.molB.name, { selector: '.ant-select-item-option *' }));
    await waitFor(() => expect(available()).toBe('—'));
    expect(screen.queryByText('Нашли в остатках')).toBeNull();
  });
});

describe('окно не скачет', () => {
  const viaCentral = () => screen.getByRole('checkbox', { name: 'Через Центральный склад' }) as HTMLInputElement;

  it('галочка видна до выбора сторон, но не ставится; с обеими сторонами — ставится', async () => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <TransferFormModal
          editing={null}
          initial={{ fromSiteId: FX.siteA.id, from: `mol:${FX.molA.id}` }}
          onClose={() => undefined}
          onSaved={() => undefined}
        />
      </QueryClientProvider>,
    );
    expect(viaCentral().disabled).toBe(true);
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Кому' }));
    fireEvent.click(await screen.findByText(FX.molB.name, { selector: '.ant-select-item-option *' }));
    await waitFor(() => expect(viaCentral().disabled).toBe(false));
    fireEvent.click(viaCentral());
    expect(viaCentral().checked).toBe(true);
  });

  it('размер окна не зависит от содержимого, ошибка отправки — у кнопок', async () => {
    server.createFails = true;
    renderForm();
    expect(document.querySelector('.ant-modal-root')!.classList.contains('mc-modal-fill')).toBe(true);
    await waitFor(() => expect(send().disabled).toBe(false));
    fireEvent.click(send());
    const alert = await screen.findByText('Отказ сервера');
    expect(alert.closest('.ant-modal-footer')).toBeTruthy();
  });
});

describe('списки «От кого» и «Кому»', () => {
  it('не загрузились — так и сказано, а не «Ничего не найдено»', async () => {
    server.sideListFails = true;
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <TransferFormModal editing={null} initial={{ fromSiteId: FX.siteA.id }} onClose={() => undefined} onSaved={() => undefined} />
      </QueryClientProvider>,
    );
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'От кого' }));
    expect(await screen.findByText(/Список не загрузился/)).toBeTruthy();
  });
});
