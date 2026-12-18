import { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Form,
  Input,
  Modal,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd';
import { CheckCircleOutlined, ReloadOutlined } from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  AccessSyncResponse,
  AdminUserDto,
  CustomerCounterparty,
  IdentityCreateUserBody,
  IdentityRequestActionResponse,
  IdentityRequestDto,
  IdentityRequestFilter,
  Site,
} from '@matcheck/contracts';
import { api, ApiError } from '../../services/api';
import { localizeApiError } from '../../services/errorMessages';
import { ResponsiveTable } from '../../shared/ui/ResponsiveTable';
import { StickyPageHeader } from '../../shared/ui/StickyPageHeader';
import { roleLabel } from '../../shared/constants/roleLabels';
import { formatDateRu, formatDateTimeRu } from '../../shared/utils/formatRu';
import { useUrlParam } from '../../shared/hooks/useUrlParam';
import {
  fetchIdentityRequests,
  IDENTITY_REQUESTS_KEY,
  identityRequestsQueryKey,
} from '../../services/identityRequests';
import {
  UserScopeFields,
  bindingErrorText,
  holderBindingsFor,
  type UserScopeValue,
} from './UserScopeFields';

const FILTERS: { value: IdentityRequestFilter; label: string }[] = [
  { value: 'pending', label: 'Ожидают' },
  { value: 'auto', label: 'Привязаны автоматически' },
  { value: 'rejected', label: 'Отклонённые' },
  { value: 'linked', label: 'Привязанные' },
];

function isFilter(v: string): v is IdentityRequestFilter {
  return FILTERS.some((f) => f.value === v);
}

function originLabel(r: IdentityRequestDto): string {
  return r.origin === 'kc_sync' ? 'доступ выдан' : 'вход';
}

function loginsText(r: IdentityRequestDto): string {
  if (!r.firstSeenAt) return 'ещё не входил(а)';
  return formatDateTimeRu(r.lastSeenAt ?? r.firstSeenAt);
}

/** Подробность ошибки 409 email_taken: id пользователя с этой почтой. */
function existingUserIdOf(err: unknown): string | null {
  if (!(err instanceof ApiError) || err.code !== 'email_taken') return null;
  const payload = err.payload as { details?: { existingUserId?: unknown } } | undefined;
  const id = payload?.details?.existingUserId;
  return typeof id === 'string' ? id : null;
}

/**
 * «Администрирование → Заявки на доступ» (единый вход su10).
 *
 * Человек, которому выдали доступ к порталу в su10, появляется здесь до
 * первого входа (сверка группы раз в 5 минут, при открытии раздела и по кнопке
 * «Проверить доступы») или после попытки входа. Администратор привязывает
 * учётку su10 к существующему пользователю (id, роль и объекты не меняются),
 * создаёт нового или отклоняет заявку.
 *
 * Только администратор: страница в NEVER_GRANTABLE. Раздел работает и без
 * Keycloak: сверка тогда отвечает 409/503 — это показывается ненавязчиво.
 */
