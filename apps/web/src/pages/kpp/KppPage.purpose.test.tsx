// @vitest-environment jsdom
/**
 * Признак приёмки в карточке зависит от получателя.
 *
 * У подрядчика «Свои силы» не бывает. При выборе нового получателя признак
 * доступен сразу; оба значения сохраняются вместе.
 */
import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Delivery } from '@matcheck/contracts';
import type * as ApiModuleNs from '../../services/api';
import { api } from '../../services/api';
import type * as DeliveriesModuleNs from '../../services/deliveries';
import { chipText } from '../../test/chipText';

const mocks = vi.hoisted(() => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  applyLocalEdit: vi.fn(),
  enqueueMutation: vi.fn(),
  flushMutation: vi.fn(),
  // Возможности, которых у пользователя НЕТ; по умолчанию есть все.
  deniedCapabilities: new Set<string>(),
}));

vi.mock('../../services/api', async () => {
  const actual = await vi.importActual<typeof ApiModuleNs>('../../services/api');
  return {
    ...actual,
    api: { get: mocks.apiGet, post: mocks.apiPost, patch: vi.fn(), delete: vi.fn() },
    apiDownload: vi.fn(),
  };
});
vi.mock('../../services/deliveries', async () => {
  const actual = await vi.importActual<typeof DeliveriesModuleNs>('../../services/deliveries');
  return {
    ...actual,
    applyLocalEdit: mocks.applyLocalEdit,
    enqueueMutation: mocks.enqueueMutation,
  };
});
vi.mock('../../services/mutationQueue', () => ({ flushMutation: mocks.flushMutation }));
vi.mock('../../services/sync', () => ({ runSync: vi.fn(async () => undefined) }));
vi.mock('../../services/photoPipeline', () => ({
  capturePhoto: vi.fn(),
  onPhotoUploadSettled: () => () => undefined,
}));
vi.mock('../../shared/hooks/usePermissions', () => ({
  usePermissions: () => ({
    can: () => true,
    canView: () => true,
    canViewGroup: () => true,
    hasCapability: (capability: string) => !mocks.deniedCapabilities.has(capability),
    enforced: true,
    loading: false,
  }),
}));
const authUser = { id: 'u-1', email: 'monitor@test.com', role: 'monitor', siteId: null };
vi.mock('../../stores/auth', () => ({
  useAuthStore: Object.assign((selector: (s: unknown) => unknown) => selector({ user: authUser }), {
    getState: () => ({ user: authUser, accessToken: 'token' }),
  }),
}));

const { default: KppPage } = await import('./KppPage');
// Локальная база — своя у каждого пользователя (lib/db.ts): тест работает в базе одного.
(await import('../../lib/db')).setDbOwner('u-test');

const ID = '11111111-1111-4111-8111-111111111111';
const FIRST = '22222222-2222-4222-8222-222222222222';
const SECOND = '33333333-3333-4333-8333-333333333333';
const SITE = '55555555-5555-4555-8555-555555555555';

type Item = Delivery['items'][number];

const sourceDoc = (id: string, docNumber: string, linked = true) => ({
  id,
  kind: 'upd' as const,
  status: 'parsed' as const,
  docNumber,
  docDate: '2026-10-28',
  expectedDate: null,
  totalSum: '100.00',
  vatSum: null,
  linked,
});

