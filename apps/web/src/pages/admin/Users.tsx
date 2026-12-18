import { useMemo, useState } from 'react';
import {
  Alert,
  Button,
  Form,
  Input,
  Modal,
  Popconfirm,
  Select,
  Switch,
  Tag,
  Tooltip,
  Typography,
  Space,
  message,
} from 'antd';
import {
  EditOutlined,
  LinkOutlined,
  PhoneOutlined,
  PlusOutlined,
  SearchOutlined,
} from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  AdminUserDto,
  CustomerCounterparty,
  PasswordResetState,
  PasswordResetStateListResponse,
  Site,
  TabletUserCreateBody,
  UserAdminPatch,
  UserDto,
  UserRole,
} from '@matcheck/contracts';
import { api, ApiError } from '../../services/api';
import { localizeApiError } from '../../services/errorMessages';
import { IDENTITY_REQUESTS_KEY } from '../../services/identityRequests';
import { ResponsiveTable } from '../../shared/ui/ResponsiveTable';
import { StickyPageHeader } from '../../shared/ui/StickyPageHeader';
import { roleLabel } from '../../shared/constants/roleLabels';
import { UserEditModal } from './UserEditModal';
import { ObserverSitesSelect } from './ObserverSitesSelect';
import { PasswordResetLinkModal } from './PasswordResetLinkModal';
import { formatDateRu, formatDateTimeRu } from '../../shared/utils/formatRu';
import { usePermissions } from '../../shared/hooks/usePermissions';
import { useUrlParam } from '../../shared/hooks/useUrlParam';

