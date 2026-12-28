import { useEffect, useRef, useState } from 'react';
import { Form, Input, Button, Typography, Alert, Space, Spin, Divider } from 'antd';
import { LoginOutlined } from '@ant-design/icons';
import { useNavigate, useLocation, Link, Navigate, useSearchParams } from 'react-router-dom';
import type { AuthConfigResponse, LoginResponse } from '@matcheck/contracts';
import { api, ApiError } from '../../services/api';
import { syncPermissions } from '../../services/permissionsSync';
import { localizeApiError, ssoErrorMessage } from '../../services/errorMessages';
import { useAuthConfig } from '../../services/authConfig';
import { hardNavigate, safeReturnUrl, ssoLoginUrl } from '../../services/navigation';
import { useBreakpoint } from '../../shared/hooks/useBreakpoint';
import { useAuthStore } from '../../stores/auth';
import { AuthLayout, MATBALANS_BRAND } from './AuthLayout';

type LocationState = { from?: { pathname: string; search?: string } };

/**
 * Защита от петли «/login → su10 → портал → /login → su10…»: не больше двух
 * автопереходов за две минуты (счётчик в sessionStorage вкладки). Дальше —
 * стоп и кнопка: человек увидит, что что-то не так, вместо мелькания страниц.
 */
const LOOP_KEY = 'matcheck.sso.autoRedirects';
const LOOP_WINDOW_MS = 2 * 60_000;
const LOOP_MAX = 2;

function recentAutoRedirects(now: number): number[] {
  try {
    const raw = window.sessionStorage.getItem(LOOP_KEY);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(list)
      ? list.filter((t): t is number => typeof t === 'number' && now - t < LOOP_WINDOW_MS)
      : [];
  } catch {
    return [];
  }
}

/** Можно ли сейчас автоматически перейти в su10 (без записи). */
export function autoRedirectAllowed(now: number = Date.now()): boolean {
  try {
    // Без sessionStorage защиты от петли нет — тогда автопереход не делаем.
    window.sessionStorage.getItem(LOOP_KEY);
  } catch {
    return false;
  }
  return recentAutoRedirects(now).length < LOOP_MAX;
}

/** Учесть автопереход в su10. */
export function recordAutoRedirect(now: number = Date.now()): void {
  try {
    window.sessionStorage.setItem(LOOP_KEY, JSON.stringify([...recentAutoRedirects(now), now]));
  } catch {
    /* см. autoRedirectAllowed */
  }
}

function SsoButton({ returnUrl, primary }: { returnUrl: string; primary: boolean }) {
  return (
    <Button
      type={primary ? 'primary' : 'default'}
      size="large"
      block
      icon={<LoginOutlined />}
      onClick={() => hardNavigate(ssoLoginUrl(returnUrl))}
    >
      Войти через единый вход su10
    </Button>
  );
}

/**
 * Вход в портал.
 *
 *  - Живая сессия (вкладка уже вошла) → сразу туда, откуда пришли.
 *  - `keycloak` (вход только через su10) → автопереход на страницу входа su10
 *    с возвратом на исходный адрес. Без автоперехода — если su10 вернул ошибку
 *    (`?sso_error=`), после выхода (`?state=logged_out`) и при петле.
 *  - `mixed` → кнопка su10 над прежней формой пароля.
 *  - `password` → прежняя форма, как до единого входа.
 */
export default function LoginPage() {
  const user = useAuthStore((s) => s.user);
  const location = useLocation();
  const [params] = useSearchParams();
  const { config } = useAuthConfig();

  const fromState = (location.state as LocationState | null)?.from;
  const returnUrl = safeReturnUrl(
    params.get('returnUrl') ?? (fromState ? `${fromState.pathname}${fromState.search ?? ''}` : '/'),
  );

  // Вкладка уже вошла (вернулись из su10 на /login, открыли вход в соседней
  // вкладке) — форма не нужна.
  if (user) return <Navigate to={returnUrl} replace />;
  if (!config) {
    return (
      <AuthLayout title="Вход в систему">
        <Spin />
      </AuthLayout>
    );
  }
  return <LoginByMode config={config} returnUrl={returnUrl} />;
}

