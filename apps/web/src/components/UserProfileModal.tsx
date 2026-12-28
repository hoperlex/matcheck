import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import {
  Alert,
  Button,
  Divider,
  Form,
  Input,
  Modal,
  Popconfirm,
  Space,
  Typography,
  message,
  type FormInstance,
} from 'antd';
import { KeyOutlined, LogoutOutlined, PhoneOutlined, UserOutlined } from '@ant-design/icons';
import type { UserDto } from '@matcheck/contracts';
import { api, ApiError } from '../services/api';
import { localizeApiError } from '../services/errorMessages';
import { ssoEnabled, useAuthConfig } from '../services/authConfig';
import { useAuthStore } from '../stores/auth';
import { useLogout } from './useLogout';
import { hasMyMaterials, MY_MATERIALS_PATH } from '../app/layout/navItems';
import { ME_HOLDER, mskToday, warehousesApi, warehousesKeys } from '../services/warehouses';
import { plural } from '../pages/warehouses/shared';
import { useBreakpoint } from '../shared/hooks/useBreakpoint';

/**
 * «Мои материалы: N позиций на M объектах →» (склады Э5c). Запрос и ключ кэша — те же,
 * что у шапки «Моих материалов» (HolderMaterialsPage): только `/warehouses/me`, матрица
 * «Пользователю» закрыта.
 */
function MyMaterialsLine({ onOpen }: { onOpen: () => void }) {
  const date = mskToday();
  const q = useQuery({
    queryKey: warehousesKeys.holder(ME_HOLDER, { head: true, date }),
    queryFn: () => warehousesApi.me({ date, limit: 1 }),
    staleTime: 60_000,
  });
  if (q.error instanceof ApiError && q.error.code === 'not_bound') {
    return (
      <Typography.Paragraph type="secondary" style={{ marginBottom: 16 }}>
        <UserOutlined /> Мои материалы: учётка не привязана к МОЛ или подрядчику — обратитесь к администратору
      </Typography.Paragraph>
    );
  }
  let tail = '';
  if (q.isLoading) tail = '…';
  else if (q.data && !q.data.started) tail = 'учёт ещё не начат';
  else if (q.data) {
    const n = q.data.sites.reduce((sum, x) => sum + x.positions, 0);
    const m = q.data.sites.length;
    tail =
      n === 0
        ? 'пока ничего не числится'
        : `${n} ${plural(n, 'позиция', 'позиции', 'позиций')} на ${m} ${plural(m, 'объекте', 'объектах', 'объектах')}`;
  }
  return (
    <Typography.Paragraph style={{ marginBottom: 16 }}>
      <Typography.Link onClick={onOpen}>
        <UserOutlined /> Мои материалы{tail ? `: ${tail}` : ''} →
      </Typography.Link>
    </Typography.Paragraph>
  );
}

/**
 * Личный кабинет: модалка с двумя секциями.
 *
 * 1. Профиль — редактирование ФИО + контактного телефона. Email не
 *    меняется через ЛК (это логин, требующий отдельной верификационной
 *    процедуры), роль/объект — задача админа. Телефон менеджера
 *    показывается в мобиле в шапке списка материалов 1 Этапа — кнопка
 *    «Позвонить»; без телефона эта кнопка скрывается.
 *
 * 2. Смена пароля — три поля (текущий / новый / повтор). Текущий пароль
 *    обязателен: даже если у злоумышленника есть активная сессия, без
 *    знания текущего пароля он не сможет угнать учётку через смену.
 *    После успеха сервер ставит sessionsInvalidatedAt = now → старые
 *    refresh-токены перестают работать, текущая сессия живёт дальше.
 *
 *    С единым входом su10 пароль офиса живёт в su10: в режиме keycloak вместо
 *    формы — ссылка «Сменить пароль» в кабинет su10 (роль планшета пароль
 *    сохраняет); в смешанном режиме — и ссылка, и форма (парольный вход ещё
 *    работает, а вошедшему через su10 сервер ответит sso_only).
 *
 * Выход — с повторами и «Выход не завершён» (components/useLogout.ts): в su10
 * уходим только после того, как сервер подтвердил выход из портала.
 *
 * Над профилем — ссылка «Мои материалы» с числом позиций и объектов, если они у учётки
 * есть (hasMyMaterials: «Пользователь» или привязанная запись МОЛ).
 */