function delivery(
  version: number,
  items: Item[],
  docs = [sourceDoc(FIRST, 'УПД-1'), sourceDoc(SECOND, 'УПД-2')],
): Delivery {
  return {
    id: ID,
    displayId: 22293,
    status: {
      id: 's',
      entityType: 'delivery',
      code: 'filled',
      label: 'Оформлена',
      color: 'green',
      sortOrder: 30,
    },
    siteId: SITE,
    supplierId: null,
    contractorId: null,
    recipientMolId: null,
    siteName: 'Объект',
    supplierName: null,
    contractorName: null,
    // Госномер и фото — условия кнопки «Сохранить» (verifyReason).
    vehiclePlate: 'А123ВС77',
    driverName: null,
    arrivedAt: null,
    inspectorId: null,
    comment: null,
    inTransit: false,
    isAssets: false,
    purpose: null,
    confirmedByMolUserId: null,
    confirmedByMolUserEmail: null,
    confirmedByMolAt: null,
    reviewState: null,
    reviewNote: null,
    reviewedByUserId: null,
    reviewedByUserEmail: null,
    reviewedAt: null,
    pendingDeletionAt: null,
    pendingDeletionByUserId: null,
    pendingDeletionByUserEmail: null,
    pendingDeletionReason: null,
    version,
    sourceDocumentIds: docs.filter((d) => d.linked).map((d) => d.id),
    sourceShipmentId: null,
    sourceShipmentShippedAt: null,
    sourceShipmentSiteId: null,
    sourceShipmentSiteCode: null,
    items,
    photos: [
      {
        id: '66666666-6666-4666-8666-666666666666',
        kind: 'cargo',
        stage: 'before',
        s3Key: 'k',
        thumbS3Key: null,
        contentHash: null,
        takenAt: '2026-10-28T10:00:00.000Z',
        uploadedAt: '2026-10-28T10:00:00.000Z',
      },
    ],
    itemCount: items.length,
    photoCount: 1,
    itemsTotal: null,
    itemsVatSum: null,
    primarySourceDocument: null,
    sourceDocuments: docs,
    docAttention: false,
    createdAt: '2026-10-28T10:00:00.000Z',
    updatedAt: `2026-10-28T10:00:0${version}.000Z`,
  } as unknown as Delivery;
}

const CONTRACTOR = '88888888-8888-4888-8888-888888888888';
const MOL = '99999999-9999-4999-8999-999999999999';

let current: Delivery;
const EMPTY_CONTRACTS = { contract: null, perDocument: false, documents: [], catalog: { total: 0, importedAt: null } };
let contractResponse: unknown = EMPTY_CONTRACTS;
// Привязанные УПД из ЭДО (`GET …/edo-matches`).
const NO_EDO = { items: [] as unknown[] };
let edoMatchesResponse: { items: unknown[] } = NO_EDO;

function route(url: string): unknown {
  if (url === `/deliveries/${ID}`) return current;
  if (url.startsWith('/customer-counterparties')) {
    return {
      items: [{ id: FIRST, name: 'ООО «Альфа»', inn: '1234567890', aliases: [] }],
      total: 1,
    };
  }
  if (url.startsWith('/responsible-persons')) {
    return { items: [{ id: MOL, fullName: 'Иванов Иван Иванович', isActive: true }], total: 1 };
  }
  if (url.startsWith('/source-documents/')) {
    const id = url.split('/')[2]!.split('?')[0]!;
    return { id, kind: 'upd', docNumber: 'УПД', items: [], supplierName: null, siteId: SITE };
  }
  if (url.includes('supplier-orders')) return { items: [], sync: { enabled: false } };
  if (url.endsWith('/contract')) return contractResponse;
  if (url === `/deliveries/${ID}/edo-matches`) return edoMatchesResponse;
  if (url.includes('/edo-matches/') && url.endsWith('/items')) {
    const matchId = url.split('/')[4]!;
    return {
      matchId,
      source: 'export',
      label: { operator: 'diadoc', docNumber: `ЭДО-${matchId.slice(0, 2)}`, docDate: '2026-10-29', correctionNumber: null },
      state: 'ready',
      totals: null,
      reasons: [],
      items: [],
    };
  }
  return { items: [], total: 0 };
}