export default function AdminAccessRequestsPage() {
  const qc = useQueryClient();
  const [rawFilter, setFilter] = useUrlParam('filter');
  const filter: IdentityRequestFilter = isFilter(rawFilter) ? rawFilter : 'pending';
  const [syncNote, setSyncNote] = useState<{ type: 'info' | 'warning'; text: string } | null>(null);
  const [creating, setCreating] = useState<IdentityRequestDto | null>(null);
  const [linking, setLinking] = useState<{ request: IdentityRequestDto; userId?: string } | null>(
    null,
  );

  const list = useQuery({
    queryKey: identityRequestsQueryKey(filter),
    queryFn: () => fetchIdentityRequests(filter),
  });
  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: IDENTITY_REQUESTS_KEY });
    void qc.invalidateQueries({ queryKey: ['admin', 'users'] });
  };

  const sync = useMutation({
    mutationFn: (_v: { manual: boolean }) =>
      api.post<AccessSyncResponse>('/admin/identity-requests/sync'),
    onSuccess: (_res, v) => {
      if (v.manual) setSyncNote(null);
      invalidate();
    },
    onError: (err: Error, v) => {
      // Без Keycloak раздел работает: 409 — сверка не настроена (видно по
      // плашке), 503 — su10 не ответил. Никаких модальных ошибок.
      if (err instanceof ApiError && err.code === 'kc_sync_unavailable') {
        if (v.manual)
          setSyncNote({ type: 'info', text: 'Сверка с единым входом su10 не настроена.' });
        return;
      }
      if (err instanceof ApiError && err.code === 'kc_sync_failed') {
        setSyncNote({
          type: 'warning',
          text: `Не удалось получить список доступа из su10${err.message && !/^HTTP\s/.test(err.message) ? `: ${err.message}` : ''}. Показаны известные заявки.`,
        });
        return;
      }
      if (v.manual)
        setSyncNote({ type: 'warning', text: localizeApiError(err, 'Проверка не удалась') });
    },
  });

  // Проверка доступов при открытии раздела — чтобы выданные только что
  // доступы были видны сразу, а не через 5 минут.
  useEffect(() => {
    sync.mutate({ manual: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onActionError = (err: Error) => {
    if (err instanceof ApiError && err.code === 'request_not_pending') invalidate();
    message.error(localizeApiError(err, err.message || 'Не удалось выполнить действие'));
  };

  const reject = useMutation({
    mutationFn: (id: string) =>
      api.post<IdentityRequestActionResponse>(`/admin/identity-requests/${id}/reject`),
    onSuccess: () => {
      message.success('Заявка отклонена');
      invalidate();
    },
    onError: onActionError,
  });
  const reopen = useMutation({
    mutationFn: (id: string) =>
      api.post<IdentityRequestActionResponse>(`/admin/identity-requests/${id}/reopen`),
    onSuccess: () => {
      message.success('Заявка снова ожидает решения');
      invalidate();
    },
    onError: onActionError,
  });
  const unlink = useMutation({
    mutationFn: (userId: string) => api.delete<{ ok: true }>(`/admin/users/${userId}/identity`),
    onSuccess: () => {
      message.success('Единый вход отвязан');
      invalidate();
    },
    onError: onActionError,
  });

  const data = list.data;
  const sel = data?.sync;

  const actions = (r: IdentityRequestDto, size?: 'small') => {
    if (r.status === 'pending') {
      return (
        <Space size={4} wrap>
          <Button size={size ?? 'small'} onClick={() => setLinking({ request: r })}>
            Привязать
          </Button>
          <Button size={size ?? 'small'} type="primary" onClick={() => setCreating(r)}>
            Создать
          </Button>
          <Popconfirm
            title="Отклонить заявку?"
            description="Человек увидит «Нет доступа». Автоматически эта учётка su10 больше не привяжется."
            okText="Отклонить"
            cancelText="Отмена"
            okButtonProps={{ danger: true }}
            onConfirm={() => reject.mutate(r.id)}
          >
            <Button
              size={size ?? 'small'}
              danger
              loading={reject.isPending && reject.variables === r.id}
            >
              Отклонить
            </Button>
          </Popconfirm>
        </Space>
      );
    }
    if (r.status === 'rejected') {
      return (
        <Button
          size={size ?? 'small'}
          loading={reopen.isPending && reopen.variables === r.id}
          onClick={() => reopen.mutate(r.id)}
        >
          Открыть заново
        </Button>
      );
    }
    if (r.linkedUser) {
      const linkedUserId = r.linkedUser.id;
      return (
        <Popconfirm
          title="Отвязать единый вход?"
          description="Сессии su10 этого пользователя завершатся, заявка снова будет ждать решения. Автоматически учётка больше не привяжется."
          okText="Отвязать"
          cancelText="Отмена"
          okButtonProps={{ danger: true }}
          onConfirm={() => unlink.mutate(linkedUserId)}
        >
          <Button
            size={size ?? 'small'}
            danger
            loading={unlink.isPending && unlink.variables === linkedUserId}
          >
            Отвязать
          </Button>
        </Popconfirm>
      );
    }
    return <Typography.Text type="secondary">—</Typography.Text>;
  };

  const similarCell = (r: IdentityRequestDto) => {
    if (r.linkedUser) {
      return (
        <Space direction="vertical" size={0}>
          <Typography.Text>{r.linkedUser.email}</Typography.Text>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {roleLabel(r.linkedUser.role)}
            {r.linkedUser.fullName ? ` · ${r.linkedUser.fullName}` : ''}
          </Typography.Text>
        </Space>
      );
    }
    if (r.similar.length === 0) return <Typography.Text type="secondary">—</Typography.Text>;
    return (
      <Space direction="vertical" size={2}>
        {r.similar.map((u) => (
          <Space key={u.id} direction="vertical" size={0}>
            <Typography.Text>{u.email}</Typography.Text>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {roleLabel(u.role)}
              {u.lastLoginAt ? `, вход ${formatDateRu(u.lastLoginAt)}` : ', не входил(а)'}
              {u.isActive ? '' : ', не активен'}
            </Typography.Text>
          </Space>
        ))}
      </Space>
    );
  };

  const decisionText = (r: IdentityRequestDto): string => {
    if (r.status === 'pending') return '—';
    const who = r.autoLinked ? 'автоматически по почте' : (r.decidedByName ?? '—');
    return r.decidedAt ? `${who}, ${formatDateRu(r.decidedAt)}` : who;
  };

  return (
    <StickyPageHeader
      header={
        <Space direction="vertical" style={{ width: '100%' }} size={8}>
          <Space style={{ width: '100%', justifyContent: 'space-between' }} wrap>
            <Typography.Title level={3} style={{ margin: 0 }}>
              Заявки на доступ
            </Typography.Title>
            <Button
              icon={<ReloadOutlined />}
              loading={sync.isPending}
              onClick={() => sync.mutate({ manual: true })}
            >
              Проверить доступы
            </Button>
          </Space>
          {data ? (
            <Typography.Text>
              Единый вход: связаны {data.coverage.linked} из {data.coverage.total} офисных
              пользователей, работавших за 30 дней
            </Typography.Text>
          ) : null}
          {sel && sel.mode === 'password' ? (
            <Alert
              type="info"
              showIcon
              message="Единый вход su10 выключен. Заявки появятся после его включения."
            />
          ) : sel && !sel.available ? (
            <Typography.Text type="secondary">
              Сверка с su10 не настроена — заявки появляются, когда человек пробует войти.
            </Typography.Text>
          ) : sel?.lastRunAt ? (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              Доступы проверены {formatDateTimeRu(sel.lastRunAt)}
              {sel.lastError ? ` · последняя ошибка: ${sel.lastError}` : ''}
            </Typography.Text>
          ) : null}
          {syncNote ? (
            <Alert
              type={syncNote.type}
              showIcon
              message={syncNote.text}
              closable
              onClose={() => setSyncNote(null)}
            />
          ) : null}
          <Segmented<IdentityRequestFilter>
            value={filter}
            onChange={(v) => setFilter(v === 'pending' ? '' : v)}
            options={FILTERS.map((f) => ({
              value: f.value,
              label: data ? `${f.label} ${data.counts[f.value]}` : f.label,
            }))}
          />
        </Space>
      }
    >
      {list.isError && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 12 }}
          message="Не удалось загрузить заявки"
          action={
            <Button size="small" onClick={() => void list.refetch()}>
              Повторить
            </Button>
          }
        />
      )}
      <ResponsiveTable<IdentityRequestDto>
        items={data?.items ?? []}
        loading={list.isLoading}
        rowKey="id"
        scrollX={1100}
        emptyText={filter === 'pending' ? 'Заявок нет' : 'Нет записей'}
        autoColumnTools={{ total: data?.items.length ?? 0 }}
        columns={[
          {
            title: 'ФИО',
            key: 'fullName',
            width: 200,
            render: (_: unknown, r: IdentityRequestDto) => r.fullName ?? '—',
            tools: { text: (r) => r.fullName },
          },
          {
            title: 'Почта',
            key: 'email',
            width: 220,
            render: (_: unknown, r: IdentityRequestDto) => r.email ?? '—',
            tools: { text: (r) => r.email },
          },
          {
            title: 'Источник',
            key: 'origin',
            width: 130,
            render: (_: unknown, r: IdentityRequestDto) => originLabel(r),
            tools: { text: (r) => originLabel(r) },
          },
          {
            title: 'Входы',
            key: 'logins',
            width: 150,
            render: (_: unknown, r: IdentityRequestDto) =>
              r.firstSeenAt ? (
                loginsText(r)
              ) : (
                <Typography.Text type="secondary">{loginsText(r)}</Typography.Text>
              ),
            tools: { text: (r) => loginsText(r) },
          },
          {
            title:
              filter === 'pending' || filter === 'rejected'
                ? 'Похожие в портале'
                : 'Пользователь портала',
            key: 'similar',
            width: 240,
            render: (_: unknown, r: IdentityRequestDto) => similarCell(r),
          },
          ...(filter === 'pending'
            ? []
            : [
                {
                  title: 'Решение',
                  key: 'decision',
                  width: 200,
                  render: (_: unknown, r: IdentityRequestDto) => (
                    <Space size={4}>
                      {r.autoLinkBlocked ? (
                        <Tooltip title="Автоматическая привязка этой учётки запрещена решением администратора">
                          <Tag>без автопривязки</Tag>
                        </Tooltip>
                      ) : null}
                      <span>{decisionText(r)}</span>
                    </Space>
                  ),
                  tools: { text: (r: IdentityRequestDto) => decisionText(r) },
                },
              ]),
          {
            title: 'Действия',
            key: 'actions',
            width: 280,
            render: (_: unknown, r: IdentityRequestDto) => actions(r),
          },
        ]}
        cardRender={(r) => (
          <Card size="small" style={{ width: '100%' }}>
            <Space direction="vertical" style={{ width: '100%' }} size={4}>
              <Typography.Text strong>{r.fullName ?? r.email ?? '—'}</Typography.Text>
              {r.fullName && r.email ? <Typography.Text>{r.email}</Typography.Text> : null}
              <Space wrap size={4}>
                <Tag>{originLabel(r)}</Tag>
                <Typography.Text type="secondary">{loginsText(r)}</Typography.Text>
              </Space>
              {similarCell(r)}
              {actions(r, 'small')}
            </Space>
          </Card>
        )}
      />
      {creating ? (
        <CreateUserModal
          request={creating}
          onClose={() => setCreating(null)}
          onDone={() => {
            setCreating(null);
            invalidate();
          }}
          onLinkExisting={(userId) => {
            setCreating(null);
            setLinking({ request: creating, userId });
          }}
        />
      ) : null}
      {linking ? (
        <LinkUserModal
          request={linking.request}
          initialUserId={linking.userId}
          onClose={() => setLinking(null)}
          onDone={() => {
            setLinking(null);
            invalidate();
          }}
        />
      ) : null}
    </StickyPageHeader>
  );
}

