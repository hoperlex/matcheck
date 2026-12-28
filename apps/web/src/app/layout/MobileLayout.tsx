import { useMemo, useState, createElement } from 'react';
import { Layout, Drawer, Button, Menu, Tag, Typography } from 'antd';
import { MenuOutlined, UserOutlined } from '@ant-design/icons';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useAuthStore } from '../../stores/auth';
import { usePermissionsStore } from '../../stores/permissions';
import { menuItems } from './navItems';
import { roleLabel } from '../../shared/constants/roleLabels';
import { UserProfileModal } from '../../components/UserProfileModal';
import { LegacyQueueBanner } from '../../components/LegacyQueueBanner';
import { NotificationsBell } from '../../components/NotificationsBell';
import { useOperationsCounters } from '../../shared/hooks/useOperationsCounters';
import { useAwaitingMyApproval } from '../../shared/hooks/useAwaitingMyApproval';
import { sectionUrl } from '../../shared/listMemory';
import { MemberTabs } from './MemberTabs';

const { Header, Content, Footer } = Layout;

const PRIMARY_KEYS = ['/kpp', '/documents', '/my-materials'];

export function MobileLayout() {
  const user = useAuthStore((s) => s.user);
  // Меню перестраивается, когда права приезжают или меняются (polling/focus).
  const perms = usePermissionsStore((s) => s.perms);
  const navigate = useNavigate();
  const location = useLocation();
  const [open, setOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const counters = useOperationsCounters();
  const operationsCount = counters.data?.completedToday ?? 0;
  const awaitingCount = useAwaitingMyApproval(user?.role === 'member');

  // Мемоизируем меню: без этого label с Tag пересоздаётся на каждом рендере и
  // antd Menu ремонтирует узел label → тег «Сегодня: +N» мигает. useMemo — до
  // early-return ниже (порядок хуков).
  const allItems = useMemo(() => {
    if (!user) return [];
    // Drawer-меню — label с Tag «+N» для «Операции».
    return menuItems(perms, user).map((n) => ({
      key: n.path,
      icon: createElement(n.icon),
      label:
        n.key === 'operations' && operationsCount > 0 ? (
          <span>
            {n.label}
            <Tag color="green" style={{ marginLeft: 16, marginInlineEnd: 0 }}>
              Сегодня: +{operationsCount}
            </Tag>
          </span>
        ) : (
          n.label
        ),
    }));
  }, [user, perms, operationsCount]);
  // Footer-табы — короткие label без Tag (узкие тач-цели, +N испортит верстку).
  const tabItems = useMemo(
    () =>
      allItems
        .filter((it) => PRIMARY_KEYS.includes(it.key))
        .map((it) => {
          const orig = user
            ? menuItems(perms, user).find((n) => n.path === it.key)
            : undefined;
          return { ...it, label: orig?.label ?? it.label };
        }),
    [allItems, user, perms],
  );

  if (!user) return null;
  const displayName = user.fullName?.trim() || user.email;

  // «Пользователь» (МОЛ, подрядчик): раздел один, боковое меню ему не нужно. Высота — ровно
  // экран: нижние вкладки всегда на виду, а не под двумя сотнями строк.
  if (user.role === 'member') {
    return (
      <Layout style={{ height: '100dvh' }}>
        <Header style={{ background: '#fff', padding: '0 4px 0 12px', height: 52, lineHeight: 'normal', display: 'flex', alignItems: 'center', gap: 8 }}>
          <img src="/favicon.svg" alt="" width={26} height={26} style={{ borderRadius: 7 }} />
          <Typography.Text strong style={{ fontSize: 16, flex: 1 }}>
            Матбаланс
          </Typography.Text>
          <Button
            type="text"
            size="large"
            icon={<UserOutlined />}
            aria-label="Личный кабинет"
            onClick={() => setProfileOpen(true)}
          />
        </Header>
        <UserProfileModal open={profileOpen} onClose={() => setProfileOpen(false)} />
        <Content style={{ padding: 12, background: '#f5f5f5', flex: 1, minHeight: 0, overflowY: 'auto' }}>
          <LegacyQueueBanner />
          <Outlet />
        </Content>
        <MemberTabs awaiting={awaitingCount} />
      </Layout>
    );
  }

  return (
    <Layout style={{ minHeight: '100dvh' }}>
      <Header
        style={{
          background: '#fff',
          padding: '0 12px',
          display: 'flex',
          alignItems: 'center',
          gap: 12,
        }}
      >
        <Button icon={<MenuOutlined />} onClick={() => setOpen(true)} size="large" />
        <Typography.Text strong style={{ fontSize: 16, flex: 1 }}>
          matcheck
        </Typography.Text>
        <NotificationsBell />
        <Typography.Text code style={{ fontSize: 11 }}>
          {roleLabel(user.role)}
        </Typography.Text>
      </Header>
      <Drawer
        open={open}
        onClose={() => setOpen(false)}
        placement="left"
        width={280}
        title={displayName}
      >
        <Menu
          mode="inline"
          selectedKeys={[location.pathname]}
          items={allItems}
          onClick={(e) => {
            // Как на десктопе: в раздел — с его вкладкой и фильтрами.
            navigate(sectionUrl(e.key));
            setOpen(false);
          }}
        />
        {/* Кнопка «Выход» переехала в footer модалки Личного кабинета —
            единственная точка выхода из системы (UX-стандарт). */}
        <Button
          icon={<UserOutlined />}
          block
          style={{ marginTop: 16 }}
          onClick={() => {
            setOpen(false);
            setProfileOpen(true);
          }}
          size="large"
        >
          Личный кабинет
        </Button>
      </Drawer>
      <UserProfileModal open={profileOpen} onClose={() => setProfileOpen(false)} />
      <Content
        style={{
          padding: 12,
          background: '#f5f5f5',
          flex: 1,
          overflowY: 'auto',
          // Симметрично DesktopLayout: резервируем полосу прокрутки, чтобы её
          // появление/исчезновение не меняло ширину контента (иначе фильтры
          // «дребезжат» при выборе значения). Основной баг на desktop, но
          // держим оба layout'а одинаковыми.
          scrollbarGutter: 'stable',
        }}
      >
        {/* Неотправленное из прежней общей базы браузера (до баз на пользователя). */}
        <LegacyQueueBanner />
        <Outlet />
      </Content>
      <Footer style={{ padding: 0, background: '#fff', borderTop: '1px solid #f0f0f0' }}>
        <div style={{ display: 'grid', gridTemplateColumns: `repeat(${tabItems.length}, 1fr)` }}>
          {tabItems.map((tab) => (
            <Button
              key={tab.key}
              type={location.pathname === tab.key ? 'primary' : 'text'}
              size="large"
              onClick={() => navigate(sectionUrl(tab.key))}
              style={{ height: 56, borderRadius: 0 }}
            >
              {tab.label}
            </Button>
          ))}
        </div>
      </Footer>
    </Layout>
  );
}