export function UserProfileModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const user = useAuthStore((s) => s.user);
  const { config } = useAuthConfig();
  const { pending: loggingOut, failed: logoutFailed, logout, retry } = useLogout();
  const setUser = useAuthStore((s) => s.setUser);
  const navigate = useNavigate();
  const phone = useBreakpoint() === 'mobile';
  const [profileForm] = Form.useForm<{ fullName: string; phone: string }>();
  const [passwordForm] = Form.useForm<{
    currentPassword: string;
    newPassword: string;
    repeatPassword: string;
  }>();
  const [savingProfile, setSavingProfile] = useState(false);
  const [savingPassword, setSavingPassword] = useState(false);

  useEffect(() => {
    if (open && user) {
      profileForm.setFieldsValue({
        fullName: user.fullName ?? '',
        phone: user.phone ?? '',
      });
      passwordForm.resetFields();
    }
  }, [open, user, profileForm, passwordForm]);

  if (!user) return null;

  async function onSaveProfile(values: { fullName: string; phone: string }) {
    setSavingProfile(true);
    try {
      // phone: пустая строка после trim → null. Бэк именно по null
      // понимает «нет контакта» (мобила прячет кнопку звонка).
      const phoneTrim = values.phone?.trim() || '';
      const updated = await api.patch<UserDto>('/auth/me', {
        fullName: values.fullName?.trim() || null,
        phone: phoneTrim.length > 0 ? phoneTrim : null,
      });
      setUser(updated);
      message.success('Профиль сохранён');
    } catch (err) {
      message.error(err instanceof ApiError ? err.message : 'Не удалось сохранить');
    } finally {
      setSavingProfile(false);
    }
  }

  async function onChangePassword(values: {
    currentPassword: string;
    newPassword: string;
    repeatPassword: string;
  }) {
    if (values.newPassword !== values.repeatPassword) {
      message.error('Новый пароль и повтор не совпадают');
      return;
    }
    setSavingPassword(true);
    try {
      await api.post('/auth/change-password', {
        currentPassword: values.currentPassword,
        newPassword: values.newPassword,
      });
      message.success('Пароль изменён');
      passwordForm.resetFields();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'sso_only') {
        message.error(localizeApiError(err));
      } else {
        message.error(err instanceof ApiError ? err.message : 'Не удалось сменить пароль');
      }
    } finally {
      setSavingPassword(false);
    }
  }

  // Пароль офиса в режиме keycloak — только в su10; роль планшета (по
  // умолчанию AUTH_PASSWORD_ROLES = inspector_kpp) входит по паролю, как раньше.
  const mode = config?.mode ?? 'password';
  const ssoOnlyPassword = mode === 'keycloak' && user.role !== 'inspector_kpp';
  const accountUrl = ssoEnabled(config) ? (config?.accountUrl ?? null) : null;
  const accountLink = accountUrl ? (
    <Button icon={<KeyOutlined />} href={accountUrl} target="_blank" rel="noopener noreferrer">
      Сменить пароль
    </Button>
  ) : null;

  return (
    <Modal
      open={open}
      onCancel={onClose}
      title="Личный кабинет"
      width={520}
      centered
      // Две формы подряд (профиль + смена пароля) выше вьюпорта на невысоких
      // экранах: без ограничения окно уезжало за нижний край и до кнопок
      // «Выход»/«Закрыть» приходилось скроллить страницу. Теперь скроллится
      // только тело, а header и footer видны всегда.
      styles={{ body: { maxHeight: 'calc(100vh - 160px)', overflowY: 'auto' } }}
      destroyOnClose
      // Footer ЛК — единственное место выхода из системы (по UX-стандарту:
      // logout — редкое действие, прячем за один клик в профиле, чтобы
      // случайно не нажали в сайдбаре). Popconfirm защищает от случайного
      // клика «Выйти», когда хотели «Закрыть».
      footer={
        <Space style={{ width: '100%', justifyContent: 'space-between' }} wrap>
          <Space wrap>
            <Popconfirm
              title="Выйти из системы?"
              description="Все несохранённые изменения будут потеряны."
              okText="Выйти"
              cancelText="Отмена"
              okButtonProps={{ danger: true }}
              onConfirm={() => void logout()}
              placement="topLeft"
            >
              <Button danger icon={<LogoutOutlined />} loading={loggingOut}>
                Выход
              </Button>
            </Popconfirm>
            {/* «Выйти везде» гасит все сессии единого входа этого человека —
                например, если забыл выйти на чужом компьютере. */}
            {ssoEnabled(config) ? (
              <Popconfirm
                title="Выйти на всех устройствах?"
                description="Завершатся все ваши сессии единого входа в портале."
                okText="Выйти везде"
                cancelText="Отмена"
                okButtonProps={{ danger: true }}
                onConfirm={() => void logout({ everywhere: true })}
                placement="topLeft"
              >
                <Button type="link" danger disabled={loggingOut}>
                  Выйти везде
                </Button>
              </Popconfirm>
            ) : null}
          </Space>
          <Button onClick={onClose}>Закрыть</Button>
        </Space>
      }
    >
      {logoutFailed ? (
        // Сервер выход не подтвердил: в su10 не уходим, иначе на общем
        // компьютере осталась бы живая сессия портала.
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 12 }}
          message="Выход не завершён — нет связи."
          action={
            <Button size="small" loading={loggingOut} onClick={() => void retry()}>
              Повторить
            </Button>
          }
        />
      ) : null}
      {open && hasMyMaterials(user) ? (
        <MyMaterialsLine
          onOpen={() => {
            onClose();
            navigate(MY_MATERIALS_PATH);
          }}
        />
      ) : null}
      <Typography.Title level={5} style={{ marginTop: 0 }}>
        Профиль
      </Typography.Title>
      <Form
        layout="vertical"
        form={profileForm}
        onFinish={onSaveProfile}
        disabled={savingProfile}
      >
        <Form.Item label="Email">
          <Input value={user.email} disabled />
        </Form.Item>
        <Form.Item
          name="fullName"
          label="ФИО"
          rules={[{ max: 200, message: 'Не более 200 символов' }]}
        >
          <Input placeholder="Иванов Иван Иванович" autoComplete="name" />
        </Form.Item>
        <Form.Item
          name="phone"
          label="Номер телефона"
          extra={
            user.role === 'manager'
              ? 'Используется в мобильном приложении: инспектор сможет позвонить вам со страницы материалов поставки.'
              : undefined
          }
          rules={[{ max: 32, message: 'Не более 32 символов' }]}
        >
          <Input
            placeholder="+7 …"
            autoComplete="tel"
            allowClear
            prefix={<PhoneOutlined style={{ color: '#bfbfbf' }} />}
          />
        </Form.Item>
        <Button type="primary" htmlType="submit" loading={savingProfile}>
          Сохранить
        </Button>
      </Form>

      <Divider />

      <Typography.Title level={5} style={{ marginTop: 0 }}>
        Смена пароля
      </Typography.Title>
      {ssoOnlyPassword ? (
        <Space direction="vertical">
          <Typography.Text type="secondary">
            Вы входите через единый вход su10 — пароль меняется в кабинете su10.
          </Typography.Text>
          {accountLink}
        </Space>
      ) : (
        <>
          {accountLink ? (
            <Alert
              type="info"
              showIcon
              style={{ marginBottom: 12 }}
              message="Входите через единый вход su10? Пароль меняется в кабинете su10."
              // На телефоне кнопка — под текстом: сбоку она сжимала его в узкий столбик.
              {...(phone ? { description: accountLink } : { action: accountLink })}
            />
          ) : null}
          <PasswordForm
            passwordForm={passwordForm}
            savingPassword={savingPassword}
            onChangePassword={onChangePassword}
          />
        </>
      )}
    </Modal>
  );
}