// Список ролей выбора. Дубль UserRoleSchema: компилятор его не сверяет, а
// typecheck веба сейчас не проверяет файлы вовсе (корневой tsconfig с
// files: []), поэтому полноту стережёт roleLabels.test.ts.
const roles: UserRole[] = [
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
function hasValidInn(inn: string | null | undefined): boolean {
  const digits = (inn ?? '').replace(/[^0-9]/g, '');
  return digits.length > 0 && !/^0+$/.test(digits);
}

/**
 * Строка списка. Старый API отдавал UserDto без полей единого входа — тогда
 * связи нет, а парольные действия доступны, как раньше.
 */
type UserRow = UserDto & Partial<Pick<AdminUserDto, 'sso' | 'passwordLogin'>>;

/** Есть ли у пользователя вход по паролю в текущем режиме. */
function hasPasswordLogin(u: UserRow): boolean {
  return u.passwordLogin !== false;
}

function ssoSourceLabel(sso: NonNullable<AdminUserDto['sso']>): string {
  if (sso.autoLinked || sso.source === 'email') return 'авто по почте';
  if (sso.source === 'request') return 'по заявке';
  return 'вручную';
}

export default function AdminUsersPage() {
  const qc = useQueryClient();
  // Страницу можно выдать на просмотр (admin.users:view), а правку — нельзя:
  // admin.users:edit|delete в NEVER_GRANTABLE, потому что через PATCH
  // пользователя выдаётся роль admin. Значит режим «только смотрю» здесь не
  // экзотика, а штатное состояние для всех, кроме администратора, и контролы
  // обязаны его отражать — иначе каждый из них ответит 403.
  const { can } = usePermissions();
  const canEditUsers = can('admin.users', 'edit');
  const [editing, setEditing] = useState<UserRow | null>(null);
  const [resetFor, setResetFor] = useState<UserDto | null>(null);
  const [creatingTablet, setCreatingTablet] = useState(false);
  // Поиск — client-side: бэк /admin/users отдаёт плоский UserDto[] без
  // пагинации, на проде типично ~40-50 пользователей. Server-side q-фильтр
  // тут — overkill: лишний round-trip без выгоды по производительности.
  // Поиск — в адресе: переживает переключение вкладок и уход из раздела.
  const [search, setSearch] = useUrlParam('q');
  const list = useQuery({
    queryKey: ['admin', 'users'],
    queryFn: () => api.get<UserRow[]>('/admin/users'),
  });
  // toLocaleLowerCase('ru') корректно опускает кириллицу (включая Ё→ё)
  // в отличие от обычного toLowerCase(), который для русского работает
  // через generic Unicode-таблицу и в edge-case'ах даёт другую раскладку.
  // Поиск по email и ФИО — substring, без учёта регистра.
  const filteredItems = useMemo(() => {
    const all = list.data ?? [];
    const q = search.trim().toLocaleLowerCase('ru');
    if (!q) return all;
    return all.filter((u) => {
      const email = u.email.toLocaleLowerCase('ru');
      const name = (u.fullName ?? '').toLocaleLowerCase('ru');
      return email.includes(q) || name.includes(q);
    });
  }, [list.data, search]);
  const sitesQuery = useQuery({
    queryKey: ['sites', 'active'],
    queryFn: () => api.get<{ items: Site[]; total: number }>('/sites?activeOnly=true&limit=500'),
  });
  const sites = sitesQuery.data?.items ?? [];
  // Справочник контрагентов-подрядчиков заказчика — для привязки роли contractor.
  const customerCpQuery = useQuery({
    queryKey: ['customer-counterparties', 'all'],
    queryFn: () =>
      api.get<{ items: CustomerCounterparty[]; total: number }>(
        '/customer-counterparties?limit=5000',
      ),
  });
  const customerCps = customerCpQuery.data?.items ?? [];
  // Записи МОЛ — подпись привязки Пользователя и менеджера (тот же ключ кэша, что у выбора МОЛ).
  const molQuery = useQuery({
    queryKey: ['responsible-persons', 'active'],
    queryFn: () =>
      api.get<{ items: { id: string; fullName: string }[]; total: number }>(
        '/responsible-persons?activeOnly=true&limit=500',
      ),
  });
  const molName = (id: string) =>
    molQuery.data?.items.find((m) => m.id === id)?.fullName ?? 'МОЛ в архиве';
  /** Чьи материалы видит учётка: «МОЛ: …» или «Подрядчик: …»; null — не привязана. */
  const holderLabel = (row: UserDto): string | null => {
    if (row.responsiblePersonId) return `МОЛ: ${molName(row.responsiblePersonId)}`;
    if (row.role === 'member' && row.contractorCustomerId) {
      const cp = customerCps.find((c) => c.id === row.contractorCustomerId);
      return `Подрядчик: ${cp?.name ?? '—'}`;
    }
    return null;
  };
  // Состояние сброса пароля: заявки от людей и выданные ссылки. Намеренно
  // отдельным запросом, а не полями в UserDto — тот DTO ходит в мобильное
  // приложение, и админская механика ему не нужна. Ни токенов, ни URL здесь
  // нет: только метаданные, ссылку отдаёт reveal по одной.
  const resetsQuery = useQuery({
    queryKey: ['admin', 'password-resets'],
    queryFn: () => api.get<PasswordResetStateListResponse>('/admin/password-resets'),
  });
  const resetByUser = useMemo(() => {
    const map = new Map<string, PasswordResetState>();
    for (const item of resetsQuery.data?.items ?? []) map.set(item.userId, item);
    return map;
  }, [resetsQuery.data]);
  const patch = useMutation({
    mutationFn: ({ id, body }: { id: string; body: UserAdminPatch }) =>
      api.patch(`/admin/users/${id}`, body),
    onSuccess: () => {
      message.success('Сохранено');
      void qc.invalidateQueries({ queryKey: ['admin', 'users'] });
    },
    onError: (err: Error) => message.error(err.message),
  });
  // «Отвязать» единый вход: связь снимается, сессии su10 гаснут, заявка
  // возвращается в «Ожидают»; автоматически учётка больше не привяжется.
  const unlinkSso = useMutation({
    mutationFn: (id: string) => api.delete<{ ok: true }>(`/admin/users/${id}/identity`),
    onSuccess: () => {
      message.success('Единый вход отвязан');
      void qc.invalidateQueries({ queryKey: ['admin', 'users'] });
      void qc.invalidateQueries({ queryKey: IDENTITY_REQUESTS_KEY });
    },
    onError: (err: Error) => message.error(localizeApiError(err, err.message)),
  });

  const ssoCell = (row: UserRow) => {
    if (row.sso) {
      return (
        <Space size={4} wrap>
          <Tooltip
            title={
              row.sso.lastLoginAt
                ? `Последний вход через su10: ${formatDateTimeRu(row.sso.lastLoginAt)}`
                : 'Через su10 ещё не входил(а)'
            }
          >
            <Tag color="green" style={{ marginInlineEnd: 0 }}>
              ✓ связан ({ssoSourceLabel(row.sso)} {formatDateRu(row.sso.linkedAt)})
            </Tag>
          </Tooltip>
          {canEditUsers ? (
            <Popconfirm
              title="Отвязать единый вход?"
              description="Сессии su10 этого пользователя завершатся. Автоматически учётка больше не привяжется — только вручную в «Заявках на доступ»."
              okText="Отвязать"
              cancelText="Отмена"
              okButtonProps={{ danger: true }}
              onConfirm={() => unlinkSso.mutate(row.id)}
            >
              <Button
                size="small"
                type="link"
                danger
                loading={unlinkSso.isPending && unlinkSso.variables === row.id}
              >
                Отвязать
              </Button>
            </Popconfirm>
          ) : null}
        </Space>
      );
    }
    if (!hasPasswordLogin(row)) {
      return (
        <Tooltip title="Пароль офиса отключён: вход только через su10. Привяжите учётку в «Заявках на доступ».">
          <Tag color="orange">не связан, входа нет</Tag>
        </Tooltip>
      );
    }
    return (
      <Typography.Text type="secondary">
        {row.passwordLogin === true && row.role === 'inspector_kpp' ? 'планшет, пароль' : 'пароль'}
      </Typography.Text>
    );
  };

  const PhoneCell = ({ row }: { row: UserDto }) => {
    // Локальный draft, чтобы не дёргать PATCH при каждом нажатии клавиши.
    // Шлём изменение только на blur/Enter и только если значение реально
    // отличается от серверного (после trim). Пустая строка — это null,
    // мобила различает «нет контакта» именно по null.
    const [draft, setDraft] = useState<string>(row.phone ?? '');
    const commit = () => {
      const next = draft.trim();
      const cur = (row.phone ?? '').trim();
      if (next === cur) return;
      patch.mutate({ id: row.id, body: { phone: next.length > 0 ? next : null } });
    };
    return (
      <Input
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onPressEnter={(e) => (e.target as HTMLInputElement).blur()}
        placeholder="+7 …"
        allowClear
        disabled={!canEditUsers}
        // Ширину задаёт колонка: с фиксированной шириной контрол вылезал за
        // её границу и обрезался на стыке ячеек.
        style={{ width: '100%' }}
        prefix={<PhoneOutlined style={{ color: '#bfbfbf' }} />}
      />
    );
  };

  const renderSiteCell = (row: UserDto) => {
    if (row.role === 'observer') {
      return (
        <ObserverSitesSelect
          value={row.siteIds ?? []}
          sites={sites}
          loading={sitesQuery.isLoading}
          disabled={!canEditUsers}
          onCommit={(siteIds) =>
            patch.mutate(
              { id: row.id, body: { siteIds } },
              {
                onSuccess: () =>
                  message.info('Объекты наблюдателя сохранены — ему нужно войти заново'),
              },
            )
          }
        />
      );
    }
    if (row.role !== 'inspector_kpp') {
      return <Typography.Text type="secondary">—</Typography.Text>;
    }
    return (
      <Select<string>
        value={row.siteId ?? undefined}
        style={{ width: '100%' }}
        placeholder="Не назначен"
        showSearch
        optionFilterProp="label"
        loading={sitesQuery.isLoading}
        disabled={!canEditUsers}
        onChange={(v) => patch.mutate({ id: row.id, body: { siteId: v ?? null } })}
        options={sites.map((s) => ({ value: s.id, label: `${s.code} · ${s.name}` }))}
      />
    );
  };

  // Селект подрядчика — только для роли contractor (аналог renderSiteCell).
  // Записи справочника без валидного ИНН задизейблены: скоуп по ИНН вернёт
  // пусто, подрядчик увидел бы пустоту.
  const renderContractorCell = (row: UserDto) => {
    // Пользователь и менеджер с записью МОЛ: привязка — текстом, меняется в окне правки
    // (у Пользователя она одна из двух, и сервер сверяет обе сразу).
    if (row.role === 'member' || row.role === 'manager') {
      const label = holderLabel(row);
      if (label) return <Typography.Text>{label}</Typography.Text>;
      return row.role === 'member' ? (
        <Tag color="orange">не привязан</Tag>
      ) : (
        <Typography.Text type="secondary">—</Typography.Text>
      );
    }
    if (row.role !== 'contractor') {
      return <Typography.Text type="secondary">—</Typography.Text>;
    }
    return (
      <Select<string>
        value={row.contractorCustomerId ?? undefined}
        style={{ width: '100%' }}
        placeholder="Не назначен"
        showSearch
        optionFilterProp="label"
        loading={customerCpQuery.isLoading}
        disabled={!canEditUsers}
        onChange={(v) => patch.mutate({ id: row.id, body: { contractorCustomerId: v ?? null } })}
        options={customerCps.map((c) => ({
          value: c.id,
          label: `${c.name} · ИНН ${c.inn || '—'}`,
          disabled: !hasValidInn(c.inn),
        }))}
      />
    );
  };

  return (
    <StickyPageHeader
      header={
        <Space style={{ width: '100%', justifyContent: 'space-between' }} wrap size={[16, 8]}>
          <Typography.Title level={3} style={{ margin: 0 }}>
            Пользователи
          </Typography.Title>
          <Space wrap>
            <Input
              placeholder="Поиск по email или ФИО"
              allowClear
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              prefix={<SearchOutlined style={{ color: '#bfbfbf' }} />}
              style={{ width: 320, maxWidth: '100%' }}
              // Иначе браузер принимает поле за «логин» и автозаполняет его
              // email-ом текущего аккаунта (триггерится autofill пароля рядом).
              autoComplete="off"
              name="user-search"
            />
            {/* Своя регистрация закрывается вместе с паролем офиса, поэтому
                инспекторов КПП (вход по паролю с планшета) заводит админ. */}
            {canEditUsers ? (
              <Button icon={<PlusOutlined />} onClick={() => setCreatingTablet(true)}>
                Пользователь планшета
              </Button>
            ) : null}
          </Space>
        </Space>
      }
    >
      {list.isError && (
        // Иначе упавший GET показывал бы пустую таблицу «Нет данных», неотличимо
        // от отсутствия пользователей (симптом «зависшего» раздела при сбое сети).
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 12 }}
          message="Не удалось загрузить пользователей"
          action={
            <Button size="small" onClick={() => void list.refetch()}>
              Повторить
            </Button>
          }
        />
      )}
      <ResponsiveTable<UserRow>
        items={filteredItems}
        loading={list.isLoading}
        rowKey="id"
        numbered
        // Колонок одиннадцать; на 1024-1366px без минимальной ширины они
        // сжимаются до нечитаемых 60px. Скроллим саму таблицу, а не страницу.
        scrollX={1440}
        // Список пользователей приходит целиком, поиск — на клиенте.
        // В ячейках контролы, поэтому значения фильтров заданы явно (tools).
        autoColumnTools={{ total: filteredItems.length }}
        columns={[
          { title: 'Email', dataIndex: 'email' },
          {
            title: 'Роль',
            dataIndex: 'role',
            render: (r: UserRole, row: UserDto) => (
              <Select
                value={r}
                style={{ width: '100%' }}
                disabled={!canEditUsers}
                onChange={(v) => patch.mutate({ id: row.id, body: { role: v } })}
                options={roles.map((rl) => ({ value: rl, label: roleLabel(rl) }))}
              />
            ),
            tools: { text: (row) => roleLabel(row.role) },
          },
          {
            title: 'Объект',
            dataIndex: 'siteId',
            render: (_: unknown, row: UserDto) => renderSiteCell(row),
            tools: {
              text: (row) => {
                if (row.role === 'observer') {
                  const codes = (row.siteIds ?? [])
                    .map((id) => sites.find((x) => x.id === id)?.code ?? null)
                    .filter((c): c is string => !!c);
                  return codes.length > 0 ? codes.join(', ') : null;
                }
                if (row.role !== 'inspector_kpp' || !row.siteId) return null;
                const s = sites.find((x) => x.id === row.siteId);
                return s ? `${s.code} · ${s.name}` : null;
              },
            },
          },
          {
            title: 'Подрядчик / МОЛ',
            dataIndex: 'contractorCustomerId',
            render: (_: unknown, row: UserDto) => renderContractorCell(row),
            tools: {
              text: (row) =>
                row.role === 'contractor'
                  ? (customerCps.find((c) => c.id === row.contractorCustomerId)?.name ?? null)
                  : holderLabel(row),
            },
          },
          {
            title: 'Единый вход',
            key: 'sso',
            width: 200,
            render: (_: unknown, row: UserRow) => ssoCell(row),
            tools: {
              text: (row) =>
                row.sso ? 'связан' : hasPasswordLogin(row) ? 'пароль' : 'не связан, входа нет',
            },
          },
          {
            title: 'Активен',
            dataIndex: 'isActive',
            // Ширина под подпись со стрелкой и воронкой в одну строку.
            width: 130,
            render: (a: boolean, row: UserDto) => (
              <Switch
                checked={a}
                disabled={!canEditUsers}
                onChange={(v) => patch.mutate({ id: row.id, body: { isActive: v } })}
              />
            ),
            tools: { text: (row) => (row.isActive ? 'Да' : 'Нет') },
          },
          {
            // Без render в ячейку попадала сырая ISO-строка вида
            // «2026-08-12T07:31:53.178Z» — обрезанная по ширине колонки и
            // нечитаемая. Время локальное: сервер пишет UTC, админ смотрит
            // московское.
            title: 'Создан',
            dataIndex: 'createdAt',
            width: 140,
            render: (v: string | null) => formatDateTimeRu(v),
          },
          {
            title: 'Контакт',
            key: 'phone',
            render: (_: unknown, row: UserDto) => <PhoneCell row={row} />,
            tools: { text: (row) => row.phone },
          },
          {
            title: 'ФИО',
            dataIndex: 'fullName',
            render: (v: string | null) => v ?? '—',
          },
          {
            title: 'Действия',
            key: 'actions',
            width: 90,
            align: 'right' as const,
            render: (_: unknown, row: UserRow) => {
              const reset = resetByUser.get(row.id);
              // Обе кнопки ведут к правке (ссылка на смену пароля — это
              // POST .../password-reset-link). Без права их не рисуем вовсе:
              // задизейбленная иконка без подписи выглядит как сбой, а не как
              // «не положено».
              if (!canEditUsers) return <Typography.Text type="secondary">—</Typography.Text>;
              return (
                <Space size={0}>
                  {/* Ссылка на пароль — только тем, у кого есть вход по
                      паролю: офису в режиме единого входа пароль задаёт su10. */}
                  {hasPasswordLogin(row) ? (
                    <Tooltip
                      title={
                        reset?.requestedAt
                          ? `Запросил сброс ${formatDateRu(reset.requestedAt)}`
                          : 'Ссылка на смену пароля'
                      }
                    >
                      <Button
                        type="text"
                        // Заявку подсвечиваем: админ должен видеть, кому нужна
                        // ссылка, не открывая карточки.
                        danger={Boolean(reset?.requestedAt)}
                        icon={<LinkOutlined />}
                        onClick={() => setResetFor(row)}
                      />
                    </Tooltip>
                  ) : null}
                  <Tooltip title="Редактировать">
                    <Button type="text" icon={<EditOutlined />} onClick={() => setEditing(row)} />
                  </Tooltip>
                </Space>
              );
            },
          },
        ]}
        cardRender={(u) => {
          const site = u.siteId ? sites.find((s) => s.id === u.siteId) : null;
          const contractorCp = u.contractorCustomerId
            ? customerCps.find((c) => c.id === u.contractorCustomerId)
            : null;
          return (
            <Space direction="vertical" style={{ width: '100%' }}>
              <Typography.Text strong>{u.email}</Typography.Text>
              <Space wrap>
                <Tag>{roleLabel(u.role)}</Tag>
                {u.isActive ? <Tag color="green">активен</Tag> : <Tag color="red">не активен</Tag>}
              </Space>
              {u.role === 'inspector_kpp' && (
                <Space>
                  <Typography.Text type="secondary">Объект:</Typography.Text>
                  {site ? (
                    <Typography.Text>{`${site.code} · ${site.name}`}</Typography.Text>
                  ) : (
                    <Tag color="orange">не назначен</Tag>
                  )}
                </Space>
              )}
              {u.role === 'observer' && (
                <Space wrap>
                  <Typography.Text type="secondary">Объекты:</Typography.Text>
                  {(u.siteIds ?? []).length > 0 ? (
                    (u.siteIds ?? []).map((id) => {
                      const s = sites.find((x) => x.id === id);
                      return <Tag key={id}>{s ? s.code : id.slice(0, 8)}</Tag>;
                    })
                  ) : (
                    <Tag color="orange">не назначены — не видит ничего</Tag>
                  )}
                </Space>
              )}
              {u.role === 'contractor' && (
                <Space>
                  <Typography.Text type="secondary">Подрядчик:</Typography.Text>
                  {contractorCp ? (
                    <Typography.Text>{contractorCp.name}</Typography.Text>
                  ) : (
                    <Tag color="orange">не назначен</Tag>
                  )}
                </Space>
              )}
            </Space>
          );
        }}
      />
      <UserEditModal
        user={editing}
        sites={sites}
        customerCps={customerCps}
        open={editing !== null}
        onClose={() => setEditing(null)}
        onOpenPasswordReset={(u) => {
          setEditing(null);
          setResetFor(u);
        }}
      />
      {resetFor ? (
        <PasswordResetLinkModal
          user={resetFor}
          state={resetByUser.get(resetFor.id)}
          open
          onClose={() => setResetFor(null)}
        />
      ) : null}
      {creatingTablet ? (
        <TabletUserModal
          sites={sites}
          onClose={() => setCreatingTablet(false)}
          onCreated={(u) => {
            setCreatingTablet(false);
            void qc.invalidateQueries({ queryKey: ['admin', 'users'] });
            // Пароль новый пользователь задаёт сам — по ссылке.
            setResetFor(u);
          }}
        />
      ) : null}
    </StickyPageHeader>
  );
}

