import { Button, Result } from 'antd';
import { LogoutOutlined } from '@ant-design/icons';
import { hardNavigate, SSO_END_SESSION_URL } from '../../services/navigation';
import { AuthLayout, MATBALANS_BRAND } from './AuthLayout';

/**
 * «Нет доступа к Матбалансу» — итог входа через su10, когда у учётки нет роли
 * доступа к порталу (или доступ отозвали во время работы). Сессии портала
 * здесь нет; «Выйти» закрывает сессию su10, чтобы войти под другой учёткой.
 *
 * Вне ProtectedRoute и без bootstrap (AuthProvider), иначе отказ продления
 * возвращал бы сюда же по кругу.
 */
export default function NoAccessPage(): JSX.Element {
  return (
    <AuthLayout title="Нет доступа" brand={MATBALANS_BRAND}>
      <Result
        status="403"
        style={{ padding: '8px 0' }}
        title="Нет доступа к Матбалансу"
        subTitle="Запросите доступ у администратора."
        extra={
          <Button
            icon={<LogoutOutlined />}
            size="large"
            onClick={() => hardNavigate(SSO_END_SESSION_URL)}
          >
            Выйти
          </Button>
        }
      />
    </AuthLayout>
  );
}