function renderCard() {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter initialEntries={[`/operations?type=delivery&delivery=${ID}`]}>
        <KppPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const purposeButton = () => screen.findByRole('button', { name: /Признак:/ });

/** Кнопка после того, как форма подхватила получателя с сервера. */
async function readyPurposeButton(): Promise<HTMLButtonElement> {
  let btn: HTMLButtonElement | undefined;
  // Получатель приходит в форму эффектом после первой отрисовки, а карточка
  // читает локальную базу — дольше, чем ждёт waitFor по умолчанию.
  await waitFor(
    async () => {
      btn = (await purposeButton()) as HTMLButtonElement;
      expect(btn.disabled).toBe(false);
    },
    { timeout: 4000 },
  );
  return btn!;
}

beforeEach(() => {
  mocks.apiGet.mockImplementation(async (url: string) => route(url));
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  authUser.role = 'monitor';
  contractResponse = EMPTY_CONTRACTS;
  edoMatchesResponse = NO_EDO;
  mocks.deniedCapabilities.clear();
});

describe('режим получателей по УПД', () => {
  it('менеджер включает его при двух связанных документах', async () => {
    authUser.role = 'manager';
    current = delivery(3, []);
    vi.mocked(api.patch).mockResolvedValue({ ...current, recipientsPerDocument: true });
    renderCard();
    const label = await screen.findByText('Разные получатели по документам');
    const control = label.parentElement?.querySelector('[role="switch"]');
    expect(control).toBeTruthy();
    fireEvent.click(control!);
    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledWith(`/deliveries/${ID}/recipient-mode`, {
        perDocument: true,
      }),
    );
  });

  it('Мониторинг с выданным «Редактировать» включает его так же, как менеджер', async () => {
    // authUser.role по умолчанию — monitor. Раньше тумблер был серым по роли,
    // независимо от выданного права.
    current = delivery(3, []);
    vi.mocked(api.patch).mockResolvedValue({ ...current, recipientsPerDocument: true });
    renderCard();
    const label = await screen.findByText('Разные получатели по документам');
    const switchEl = () => label.parentElement!.querySelector('[role="switch"]') as HTMLButtonElement;
    await waitFor(() => expect(switchEl().disabled).toBe(false));
    fireEvent.click(switchEl());
    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledWith(`/deliveries/${ID}/recipient-mode`, {
        perDocument: true,
      }),
    );
  });

  it('без возможности document_recipient тумблер серый и запрос не уходит', async () => {
    mocks.deniedCapabilities.add('operations.edit.document_recipient');
    current = delivery(3, []);
    renderCard();
    const label = await screen.findByText('Разные получатели по документам');
    const switchEl = label.parentElement!.querySelector('[role="switch"]') as HTMLButtonElement;
    expect(switchEl.disabled).toBe(true);
    fireEvent.click(switchEl);
    expect(api.patch).not.toHaveBeenCalled();
  });

  it('ответ PATCH сразу в карточке: тумблер включён без повторного GET карточки', async () => {
    authUser.role = 'manager';
    current = delivery(3, []);
    vi.mocked(api.patch).mockResolvedValue({ ...current, recipientsPerDocument: true });
    renderCard();
    const label = await screen.findByText('Разные получатели по документам');
    const switchEl = () => label.parentElement!.querySelector('[role="switch"]') as HTMLButtonElement;
    await waitFor(() => expect(switchEl().disabled).toBe(false));
    const cardGets = () => mocks.apiGet.mock.calls.filter(([u]) => u === `/deliveries/${ID}`).length;
    const before = cardGets();
    fireEvent.click(switchEl());
    // Тумблер в новом положении и без индикатора — ответ PATCH уже в кэше.
    await waitFor(() => {
      expect(switchEl().getAttribute('aria-checked')).toBe('true');
      expect(switchEl().classList.contains('ant-switch-loading')).toBe(false);
    });
    expect(cardGets()).toBe(before);
  });

  it('у строк УПД — «+ Договор» и чип своего договора документа', async () => {
    authUser.role = 'manager';
    current = { ...delivery(3, []), recipientsPerDocument: true } as Delivery;
    contractResponse = {
      contract: null,
      perDocument: true,
      documents: [
        {
          documentId: FIRST,
          contract: {
            id: '77777777-7777-4777-8777-777777777777',
            onecId: '77777777-7777-4777-8777-777777777778',
            counterpartyName: 'РУТЕК ООО',
            counterpartyInn: '7716951747',
            name: 'Договор документа',
            number: 'СУ-ЗИЛ33/25-33',
            contractDate: '2025-08-26',
            kind: 'supplier',
            objectText: null,
            siteStatus: 'exact',
            siteCodes: ['ЗИЛ33'],
            missingSince: null,
            linkedAt: '2026-11-11T10:00:00.000Z',
            linkedByName: null,
            supplierMatch: true,
            siteMatch: 'match',
            kindChanged: false,
            missing: false,
          },
        },
      ],
      catalog: { total: 5, importedAt: '2026-11-10T14:13:45.088Z' },
    };
    renderCard();
    // Свой договор у УПД-1 — чип, у УПД-2 своего нет — «+ Договор».
    const chips = await screen.findAllByTestId('contract-chip');
    expect(chips.map((c) => c.textContent)).toEqual([expect.stringContaining('СУ-ЗИЛ33/25-33')]);
    expect(await screen.findAllByTestId('document-contract-add')).toHaveLength(1);
    // В шапке — общий договор (не выбран) с пометкой режима.
    expect(screen.getByRole('button', { name: '+ Договор (общий)' })).toBeTruthy();

    // Выключение: подтверждение считает и документ со своим договором.
    const label = screen.getByText('Разные получатели по документам');
    fireEvent.click(label.parentElement!.querySelector('[role="switch"]')!);
    expect(await screen.findByText('У 1 документов свой получатель, признак или договор — сбросить?')).toBeTruthy();
  });
});