type PasswordValues = { currentPassword: string; newPassword: string; repeatPassword: string };

/** Форма смены пароля matcheck — для парольного входа. */
function PasswordForm({
  passwordForm,
  savingPassword,
  onChangePassword,
}: {
  passwordForm: FormInstance<PasswordValues>;
  savingPassword: boolean;
  onChangePassword: (values: PasswordValues) => Promise<void>;
}) {
  return (
    <>
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 12 }}
        message="После смены пароля все другие сессии будут закрыты. Эта останется активной."
      />
      <Form
        layout="vertical"
        form={passwordForm}
        onFinish={onChangePassword}
        disabled={savingPassword}
      >
        <Form.Item
          name="currentPassword"
          label="Текущий пароль"
          rules={[{ required: true, message: 'Введите текущий пароль' }]}
        >
          <Input.Password autoComplete="current-password" />
        </Form.Item>
        <Form.Item
          name="newPassword"
          label="Новый пароль"
          rules={[{ required: true, min: 8, message: 'Минимум 8 символов' }]}
          extra="≥ 8 символов, 3 класса (буквы/цифры/спецсимволы), не из утечек HIBP."
        >
          <Input.Password autoComplete="new-password" />
        </Form.Item>
        <Form.Item
          name="repeatPassword"
          label="Повтор нового пароля"
          dependencies={['newPassword']}
          rules={[
            { required: true, message: 'Повторите новый пароль' },
            ({ getFieldValue }) => ({
              validator(_, value) {
                if (!value || value === getFieldValue('newPassword')) return Promise.resolve();
                return Promise.reject(new Error('Пароли не совпадают'));
              },
            }),
          ]}
        >
          <Input.Password autoComplete="new-password" />
        </Form.Item>
        <Button type="primary" htmlType="submit" loading={savingPassword}>
          Сменить пароль
        </Button>
      </Form>
    </>
  );
}
