import { z } from 'zod';
import { UserRoleSchema, type UserRole } from './auth.js';

/**
 * Матрица прав ролей: «роль × страница × действие».
 *
 * Матрица умеет и СУЖАТЬ, и РАСШИРЯТЬ. Дефолт (см. PAGE_CATALOG[].base) в
 * точности повторяет права, которые роль имеет сегодня в коде — пересечение
 * навигации веба (navItems.ts + гарды router.tsx) и allow-list'ов API
 * (app.authorize + inline-проверки). Он остаётся стартовым значением, но
 * потолком быть перестал: строка в БД задаёт итог как есть.
 *
 * Границы расширения — здесь же, в NEVER_GRANTABLE и EXPANDABLE_WRITE_ROLES,
 * и продублированы в рантайм-резолвере: БД правят и руками.
 *
 * Роли admin здесь нет вовсе — она обходит матрицу целиком (иначе админ
 * способен снять себе доступ к вкладке «Роли» и остаться без пути назад).
 */

export const PageActionSchema = z.enum(['view', 'create', 'edit', 'delete', 'review', 'reparse']);
export type PageAction = z.infer<typeof PageActionSchema>;

/**
 * Порядок колонок в UI и в любых перечислениях.
 *
 * `review` («Проверять») и `reparse` («Распознавать повторно») добавлены В КОНЕЦ
 * намеренно: четыре привычные колонки не должны съезжать. Оба действия узкие —
 * `review` применим только к Операциям, `reparse` только к Документам, — и на
 * прочих страницах ячейка не рисуется (см. isActionApplicable).
 */
export const PAGE_ACTIONS = ['view', 'create', 'edit', 'delete', 'review', 'reparse'] as const;

export const PAGE_ACTION_LABELS: Record<PageAction, string> = {
  view: 'Просмотр',
  create: 'Создавать',
  edit: 'Редактировать',
  delete: 'Удалять',
  review: 'Проверять',
  reparse: 'Распознавать повторно',
};

/**
 * Действия, без которых мобильный клиент КПП перестаёт работать. Из НИХ, а не
 * из всего PAGE_ACTIONS, строится LOCKED_CELLS.
 *
 * Разделение существенное: любое новое действие, добавленное в PAGE_ACTIONS,
 * иначе автоматически становилось бы у инспектора включённым и неснимаемым —
 * даже если планшет о нём не подозревает. Так и вышло бы с `review`: отметка
 * проверки качества мобильному приложению не нужна вовсе.
 */
export const MOBILE_REQUIRED_ACTIONS: PageAction[] = ['view', 'create', 'edit', 'delete'];

/**
 * Роли, участвующие в матрице. admin исключён намеренно (см. заголовок).
 * В БД это закреплено CHECK-констрейнтом role <> 'admin'.
 */
export type ManagedRole = Exclude<UserRole, 'admin'>;
export const MANAGED_ROLES: ManagedRole[] = [
  'manager',
  'inspector_kpp',
  'contractor',
  'monitor',
  // observer в PAGE_CATALOG[].base не упоминается нигде — это и есть его пустой
  // дефолт: buildDefaultMatrix развернёт роль во все false. Но в MANAGED_ROLES
  // он обязан быть, иначе роль не попадёт ни в DEFAULT_MATRIX, ни в матрицу
  // админки, и обращение DEFAULT_MATRIX[role][page] упадёт в рантайме.
  'observer',
  // member («Пользователь», склады): тоже без единого права в дефолте, и выдать
  // ему ничего нельзя (canExpand). В списке — по той же причине, что observer:
  // DEFAULT_MATRIX[role] не должен падать на его учётке. Доступ ему открывает
  // разрешающий список маршрутов, а не матрица; колонку в «Ролях» веб прячет.
  'member',
];

export const ManagedRoleSchema = UserRoleSchema.exclude(['admin']);

export const PAGE_IDS = [
  'operations.deliveries',
  'operations.shipments',
  'operations.transfers',
  'documents.list',
  'documents.mail',
  'documents.extra_only',
  'materials_journal',
  'warehouses',
  'stats',
  'references.sites',
  'references.customer_counterparties',
  'references.suppliers',
  'references.units',
  'references.mol',
  'references.supplier_orders',
  'references.supplier_contracts',
  'references.counterparties_legacy',
  'references.responsible_persons',
  'references.materials',
  'references.assets',
  'admin.users',
  'admin.roles',
  'admin.llm_providers',
  'admin.prompts',
  'admin.edo_accounts',
  'admin.mail_accounts',
  'admin.api_access',
  'admin.sort_categories',
  'admin.access_requests',
  'admin.settings',
] as const;

export const PageIdSchema = z.enum(PAGE_IDS);
export type PageId = (typeof PAGE_IDS)[number];