describe('режим получателей: УПД из ЭДО без скана (0152)', () => {
  const E1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const E2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const linked = (id: string, docNumber: string) => ({
    id,
    documentId: id,
    source: 'export',
    docNumber,
    docDate: '2026-10-29',
    supplierName: null,
    supplierInn: null,
    totalSum: null,
    linkedAt: '2026-11-18T08:25:36.542Z',
    sectionDocumentId: null,
    alsoIn: [],
    alsoInCount: 0,
    operator: 'diadoc',
  });
  const edoDoc = (matchId: string, docNumber: string, extra: Record<string, unknown> = {}) => ({
    matchId,
    operator: 'diadoc',
    docNumber,
    docDate: '2026-10-29',
    ownRecipient: false,
    contractorId: null,
    contractorName: null,
    recipientMolId: null,
    recipientMolName: null,
    ownPurpose: false,
    purpose: null,
    ...extra,
  });

  it('тумблер есть при двух УПД из ЭДО без сканов (приёмка 22973)', async () => {
    authUser.role = 'manager';
    current = { ...delivery(3, [], []), recipientDocumentCount: 2 } as Delivery;
    vi.mocked(api.patch).mockResolvedValue({ ...current, recipientsPerDocument: true });
    renderCard();
    const label = await screen.findByText('Разные получатели по документам');
    const switchEl = () => label.parentElement!.querySelector('[role="switch"]') as HTMLButtonElement;
    await waitFor(() => expect(switchEl().disabled).toBe(false));
    fireEvent.click(switchEl());
    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledWith(`/deliveries/${ID}/recipient-mode`, { perDocument: true }),
    );
  });

  it('одна УПД: при выключенном режиме тумблера нет, при включённом — есть (чтобы выключить)', async () => {
    current = { ...delivery(3, [], [sourceDoc(FIRST, 'УПД-1')]), recipientDocumentCount: 1 } as Delivery;
    renderCard();
    await readyPurposeButton();
    expect(screen.queryByText('Разные получатели по документам')).toBeNull();
    cleanup();
    current = {
      ...delivery(3, [], [sourceDoc(FIRST, 'УПД-1')]),
      recipientsPerDocument: true,
      recipientDocumentCount: 1,
    } as Delivery;
    renderCard();
    expect(await screen.findByText('Разные получатели по документам')).toBeTruthy();
  });

  it('в блоках УПД из ЭДО — получатель, признак и договор; признак уходит в edo-matches', async () => {
    authUser.role = 'manager';
    current = {
      ...delivery(3, [], []),
      recipientsPerDocument: true,
      recipientDocumentCount: 2,
      edoDocuments: [
        edoDoc(E1, '201/21126982-2332', { ownRecipient: true, contractorId: CONTRACTOR, contractorName: 'ООО КС' }),
        edoDoc(E2, '201/21128196-2'),
      ],
    } as Delivery;
    edoMatchesResponse = { items: [linked(E1, '201/21126982-2332'), linked(E2, '201/21128196-2')] };
    contractResponse = {
      contract: null,
      perDocument: true,
      documents: [],
      edoDocuments: [
        {
          edoMatchId: E1,
          contract: {
            id: '77777777-7777-4777-8777-777777777777',
            onecId: '77777777-7777-4777-8777-777777777778',
            counterpartyName: 'ЭЛЕКТРОТЕХМОНТАЖ АО',
            counterpartyInn: '7716951747',
            name: 'Договор УПД из ЭДО',
            number: '202/ЦМос3/4622-2025-ДОМ56',
            contractDate: '2025-01-09',
            kind: 'supplier',
            objectText: null,
            siteStatus: 'exact',
            siteCodes: ['Д56'],
            missingSince: null,
            linkedAt: '2026-11-18T10:00:00.000Z',
            linkedByName: null,
            supplierMatch: true,
            siteMatch: 'match',
            kindChanged: false,
            missing: false,
          },
        },
      ],
      catalog: { total: 5, importedAt: '2026-11-10T14:13:45.088Z' },
    };
    vi.mocked(api.patch).mockResolvedValue(current);
    renderCard();
    expect(await screen.findByText(/Подрядчик: ООО КС/)).toBeTruthy();
    // Свой договор у первой УПД — чип, у второй своего нет — «+ Договор».
    const chips = await screen.findAllByTestId('contract-chip');
    expect(chips.map((c) => c.textContent)).toEqual([expect.stringContaining('202/ЦМос3/4622-2025-ДОМ56')]);
    expect(await screen.findAllByTestId('document-contract-add')).toHaveLength(1);
    // Признак второй УПД — PATCH на её связь, не на скан.
    const purposeTags = await screen.findAllByText(chipText(/Признак: как у приёмки/));
    fireEvent.click(purposeTags[purposeTags.length - 1]!);
    fireEvent.click(await screen.findByText('2 Реализация'));
    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledWith(`/deliveries/${ID}/edo-matches/${E2}/purpose`, {
        purpose: 'realization',
      }),
    );
    // Выключение: подтверждение считает УПД из ЭДО со своим получателем и договором.
    const label = screen.getByText('Разные получатели по документам');
    fireEvent.click(label.parentElement!.querySelector('[role="switch"]')!);
    expect(await screen.findByText('У 1 документов свой получатель, признак или договор — сбросить?')).toBeTruthy();
  });

  it('смена признака УПД из ЭДО перечитывает строки УПД приёмки: от признака зависят категории («Материалы подрядчика» их скрывают)', async () => {
    authUser.role = 'manager';
    current = {
      ...delivery(3, [], []),
      recipientsPerDocument: true,
      recipientDocumentCount: 2,
      edoDocuments: [edoDoc(E1, '201/21126982-2332'), edoDoc(E2, '201/21128196-2')],
    } as Delivery;
    edoMatchesResponse = { items: [linked(E1, '201/21126982-2332'), linked(E2, '201/21128196-2')] };
    vi.mocked(api.patch).mockResolvedValue(current);
    renderCard();
    const itemsCalls = (matchId: string) =>
      mocks.apiGet.mock.calls.filter(
        ([url]) => url === `/deliveries/${ID}/edo-matches/${matchId}/items`,
      ).length;
    await waitFor(() => {
      expect(itemsCalls(E1)).toBe(1);
      expect(itemsCalls(E2)).toBe(1);
    });

    const purposeTags = await screen.findAllByText(chipText(/Признак: как у приёмки/));
    fireEvent.click(purposeTags[purposeTags.length - 1]!);
    fireEvent.click(await screen.findByText('4 Материалы подрядчика'));
    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledWith(`/deliveries/${ID}/edo-matches/${E2}/purpose`, {
        purpose: 'contractor_materials',
      }),
    );
    // Строки обеих УПД перечитаны: сервер теперь скрывает (или возвращает) категории.
    await waitFor(() => {
      expect(itemsCalls(E1)).toBe(2);
      expect(itemsCalls(E2)).toBe(2);
    });
  });
});

