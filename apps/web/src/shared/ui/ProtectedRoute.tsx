import { Navigate, useLocation } from 'react-router-dom';
import type { ReactNode } from 'react';
import type { PageGroup, PageId, UserRole } from '@matcheck/contracts';
import { useAuthStore } from '../../stores/auth';
import { usePermissionsStore } from '../../stores/permissions';
import { canView, canViewGroup } from '../utils/permissions';
import { NoAccess } from './NoAccess';

/**
 * Гард роута.
 *
 * Когда задан `page`/`group`, решает ТОЛЬКО матрица: она умеет и сужать, и
 * расширять, поэтому конъюнкция со старым списком ролей сделала бы выданное
 * право бесполезным — страница осталась бы закрытой. `roles` работает как
 * прежде лишь там, где страницы в матрице нет вовсе.
 *
 * Отказ показывает NoAccess, а НЕ редирект на корень: корень ведёт на первый
 * доступный раздел, и при закрытом разделе редирект зациклился бы.
 */
export function ProtectedRoute({
  roles,
  page,
  group,
  children,
}: {
  roles?: UserRole[];
  page?: PageId;
  group?: PageGroup;
  children: ReactNode;
}) {
  const user = useAuthStore((s) => s.user);
  const perms = usePermissionsStore((s) => s.perms);
  const location = useLocation();

  if (!user) {
    // Куда вернуться после входа — и в state (вход по паролю), и в адресе:
    // вход через su10 уходит со страницы полной навигацией, и state его не
    // переживает (Login передаёт returnUrl в /api/auth/oidc/login).
    const back = `${location.pathname}${location.search}`;
    const to = back && back !== '/' ? `/login?returnUrl=${encodeURIComponent(back)}` : '/login';
    return <Navigate to={to} replace state={{ from: location }} />;
  }
  if (page) {
    return canView(perms, page, user.role) ? <>{children}</> : <NoAccess />;
  }
  if (group) {
    return canViewGroup(perms, group, user.role) ? <>{children}</> : <NoAccess />;
  }
  if (roles && !roles.includes(user.role)) {
    return <Navigate to="/" replace />;
  }
  return <>{children}</>;
}