function LoginByMode({ config, returnUrl }: { config: AuthConfigResponse; returnUrl: string }) {
  const [params] = useSearchParams();
  const ssoError = ssoErrorMessage(params.get('sso_error'));
  const loggedOut = params.get('state') === 'logged_out';
  const sessionExpired = useAuthStore((s) => s.sessionExpired);
  const auto = config.mode === 'keycloak' && config.ssoReady && !ssoError && !loggedOut;
  // Решение об автопереходе — один раз при показе страницы. Сама запись
  // перехода и навигация — в эффекте под флагом: StrictMode вызывает и
  // инициализатор, и эффект дважды, а учесть переход нужно один раз.
  const [redirecting] = useState(() => auto && autoRedirectAllowed());
  const fired = useRef(false);

  useEffect(() => {
    if (!redirecting || fired.current) return;
    fired.current = true;
    recordAutoRedirect();
    hardNavigate(ssoLoginUrl(returnUrl), { replace: true });
  }, [redirecting, returnUrl]);

  if (config.mode === 'password') {
    return (
      <AuthLayout title="Вход в систему" subtitle="Введите данные для доступа к порталу">
        <Space direction="vertical" style={{ width: '100%' }} size="middle">
          {ssoError ? <Alert type="warning" message={ssoError} showIcon /> : null}
          <PasswordLoginForm returnUrl={returnUrl} sessionExpired={sessionExpired} />
        </Space>
      </AuthLayout>
    );
  }

  const notices = (
    <>
      {ssoError ? <Alert type="warning" message={ssoError} showIcon /> : null}
      {loggedOut && !ssoError ? (
        <Alert type="success" message="Вы вышли из Матбаланса" showIcon />
      ) : null}
      {sessionExpired && !ssoError && !loggedOut ? (
        <Alert type="warning" message="Сессия истекла — войдите снова" showIcon />
      ) : null}
    </>
  );

  if (config.mode === 'mixed') {
    return (
      <AuthLayout
        title="Вход в систему"
        subtitle="Единый вход su10 или пароль портала"
        brand={MATBALANS_BRAND}
      >
        <Space direction="vertical" style={{ width: '100%' }} size="middle">
          {notices}
          {config.ssoReady ? (
            <>
              <SsoButton returnUrl={returnUrl} primary />
              <Divider plain style={{ margin: '4px 0' }}>
                или по паролю
              </Divider>
            </>
          ) : null}
          <PasswordLoginForm
            returnUrl={returnUrl}
            sessionExpired={false}
            secondary={config.ssoReady}
          />
        </Space>
      </AuthLayout>
    );
  }

  // keycloak: офис входит только через su10.
  return (
    <AuthLayout title="Вход в систему" subtitle="Через единый вход su10" brand={MATBALANS_BRAND}>
      <Space direction="vertical" style={{ width: '100%' }} size="middle">
        {notices}
        {redirecting ? (
          <Space>
            <Spin size="small" />
            <Typography.Text type="secondary">
              Переходим на страницу единого входа su10…
            </Typography.Text>
          </Space>
        ) : null}
        {!redirecting && auto ? (
          // Петля: два автоперехода за две минуты — дальше только по кнопке.
          <Alert
            type="info"
            showIcon
            message="Не удалось войти автоматически. Нажмите «Войти через единый вход su10»."
          />
        ) : null}
        {!config.ssoReady ? (
          <Alert
            type="warning"
            showIcon
            message="Единый вход su10 временно недоступен. Попробуйте позже или обратитесь к администратору портала."
          />
        ) : null}
        <SsoButton returnUrl={returnUrl} primary />
      </Space>
    </AuthLayout>
  );
}

/** Прежняя форма входа по паролю — без изменений поведения. */
function PasswordLoginForm({
  returnUrl,
  sessionExpired,
  secondary = false,
}: {
  returnUrl: string;
  sessionExpired: boolean;
  secondary?: boolean;
}) {
  const navigate = useNavigate();
  const setAuth = useAuthStore((s) => s.setAuth);
  const [error, setError] = useState<string | null>(null);
  const [ssoOnly, setSsoOnly] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  // На телефоне ссылки — каждая своей строкой: слитно по ним не попасть пальцем.
  const link = useBreakpoint() === 'mobile' ? { display: 'block', padding: '8px 0' } : {};

  const onFinish = async (values: { email: string; password: string }) => {
    setError(null);
    setSsoOnly(false);
    setSubmitting(true);
    try {
      const res = await api.post<LoginResponse>('/auth/login', values);
      setAuth(res.accessToken, res.user);
      // Права — до перехода на страницу: иначе первый экран после входа
      // рисуется по дефолтам роли и тут же перестраивается. Загрузку уже
      // начала подписка permissionsScheduler на смену пользователя, здесь мы
      // лишь дожидаемся её (single-flight, один сетевой запрос). Отказ не
      // блокирует вход — работаем по дефолтам, сервер всё равно проверяет сам.
      await syncPermissions(res.user);
      // Вместе с query: после истечения сессии человек возвращается к тому же
      // списку с теми же фильтрами, а не к голому разделу.
      navigate(returnUrl, { replace: true });
    } catch (err) {
      // Пароль офиса закрыт (режим keycloak включили, пока страница была
      // открыта) — показываем путь через su10.
      if (err instanceof ApiError && err.code === 'sso_only') setSsoOnly(true);
      setError(localizeApiError(err, 'Ошибка входа'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      {error ? (
        <Alert type="error" message={error} showIcon />
      ) : sessionExpired ? (
        <Alert type="warning" message="Сессия истекла — войдите снова" showIcon />
      ) : null}
      {ssoOnly ? <SsoButton returnUrl={returnUrl} primary /> : null}
      <Form layout="vertical" onFinish={onFinish} disabled={submitting} size="large">
        <Form.Item
          name="email"
          label="Email"
          rules={[{ required: true, type: 'email', message: 'Введите корректный email' }]}
        >
          <Input autoComplete="username" inputMode="email" autoFocus={!secondary} />
        </Form.Item>
        <Form.Item
          name="password"
          label="Пароль"
          rules={[{ required: true, message: 'Введите пароль' }]}
        >
          <Input.Password autoComplete="current-password" />
        </Form.Item>
        <Button
          type={secondary ? 'default' : 'primary'}
          htmlType="submit"
          loading={submitting}
          block
          size="large"
        >
          Войти
        </Button>
      </Form>
      <Typography.Text type="secondary" style={{ fontSize: 13, ...link }}>
        <Link to="/forgot-password">Забыли пароль?</Link>
      </Typography.Text>
      <Typography.Text type="secondary" style={{ fontSize: 13, ...link }}>
        Нет аккаунта? <Link to="/register">Зарегистрироваться</Link>
      </Typography.Text>
    </>
  );
}
