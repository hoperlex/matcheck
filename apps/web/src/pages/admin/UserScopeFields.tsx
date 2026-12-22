import { useState } from 'react';
import { Button, Form, Input, Modal, Radio, Select, message } from 'antd';
import { PlusOutlined } from '@ant-design/icons';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type {
  CustomerCounterparty,
  ResponsiblePersonCreateResponse,
  Site,
  UserRole,
} from '@matcheck/contracts';
import { api, ApiError } from '../../services/api';
import { ResponsiblePersonSelect } from '../../components/ResponsiblePersonSelect';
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
  'member',
];

// ИНН считаем валидным, если после удаления нецифр остаётся непустая
// не-нулевая строка. Подрядчик без валидного ИНН → скоуп по ИНН вернёт пусто,
// поэтому такие записи справочника нельзя выбирать при назначении.
export function hasValidInn(inn: string | null | undefined): boolean {
  const digits = (inn ?? '').replace(/[^0-9]/g, '');
  return digits.length > 0 && !/^0+$/.test(digits);
}

/**
 * Роль и то, что от неё зависит: объект инспектора, объекты наблюдателя, подрядчик,
 * запись МОЛ (Пользователь-МОЛ и менеджер — «Мои материалы»).
 */
export type UserScopeValue = {
  role: UserRole;
  siteId: string | null;
  siteIds: string[];
  contractorCustomerId: string | null;
  responsiblePersonId: string | null;
};

/**
 * Привязки, которые уходят на сервер для итоговой роли. Пользователю — обе
 * (одна из них null): сервер отвергает две сразу, а «перевести с МОЛ на подрядчика»
 * без явного null у прежней привязки было бы ровно таким случаем.
 */
export function holderBindingsFor(v: UserScopeValue): {
  contractorCustomerId: string | null;
  responsiblePersonId: string | null;
} {
  if (v.role === 'member') {
    return { contractorCustomerId: v.contractorCustomerId, responsiblePersonId: v.responsiblePersonId };
  }
  return {
    contractorCustomerId: v.role === 'contractor' ? v.contractorCustomerId : null,
    responsiblePersonId: v.role === 'manager' ? v.responsiblePersonId : null,
  };
}

/** Текст ошибки привязки с сервера (409 «запись МОЛ занята», 400 «без привязки»). */
const BINDING_ERRORS = new Set(['mol_taken', 'binding_required', 'binding_conflict', 'mol_not_available']);

export function bindingErrorText(err: unknown): string | null {
  if (!(err instanceof ApiError)) return null;
  return BINDING_ERRORS.has(err.code) ? err.message : null;
}

/** «+ Добавить в справочник МОЛ»: тот же путь, что в Справочники → МОЛ (дубль ФИО вернёт ту же запись). */
function AddMolButton({ onCreated }: { onCreated: (id: string) => void }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [fullName, setFullName] = useState('');
  const create = useMutation({
    mutationFn: (name: string) =>
      api.post<ResponsiblePersonCreateResponse>('/responsible-persons', { fullName: name }),
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: ['responsible-persons'] });
      if (res.outcome === 'existing') message.info(`Уже есть в справочнике: ${res.fullName}`);
      else message.success(`Добавлен МОЛ «${res.fullName}»`);
      onCreated(res.id);
      setOpen(false);
      setFullName('');
    },
    onError: (err: Error) => message.error(err.message),
  });
  return (
    <>
      <Button type="link" size="small" icon={<PlusOutlined />} onClick={() => setOpen(true)} style={{ paddingInline: 0 }}>
        Добавить в справочник МОЛ
      </Button>
      <Modal
        open={open}
        title="Новый МОЛ"
        okText="Добавить"
        cancelText="Отмена"
        onCancel={() => setOpen(false)}
        okButtonProps={{ disabled: fullName.trim().length === 0, loading: create.isPending }}
        onOk={() => create.mutate(fullName.trim())}
        destroyOnClose
      >
        <Form layout="vertical">
          <Form.Item label="ФИО" help="Если такой МОЛ уже есть в справочнике, будет выбран он.">
            <Input
              autoFocus
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              placeholder="Иванов Иван Иванович"
              maxLength={200}
              aria-label="ФИО нового МОЛ"
            />
          </Form.Item>
        </Form>
      </Modal>
    </>
  );
}

/**
 * Поля «Роль / Объект / Объекты / Подрядчик / МОЛ» — общие для карточки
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
  const { role, siteId, siteIds, contractorCustomerId, responsiblePersonId } = value;
  const set = (patch: Partial<UserScopeValue>) => onChange({ ...value, ...patch });
  // Пользователь — МОЛ или подрядчик; выбор вида сбрасывает другую привязку.
  const [memberKind, setMemberKind] = useState<'mol' | 'contractor'>(
    contractorCustomerId && !responsiblePersonId ? 'contractor' : 'mol',
  );

  const contractorSelect = (
    <Select<string>
      value={contractorCustomerId ?? undefined}
      onChange={(v) => set({ contractorCustomerId: v ?? null })}
      placeholder="Не назначен"
      showSearch
      optionFilterProp="label"
      allowClear
      aria-label="Подрядчик"
      options={customerCps.map((c) => ({
        value: c.id,
        label: `${c.name} · ИНН ${c.inn || '—'}`,
        disabled: !hasValidInn(c.inn),
      }))}
    />
  );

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
          {contractorSelect}
        </Form.Item>
      )}
      {role === 'member' && (
        <>
          <Form.Item
            label="Чьи материалы ему видны"
            help="Пользователь видит только «Мои материалы» этого МОЛ или подрядчика. После смены ему нужно войти заново."
          >
            <Radio.Group
              value={memberKind}
              onChange={(e) => {
                const kind = e.target.value as 'mol' | 'contractor';
                setMemberKind(kind);
                set(kind === 'mol' ? { contractorCustomerId: null } : { responsiblePersonId: null });
              }}
              aria-label="Вид привязки"
              options={[
                { value: 'mol', label: 'Это МОЛ' },
                { value: 'contractor', label: 'Это подрядчик' },
              ]}
            />
          </Form.Item>
          {memberKind === 'mol' ? (
            <Form.Item label="МОЛ" help="Одна запись МОЛ — одна учётка.">
              <ResponsiblePersonSelect
                value={responsiblePersonId}
                onChange={(id) => set({ responsiblePersonId: id })}
                placeholder="Найти по ФИО"
              />
              <AddMolButton onCreated={(id) => set({ responsiblePersonId: id })} />
            </Form.Item>
          ) : (
            <Form.Item label="Подрядчик" help="К одному подрядчику можно привязать несколько учёток.">
              {contractorSelect}
            </Form.Item>
          )}
        </>
      )}
      {role === 'manager' && (
        <Form.Item
          label="МОЛ («Мои материалы»)"
          help="Необязательно: менеджер, который сам числится МОЛ, увидит свои материалы."
        >
          <ResponsiblePersonSelect
            value={responsiblePersonId}
            onChange={(id) => set({ responsiblePersonId: id })}
            placeholder="Не привязан"
          />
        </Form.Item>
      )}
    </>
  );
}
