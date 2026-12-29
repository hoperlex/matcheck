import type { FastifyRequest } from 'fastify';
import type { PageAction, PageId } from '@matcheck/contracts';
import { effectiveOverrides } from './capabilities.js';
import { isAllowed } from './matrix.js';
import { PermissionError } from './error.js';

type PermissionCell = { page: PageId; action: PageAction };

/**
 * Проверка права внутри хендлера — для маршрутов класса `in-handler`, где
 * страница или действие неизвестны до обращения к БД:
 *   • POST /deliveries|/shipments — upsert, create или edit решается
 *     наличием строки (наличие input.id не годится: офлайн-запись с планшета
 *     приходит с готовым UUID);
 *   • /photos/* — вид операции виден только после findPhoto().
 *
 * ВАЖНО про порядок вызова в /photos/*: assertPermission ставится ПОСЛЕ
 * существующих проверок видимости конкретной строки (siteId инспектора,
 * photoVisibleToContractor) и ДО работы с S3. Эти проверки намеренно
 * отвечают 404, чтобы не раскрывать существование чужого фото; поставив
 * права первыми, мы превратили бы 404 в 403 и слили бы сам факт наличия
 * записи.
 *
 * Бросает PermissionError (403 permission_denied) — его подхватывает общий
 * error-handler.
 */
export function assertPermission(
  req: FastifyRequest,
  page: PageId,
  action: PageAction,
): Promise<void> {
  return assertAnyPermission(req, [{ page, action }]);
}

/** То же, когда маршрут открывает любое из прав. Отказ называет первое. */
export async function assertAnyPermission(
  req: FastifyRequest,
  cells: [PermissionCell, ...PermissionCell[]],
): Promise<void> {
  const app = req.server;
  // Плагин прав может быть не зарегистрирован — так собирают Fastify
  // интеграционные тесты отдельных роутов. Отсутствие декоратора равносильно
  // выключенному enforcement; падать с 500 из-за необъявленной зависимости
  // нельзя (на 5xx мобильный MutationProcessor уходит в Backoff, и очередь
  // мутаций на планшете встаёт намертво). Что боевой сервер плагин
  // действительно регистрирует — проверяет отдельный тест.
  if (!app.permissions?.enforced) return;

  const user = req.user;
  // Публичный роут: req.user не заполняется, матрице нечего проверять.
  if (!user) return;
  if (user.role === 'admin') return;
  // «Пользователь» вне матрицы: до обработчика он доходит только по разрешающему
  // списку (plugins/permissions.ts), а данные ограничивает сам обработчик.
  if (user.role === 'member') return;

  const overrides = await app.permissions.get();
  const { role } = user;
  if (cells.some((c) => isAllowed(overrides, role, c.page, c.action))) return;

  const [{ page, action }] = cells;
  await app.logUnauthorized(req, 403, `permission_denied:${page}:${action}`, user.id);
  throw new PermissionError(page, action);
}

/**
 * Что из действий страницы доступно роли — тем же решением, что и у маршрутов: ответ
 * подсказывает интерфейсу кнопки, и на показанную сервер не должен отвечать 403. При
 * выключенном enforcement — дефолты, как в /me/permissions.
 *
 * undefined — матрица роль не ограничивает: админ, «Пользователь» (его действия решает
 * сам обработчик) или плагин прав не зарегистрирован.
 */
export async function grantedActions<A extends PageAction>(
  req: FastifyRequest,
  page: PageId,
  actions: readonly A[],
): Promise<Record<A, boolean> | undefined> {
  const { permissions } = req.server;
  const role = req.user?.role;
  if (!permissions || !role || role === 'admin' || role === 'member') return undefined;
  const overrides = await effectiveOverrides(permissions);
  return Object.fromEntries(actions.map((a) => [a, isAllowed(overrides, role, page, a)])) as Record<A, boolean>;
}
