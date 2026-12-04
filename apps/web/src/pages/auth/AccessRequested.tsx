import { Button, Result, Space } from 'antd';
import { LogoutOutlined, ReloadOutlined } from '@ant-design/icons';
import { hardNavigate, SSO_END_SESSION_URL, ssoLoginUrl } from '../../services/navigation';
import { AuthLayout, MATBALANS_BRAND } from './AuthLayout';

/**
 * «Заявка отправлена» — человек вошёл через su10, доступ к порталу у него
 * есть, но в портале он ещё ни с кем не связан. Администратор привяжет учётку
 * или создаст пользователя во вкладке «Заявки на доступ».
 *
 * «Проверить ещё раз» — снова вход через su10: если заявку уже одобрили,
 * человек попадёт в портал без пароля (сессия su10 жива).
 */
export default function AccessRequestedPage(): JSX.Element {
  return (
    <AuthLayout title="Заявка на доступ" brand={MATBALANS_BRAND}>
      <Result
        status="info"
        style={{ padding: '8px 0' }}
        title="Заявка отправлена администратору портала"
        subTitle="Вход откроется после её одобрения."
        extra={
          <Space wrap style={{ justifyContent: 'center' }}>
            <Button
              type="primary"
              size="large"
              icon={<ReloadOutlined />}
              onClick={() => hardNavigate(ssoLoginUrl('/'))}
            >
              Проверить ещё раз
            </Button>
            <Button
              size="large"
              icon={<LogoutOutlined />}
              onClick={() => hardNavigate(SSO_END_SESSION_URL)}
            >
              Выйти
            </Button>
          </Space>
        }
      />
    </AuthLayout>
  );
}
