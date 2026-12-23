// @vitest-environment jsdom
/** «Печать» в карточке: у кого и в каком статусе кнопка есть, нажатие, ошибка. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Transfer, UserDto } from '@matcheck/contracts';
import { useAuthStore } from '../../stores/auth';
import { FX, cardItem, centralSide, conSide, transferCard } from './transferCard.fixture';

const m = vi.hoisted(() => ({ card: null as unknown, waybill: vi.fn() }));
vi.mock('../../services/transfers', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  transfersApi: { card: async () => m.card },
  openTransferWaybill: m.waybill,
}));
vi.mock('../../shared/hooks/usePermissions', () => ({ usePermissions: () => ({ can: () => true, canView: () => true }) }));

const { TransferCardModal } = await import('./TransferCardModal');

async function open(card: Transfer, user: Partial<UserDto> = { role: 'manager' }) {
  m.card = card;
  useAuthStore.getState().setUser({ id: 'me', email: 'me@test', ...user } as UserDto);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <TransferCardModal transferId={card.id} onClose={() => undefined} onEdit={() => undefined} onRepeat={() => undefined} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByText('Позиции');
}
const button = () => screen.queryByRole('button', { name: /Печать/ });

beforeEach(() => m.waybill.mockReset().mockResolvedValue(undefined));
afterEach(() => {
  cleanup();
  useAuthStore.getState().clear();
});

describe('печать накладной', () => {
  it.each(['requested', 'approved', 'shipped', 'arrived', 'received'] as const)('%s — кнопка есть', async (state) => {
    await open(transferCard({ state }));
    expect(button()).not.toBeNull();
  });

  it.each(['rejected', 'cancelled'] as const)('%s — кнопки нет', async (state) => {
    await open(transferCard({ state }));
    expect(button()).toBeNull();
  });

  it('«Пользователь»: стороне — есть, держателю одной строки склада — нет', async () => {
    const card = transferCard({
      from: centralSide(FX.siteA),
      to: conSide(FX.siteA, FX.fx),
      items: [cardItem({ holder: { kind: 'mol', ...FX.molA } })],
    });
    await open(card, { role: 'member', contractorCustomerId: FX.fx.id });
    expect(button()).not.toBeNull();
    cleanup();
    await open(card, { role: 'member', contractorCustomerId: null, responsiblePersonId: FX.molA.id });
    expect(button()).toBeNull();
  });

  it('нажатие открывает накладную этой заявки; ошибка сервера показана', async () => {
    const card = transferCard({ state: 'approved' });
    await open(card);
    m.waybill.mockRejectedValueOnce(new Error('Сервер занят'));
    fireEvent.click(button()!);
    expect(m.waybill).toHaveBeenCalledWith(expect.objectContaining({ id: card.id, displayId: card.displayId }));
    await waitFor(() => expect(screen.getByText(/Сервер занят/)).toBeTruthy());
  });
});