describe('карточка приёмки: признак зависит от получателя', () => {
  it('у подрядчика нет «Свои силы», пятый пункт есть', async () => {
    current = {
      ...delivery(3, []),
      contractorId: CONTRACTOR,
      contractorName: 'ООО «Альфа»',
    } as Delivery;
    renderCard();
    fireEvent.click(await readyPurposeButton());
    const items = (await screen.findAllByRole('menuitem')).map((n) => n.textContent);
    expect(items).toEqual([
      '2 Реализация',
      '3 Давальческий акт',
      '4 Материалы подрядчика',
      '5 Реализация + давальческий',
    ]);
    fireEvent.click(await screen.findByRole('menuitem', { name: /Давальческий акт/ }));
    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledWith(`/deliveries/${ID}/purpose`, {
        purpose: 'tolling_act',
      }),
    );
  });

  it('смена общего признака перечитывает строки УПД из ЭДО приёмки (категории зависят от признака)', async () => {
    const MATCH = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    current = {
      ...delivery(3, []),
      contractorId: CONTRACTOR,
      contractorName: 'ООО «Альфа»',
    } as Delivery;
    edoMatchesResponse = {
      items: [
        {
          id: MATCH,
          documentId: MATCH,
          source: 'export',
          docNumber: '201',
          docDate: '2026-10-29',
          supplierName: null,
          supplierInn: null,
          totalSum: null,
          linkedAt: '2026-11-18T08:25:36.542Z',
          sectionDocumentId: null,
          alsoIn: [],
          alsoInCount: 0,
          operator: 'diadoc',
        },
      ],
    };
    vi.mocked(api.patch).mockResolvedValue({ ...current, purpose: 'contractor_materials' });
    renderCard();
    const itemsUrl = `/deliveries/${ID}/edo-matches/${MATCH}/items`;
    const itemsCalls = () => mocks.apiGet.mock.calls.filter(([url]) => url === itemsUrl).length;
    await waitFor(() => expect(itemsCalls()).toBe(1));

    fireEvent.click(await readyPurposeButton());
    fireEvent.click(await screen.findByRole('menuitem', { name: /Материалы подрядчика/ }));
    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledWith(`/deliveries/${ID}/purpose`, {
        purpose: 'contractor_materials',
      }),
    );
    await waitFor(() => expect(itemsCalls()).toBe(2));
  });

  it('без получателя доступны все пять пунктов', async () => {
    current = delivery(3, []);
    renderCard();
    fireEvent.click(await readyPurposeButton());
    const items = (await screen.findAllByRole('menuitem')).map((n) => n.textContent);
    expect(items[0]).toBe('1 Свои силы');
    expect(items).toHaveLength(5);
  });

  // Два сценария ниже — прежний режим «получатель до Сохранить»: он остаётся у
  // роли без возможности operations.edit.recipient (новый режим «сразу» —
  // KppPage.recipient.test.tsx).
  it('без права «получатель сразу»: МОЛ выбран, но не сохранён — признак можно выбрать до сохранения', async () => {
    mocks.deniedCapabilities.add('operations.edit.recipient');
    authUser.role = 'manager';
    current = { ...delivery(3, []), purpose: 'realization' } as Delivery;
    mocks.flushMutation.mockResolvedValue({ outcome: 'queued' });
    renderCard();
    expect((await readyPurposeButton()).textContent).toContain('Реализация');

    fireEvent.click(await screen.findByText('Получатель:'));
    const popover = (await screen.findByText('МОЛ')).closest('.ant-popover') as HTMLElement;
    fireEvent.click(within(popover).getByText('МОЛ'));
    const box = await within(popover).findByRole('combobox');
    fireEvent.mouseDown(box);
    fireEvent.click(await screen.findByTitle('Иванов Иван Иванович'));

    await waitFor(async () => {
      const btn = (await purposeButton()) as HTMLButtonElement;
      expect(btn.disabled).toBe(false);
      expect(btn.textContent).toContain('Свои силы');
    });
    fireEvent.click(await purposeButton());
    fireEvent.click(await screen.findByRole('menuitem', { name: /Давальческий акт/ }));
    expect((await purposeButton()).textContent).toContain('Давальческий акт');
    expect(api.patch).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() =>
      expect(mocks.applyLocalEdit).toHaveBeenCalledWith(
        ID,
        expect.objectContaining({
          recipientMolId: MOL,
          contractorId: null,
          purpose: 'tolling_act',
        }),
      ),
    );
  });

  it('без права «получатель сразу»: после выбора подрядчика признак доступен сразу и сохраняется вместе с ним', async () => {
    mocks.deniedCapabilities.add('operations.edit.recipient');
    authUser.role = 'manager';
    current = { ...delivery(3, []), purpose: 'own_forces' } as Delivery;
    mocks.apiPost.mockResolvedValue({ id: CONTRACTOR, name: 'ООО «Альфа»' });
    mocks.flushMutation.mockResolvedValue({ outcome: 'queued' });
    renderCard();
    await readyPurposeButton();

    fireEvent.click(await screen.findByText('Получатель:'));
    const popover = (await screen.findByText('Подрядчик')).closest('.ant-popover') as HTMLElement;
    const box = await within(popover).findByRole('combobox');
    fireEvent.mouseDown(box);
    fireEvent.click(await screen.findByTitle(/ООО «Альфа»/));
    await waitFor(async () => expect((await purposeButton()).textContent).toContain('—'));

    const btn = (await purposeButton()) as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    expect(btn.textContent).toContain('—');
    fireEvent.click(btn);
    const options = (await screen.findAllByRole('menuitem')).map((n) => n.textContent);
    expect(options).not.toContain('1 Свои силы');
    fireEvent.click(await screen.findByRole('menuitem', { name: /Реализация \+ давальческий/ }));
    expect((await purposeButton()).textContent).toContain('Реализация + давальческий');
    expect(api.patch).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() =>
      expect(mocks.applyLocalEdit).toHaveBeenCalledWith(
        ID,
        expect.objectContaining({
          contractorId: CONTRACTOR,
          recipientMolId: null,
          purpose: 'realization_tolling',
        }),
      ),
    );
  });
});