/**
 * UI-группа. Разделы НЕ хранятся отдельными строками в БД и не участвуют в
 * резолвере: заголовок раздела в интерфейсе — просто групповой контрол над
 * дочерними страницами, а видимость раздела = some(children.view). Иначе
 * появились бы два независимых источника «закрытости», которые расходятся.
 */
export const PAGE_GROUPS = [
  'operations',
  'documents',
  'materials',
  'warehouses',
  'stats',
  'references',
  'admin',
] as const;
export type PageGroup = (typeof PAGE_GROUPS)[number];

export const PAGE_GROUP_LABELS: Record<PageGroup, string> = {
  operations: 'Операции',
  documents: 'Документы',
  materials: 'История поступлений',
  warehouses: 'Склады',
  stats: 'Статистика',
  references: 'Справочники',
  admin: 'Администрирование',
};

export type PagePermissions = Record<PageAction, boolean>;

export const PagePermissionsSchema = z.object({
  view: z.boolean(),
  create: z.boolean(),
  edit: z.boolean(),
  delete: z.boolean(),
  review: z.boolean(),
  reparse: z.boolean(),
});

export type PageCatalogEntry = {
  id: PageId;
  group: PageGroup;
  label: string;
  /** Какие из 4 действий вообще осмысленны для страницы. */
  actions: PageAction[];
  /**
   * Базовые (сегодняшние) права: какие роли имеют это действие ПРЯМО СЕЙЧАС.
   * Это потолок — матрица может только снять галочку, но не поставить там,
   * где роли нет в списке. admin в списках не указывается: он вне матрицы.
   */
  base: Partial<Record<PageAction, ManagedRole[]>>;
  /** Роут существует, но вкладки в меню нет (доступ только по прямой ссылке). */
  hidden?: boolean;
};

const CRUD: PageAction[] = ['view', 'create', 'edit', 'delete'];

/** Операции — единственные страницы, где есть отметка проверки качества. */
const CRUD_WITH_REVIEW: PageAction[] = [...CRUD, 'review'];

/** Документы — единственная страница, где есть повторное распознавание. */
const CRUD_WITH_REPARSE: PageAction[] = [...CRUD, 'reparse'];

/**
 * Справочники заказчика ведут себя одинаково: смотреть и править может
 * manager, удалять — только admin (canDelete = role === 'admin' на всех
 * страницах references/*).
 */
const referenceBase: PageCatalogEntry['base'] = {
  view: ['manager'],
  create: ['manager'],
  edit: ['manager'],
  delete: [],
};

/**
 * Операции: приёмки и отгрузки. Живут на одном роуте /operations и
 * различаются query-параметром ?type=, поэтому в матрице это две отдельные
 * страницы, а не одна.
 *
 * `review` — отметка проверки качества (PATCH /deliveries|shipments/:id/review),
 * единственная запись, которую оставляет monitor'у глобальный read-only-хук в
 * server.ts. Это ОТДЕЛЬНОЕ действие, а не часть edit, и вот почему.
 *
 * Одной ячейкой edit помечены четыре маршрута с разными allow-list: review
 * открыт admin/manager/monitor, а flags, supplier-from-directory, link-source и
 * share-link — только admin/manager. Пока отметка сидела внутри edit, право
 * монитора было БАЗОВЫМ, то есть никогда не считалось расширением и не обходило
 * authorize. Итог: галочка «Редактировать» у монитора включена, означает одну
 * лишь отметку, а выдать ему настоящую правку невозможно — включать нечего.
 * Разведя действия, мы возвращаем edit его прямой смысл: у монитора он снят по
 * умолчанию и выдаётся администратором как обычное расширение.
 */
const operationsBase: PageCatalogEntry['base'] = {
  view: ['manager', 'inspector_kpp', 'contractor', 'monitor'],
  create: ['manager', 'inspector_kpp'],
  edit: ['manager', 'inspector_kpp'],
  delete: ['manager', 'inspector_kpp'],
  review: ['manager', 'monitor'],
};

/** Вкладки «Администрирования» — целиком прерогатива admin. */
const adminOnly: PageCatalogEntry['base'] = {};