/**
 * «+ Пользователь планшета» — инспектор КПП, который входит в приложение по
 * паролю. Роли — только из AUTH_PASSWORD_ROLES сервера (по умолчанию
 * inspector_kpp, иначе 400 role_not_allowed). Пароль не придумываем за
 * человека: после создания сразу открывается «Ссылка на смену пароля».
 */
function TabletUserModal({
  sites,
  onClose,
  onCreated,
}: {
  sites: Site[];
  onClose: () => void;
  onCreated: (user: AdminUserDto) => void;
}) {
  const [form] = Form.useForm<{
    email: string;
    fullName: string;
    siteId?: string;
    phone?: string;
  }>();
  const create = useMutation({
    mutationFn: (body: TabletUserCreateBody) => api.post<AdminUserDto>('/admin/users', body),
    onSuccess: (u) => {
      message.success('Пользователь создан — передайте ему ссылку на пароль');
      onCreated(u);
    },
    onError: (err: Error) => {
      if (err instanceof ApiError && err.code === 'email_taken') {
        message.error('Пользователь с этой почтой уже есть');
        return;
      }
      message.error(localizeApiError(err, err.message || 'Не удалось создать пользователя'));
    },
  });
  const onSubmit = async () => {
    const v = await form.validateFields();
    create.mutate({
      email: v.email.trim().toLowerCase(),
      fullName: v.fullName.trim(),
      role: 'inspector_kpp',
      siteId: v.siteId ?? null,
      phone: v.phone?.trim() ? v.phone.trim() : null,
    });
  };
  return (
    <Modal
      open
      title="Пользователь планшета"
      okText="Создать"
      cancelText="Отмена"
      onCancel={onClose}
      onOk={() => void onSubmit()}
      okButtonProps={{ loading: create.isPending }}
      width={520}
    >
      <Typography.Paragraph type="secondary">
        Инспектор КПП входит в приложение «Матбаланс» по почте и паролю. Пароль он задаст сам по
        ссылке — она откроется после создания.
      </Typography.Paragraph>
      <Form form={form} layout="vertical">
        <Form.Item
          name="email"
          label="Email"
          rules={[{ required: true, type: 'email', message: 'Введите корректный email' }]}
        >
          <Input autoComplete="off" maxLength={254} />
        </Form.Item>
        <Form.Item
          name="fullName"
          label="ФИО"
          rules={[{ required: true, whitespace: true, message: 'Введите ФИО' }]}
        >
          <Input maxLength={200} placeholder="Иванов Иван Иванович" />
        </Form.Item>
        <Form.Item label="Роль">
          <Input value={roleLabel('inspector_kpp')} disabled />
        </Form.Item>
        <Form.Item name="siteId" label="Объект">
          <Select<string>
            placeholder="Не назначен"
            showSearch
            optionFilterProp="label"
            allowClear
            options={sites.map((s) => ({ value: s.id, label: `${s.code} · ${s.name}` }))}
          />
        </Form.Item>
        <Form.Item name="phone" label="Контактный телефон">
          <Input placeholder="+7 …" maxLength={32} />
        </Form.Item>
      </Form>
    </Modal>
  );
}
