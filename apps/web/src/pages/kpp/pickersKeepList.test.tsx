// @vitest-environment jsdom
/**
 * Окна подбора (УПД из ЭДО, УПД к другим приёмкам, заказ EstiMat, договор 1С, «Группа
 * приёмок», «Привязать УПД») при новом поиске:
 *   - прежний список на месте и закрыт загрузкой — нажать в нём нельзя;
 *   - окно открыли для другой приёмки — прежнего списка в нём нет;
 *   - поиск не удался — прежнего списка тоже нет;
 *   - строка поиска — над текстами, которые дополняет ответ сервера; размер окна постоянный.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ answer: (_: string): Promise<unknown> => Promise.resolve({}) }));
vi.mock('../../services/api', () => ({
  api: { get: (path: string) => m.answer(path), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
  apiDownload: vi.fn(),
  saveBlobAsFile: vi.fn(),
  ApiError: class extends Error {},
}));

const { LinkEdoDocumentModal } = await import('./LinkEdoDocumentModal');
const { ShareEdoModal } = await import('./ShareEdoModal');
const { LinkSupplierOrderModal } = await import('./LinkSupplierOrderModal');
const { LinkContractModal } = await import('./LinkContractModal');
const { DeliveryGroupModal } = await import('./DeliveryGroupModal');
const { LinkSourceDocumentModal } = await import('../shared/LinkSourceDocumentModal');

const ROW = 'ПРЕЖНЯЯ-1';
const noop = () => undefined;
const list = (item: object, extra: object = {}) => ({ items: [item], total: 1, ...extra });

const pick = vi.fn();
type Picker = {
  name: string;
  modal: (delivery: string) => ReactNode;
  answer: object;
  /** Новый поиск: переключатель, где строки поиска нет. */
  search?: () => void;
  /** Что в строке нажимается: пока список прежний, недоступно. */
  control: (row: HTMLElement) => HTMLElement | null;
  /** Поиск стоит в своей колонке, а не первой строкой окна. */
  aside?: true;
  /** Список не зависит от приёмки — общий для объекта или направления. */
  shared?: true;
};
const button = (name: string) => (row: HTMLElement) =>
  [...row.querySelectorAll('button')].find((b) => b.textContent === name) ?? null;
const checkbox = (row: HTMLElement) => row.querySelector<HTMLElement>('input[type=checkbox]');

const PICKERS: Picker[] = [
  {
    name: 'УПД из ЭДО',
    modal: (d) => (
      <LinkEdoDocumentModal open deliveryId={d} busy={false} error={null} deliveryItems={[]} deliveryPhotos={[]} onCancel={noop} onPick={pick} />
    ),
    answer: list(
      {
        id: 'e1', source: 'export', contentCategory: 'materials', docNumber: ROW, docDate: '2026-12-01',
        supplierName: 'ООО', supplierInn: '1', totalSum: null, siteId: null, usedElsewhere: 0, usedIn: [], foundBy: ['number'],
        reference: { origin: 'delivery', label: null }, score: 1, level: 'high', matches: [], conflicts: [], missing: [],
        otherSupplier: false, supplierCheck: { documentInns: [], referenceInns: [], matchedInn: null },
      },
      {
        referenceMissing: [], truncated: [],
        diagnostics: {
          registryReceivedUntil: null, registryAsOf: null, referencesAfterRegistry: [], registry: [], census: null,
          innsAbsentInRegistry: [], innUnreadable: false, contractorDelivery: false, dateOnly: false, dateFallback: false,
        },
      },
    ),
    control: button('Привязать'),
  },
  {
    name: 'УПД к другим приёмкам',
    modal: (d) => (
      <ShareEdoModal open anchorDeliveryId={d} document={{ source: 'export', id: 'x', docNumber: '1', docDate: null }} onCancel={noop} onDone={noop} />
    ),
    answer: {
      document: { docNumber: '1', docDate: null, supplierName: null, supplierInn: null, totalSum: null },
      siteId: 's', truncated: false,
      items: [{
        deliveryId: 'a', displayId: ROW, arrivedAt: null, vehiclePlate: null, supplierName: null, documents: [], photoNumbers: [],
        otherEdo: [], state: 'available', reasons: ['no_document'], level: 'weak', score: 0, matches: [], conflicts: [],
        otherSupplier: false, defaultSectionId: null,
      }],
    },
    control: checkbox,
  },
  {
    name: 'заказ EstiMat',
    modal: (d) => <LinkSupplierOrderModal open deliveryId={d} onClose={noop} />,
    answer: list(
      {
        id: 'o1', number: ROW, sourcingStatus: 'awarded', approvalState: 'approved', projectCode: null, siteCode: null, contractors: [],
        supplierName: null, supplierInn: null, amount: null, awardedAt: null, supplyApprovedAt: null, lastApprovalRevokedAt: null,
        supplierMatch: null, contractorMatch: null, siteMatch: true, linked: false, linkedDeliveriesCount: 0,
      },
      { syncInfo: { enabled: true, reason: null, lastCompletedAt: null, lastOutcome: null, lastErrorCode: null } },
    ),
    control: button('Привязать'),
  },
  {
    name: 'договор 1С',
    modal: (d) => <LinkContractModal open deliveryId={d} current={null} onClose={noop} />,
    answer: list(
      {
        id: 'k1', name: ROW, number: null, contractDate: null, counterpartyName: 'ООО', counterpartyInn: '1', siteCodes: [],
        supplierMatch: true, siteMatch: 'match', missing: false, current: false,
      },
      {
        context: {
          documentId: null, supplierInns: ['1'], supplierKnown: true, filteredBySupplier: true, siteCode: null,
          supplierContractsTotal: 1, importedAt: null,
        },
      },
    ),
    control: button('Выбрать'),
  },
  {
    name: '«Группа приёмок»',
    modal: (d) => <DeliveryGroupModal open groupId={null} siteId="s" siteName={null} initial={[{ id: d, displayId: 7, vehiclePlate: null, arrivedAt: null, supplierName: null }] as never} onClose={noop} onDone={noop} />,
    answer: list({
      id: 'r1', displayId: ROW, vehiclePlate: null, arrivedAt: null, supplierName: null, siteId: 's', sourceShipmentId: null,
      status: { code: 'filled', label: '', color: null }, deliveryGroup: null,
    }),
    control: checkbox,
    aside: true,
  },
  {
    name: '«Привязать УПД»',
    modal: () => <LinkSourceDocumentModal open direction="inbound" siteId={null} onCancel={noop} onPick={pick} />,
    answer: list({ id: 'u1', docNumber: ROW, docDate: null, siteId: null, siteName: null, totalSum: null, createdByUserId: null }),
    search: () => fireEvent.click(screen.getAllByRole('switch').at(-1)!),
    control: (row) => row,
    shared: true,
  },
];

