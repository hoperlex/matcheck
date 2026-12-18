import { lookupRule } from './route-map.js';

/**
 * Разрешающий список маршрутов роли «Пользователь» (member, склады).
 *
 * У роли нет ни одного права матрицы, и выдать ей их нельзя (canExpand). Её доступ —
 * ровно этот список плюс самообслуживание (маршруты с политикой `allow` в реестре:
 * вход, выход, смена пароля, свои права). Всё остальное — 403, при любом значении
 * PERMISSIONS_ENFORCE: хук стоит до раннего выхода по флагу.
 *
 * Именно разрешающий список: новый маршрут Пользователю закрыт, пока его сюда
 * сознательно не добавят. Данные внутри маршрута ограничивает сам обработчик —
 * держателем учётки (запись МОЛ или подрядчик), а не объектами.
 *
 * Ключ — «МЕТОД шаблон», как в реестре прав.
 */
export const MEMBER_ROUTES: ReadonlySet<string> = new Set<string>([
  // Этап Э4b: «Мои материалы» и свои заявки — добавляются вместе с обработчиками.
]);

export function memberRouteAllowed(method: string, routeTemplate: string): boolean {
  const key = `${method.toUpperCase()} ${routeTemplate}`;
  if (MEMBER_ROUTES.has(key)) return true;
  // HEAD fastify отвечает GET-обработчиком: разрешён ровно тогда, когда разрешён GET.
  if (method.toUpperCase() === 'HEAD' && MEMBER_ROUTES.has(`GET ${routeTemplate}`)) return true;
  return lookupRule(method, routeTemplate)?.matrixOnly?.mode === 'allow';
}
