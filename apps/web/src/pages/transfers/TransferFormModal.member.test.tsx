// @vitest-environment jsdom
/**
 * Форма перемещения в режиме «Пользователя» (склады Э5): данные должны быть в порядке.
 *   • закрытые ему справочники (/sites, /responsible-persons, /units) не запрашиваются —
 *     списки берутся из вариантов формы;
 *   • тело заявки: МОЛ — отправитель он сам; подрядчик — заявка подрядчика без МОЛ;
 *   • повтор отправки после сбоя идёт с тем же id заявки (сервер вернёт ту же заявку,
 *     а не создаст вторую).
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WarehouseTransferOptions } from '@matcheck/contracts';

const calls = vi.hoisted(() => ({
  get: [] as string[],
  post: [] as { path: string; body: unknown }[],
  failNextPost: false,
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
        calls.post.push({ path, body });
        if (calls.failNextPost) {
          calls.failNextPost = false;
          throw new ApiError(0, 'timeout', 'Превышено время ожидания запроса');
        }
        return { id: (body as { id: string }).id, displayId: 7, version: 1 };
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
  units: [{ code: 'шт', name: 'штука' }],
};
const ccOptions: WarehouseTransferOptions = {
  holder: { holder: `contractor:${CC}`, kind: 'contractor', id: CC, name: 'ООО «СУ - 90»', flag: null },
  fromSites: [SITE_A],
  toSites: [SITE_B],
  recipients: [],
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
  const send = () => screen.getByRole('button', { name: 'Отправить на согласование' }) as HTMLButtonElement;
  return { onSaved, send };
}

beforeEach(() => {
  calls.get.length = 0;
  calls.post.length = 0;
  calls.failNextPost = false;
});
afterEach(() => cleanup());

describe('форма «Пользователя»', () => {
  it('МОЛ: отправитель — он сам, закрытые справочники не запрашиваются', async () => {
    const { send, onSaved } = renderForm(molOptions, {
      fromSiteId: SITE_A.id,
      toSiteId: SITE_B.id,
      fromMolId: ME,
      toMolId: TO_MOL,
      items: [line],
    });
    expect(screen.getByText('МОЛ-отправитель: Кенгашев У. (вы)')).toBeTruthy();
    fireEvent.click(send());
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const body = calls.post[0]!.body as Record<string, unknown>;
    expect(body).toMatchObject({ ownerKind: 'mol', fromMolId: ME, toMolId: TO_MOL, fromSiteId: SITE_A.id, toSiteId: SITE_B.id });
    expect(body).not.toHaveProperty('contractorCustomerId');
    expect(calls.get.filter((p) => /^\/(sites|responsible-persons|units)\b/.test(p))).toEqual([]);
  });

  it('подрядчик: заявка подрядчика без МОЛ', async () => {
    const { send, onSaved } = renderForm(ccOptions, {
      fromSiteId: SITE_A.id,
      toSiteId: SITE_B.id,
      items: [line],
    });
    expect(screen.getByText('Подрядчик: ООО «СУ - 90»')).toBeTruthy();
    expect(screen.queryByText('МОЛ-получатель')).toBeNull();
    fireEvent.click(send());
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(calls.post[0]!.body).toMatchObject({
      ownerKind: 'contractor',
      contractorCustomerId: CC,
      fromMolId: null,
      toMolId: null,
    });
  });

  it('повтор после сбоя — тот же id заявки', async () => {
    calls.failNextPost = true;
    const { send, onSaved } = renderForm(molOptions, {
      fromSiteId: SITE_A.id,
      toSiteId: SITE_B.id,
      fromMolId: ME,
      toMolId: TO_MOL,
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
