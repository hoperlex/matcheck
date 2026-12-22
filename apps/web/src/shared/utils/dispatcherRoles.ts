/**
 * Роли маршрутов диспетчера: ① «УПД есть», состояние и ② «Проверено» (`…/dispatcher*`), правка вида
 * строк УПД (`…/expense`) — allow-list сервера `authorize('admin', 'manager', 'monitor')`.
 *
 * Одной ячейки «Проверка» по приёмкам мало: роль, которой её выдали (расширение по умолчанию всем,
 * например инспектору КПП), получила бы кнопки, на которые сервер отвечает 403. Гейт в вебе —
 * «роль из списка И ячейка».
 */
export const DISPATCHER_ROLES: readonly string[] = ['admin', 'manager', 'monitor'];

export function isDispatcherRole(role: string | null | undefined): boolean {
  return !!role && DISPATCHER_ROLES.includes(role);
}