export const PAGE_CATALOG: PageCatalogEntry[] = [
  {
    id: 'operations.deliveries',
    group: 'operations',
    label: 'Приёмки',
    actions: CRUD_WITH_REVIEW,
    base: operationsBase,
  },
  {
    id: 'operations.shipments',
    group: 'operations',
    label: 'Отгрузки',
    actions: CRUD_WITH_REVIEW,
    base: operationsBase,
  },
  {
    id: 'operations.transfers',
    group: 'operations',
    label: 'Перемещения',
    actions: CRUD_WITH_REVIEW,
    // Заявки на перемещение между объектами (0172). create — завести заявку, edit —
    // править её до первого факта и отмечать отгрузку/приёмку на портале, delete —
    // отменить, review — подтвердить или отклонить (сервер дополнительно требует,
    // чтобы подтверждающий не был автором; получатель-«Пользователь» подтверждает вне
    // матрицы). Инспектор видит перемещения своего объекта (откуда или куда); подрядчик —
    // отдельным этапом, после его кабинета.
    base: {
      view: ['manager', 'inspector_kpp', 'monitor'],
      create: ['manager'],
      edit: ['manager'],
      delete: ['manager'],
      review: ['manager', 'monitor'],
    },
  },
  {
    id: 'documents.list',
    group: 'documents',
    label: 'Документы',
    // `reparse` — запуск повторного распознавания уже загруженного документа.
    // Отдельное действие, а не часть edit: правка полей документа и повторный
    // прогон через модель — разные по цене и по последствиям операции, и
    // выдавать их одной галочкой нельзя.
    actions: CRUD_WITH_REPARSE,
    // contractor видит /documents, но только свои строки (row-level scope в
    // lib/contractor-scope.ts). Писать не может — read-only роль.
    base: {
      view: ['manager', 'contractor'],
      create: ['manager'],
      edit: ['manager'],
      delete: ['manager'],
      // `reparse` не выдан в дефолте НИКОМУ, и это не осторожность, а следствие
      // правила «дефолт повторяет сегодняшний доступ»: маршрут новый, значит
      // сегодня его нет ни у одной роли. Право включает администратор — себе
      // оно доступно всегда (admin вне матрицы), остальным галочкой в «Ролях».
    },
  },
  {
    id: 'documents.mail',
    group: 'documents',
    label: 'Разбор почты',
    // Письма не создают вручную (их приносит воркер) и не удаляют из UI —
    // их «разбирают»: resolve / reject.
    actions: ['view', 'edit'],
    base: { view: ['manager'], edit: ['manager'] },
  },
  {
    id: 'documents.extra_only',
    group: 'documents',
    label: 'Комплекты без документов',
    actions: ['view'],
    base: { view: ['manager'] },
  },
  {
    id: 'materials_journal',
    group: 'materials',
    label: 'История поступлений',
    actions: ['view'],
    // API отдаёт журнал ещё и monitor'у, но пункта меню у него нет
    // (navItems.ts) — в дефолте берём пересечение, см. заголовок файла.
    base: { view: ['manager', 'inspector_kpp'] },
  },
  {
    id: 'warehouses',
    group: 'warehouses',
    label: 'Склады',
    actions: ['view'],
    // Остатки МОЛ и подрядчиков на дату, путь материала (план temp/warehouse). Начало
    // учёта и загрузки остатков — только admin (authorize в маршрутах), галочкой не
    // выдаются. Инспектору КПП склады не открываются (решение владельца 17.12.2026);
    // наблюдателю — галочкой, данные только его объектов.
    base: { view: ['manager', 'monitor'] },
  },
  {
    id: 'stats',
    group: 'stats',
    label: 'Статистика',
    actions: ['view'],
    base: { view: ['manager'] },
  },
  {
    id: 'references.sites',
    group: 'references',
    label: 'Объекты',
    actions: CRUD,
    base: referenceBase,
  },
  {
    id: 'references.customer_counterparties',
    group: 'references',
    label: 'Контрагенты',
    actions: CRUD,
    base: referenceBase,
  },
  {
    id: 'references.suppliers',
    group: 'references',
    label: 'Поставщики',
    actions: CRUD,
    base: referenceBase,
  },
  {
    id: 'references.units',
    group: 'references',
    label: 'Единицы измерения',
    actions: CRUD,
    base: referenceBase,
  },
  {
    id: 'references.mol',
    group: 'references',
    label: 'МОЛ',
    // Внешняя read-only БД ФОТ — писать туда нечем.
    actions: ['view'],
    base: { view: ['manager'] },
  },
  {
    id: 'references.supplier_orders',
    group: 'references',
    label: 'Заказы',
    // Заказы поставщикам из EstiMat — внешний read-only источник. «Редактировать»
    // здесь — запуск обхода кнопкой «Обновить»: это мутация, и под «Просмотром»
    // read-only-гард пропустил бы её любой роли с выданной галочкой.
    actions: ['view', 'edit'],
    base: { view: ['manager'], edit: ['manager'] },
  },
  {
    id: 'references.supplier_contracts',
    group: 'references',
    label: 'Договоры',
    // Договоры из 1С — пишет только CLI-импорт (scripts/import-contracts.ts),
    // в портале их только смотрят. Выбор договора в приёмке — ячейка операций.
    actions: ['view'],
    base: { view: ['manager'] },
  },
  {
    id: 'references.counterparties_legacy',
    group: 'references',
    label: 'Контрагенты (операционные)',
    actions: CRUD,
    base: referenceBase,
    hidden: true,
  },
  {
    id: 'references.responsible_persons',
    group: 'references',
    label: 'Ответственные лица',
    actions: CRUD,
    base: referenceBase,
    hidden: true,
  },
  {
    id: 'references.materials',
    group: 'references',
    label: 'Материалы',
    actions: CRUD,
    base: referenceBase,
    hidden: true,
  },
  {
    id: 'references.assets',
    group: 'references',
    label: 'Оборудование',
    actions: CRUD,
    base: referenceBase,
    hidden: true,
  },
  {
    id: 'admin.users',
    group: 'admin',
    label: 'Пользователи',
    // Пользователь заводится через самостоятельную регистрацию, админ его
    // только активирует и правит — «Создавать» на этой странице нечего.
    actions: ['view', 'edit', 'delete'],
    base: adminOnly,
  },
  {
    id: 'admin.roles',
    group: 'admin',
    label: 'Роли',
    // Список ролей фиксирован (pg enum) — правится только матрица доступа.
    actions: ['view', 'edit'],
    base: adminOnly,
  },
  {
    id: 'admin.llm_providers',
    group: 'admin',
    label: 'LLM провайдеры',
    actions: CRUD,
    base: adminOnly,
  },
  {
    id: 'admin.prompts',
    group: 'admin',
    label: 'Промпты',
    actions: CRUD,
    base: adminOnly,
  },
  {
    id: 'admin.edo_accounts',
    group: 'admin',
    label: 'ЭДО',
    // Учётка ЭДО не редактируется — её пересоздают (PATCH-роута нет).
    actions: ['view', 'create', 'delete'],
    base: adminOnly,
  },
  {
    id: 'admin.mail_accounts',
    group: 'admin',
    label: 'Почта',
    actions: CRUD,
    base: adminOnly,
  },
  {
    id: 'admin.api_access',
    group: 'admin',
    label: 'API-доступ',
    actions: CRUD,
    base: adminOnly,
  },
  {
    id: 'admin.sort_categories',
    group: 'admin',
    label: 'Категории материалов',
    actions: CRUD,
    base: adminOnly,
  },
  {
    // Заявки на доступ через единый вход su10: привязать учётку к пользователю,
    // создать пользователя, отклонить. Создание пользователя и привязка решают,
    // кто кем войдёт в портал, — поэтому только администратор.
    id: 'admin.access_requests',
    group: 'admin',
    label: 'Заявки на доступ',
    actions: ['view', 'edit'],
    base: adminOnly,
  },
  {
    id: 'admin.settings',
    group: 'admin',
    label: 'Настройки',
    actions: ['view', 'edit'],
    base: adminOnly,
  },
];

