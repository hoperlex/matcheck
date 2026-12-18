// @vitest-environment jsdom
/**
 * Привязка учётки (склады Э5): роль «Пользователь» — «Это МОЛ» или «Это подрядчик»,
 * менеджеру — необязательная запись МОЛ. Что уходит на сервер и как выбор вида
 * сбрасывает другую привязку (сервер отвергает две сразу).
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UserRoleSchema } from '@matcheck/contracts';
import type * as ApiModule from '../../services/api';

const apiGet = vi.fn(async () => ({
  items: [
    { id: '11111111-1111-1111-1111-111111111111', fullName: 'Кенгашев Улмас' },
    { id: '22222222-2222-2222-2222-222222222222', fullName: 'Студзинский' },
  ],
  total: 2,
}));

vi.mock('../../services/api', async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return { ...actual, api: { get: apiGet, post: vi.fn(), delete: vi.fn(), patch: vi.fn() } };
});

const { UserScopeFields, holderBindingsFor, bindingErrorText, USER_ROLES } = await import(
  './UserScopeFields'
);
const { ApiError } = await import('../../services/api');

const MOL = '11111111-1111-1111-1111-111111111111';
const CC = '33333333-3333-3333-3333-333333333333';
const base = { siteId: null, siteIds: [] as string[] };

afterEach(() => cleanup());

describe('holderBindingsFor', () => {
  it('Пользователю уходят обе привязки (одна из них null)', () => {
    expect(
      holderBindingsFor({ ...base, role: 'member', responsiblePersonId: MOL, contractorCustomerId: null }),
    ).toEqual({ responsiblePersonId: MOL, contractorCustomerId: null });
    expect(
      holderBindingsFor({ ...base, role: 'member', responsiblePersonId: null, contractorCustomerId: CC }),
    ).toEqual({ responsiblePersonId: null, contractorCustomerId: CC });
  });

  it('менеджеру — только МОЛ, подрядчику — только подрядчик, остальным — ничего', () => {
    const v = { ...base, responsiblePersonId: MOL, contractorCustomerId: CC };
    expect(holderBindingsFor({ ...v, role: 'manager' })).toEqual({
      responsiblePersonId: MOL,
      contractorCustomerId: null,
    });
    expect(holderBindingsFor({ ...v, role: 'contractor' })).toEqual({
      responsiblePersonId: null,
      contractorCustomerId: CC,
    });
    expect(holderBindingsFor({ ...v, role: 'inspector_kpp' })).toEqual({
      responsiblePersonId: null,
      contractorCustomerId: null,
    });
  });
});

describe('bindingErrorText', () => {
  it('текст сервера для ошибок привязки, иначе null', () => {
    expect(bindingErrorText(new ApiError(409, 'mol_taken', 'Запись МОЛ «X» уже привязана'))).toBe(
      'Запись МОЛ «X» уже привязана',
    );
    expect(bindingErrorText(new ApiError(409, 'email_taken', 'занято'))).toBeNull();
    expect(bindingErrorText(new Error('x'))).toBeNull();
  });
});

describe('UserScopeFields', () => {
  const renderFields = (value: Parameters<typeof UserScopeFields>[0]['value'], onChange = vi.fn()) => {
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <UserScopeFields value={value} onChange={onChange} sites={[]} customerCps={[]} />
      </QueryClientProvider>,
    );
    return onChange;
  };

  it('роль «Пользователь» есть в списке ролей', () => {
    expect(USER_ROLES).toContain('member');
  });

  it('список ролей — ровно роли контракта: новая роль не потеряется в выборе', () => {
    // Этим списком пользуются окно «Редактирование», одобрение заявки и таблица
    // «Пользователи». Таблица раньше держала свою копию, и «Пользователь» в неё
    // не попал.
    expect([...USER_ROLES].sort()).toEqual([...UserRoleSchema.options].sort());
  });

  it('у Пользователя-МОЛ «Это подрядчик» сбрасывает запись МОЛ', () => {
    const onChange = renderFields({
      ...base,
      role: 'member',
      responsiblePersonId: MOL,
      contractorCustomerId: null,
    });
    expect(screen.getByText('Чьи материалы ему видны')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Это подрядчик'));
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ role: 'member', responsiblePersonId: null }),
    );
  });

  it('у Пользователя-подрядчика «Это МОЛ» сбрасывает подрядчика', () => {
    const onChange = renderFields({
      ...base,
      role: 'member',
      responsiblePersonId: null,
      contractorCustomerId: CC,
    });
    fireEvent.click(screen.getByLabelText('Это МОЛ'));
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ role: 'member', contractorCustomerId: null }),
    );
  });

  it('у менеджера — необязательное поле МОЛ, у инспектора — нет', () => {
    renderFields({ ...base, role: 'manager', responsiblePersonId: null, contractorCustomerId: null });
    expect(screen.getByText('МОЛ («Мои материалы»)')).toBeTruthy();
    cleanup();
    renderFields({ ...base, role: 'inspector_kpp', responsiblePersonId: null, contractorCustomerId: null });
    expect(screen.queryByText('МОЛ («Мои материалы»)')).toBeNull();
  });
});