// ── «Создать пользователя» ───────────────────────────────────────────────

function CreateUserModal({
  request,
  onClose,
  onDone,
  onLinkExisting,
}: {
  request: IdentityRequestDto;
  onClose: () => void;
  onDone: () => void;
  onLinkExisting: (userId: string) => void;
}) {
  const [email, setEmail] = useState('');
  const [fullName, setFullName] = useState(request.fullName ?? '');
  const [phone, setPhone] = useState('');
  // Новая учётка по заявке — «Пользователь» по умолчанию (решение владельца 17.12.2026):
  // админ указывает, чьи материалы ему видны, или выбирает другую роль.
  const [scope, setScope] = useState<UserScopeValue>({
    role: 'member',
    siteId: null,
    siteIds: [],
    contractorCustomerId: null,
    responsiblePersonId: null,
  });
  const [existingUserId, setExistingUserId] = useState<string | null>(null);

  const sitesQuery = useQuery({
    queryKey: ['sites', 'active'],
    queryFn: () => api.get<{ items: Site[]; total: number }>('/sites?activeOnly=true&limit=500'),
  });
  const customerCpQuery = useQuery({
    queryKey: ['customer-counterparties', 'all'],
    queryFn: () =>
      api.get<{ items: CustomerCounterparty[]; total: number }>(
        '/customer-counterparties?limit=5000',
      ),
  });

  const create = useMutation({
    mutationFn: (body: IdentityCreateUserBody) =>
      api.post<IdentityRequestActionResponse>(
        `/admin/identity-requests/${request.id}/create-user`,
        body,
      ),
    onSuccess: () => {
      message.success('Пользователь создан и связан с учёткой su10');
      onDone();
    },
    onError: (err: Error) => {
      const existing = existingUserIdOf(err);
      if (existing) {
        setExistingUserId(existing);
        return;
      }
      if (err instanceof ApiError && err.code === 'request_not_pending') onDone();
      message.error(
        bindingErrorText(err) ??
          localizeApiError(err, err.message || 'Не удалось создать пользователя'),
      );
    },
  });

  const needEmail = !request.email;
  const onSubmit = () => {
    const body: IdentityCreateUserBody = {
      fullName: fullName.trim() ? fullName.trim() : null,
      role: scope.role,
      siteId: scope.role === 'inspector_kpp' ? scope.siteId : null,
      ...(scope.role === 'observer' ? { siteIds: scope.siteIds } : {}),
      // Подрядчик и запись МОЛ — по итоговой роли (у Пользователя — одна из двух).
      ...holderBindingsFor(scope),
      phone: phone.trim() ? phone.trim() : null,
      ...(needEmail ? { email: email.trim().toLowerCase() } : {}),
    };
    create.mutate(body);
  };

  return (
    <Modal
      open
      onCancel={onClose}
      title="Создать пользователя по заявке"
      okText="Создать"
      cancelText="Отмена"
      onOk={onSubmit}
      okButtonProps={{ loading: create.isPending, disabled: needEmail && !email.trim() }}
      width={560}
    >
      <Typography.Paragraph type="secondary">
        Учётка su10: {request.email ?? 'без почты'}
        {request.fullName ? ` · ${request.fullName}` : ''}. Пароль портала не нужен — человек входит
        через единый вход su10.
      </Typography.Paragraph>
      {existingUserId ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message="Пользователь с этой почтой уже есть в портале"
          action={
            <Button size="small" onClick={() => onLinkExisting(existingUserId)}>
              Привязать к существующему
            </Button>
          }
        />
      ) : null}
      <Form layout="vertical">
        {needEmail ? (
          <Form.Item label="Email" required help="В заявке нет почты — укажите её для портала.">
            <Input
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              type="email"
              maxLength={254}
              aria-label="Email"
            />
          </Form.Item>
        ) : null}
        <Form.Item label="ФИО">
          <Input
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            maxLength={200}
            placeholder="Иванов Иван Иванович"
          />
        </Form.Item>
        <UserScopeFields
          value={scope}
          onChange={setScope}
          sites={sitesQuery.data?.items ?? []}
          customerCps={customerCpQuery.data?.items ?? []}
        />
        <Form.Item label="Контактный телефон">
          <Input
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            placeholder="+7 …"
            maxLength={32}
          />
        </Form.Item>
      </Form>
    </Modal>
  );
}