export const PAGE_BY_ID: Record<PageId, PageCatalogEntry> = Object.fromEntries(
  PAGE_CATALOG.map((p) => [p.id, p]),
) as Record<PageId, PageCatalogEntry>;

export function isActionApplicable(page: PageId, action: PageAction): boolean {
  return PAGE_BY_ID[page]?.actions.includes(action) ?? false;
}

/** Полная матрица прав: роль → страница → 4 флага. */
export type PermissionMatrix = Record<ManagedRole, Record<PageId, PagePermissions>>;

function buildDefaultMatrix(): PermissionMatrix {
  const out = {} as PermissionMatrix;
  for (const role of MANAGED_ROLES) {
    const byPage = {} as Record<PageId, PagePermissions>;
    for (const page of PAGE_CATALOG) {
      // Цикл по PAGE_ACTIONS, а не перечисление полей: добавленное действие
      // иначе молча оставалось бы false у всех ролей, и дефолт разошёлся бы с
      // каталогом.
      const perms = {} as PagePermissions;
      for (const action of PAGE_ACTIONS) {
        perms[action] = page.base[action]?.includes(role) ?? false;
      }
      byPage[page.id] = perms;
    }
    out[role] = byPage;
  }
  return out;
}

/**
 * Дефолт = сегодняшнее поведение. Единственный источник правды: миграция
 * таблицу НЕ засеивает (строка в БД = override, её отсутствие = «как в
 * дефолте»), иначе дефолт застыл бы слепком на день выката.
 */
export const DEFAULT_MATRIX: PermissionMatrix = buildDefaultMatrix();

export function defaultFor(role: ManagedRole, page: PageId): PagePermissions {
  return DEFAULT_MATRIX[role][page];
}

