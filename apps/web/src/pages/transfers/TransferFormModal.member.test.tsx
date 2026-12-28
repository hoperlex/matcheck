// @vitest-environment jsdom
/**
 * Форма перемещения в режиме «Пользователя» (склады Э5): данные должны быть в порядке.
 *   • закрытые ему справочники (/sites, /responsible-persons, /units) не запрашиваются —
 *     списки берутся из вариантов формы;
 *   • тело заявки: отправитель — он сам (МОЛ или подрядчик);
 *   • в «Кому» нет Центрального склада, галочка «через склад» вопросов не добавляет;
 *     прежняя заявка со складом открывается со своими сторонами и вопросами;
 *   • повтор отправки после сбоя идёт с тем же id заявки (сервер вернёт ту же заявку,
 *     а не создаст вторую).
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WarehouseTransferOptions } from '@matcheck/contracts';
import { transferCard } from './transferCard.fixture';

const calls = vi.hoisted(() => ({
  get: [] as string[],
  post: [] as { path: string; body: unknown }[],
  failNextPost: false,
  /** Чем ответ сервера отличается от обычной заявки между объектами. */
  card: {} as Record<string, unknown>,
}));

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
        calls.get.push(path);
        return { items: [], total: 0 };
      },
      post: async (path: string, body?: unknown) => {
        if (path.endsWith('/preview')) return { sameSite: false, lines: [], changes: [] };
        calls.post.push({ path, body });
        if (calls.failNextPost) {
          calls.failNextPost = false;
          throw new ApiError(0, 'timeout', 'Превышено время ожидания запроса');
        }
        return transferCard({ id: (body as { id: string }).id, displayId: 7, version: 1, ...calls.card });
      },
      patch: async () => ({}),
      delete: async () => ({}),
    },
    apiDownload: async () => ({ blob: new Blob(), filename: '' }),
    apiUploadFile: async () => ({}),
    saveBlobAsFile: () => undefined,
  };
});
vi.mock('../../shared/hooks/usePermissions', () => ({
  usePermissions: () => ({ can: () => false, canView: () => false }),
}));

const { TransferFormModal } = await import('./TransferFormModal');

const SITE_A = { id: 'aaaaaaaa-0000-0000-0000-000000000001', code: 'Д56', name: 'ЖК ДОМ 56' };
const SITE_B = { id: 'aaaaaaaa-0000-0000-0000-000000000002', code: 'ПРИМ14', name: 'Приморский 14' };
const ME = 'bbbbbbbb-0000-0000-0000-000000000001';
const TO_MOL = 'bbbbbbbb-0000-0000-0000-000000000002';
const CC = 'cccccccc-0000-0000-0000-000000000001';

const molOptions: WarehouseTransferOptions = {
  holder: { holder: `mol:${ME}`, kind: 'mol', id: ME, name: 'Кенгашев У.', flag: null },
  fromSites: [SITE_A],
  toSites: [SITE_A, SITE_B],
  recipients: [{ id: TO_MOL, name: 'Студзинский' }],
  contractors: [],
  units: [{ code: 'шт', name: 'штука' }],
};
const ccOptions: WarehouseTransferOptions = {
  holder: { holder: `contractor:${CC}`, kind: 'contractor', id: CC, name: 'ООО «СУ - 90»', flag: null },
  fromSites: [SITE_A],
  toSites: [SITE_B],
  recipients: [],
  contractors: [{ id: CC, name: 'ООО «СУ - 90»', siteIds: [SITE_A.id, SITE_B.id] }],
  units: [{ code: 'шт', name: 'штука' }],
};
const line = { key: 'l1', itemKind: 'material' as const, nameRaw: 'Профиль', unit: 'шт', qty: '2', inventoryNumber: null, serialNumber: null, comment: null };

function renderForm(member: WarehouseTransferOptions, initial: Parameters<typeof TransferFormModal>[0]['initial']) {
  const onSaved = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <TransferFormModal editing={null} initial={initial} lockFrom member={member} onClose={() => undefined} onSaved={onSaved} />
    </QueryClientProvider>,
  );
  const send = () => screen.getByRole('button', { name: 'Отправить' }) as HTMLButtonElement;
  return { onSaved, send };
}

beforeEach(() => {
  calls.get.length = 0;
  calls.post.length = 0;
  calls.failNextPost = false;
  calls.card = {};
});
afterEach(() => cleanup());