// ── «Привязать к существующему» ──────────────────────────────────────────

function LinkUserModal({
  request,
  initialUserId,
  onClose,
  onDone,
}: {
  request: IdentityRequestDto;
  initialUserId?: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const [userId, setUserId] = useState<string | undefined>(
    initialUserId ?? (request.similar.length === 1 ? request.similar[0]?.id : undefined),
  );
  const users = useQuery({
    queryKey: ['admin', 'users'],
    queryFn: () => api.get<AdminUserDto[]>('/admin/users'),
  });

  // Похожие — первыми; уже связанные с другой учёткой su10 недоступны.
  const options = useMemo(() => {
    const similarIds = new Set(request.similar.map((u) => u.id));
    const all = users.data ?? [];
    const label = (u: AdminUserDto) =>
      `${u.email}${u.fullName ? ` · ${u.fullName}` : ''} · ${roleLabel(u.role)}${u.isActive ? '' : ' · не активен'}`;
    const toOption = (u: AdminUserDto) => ({
      value: u.id,
      label: label(u),
      disabled: !!u.sso && u.id !== initialUserId,
    });
    return [
      ...all.filter((u) => similarIds.has(u.id)).map(toOption),
      ...all.filter((u) => !similarIds.has(u.id)).map(toOption),
    ];
  }, [users.data, request.similar, initialUserId]);

  const link = useMutation({
    mutationFn: (id: string) =>
      api.post<IdentityRequestActionResponse>(`/admin/identity-requests/${request.id}/link`, {
        userId: id,
      }),
    onSuccess: () => {
      message.success('Учётка su10 привязана — роль и объекты пользователя не изменились');
      onDone();
    },
    onError: (err: Error) => {
      if (err instanceof ApiError && err.code === 'request_not_pending') onDone();
      message.error(localizeApiError(err, err.message || 'Не удалось привязать'));
    },
  });

  return (
    <Modal
      open
      onCancel={onClose}
      title="Привязать к существующему пользователю"
      okText="Привязать"
      cancelText="Отмена"
      onOk={() => userId && link.mutate(userId)}
      okButtonProps={{ loading: link.isPending, disabled: !userId }}
      width={560}
    >
      <Typography.Paragraph type="secondary">
        Учётка su10: {request.email ?? 'без почты'}
        {request.fullName ? ` · ${request.fullName}` : ''}. Пользователь портала сохранит свои id,
        роль и объекты; входить он будет через единый вход su10.
      </Typography.Paragraph>
      <Select<string>
        style={{ width: '100%' }}
        value={userId}
        onChange={setUserId}
        placeholder="Пользователь портала"
        aria-label="Пользователь портала"
        showSearch
        optionFilterProp="label"
        loading={users.isLoading}
        options={options}
        notFoundContent={users.isLoading ? 'Загрузка…' : 'Не найдено'}
      />
      {request.similar.length > 0 ? (
        <Typography.Paragraph type="secondary" style={{ marginTop: 8, marginBottom: 0 }}>
          <CheckCircleOutlined /> Похожие по почте или ФИО — в начале списка.
        </Typography.Paragraph>
      ) : null}
    </Modal>
  );
}
