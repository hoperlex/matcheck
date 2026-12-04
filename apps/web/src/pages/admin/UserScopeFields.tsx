import { Form, Select } from 'antd';
import type { CustomerCounterparty, Site, UserRole } from '@matcheck/contracts';
import { roleLabel } from '../../shared/constants/roleLabels';

// Список ролей выбора. Дубль UserRoleSchema: компилятор его не сверяет, а
// typecheck веба сейчас не проверяет файлы вовсе (корневой tsconfig с
// files: []), поэтому полноту стережёт roleLabels.test.ts.
export const USER_ROLES: UserRole[] = [
  'admin',
  'manager',
  'inspector_kpp',
  'contractor',
  'monitor',
  'observer',
];

// ИНН считаем валидным, если после удаления нецифр остаётся непустая
// не-нулевая строка. Подрядчик без валидного ИНН → скоуп по ИНН вернёт пусто,
// поэтому такие записи справочника нельзя выбирать при назначении.
export function hasValidInn(inn: string | null | undefined): boolean {
  const digits = (inn ?? '').replace(/[^0-9]/g, '');
  return digits.length > 0 && !/^0+$/.test(digits);
}

/** Роль и то, что от неё зависит: объект инспектора, объекты наблюдателя, подрядчик. */
export type UserScopeValue = {
  role: UserRole;
  siteId: string | null;
  siteIds: string[];
  contractorCustomerId: string | null;
};

/**
 * Поля «Роль / Объект / Объекты / Подрядчик» — общие для карточки
 * пользователя (UserEditModal) и «Создать пользователя» по заявке на доступ
 * (AccessRequests). Внутри antd Form layout="vertical".
 */
export function UserScopeFields({
  value,
  onChange,
  sites,
  customerCps,
  roles = USER_ROLES,
}: {
  value: UserScopeValue;
  onChange: (next: UserScopeValue) => void;
  sites: Site[];
  customerCps: CustomerCounterparty[];
  roles?: UserRole[];
}) {
  const { role, siteId, siteIds, contractorCustomerId } = value;
  const set = (patch: Partial<UserScopeValue>) => onChange({ ...value, ...patch });
  return (
    <>
      <Form.Item label="Роль">
        <Select<UserRole>
          value={role}
          onChange={(v) => set({ role: v })}
          aria-label="Роль"
          options={roles.map((r) => ({ value: r, label: roleLabel(r) }))}
        />
      </Form.Item>
      {role === 'inspector_kpp' && (
        <Form.Item label="Объект">
          <Select<string>
            value={siteId ?? undefined}
            onChange={(v) => set({ siteId: v ?? null })}
            placeholder="Не назначен"
            showSearch
            optionFilterProp="label"
            allowClear
            options={sites.map((s) => ({ value: s.id, label: `${s.code} · ${s.name}` }))}
          />
        </Form.Item>
      )}
      {role === 'observer' && (
        <Form.Item
          label="Объекты"
          help="Наблюдатель видит данные только этих объектов; без объектов — не видит ничего. После смены объектов ему нужно войти заново."
        >
          <Select<string[]>
            mode="multiple"
            value={siteIds}
            onChange={(v) => set({ siteIds: v })}
            placeholder="Не назначены"
            showSearch
            optionFilterProp="label"
            aria-label="Объекты наблюдателя"
            options={[
              ...sites.map((s) => ({ value: s.id, label: `${s.code} · ${s.name}` })),
              ...siteIds
                .filter((id) => !sites.some((s) => s.id === id))
                .map((id) => ({ value: id, label: `неактивный объект ${id.slice(0, 8)}` })),
            ]}
          />
        </Form.Item>
      )}
      {role === 'contractor' && (
        <Form.Item
          label="Подрядчик"
          help="Записи без ИНН недоступны — по ИНН строится область видимости."
        >
          <Select<string>
            value={contractorCustomerId ?? undefined}
            onChange={(v) => set({ contractorCustomerId: v ?? null })}
            placeholder="Не назначен"
            showSearch
            optionFilterProp="label"
            allowClear
            options={customerCps.map((c) => ({
              value: c.id,
              label: `${c.name} · ИНН ${c.inn || '—'}`,
              disabled: !hasValidInn(c.inn),
            }))}
          />
        </Form.Item>
      )}
    </>
  );
}