/**
 * Ячейки, которые снять нельзя ни через UI, ни через API, и которые
 * рантайм-резолвер форсирует в true даже при ручной правке БД.
 *
 * Причина одна: мобильный клиент КПП не обрабатывает 403 ни на одном экране —
 * он залипает молча, без сообщения пользователю. Планшет на объекте, которому
 * закрыли любое из этих действий, просто перестанет работать, и инспектор не
 * поймёт почему.
 *
 * Заблокированы 4 действия обеих страниц Операций:
 *   view   — без него мертвы GET /sync и GET /events;
 *   create — не создать приёмку и не загрузить фото (presign/confirm);
 *   edit   — мобилка правит существующие записи тем же POST-upsert;
 *   delete — мобилка помечает на удаление (POST /:id/mark-deletion).
 *
 * Источник списка — MOBILE_REQUIRED_ACTIONS, а НЕ PAGE_ACTIONS: замок обязан
 * покрывать ровно то, чем пользуется планшет. Иначе каждое новое действие
 * (первым таким стал `review`) автоматически становилось бы у инспектора
 * включённым и неснимаемым без единой строки обоснования.
 *
 * TODO: снять замок, когда мобильный клиент научится показывать 403
 * пользователю (тогда строку «Инспектор КПП × Операции» можно будет
 * настраивать, как остальные).
 */
export const LOCKED_CELLS: ReadonlySet<string> = new Set(
  (['operations.deliveries', 'operations.shipments'] as const).flatMap((page) =>
    MOBILE_REQUIRED_ACTIONS.map((action) => `inspector_kpp:${page}:${action}`),
  ),
);

export function cellKey(role: ManagedRole, page: PageId, action: PageAction): string {
  return `${role}:${page}:${action}`;
}

export function isLockedCell(role: ManagedRole, page: PageId, action: PageAction): boolean {
  return LOCKED_CELLS.has(cellKey(role, page, action));
}

/**
 * Права, которые нельзя выдать НИКОГДА и НИКОМУ, даже прямым UPDATE в БД.
 *
 * `admin.roles` — сама эта матрица: получив её, роль управляет доступом всех
 * остальных, включая себя, и вернуть контроль было бы некому.
 *
 * `admin.users:edit|delete` — тот же результат окольным путём: PATCH
 * пользователя принимает любую роль, включая admin, и позволяет сменить пароль
 * существующему администратору. Открывать это можно будет только вместе с
 * ограничениями делегата (не назначать admin, не трогать админов и себя).
 *
 * `admin.api_access` — машинные ключи внешних систем (1С). Ключ читает приёмки
 * всех объектов и подтверждает их выгрузку: выдать его мог бы только тот, кому
 * и без того положено видеть всё. Просмотр тоже закрыт — в списке client_id и
 * сведения о том, откуда и когда ходит интеграция.
 *
 * `admin.sort_categories` — справочник категорий сортировки для служебного
 * окна RD. Это инструмент админа, который отправляет строки документов во
 * внешний сервис; делегировать справочник незачем, поэтому закрыт целиком,
 * как «API-доступ».
 *
 * `admin.access_requests` — заявки на вход через единый вход su10. Привязка
 * учётки su10 к пользователю решает, кто кем войдёт: выдавший себе привязку к
 * чужому пользователю вошёл бы с его ролью. Просмотр тоже закрыт — в заявках
 * почты и ФИО людей, которым выдан доступ.
 */
export const NEVER_GRANTABLE: ReadonlySet<string> = new Set<string>([
  ...PAGE_ACTIONS.map((action) => `admin.roles:${action}`),
  'admin.users:edit',
  'admin.users:delete',
  ...PAGE_ACTIONS.map((action) => `admin.api_access:${action}`),
  ...PAGE_ACTIONS.map((action) => `admin.sort_categories:${action}`),
  ...PAGE_ACTIONS.map((action) => `admin.access_requests:${action}`),
]);

export function isNeverGrantable(page: PageId, action: PageAction): boolean {
  return NEVER_GRANTABLE.has(`${page}:${action}`);
}

/**
 * Роли, которым запись не выдаётся НИГДЕ.
 *
 * Подрядчик видит только свои записи, но пути записи принадлежность подрядчику
 * не сверяют вовсе. Пока этой сверки нет, любое выданное ему create/edit/delete
 * означало бы право писать в чужое — отдельная задача про write-scope.
 *
 * Наблюдатель (observer) ограничен своими объектами и только смотрит: объект
 * на путях записи для него не сверяется нигде, так что запись закрыта целиком.
 * Строку с правом записи, вписанную в БД мимо матрицы, режет isAllowed (шаг 4).
 */
export const WRITE_BLOCKED_ROLES: ManagedRole[] = ['contractor', 'observer'];

/**
 * Страницы, которые можно выдать наблюдателю (observer) хотя бы на просмотр.
 *
 * Наблюдатель видит только объекты из своего списка (user_sites), поэтому
 * выдавать ему можно лишь то, что умеет этот список учитывать: операции,
 * документы и журнал фильтруются по объекту, справочники без объекта общие.
 * Почта, статистика, справочники заказов и договоров, администрирование
 * фильтра по объекту не имеют — галочка там открыла бы данные всех объектов.
 *
 * Именно разрешающий список, а не запрещающий: новая страница каталога
 * наблюдателю закрыта, пока её сюда сознательно не добавят.
 */
