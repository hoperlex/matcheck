import { useEffect, useState } from 'react';
import {
  Alert,
  Button,
  Divider,
  Form,
  Input,
  Modal,
  Popconfirm,
  Space,
  Switch,
  Typography,
  message,
} from 'antd';
import { DeleteOutlined, KeyOutlined, LinkOutlined } from '@ant-design/icons';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type {
  AdminUserDto,
  CustomerCounterparty,
  Site,
  UserAdminPatch,
  UserDto,
  UserRole,
} from '@matcheck/contracts';
import { api, ApiError } from '../../services/api';
import { useAuthStore } from '../../stores/auth';
import { UserScopeFields, bindingErrorText, holderBindingsFor } from './UserScopeFields';

/**
 * Редактирование пользователя из таблицы Администрирование → Пользователи.
 * Объединяет:
 *  - правка email / ФИО / роли / объекта / контакта / активности;
 *  - смена пароля (раскрывается опционально);
 *  - удаление пользователя (Popconfirm, hard delete).
 * Inline-редактирование в самой таблице (Switch активности, Select роли)
 * остаётся как было — модалка нужна для остальных операций и для удобства
 * «открыть карточку пользователя».
 */
export function UserEditModal({
  user,
  sites,
  customerCps,
  open,
  onClose,
  onOpenPasswordReset,
}: {
  // AdminUserDto: поле `passwordLogin` решает, показывать ли парольные действия.
  user: (UserDto & Partial<Pick<AdminUserDto, 'sso' | 'passwordLogin'>>) | null;
  sites: Site[];
  customerCps: CustomerCounterparty[];
  open: boolean;
  onClose: () => void;
  /** Открыть окно ссылки на смену пароля вместо этой карточки. */
  onOpenPasswordReset: (user: UserDto) => void;
}) {
  const qc = useQueryClient();
  const currentUserId = useAuthStore((s) => s.user?.id ?? null);
  const isSelf = user?.id === currentUserId;

  const [email, setEmail] = useState('');
  const [fullName, setFullName] = useState('');
  const [role, setRole] = useState<UserRole>('manager');
  const [siteId, setSiteId] = useState<string | null>(null);
  const [siteIds, setSiteIds] = useState<string[]>([]);
  const [contractorCustomerId, setContractorCustomerId] = useState<string | null>(null);
  const [responsiblePersonId, setResponsiblePersonId] = useState<string | null>(null);
  const [phone, setPhone] = useState('');
  const [isActive, setIsActive] = useState(true);
  const [pwdOpen, setPwdOpen] = useState(false);
  const [newPwd, setNewPwd] = useState('');

  // Каждое открытие модалки на новой записи — сбрасываем форму на актуальные
  // серверные значения. destroyOnClose у Modal'а тоже подстраховывает, но
  // без явного reset state переживает между open=false/true.
  useEffect(() => {
    if (!user) return;
    setEmail(user.email);
    setFullName(user.fullName ?? '');
    setRole(user.role);
    setSiteId(user.siteId);
    setSiteIds(user.siteIds ?? []);
    setContractorCustomerId(user.contractorCustomerId);
    setResponsiblePersonId(user.responsiblePersonId ?? null);
    setPhone(user.phone ?? '');
    setIsActive(user.isActive);
    setPwdOpen(false);
    setNewPwd('');
  }, [user]);

  const patch = useMutation({
    mutationFn: ({ id, body }: { id: string; body: UserAdminPatch }) =>
      api.patch(`/admin/users/${id}`, body),
    onSuccess: () => {
      message.success('Сохранено');
      void qc.invalidateQueries({ queryKey: ['admin', 'users'] });
      onClose();
    },
    onError: (err: Error) => {
      // Привязка к МОЛ или подрядчику: сервер объясняет сам (занята запись, нет привязки).
      const binding = bindingErrorText(err);
      if (binding) {
        message.error(binding);
        return;
      }
      if (err instanceof ApiError && err.status === 409) {
        message.error('Этот email уже занят');
        return;
      }
      message.error(err.message);
    },
  });

  const setPassword = useMutation({
    mutationFn: ({ id, newPassword }: { id: string; newPassword: string }) =>
      api.post(`/admin/users/${id}/password`, { newPassword }),
    onSuccess: () => {
      message.success('Пароль обновлён');
      setPwdOpen(false);
      setNewPwd('');
    },
    onError: (err: Error) => message.error(err.message),
  });

  const del = useMutation({
    mutationFn: (id: string) => api.delete(`/admin/users/${id}`),
    onSuccess: () => {
      message.success('Пользователь удалён');
      void qc.invalidateQueries({ queryKey: ['admin', 'users'] });
      onClose();
    },
    onError: (err: Error) => message.error(err.message),
  });

  if (!user) return null;

  const onSave = () => {
    const body: UserAdminPatch = {
      email: email.trim().toLowerCase(),
      fullName: fullName.trim() ? fullName.trim() : null,
      role,
      // inspector_kpp может иметь siteId; для остальных — бэк сам обнулит.
      siteId: role === 'inspector_kpp' ? siteId : null,
      // Объекты наблюдателя. Для других ролей не шлём: уходя из роли
      // наблюдателя, список сервер очистит сам.
      ...(role === 'observer' ? { siteIds } : {}),
      // Подрядчик (contractor и Пользователь-подрядчик) и запись МОЛ (Пользователь-МОЛ,
      // менеджер) — по итоговой роли; лишнее — null.
      ...holderBindingsFor({ role, siteId, siteIds, contractorCustomerId, responsiblePersonId }),
      phone: phone.trim() ? phone.trim() : null,
      isActive,
    };
    patch.mutate({ id: user.id, body });
  };

  return (
    <Modal
      open={open}
      onCancel={onClose}
      title={`Редактирование: ${user.email}`}
      width={560}
      destroyOnClose
      footer={[
        <Popconfirm
          key="delete"
          title="Удалить пользователя?"
          description="Действие необратимо. Все ссылки на этого юзера в данных останутся, но залогиниться он не сможет."
          okText="Удалить"
          okButtonProps={{ danger: true, loading: del.isPending }}
          cancelText="Отмена"
          onConfirm={() => del.mutate(user.id)}
          disabled={isSelf}
        >
          <Button danger icon={<DeleteOutlined />} disabled={isSelf}>
            Удалить
          </Button>
        </Popconfirm>,
        <Button key="cancel" onClick={onClose}>
          Отмена
        </Button>,
        <Button key="save" type="primary" loading={patch.isPending} onClick={onSave}>
          Сохранить
        </Button>,
      ]}
    >
      {isSelf && (
        <Alert
          type="info"
          showIcon
          message="Это ваш аккаунт. Удалить себя нельзя (защита от потери доступа)."
          style={{ marginBottom: 12 }}
        />
      )}
      <Form layout="vertical">
        <Form.Item label="Email" required>
          <Input
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            type="email"
            maxLength={254}
          />
        </Form.Item>
        <Form.Item label="ФИО">
          <Input
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            maxLength={200}
            placeholder="Иванов Иван Иванович"
          />
        </Form.Item>
        <UserScopeFields
          value={{ role, siteId, siteIds, contractorCustomerId, responsiblePersonId }}
          onChange={(v) => {
            setRole(v.role);
            setSiteId(v.siteId);
            setSiteIds(v.siteIds);
            setContractorCustomerId(v.contractorCustomerId);
            setResponsiblePersonId(v.responsiblePersonId);
          }}
          sites={sites}
          customerCps={customerCps}
        />
        <Form.Item label="Контактный телефон">
          <Input
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            placeholder="+7 …"
            maxLength={32}
          />
        </Form.Item>
        <Form.Item label="Активен">
          <Switch checked={isActive} onChange={setIsActive} />
        </Form.Item>
      </Form>

      <Divider style={{ margin: '8px 0 12px' }} />
      {user.passwordLogin === false ? (
        // Режим единого входа: у офисной роли пароля в портале нет — входит
        // через su10, и пароль меняется там же. Парольные действия сервер
        // отклонил бы (410).
        <Typography.Text type="secondary">
          Вход через единый вход su10 — пароль задаётся в su10.
        </Typography.Text>
      ) : !pwdOpen ? (
        <Space wrap>
          <Button icon={<KeyOutlined />} onClick={() => setPwdOpen(true)}>
            Сменить пароль
          </Button>
          {/*
            Второй путь: вместо того чтобы придумывать пароль за человека и
            слать его открытым текстом, выдаём одноразовую ссылку — пароль
            задаст он сам, и мы его не узнаем.
          */}
          <Button icon={<LinkOutlined />} onClick={() => onOpenPasswordReset(user)}>
            Ссылка на смену пароля
          </Button>
        </Space>
      ) : (
        <Space direction="vertical" style={{ width: '100%' }}>
          <Typography.Text type="secondary">
            Новый пароль (минимум 8 символов). Текущий пароль вводить не нужно — это смена админом.
          </Typography.Text>
          <Space.Compact style={{ width: '100%' }}>
            <Input.Password
              value={newPwd}
              onChange={(e) => setNewPwd(e.target.value)}
              placeholder="Новый пароль"
              maxLength={256}
              // Без этого браузерный менеджер паролей подставлял в поле
              // пароль ТЕКУЩЕГО админа (autofill), и при «Применить» чужой
              // пароль уходил целевому юзеру. new-password подавляет
              // автозаполнение сохранённых кредов.
              autoComplete="new-password"
            />
            <Button
              type="primary"
              loading={setPassword.isPending}
              disabled={newPwd.length < 8}
              onClick={() => setPassword.mutate({ id: user.id, newPassword: newPwd })}
            >
              Применить
            </Button>
            <Button
              onClick={() => {
                setPwdOpen(false);
                setNewPwd('');
              }}
            >
              Отмена
            </Button>
          </Space.Compact>
        </Space>
      )}
    </Modal>
  );
}
