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
  // «Мои материалы»: держатель — из привязки учётки (routes/warehouses.ts).
  'GET /api/v1/warehouses/me',
  'GET /api/v1/warehouses/me/history',
  'GET /api/v1/warehouses/me/trail',
  'GET /api/v1/warehouses/me/transfer-options',
  // Свои заявки на перемещение: скоуп держателя и правила — domain/transfers/service.ts,
  // проверка тела — domain/transfers/member.ts.
  'GET /api/v1/transfers',
  'GET /api/v1/transfers/:id',
  'POST /api/v1/transfers',
  'POST /api/v1/transfers/preview',
  'PATCH /api/v1/transfers/:id',
  'POST /api/v1/transfers/:id/cancel',
  // Направленные ему: подтвердить и отклонить (кто вправе — decisionRefusal в сервисе);
  // чужой остаток в предпросмотре скрыт (preview.ts).
  'POST /api/v1/transfers/:id/preview',
  'POST /api/v1/transfers/:id/approve',
  'POST /api/v1/transfers/:id/confirm',
  'POST /api/v1/transfers/:id/reject',
  'POST /api/v1/transfers/:id/attachments',
  'DELETE /api/v1/transfers/:id/attachments/:attachmentId',
  'GET /api/v1/transfers/:id/attachments/:attachmentId/file',
  'GET /api/v1/transfers/:id/print/waybill.pdf',
  'GET /api/v1/transfers/items-template.xlsx',
  'POST /api/v1/transfers/items-import',
]);

export function memberRouteAllowed(method: string, routeTemplate: string): boolean {
  const key = `${method.toUpperCase()} ${routeTemplate}`;
  if (MEMBER_ROUTES.has(key)) return true;
  // HEAD fastify отвечает GET-обработчиком: разрешён ровно тогда, когда разрешён GET.
  if (method.toUpperCase() === 'HEAD' && MEMBER_ROUTES.has(`GET ${routeTemplate}`)) return true;
  return lookupRule(method, routeTemplate)?.matrixOnly?.mode === 'allow';
}