export const OBSERVER_PAGES: ReadonlySet<PageId> = new Set<PageId>([
  'operations.deliveries',
  'operations.shipments',
  'operations.transfers',
  'documents.list',
  'documents.extra_only',
  'materials_journal',
  'warehouses',
  'references.sites',
  'references.customer_counterparties',
  'references.suppliers',
  'references.units',
  'references.mol',
  'references.counterparties_legacy',
  'references.responsible_persons',
  'references.materials',
  'references.assets',
]);

/**
 * Роли с ограничением видимости по строкам: inspector_kpp — по siteId.
 * Для них запись безопасна лишь там, где скоуп реально проверяется.
 *
 * monitor в этот список НЕ входит: он, как и manager, видит все объекты, и
 * выданная запись не открывает ему ничего, чего он уже не видит. Раньше он
 * был заперт заодно с подрядчиком — это и была причина серых галочек.
 */
export const ROW_SCOPED_ROLES: ManagedRole[] = ['inspector_kpp'];

/** Страницы, где у записей есть владелец (объект или подрядчик). */
export const ROW_SCOPED_PAGES: PageId[] = [
  'operations.deliveries',
  'operations.shipments',
  'operations.transfers',
  'documents.list',
];

/**
 * Где скоуп на путях ЗАПИСИ действительно проверяется: upsert операций сверяет
 * siteId у inspector_kpp (routes/deliveries.ts, foreign-site). Маршруты
 * документов не сверяют объект вовсе, поэтому их здесь нет.
 */
export const WRITE_SCOPE_ENFORCED: ReadonlySet<string> = new Set([
  'inspector_kpp:operations.deliveries',
  'inspector_kpp:operations.shipments',
]);

/**
 * Можно ли ВЫДАТЬ роли право, которого нет в её дефолте.
 *
 * Вопрос не «кому мы доверяем», а «у кого выданная запись откроет ЧУЖИЕ
 * данные». Отсюда порядок проверок: сперва роли, которым запись закрыта
 * совсем, затем страницы без владельца у записей (справочники, админка,
 * почта — там «своей» строки не бывает), затем роли без ограничения видимости,
 * и лишь в остатке — требование реально работающего скоупа.
 *
 * `review` идёт вместе с записью, а не с просмотром: хендлер
 * PATCH /deliveries|shipments/:id/review выбирает запись по одному id, без
 * сверки siteId, — иначе роль с ограниченной видимостью проверяла бы чужую
 * операцию по известному UUID. `reparse` — тем же правилом: повтор переписывает
 * распознанные данные документа, выбранного по одному id.
 *
 * Сужение этой функцией не ограничивается — снять можно почти всё (кроме
 * LOCKED_CELLS, они про работоспособность мобильного клиента).
 */
export function canExpand(role: ManagedRole, page: PageId, action: PageAction): boolean {
  // «Пользователь» вне матрицы: его доступ — разрешающий список маршрутов, и
  // галочка открыла бы ему раздел целиком, со всеми чужими данными.
  if (role === 'member') return false;
  if (!isActionApplicable(page, action)) return false;
  if (isNeverGrantable(page, action)) return false;
  if (role === 'observer' && !OBSERVER_PAGES.has(page)) return false;
  if (action === 'view') return true;
  if (WRITE_BLOCKED_ROLES.includes(role)) return false;
  if (!ROW_SCOPED_PAGES.includes(page)) return true;
  if (!ROW_SCOPED_ROLES.includes(role)) return true;
  return WRITE_SCOPE_ENFORCED.has(`${role}:${page}`);
}

/**
 * Почему право нельзя выдать — для тултипа в матрице. null = можно.
 * Формулировки конкретные: «этой роли только просмотр» ничего не объясняет.
 */
export function expandBlockReason(
  role: ManagedRole,
  page: PageId,
  action: PageAction,
): string | null {
  if (canExpand(role, page, action)) return null;
  if (!isActionApplicable(page, action)) return null;
  if (role === 'member') {
    return 'Пользователь видит только свои материалы и заявки — права разделов ему не выдаются';
  }
  if (isNeverGrantable(page, action)) {
    return 'Это право не выдаётся ни одной роли: через него можно получить полномочия администратора и отобрать доступ у остальных';
  }
  if (role === 'observer') {
    if (!OBSERVER_PAGES.has(page)) {
      return 'Наблюдатель видит только свои объекты, а у этого раздела нет фильтра по объекту — галочка открыла бы данные всех объектов';
    }
    return 'Наблюдатель только смотрит: права на изменение ему не выдаются';
  }
  if (WRITE_BLOCKED_ROLES.includes(role)) {
    return 'Подрядчик видит только свои записи, но пути записи принадлежность не сверяют — выданное право позволило бы менять чужое';
  }
  return `На этой странице у роли нет ограничения по своим данным на путях записи — выданное право открыло бы чужие записи`;
}