const search = () => {
  const input = document.querySelector<HTMLInputElement>('.ant-modal .ant-input-search input')!;
  fireEvent.change(input, { target: { value: 'новый' } });
  fireEvent.keyDown(input, { key: 'Enter', keyCode: 13 });
};

/** Строка списка с номером: ячейки, а не меры ширины колонок. */
const row = () => screen.queryByText(ROW)?.closest('tr') ?? null;

beforeEach(() => pick.mockReset());
afterEach(cleanup);

describe.each(PICKERS)('подбор: $name', ({ modal, answer, search: act = search, control, aside, shared }) => {
  const start = async () => {
    m.answer = () => Promise.resolve(answer);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const ui = (d: string) => (
      <QueryClientProvider client={client}>
        <MemoryRouter>{modal(d)}</MemoryRouter>
      </QueryClientProvider>
    );
    const view = render(ui('d1'));
    await waitFor(() => expect(row()).toBeTruthy());
    expect(document.querySelector('.ant-modal .ant-spin-spinning')).toBeNull();
    return { open: (d: string) => view.rerender(ui(d)) };
  };

  it('новый поиск: прежний список на месте, под загрузкой и закрыт для нажатия; затем — новый', async () => {
    await start();
    let done: (v: unknown) => void = () => undefined;
    m.answer = () => new Promise((r) => (done = r));
    act();
    await waitFor(() => expect(document.querySelector('.ant-modal .ant-spin-spinning')).toBeTruthy());
    expect(row()).toBeTruthy();
    const target = control(row()!)!;
    if (target === row()) {
      fireEvent.click(target);
      expect(pick).not.toHaveBeenCalled();
    } else {
      expect((target as HTMLButtonElement | HTMLInputElement).disabled).toBe(true);
    }
    done({ ...answer, items: [] });
    await waitFor(() => expect(row()).toBeNull());
    expect(document.querySelector('.ant-modal .ant-spin-spinning')).toBeNull();
  });

  it('поиск не удался — прежний список не выдаётся за найденное', async () => {
    await start();
    m.answer = () => Promise.reject(new Error('Нет связи'));
    act();
    await waitFor(() => expect(row()).toBeNull());
  });

  it.skipIf(shared)('окно открыли для другой приёмки — прежнего списка в нём нет', async () => {
    const { open } = await start();
    m.answer = () => new Promise(() => undefined);
    open('d2');
    expect(row()).toBeNull();
  });

  it('размер окна постоянный, строка поиска — выше текстов из ответа', async () => {
    await start();
    const root = document.querySelector('.ant-modal')!.closest('.ant-modal-root')!;
    expect(root.className).toContain('mc-modal-fill');
    if (aside || act !== search) return;
    // Тексты и подсказки приходят с ответом: стой они выше, строка поиска уезжала бы.
    expect(root.querySelector('.ant-modal-body .ant-space-item')!.querySelector('.ant-input-search')).toBeTruthy();
  });
});
