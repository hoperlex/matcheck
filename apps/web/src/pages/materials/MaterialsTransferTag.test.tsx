// @vitest-environment jsdom
/**
 * История поступлений: перемещения между объектами (0172) помечены своим тегом.
 * Сторона строки (type) остаётся прежней — признак перемещения приходит отдельным
 * полем `transfer`; старые «Перемещение на объект» без получателя подписаны.
 */
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const row = (over: Record<string, unknown>) => ({
  rowKey: `r:${Math.random()}`,
  itemId: '00000000-0000-4000-8000-000000000001',
  deliveryId: null,
  shipmentId: null,
  date: '2026-12-14T10:00:00.000Z',
  siteId: '00000000-0000-4000-8000-000000000002',
  siteCode: 'САД',
  siteName: 'САД',
  materialId: null,
  qty: '1',
  unit: 'шт',
  supplierName: null,
  contractorName: null,
  receiverName: null,
  docNumber: null,
  docDate: null,
  vatSum: null,
  sum: null,
  statusCode: 'confirmed_mol',
  statusLabel: 'Подтверждено МОЛ',
  ...over,
});

vi.mock('../../services/api', () => ({
  api: {
    get: async () => ({
      items: [
        row({
          type: 'shipment',
          transfer: 'out',
          legacyTransfer: true,
          materialName: 'Электроинструмент',
          shipmentId: '00000000-0000-4000-8000-000000000003',
        }),
        row({
          type: 'intake',
          transfer: null,
          materialName: 'Бур SDS-PLUS',
          deliveryId: '00000000-0000-4000-8000-000000000004',
        }),
      ],
      total: 2,
    }),
    post: async () => ({}),
    patch: async () => ({}),
    delete: async () => ({}),
  },
  ApiError: class extends Error {},
}));

const { default: MaterialsPage } = await import('./MaterialsPage');

let client: QueryClient | null = null;

afterEach(async () => {
  cleanup();
  await client?.cancelQueries();
  client?.clear();
  client = null;
});

describe('История поступлений: тег перемещения', () => {
  it('старая отгрузка «Перемещение на объект» — тег перемещения и подпись, обычная — как раньше', async () => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <MaterialsPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getAllByText('Перемещение · отгрузка').length).toBeGreaterThan(0));
    expect(screen.getAllByText('старое · получатель не указан').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Поступление').length).toBeGreaterThan(0);
  });
});