// ──────────────────────────── API-контракты ────────────────────────────

const PageMapSchema = z.record(PageIdSchema, PagePermissionsSchema);

/**
 * GET /api/v1/me/permissions — эффективные права ТЕКУЩЕГО пользователя.
 *
 * Отдельная ручка, а не поле в UserDto: UserDto зарегистрирован в openapi и
 * из него генерируется Kotlin-клиент мобилки. Новое поле там — дифф
 * контракта, пересборка клиента и риск strict-парсера ради данных, которые
 * мобильному приложению не нужны.
 */
export const MePermissionsResponseSchema = z.object({
  // Чьи это права. Фронт сверяет с текущим пользователем перед записью в
  // стор: запрос мог стартовать до смены пользователя во вкладке и
  // завершиться после неё.
  userId: z.string().uuid(),
  role: UserRoleSchema,
  // false = PERMISSIONS_ENFORCE выключен. В этом режиме сервер отдаёт
  // ДЕФОЛТЫ (игнорируя сохранённые overrides) и ничего не запрещает —
  // иначе «выключить флаг» не было бы полным откатом: UI продолжал бы
  // прятать кнопки по overrides, которые сервер уже не применяет.
  enforced: z.boolean(),
  pages: PageMapSchema,
  /**
   * Что РЕАЛЬНО доступно, помимо «страница × действие».
   *
   * Ячейка матрицы шире одного маршрута: у `operations.*:edit` четыре маршрута
   * с разными allow-list. Интерфейс, спрашивающий только права страницы,
   * нарисует инспектору кнопку «Флаги» — и она ответит 403. Список считает
   * сервер (там сходятся матрица и allow-list); фронт эту логику не повторяет.
   *
   * Необязательное: старый веб поле игнорирует, а новый при его отсутствии
   * работает по дефолтам роли — инвариант «нет данных ≠ нет прав».
   */
  capabilities: z.array(z.string()).optional(),
  /**
   * Отпечаток authz-состояния пользователя: роль + siteId + привязка к
   * подрядчику. Меняется, когда админ правит что-то из этого.
   *
   * Зачем. Права в вебе обновляются опросом, а роль и скоуп живут в auth-store
   * и перечитываются только при входе. Получалось смешанное состояние: меню
   * уже от новой роли, а siteId и ролевые ветки — от старой, до F5. Сверять по
   * одной роли нельзя: смена объекта у инспектора роль не меняет, а видимость
   * меняет. Расхождение отпечатка — сигнал перечитать /auth/me.
   */
  authzRevision: z.string().optional(),
});
export type MePermissionsResponse = z.infer<typeof MePermissionsResponseSchema>;

/**
 * Отпечаток authz-состояния — ОДНА функция для сервера (/me/permissions) и
 * веба (сверка с профилем в auth-store). Две копии формата уже однажды
 * разошлись бы на первом же новом поле: сервер добавил бы его, клиент — нет, и
 * профиль перечитывался бы на каждом опросе.
 *
 * Для всех ролей, кроме наблюдателя, формат прежний (role:siteId:contractor).
 * У наблюдателя добавлены его объекты — отсортированные, чтобы порядок строк в
 * БД не менял отпечаток.
 */
export function authzRevisionOf(u: {
  role: string;
  siteId: string | null;
  contractorCustomerId: string | null;
  siteIds?: readonly string[];
  responsiblePersonId?: string | null;
}): string {
  const parts = [u.role, u.siteId ?? '-', u.contractorCustomerId ?? '-'];
  // Привязка к записи МОЛ меняет «Мои материалы» целиком. Хвост добавляется
  // только при привязке: у остальных учёток отпечаток прежний.
  if (u.responsiblePersonId) parts.push(`mol=${u.responsiblePersonId}`);
  if (u.role === 'observer') {
    const ids = [...(u.siteIds ?? [])].sort();
    parts.push(ids.length > 0 ? ids.join(',') : '-');
  }
  return parts.join(':');
}