describe('форма «Пользователя»', () => {
  it('МОЛ: отправитель — он сам, закрытые справочники не запрашиваются', async () => {
    const { send, onSaved } = renderForm(molOptions, {
      fromSiteId: SITE_A.id,
      toSiteId: SITE_B.id,
      sameSite: false,
      from: `mol:${ME}`,
      to: `mol:${TO_MOL}`,
      items: [line],
    });
    expect(screen.getByText(/МОЛ Кенгашев У\./)).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: 'От кого' })).toBeNull();
    fireEvent.click(send());
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const body = calls.post[0]!.body as Record<string, unknown>;
    expect(body).toMatchObject({
      from: { kind: 'mol', siteId: SITE_A.id, molId: ME },
      to: { kind: 'mol', siteId: SITE_B.id, molId: TO_MOL },
      viaCentral: false,
    });
    expect(calls.get.filter((p) => /^\/(sites|responsible-persons|units)\b/.test(p))).toEqual([]);
    // Что стало с заявкой — по ответу сервера: здесь её подтверждает получатель.
    expect(onSaved.mock.calls[0]![1]).toBe('Отправлено, подтверждает Асроров А.А. или менеджер');
  });

  it('самому себе на другой объект: сразу «Согласовано, можно везти»', async () => {
    calls.card = { state: 'approved', approvedAt: '2026-12-15T10:00:00.000Z' };
    const { send, onSaved } = renderForm(molOptions, {
      fromSiteId: SITE_A.id,
      toSiteId: SITE_B.id,
      sameSite: false,
      from: `mol:${ME}`,
      to: `mol:${ME}`,
      items: [line],
    });
    fireEvent.click(send());
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(calls.post[0]!.body).toMatchObject({ from: { molId: ME }, to: { siteId: SITE_B.id, molId: ME } });
    expect(onSaved.mock.calls[0]![1]).toBe('Согласовано, можно везти');
  });

  it('«Кому» — только люди и подрядчики; «через склад» ничего не спрашивает и уходит пометкой', async () => {
    const { send, onSaved } = renderForm(
      { ...ccOptions, recipients: [{ id: TO_MOL, name: 'Студзинский' }] },
      { fromSiteId: SITE_A.id, from: `contractor:${CC}`, to: `mol:${TO_MOL}`, items: [line] },
    );
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Кому' }));
    const options = () => [...document.querySelectorAll('.ant-select-item-option')].map((o) => o.textContent);
    await waitFor(() => expect(options().length).toBeGreaterThan(0));
    expect(options()).toEqual(['ООО «СУ - 90»', 'Студзинский']);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Через Центральный склад' }));
    expect(screen.queryByRole('combobox', { name: 'МОЛ склада' })).toBeNull();
    expect(screen.queryByRole('radiogroup', { name: 'За кем числится на складе' })).toBeNull();
    fireEvent.click(send());
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const body = calls.post[0]!.body as Record<string, unknown>;
    expect(body).toMatchObject({ viaCentral: true, viaSiteId: SITE_A.id, centralCustody: null });
    expect(body.viaMolId ?? null).toBeNull();
  });

  it('прежняя заявка «на склад» открывается: склад подписан, вопрос «за кем числится» остался', async () => {
    const { send, onSaved } = renderForm(ccOptions, {
      fromSiteId: SITE_A.id,
      from: `contractor:${CC}`,
      to: 'central',
      names: { central: 'Центральный склад' },
      items: [line],
    });
    expect(screen.getByText('Центральный склад', { selector: '.ant-select-selection-item' })).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: 'МОЛ склада' })).toBeNull();
    expect(send().disabled).toBe(true);
    expect(screen.getByText('Выберите, за кем числится материал подрядчика на складе')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: /материал остаётся за ООО «СУ - 90»/ }));
    fireEvent.click(send());
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(calls.post[0]!.body).toMatchObject({
      from: { kind: 'contractor', siteId: SITE_A.id, contractorId: CC },
      to: { kind: 'central', siteId: SITE_A.id, molId: null },
      centralCustody: 'owner',
    });
  });

  it('повтор после сбоя — тот же id заявки', async () => {
    calls.failNextPost = true;
    const { send, onSaved } = renderForm(molOptions, {
      fromSiteId: SITE_A.id,
      toSiteId: SITE_B.id,
      sameSite: false,
      from: `mol:${ME}`,
      to: `mol:${TO_MOL}`,
      items: [line],
    });
    fireEvent.click(send());
    await waitFor(() => expect(screen.getByText('Превышено время ожидания запроса')).toBeTruthy());
    expect(onSaved).not.toHaveBeenCalled();
    fireEvent.click(send());
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const ids = calls.post.filter((c) => c.path === '/transfers').map((c) => (c.body as { id: string }).id);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
  });
});
