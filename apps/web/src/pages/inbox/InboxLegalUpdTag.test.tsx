// @vitest-environment jsdom
/**
 * «Документы»: УПД, загруженная диспетчером вместо ЭДО («Загрузить УПД» в окне
 * «+ ЭДО»). Получателя и даты поставки у неё нет по смыслу — вместо «Черновик»
 * с просьбой дозаполнить строка называет приёмку, где эта УПД стоит.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../shared/hooks/usePermissions', () => ({
  usePermissions: () => ({
    can: () => true,
    canView: () => true,
    canViewGroup: () => true,
    hasCapability: () => true,
    enforced: true,
    loading: false,
  }),
}));
vi.mock('../../stores/auth', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { id: 'u1', role: 'manager' } }),
}));
vi.mock('../../services/api', () => ({
  api: { get: async () => ({ items: [], total: 0 }) },
  ApiError: class extends Error {},
}));

const { StatusTag } = await import('./Inbox');

// Как у документа из POST …/legal-upd: ни получателя, ни даты поставки.
const legal = {
  id: 'doc-153',
  status: 'parsed',
  direction: 'inbound',
  contractorId: null,
  recipientId: null,
  recipientMolId: null,
  expectedDate: null,
  siteId: 'site-1',
  validation: null,
  legalUploadDeliveryDisplayId: 28903,
};

afterEach(cleanup);

describe('StatusTag: УПД, загруженная вручную вместо ЭДО', () => {
  it('разобрана — «УПД приёмки № …», а не «Черновик»', () => {
    render(<StatusTag row={legal as never} />);
    expect(screen.getByText('УПД приёмки № 28903')).toBeTruthy();
    expect(screen.queryByText('Черновик')).toBeNull();
  });

  it('ещё распознаётся — общий тег очереди', () => {
    render(<StatusTag row={{ ...legal, status: 'queued' } as never} />);
    expect(screen.getByText('в очереди')).toBeTruthy();
  });

  it('обычный документ без получателя — по-прежнему «Черновик»', () => {
    render(<StatusTag row={{ ...legal, legalUploadDeliveryDisplayId: null } as never} />);
    expect(screen.getByText('Черновик')).toBeTruthy();
  });
});