/** GET /api/v1/admin/role-permissions — вся матрица + каталог для отрисовки. */
export const RolePermissionsResponseSchema = z.object({
  enforced: z.boolean(),
  // Каталог отдаём с сервера, а не берём на фронте из этого же пакета:
  // при раздельном выкате веба и API строки матрицы иначе разъедутся.
  catalog: z.array(
    z.object({
      id: PageIdSchema,
      group: z.enum(PAGE_GROUPS),
      label: z.string(),
      actions: z.array(PageActionSchema),
      hidden: z.boolean(),
      base: z.record(PageActionSchema, z.array(ManagedRoleSchema)),
    }),
  ),
  matrix: z.record(ManagedRoleSchema, PageMapSchema),
  lockedCells: z.array(z.string()),
  /**
   * Число строк-отклонений у каждой роли — для оптимистичной блокировки на
   * «Сбросить к дефолту». Из матрицы его не вывести: строка может совпадать с
   * дефолтом (например, после каскада) и всё равно существовать.
   *
   * Необязательное: старый клиент не пришлёт expectedRows, и сброс отработает
   * по-прежнему безусловно.
   */
  overrideRows: z.record(ManagedRoleSchema, z.number()).optional(),
  /**
   * Насколько честно ячейка управляет доступом: `full` — все маршруты под
   * матрицей, `partial` — часть вне её, `portal-only` — управляет только
   * вкладкой в портале.
   *
   * Нужно, чтобы администратор не рассчитывал на галочку, которая скрывает
   * страницу, но не закрывает те же данные по API (чтение справочников кормит
   * ещё и комбобоксы формы приёмки, и мобильный `/sync`). Ключ — `page:action`.
   */
  cellCoverage: z.record(z.string(), z.enum(['full', 'partial', 'portal-only'])).optional(),
});
export type RolePermissionsResponse = z.infer<typeof RolePermissionsResponseSchema>;

/**
 * PATCH /api/v1/admin/role-permissions — дельта ячеек, а не вся матрица.
 *
 * Дельта решает конкурентность сама: два админа, правящие разные ячейки, не
 * конфликтуют. При «PUT всей матрицы» правка второго молча затирала бы
 * правку первого, и понадобился бы optimistic concurrency.
 */
export const RolePermissionsPatchSchema = z.object({
  changes: z
    .array(
      z.object({
        role: ManagedRoleSchema,
        page: PageIdSchema,
        action: PageActionSchema,
        allowed: z.boolean(),
        /**
         * Значение ячейки, которое клиент видел, когда принимал решение.
         *
         * Дельта решает конкурентность на РАЗНЫХ ячейках, но не на одной и той
         * же: интерфейс держит черновик, а список сервера обновляется фоновым
         * рефетчем, и правка соседа успевает попасть в «мою» дельту как
         * возврат к прежнему значению. Сверка с expected внутри транзакции
         * ловит это вместо тихого отката чужой работы.
         *
         * Расхождение не равно отказу. Для булева права `allowed = !expected`,
         * поэтому «на сервере не то, что я видел» почти всегда означает «там уже
         * стоит то, чего я добиваюсь»: сервер применяет такую ячейку
         * идемпотентно. 409 остаётся на случай, когда фактическое значение не
         * совпадает и с желаемым.
         *
         * Необязательное: старый клиент поля не шлёт, для него поведение
         * прежнее — «последний победил».
         */
        expected: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(200),
});
export type RolePermissionsPatch = z.infer<typeof RolePermissionsPatchSchema>;

/**
 * Ячейка, на которой сверка `expected` не сошлась, и её ФАКТИЧЕСКОЕ значение.
 *
 * `actual` — эффективное право (то, что вернёт `matrix` в ответе), а не сырое
 * содержимое строки: клиент сдвигает по нему свою базу, и значение, которого он
 * не увидит в матрице, вернуло бы его в тот же конфликт на следующем сохранении.
 */
export const RolePermissionConflictSchema = z.object({
  role: ManagedRoleSchema,
  page: PageIdSchema,
  action: PageActionSchema,
  actual: z.boolean(),
});
export type RolePermissionConflict = z.infer<typeof RolePermissionConflictSchema>;

export const RolePermissionConflictDetailsSchema = z.object({
  conflicts: z.array(RolePermissionConflictSchema).min(1),
});
export type RolePermissionConflictDetails = z.infer<typeof RolePermissionConflictDetailsSchema>;

/**
 * Ответ 409 у PATCH — отдельной схемой, а не общей ErrorResponseSchema.
 *
 * В общей схеме `details` объявлено как `z.unknown()`, и клиенту пришлось бы
 * разбирать его вслепую. Здесь форма конфликтов — часть контракта.
 *
 * Штатным путём этот ответ больше не возникает: расхождение `expected`, при
 * котором фактическое значение уже совпадает с желаемым, сервер применяет
 * идемпотентно (см. routes/admin/role-permissions.ts). Остаётся диагностика
 * аномалий — прямых правок БД и клиентов, присылающих `expected` не от того
 * значения, которое они меняли.
 *
 * `details` необязательное: тем же кодом отвечает `stale_role` на сбросе роли,
 * у которого поячеечных подробностей нет.
 */
export const RolePermissionConflictResponseSchema = z.object({
  error: z.string(),
  message: z.string().optional(),
  details: RolePermissionConflictDetailsSchema.optional(),
});
export type RolePermissionConflictResponse = z.infer<typeof RolePermissionConflictResponseSchema>;
