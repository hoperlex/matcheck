import type { FastifyRequest } from 'fastify';
import type { ManagedRole, PageAction, PageId } from '@matcheck/contracts';

/**
 * Реестр «маршрут → право». Единственное место, где HTTP-мир связан с
 * матрицей прав; 187 маршрутов перечислены явно.
 *
 * Почему реестр, а не preHandler на каждом роуте. Точечная расстановка
 * потребовала бы правок в самых нагруженных файлах (deliveries, shipments,
 * source-documents), а забытый preHandler на новом роуте давал бы тихую
 * дыру, которую нельзя поймать тестом (нельзя проверить отсутствие того,
 * чего нет). Реестр же проверяется тестом permissions-registry: каждый
 * зарегистрированный в Fastify маршрут обязан быть здесь ключом — забыл, и
 * CI красный.
 *
 * Ключ — `${METHOD} ${routeOptions.url}`, то есть ШАБЛОН роута (с :params),
 * а не сырой req.url. Тот же принцип, что у read-only-гарда в plugins/
 * permissions.ts и публичного префикса в plugins/auth.ts: сырой url подделывается
 * (`/api/v1/public/../sites`), шаблон выдаёт роутер уже после матчинга.
 */

/**
 * Метаданные, общие для всех классов правил.
 *
 * `capability` — стабильное имя возможности, которое сервер отдаёт интерфейсу в
 * /me/permissions. Нужно там, где ячейка матрицы шире одного маршрута: у
 * `operations.*:edit` четыре маршрута с разными allow-list, и кнопка «Флаги»
 * обязана исчезать не по ячейке, а по фактическому доступу — иначе она
 * останется на экране и вернёт 403.
 *
 * `expandableBy` — КОМУ позволено обойти allow-list маршрута по праву, выданному
 * матрицей сверх дефолта. Решение пер-ролевое, и общий флаг «нельзя расширять»
 * здесь не работает: `flags` закрыт для inspector_kpp (у которого базовый edit
 * есть), но открывать его монитору мы как раз хотим — ради этого затевалось
 * разделение прав. Отсутствие поля = прежнее поведение, расширение допускается
 * всем, кто прошёл проверки матрицы.
 */
export type RuleMeta = {
  capability?: string;
  expandableBy?: ManagedRole[];
  /**
   * Все ячейки, которыми маршрут может обернуться в рантайме — для правил
   * `dynamic` и `in-handler`, где страница или действие выясняются из тела
   * запроса либо после SELECT.
   *
   * Зачем в реестре, а не только в тестах. Во-первых, по этому списку хук
   * решает, пропускать ли запрос до обработчика: `authorize` снимается, если
   * администратор явно расширил ХОТЬ ОДНУ из возможных ячеек, — точное
   * действие всё равно проверит assertPermission после SELECT. Во-вторых,
   * список нужен и тесту «матрица не сужает»: раньше он жил отдельной
   * фикстурой, то есть вторым источником правды, который мог разойтись с
   * реестром молча.
   */
  cells?: { page: PageId; action: PageAction }[];
  /**
   * Ячейки, которых касается маршрут класса `always` — то есть данные, которые
   * он отдаёт или меняет, оставаясь ВНЕ матрицы.
   *
   * Нужно только для честной маркировки в интерфейсе (`cellCoverage`): по
   * этому полю видно, что снятый «Просмотр» уберёт вкладку, но не закроет те
   * же данные по API. На доступ поле не влияет — `always` как был вне матрицы,
   * так и остаётся.
   */
  affects?: { page: PageId; action: PageAction }[];
  /**
   * Что делать с маршрутом для роли БЕЗ исторического доступа
   * (MATRIX_ONLY_ROLES в plugins/permissions.ts — сегодня это `observer`).
   *
   * Такой роли не помогает ни allow-list (её там нет), ни класс `always`
   * (матрица его не проверяет вовсе): без этого поля она либо читала бы весь
   * authenticate-only API без единой галочки, либо не открывалась бы даже с
   * выданной. Поэтому политика задаётся явно:
   *
   *   allow — маршрут остаётся открытым и ей: самообслуживание, /me/permissions;
   *   deny  — закрыт: мобильный канал, диагностика, виджеты менеджмента;
   *   cells — открыт, если матрица разрешает ЛЮБУЮ ячейку из `openedBy`.
   *
   * `openedBy` — не то же, что `affects`: то поле описывает, какие данные
   * маршрут отдаёт мимо матрицы (значок cellCoverage), а это — какие галочки
   * его открывают. Справочник объектов кормит и свою вкладку, и форму операции,
   * и журнал, поэтому у него несколько «ключей», а покрывает он только себя.
   *
   * Обязательно у каждого авторизованного `always` и `legacy` (стережёт
   * permissions-observer.test.ts). Отсутствие поля трактуется как deny —
   * забытый маршрут закрывается, а не открывается.
   */
  matrixOnly?: MatrixOnlyPolicy;
};

export type MatrixOnlyPolicy =
  | { mode: 'allow' }
  | { mode: 'deny' }
  | { mode: 'cells'; openedBy: { page: PageId; action: PageAction }[] };

export type RouteRule = RuleMeta &
  (
  /** Право известно до чтения тела — проверяется глобальным onRequest-хуком. */
  | { kind: 'static'; page: PageId; action: PageAction }
  /** Страница зависит от тела запроса — проверяется глобальным preHandler. */
  | { kind: 'dynamic'; resolve: (req: FastifyRequest) => { page: PageId; action: PageAction } }
  /**
   * Страница или действие неизвестны до обращения к БД — хендлер сам зовёт
   * assertPermission(). Хуки такой маршрут пропускают; строка нужна, чтобы
   * тест реестра видел, что маршрут не забыт, а сознательно проверяется
   * внутри.
   *
   * anyOf — хендлер пускает с любой из ячеек (assertAnyPermission), а не с той одной, что
   * определит запись или тело.
   */
  | { kind: 'in-handler'; note: string; anyOf?: true }
  /** Сознательно вне матрицы. */
  | { kind: 'always'; note: string }
  /**
   * Разрыв «API щедрее UI»: маршрут доступен ролям из `roles` исторически, хотя
   * страницы в вебе у них нет.
   *
   * Эти роли идут МИМО матрицы — сегодняшний доступ сохраняется, и снятая
   * галочка его не отбирает (маршрут для них попросту вне матрицы; сузить его
   * — отдельное согласование, этап 7). Всем остальным ролям маршрут открывает
   * только явное расширение указанной пары page:action.
   *
   * Почему не «добавить роль в base»: base питает и веб-навигацию, поэтому
   * monitor немедленно увидел бы пункт «История поступлений», а manager —
   * раздел «Администрирование». Интерфейс изменился бы в день выката.
   */
  | { kind: 'legacy'; page: PageId; action: PageAction; roles: ManagedRole[]; note: string });

const st = (page: PageId, action: PageAction, meta?: RuleMeta): RouteRule => ({
  kind: 'static',
  page,
  action,
  ...meta,
});
const always = (note: string, meta?: RuleMeta): RouteRule => ({ kind: 'always', note, ...meta });
const inHandler = (
  note: string,
  cells: { page: PageId; action: PageAction }[],
  meta?: Omit<RuleMeta, 'cells'> & { anyOf?: true },
): RouteRule => ({ kind: 'in-handler', note, cells, ...meta });

/** Обе страницы Операций разом — фото и upsert ведут себя одинаково. */
const bothOps = (action: PageAction): { page: PageId; action: PageAction }[] => [
  { page: 'operations.deliveries', action },
  { page: 'operations.shipments', action },
];

// ── Политики matrixOnly ────────────────────────────────────────────────────
/** Открыт всем, включая роли без исторического доступа. */
const SELF: MatrixOnlyPolicy = { mode: 'allow' };
/** Закрыт роли без исторического доступа — выдать его галочкой нельзя. */
const NO: MatrixOnlyPolicy = { mode: 'deny' };
/**
 * Служебное окно RD: открыто admin и manager (решение владельца 03.12.2026, план сортировки
 * ред. 7) — authorize('admin', 'manager') в маршруте. Страницы в матрице нет; строки документов
 * уходят во внешний сервис, поэтому другим ролям галочкой это не выдаётся.
 */
const RD_STAFF_ONLY =
  'Служебное окно RD — admin и manager (authorize в маршруте), страницы в матрице нет и выдать галочкой нельзя.';
/**
 * «Группы (бета)» — пробный прогон сортировки строк: только admin (решение владельца В4 от
 * 08.12.2026, план автокатегоризации УПД; раньше был открыт и manager). authorize('admin') в
 * маршруте; страницы в матрице нет, строки документов уходят во внешний сервис.
 */
const SORTING_ADMIN_ONLY =
  'Сортировка строк («Группы (бета)») — только admin (authorize в маршруте), страницы в матрице нет и выдать галочкой нельзя.';
/**
 * «Повторить» автокатегоризацию УПД приёмки (этап Э2 плана автокатегоризации): только admin —
 * authorize('admin') в маршруте. Страницы и ячейки в матрице нет, галочкой не выдаётся.
 */
const UPD_CATEGORIZATION_RETRY_ADMIN_ONLY =
  'Повтор автокатегоризации УПД после сбоя — только admin (authorize в маршруте), страницы в матрице нет и выдать галочкой нельзя.';
/**
 * Сводка тестового запуска автокатегоризации УПД (блок в «Настройках»): только admin —
 * authorize('admin') в маршруте, как «Повторить». Галочкой «Настройки» не открывается.
 */
const UPD_CATEGORIZATION_STATS_ADMIN_ONLY =
  'Сводка автокатегоризации УПД (тестовый запуск) — только admin (authorize в маршруте), выдать галочкой нельзя.';
/**
 * Склады: начало учёта и загрузки остатков — только admin (authorize в маршруте), галочкой
 * «Склады» не открываются (решение владельца 17.12.2026, план temp/warehouse).
 */
/**
 * Просмотр «Складов»: base — manager и monitor; сверх дефолта галочкой — только
 * наблюдателю (данные его объектов, site-scope-map). Инспектору и подрядчику склады не
 * открываются и расширением: объектного скоупа для них маршруты не применяют.
 */
const WAREHOUSE_VIEW: RouteRule = st('warehouses', 'view', { expandableBy: ['observer'] });
/**
 * «Мои материалы»: свои остатки, история и путь, варианты формы перемещения. Держатель
 * берётся из привязки учётки (запись МОЛ или подрядчик), а не из адреса, — authorize
 * ('member', 'manager') в маршруте; страницы в матрице нет, выдать галочкой нельзя.
 */
const WAREHOUSE_ME =
  '«Мои материалы» — Пользователь и менеджер с привязкой (authorize в маршруте), данные только своего держателя; страницы в матрице нет.';
const WAREHOUSE_ADMIN_ONLY =
  'Склады: начало учёта и загрузки остатков — только admin (authorize в маршруте), выдать галочкой нельзя.';
/** Открывается любой из перечисленных галочек. */
const openedBy = (...openedByCells: { page: PageId; action: PageAction }[]): MatrixOnlyPolicy => ({
  mode: 'cells',
  openedBy: openedByCells,
});
/** Просмотр страницы — самый частый ключ в openedBy. */
const v = (page: PageId): { page: PageId; action: PageAction } => ({ page, action: 'view' });
/** Просмотр обеих страниц Операций. */
const OPS_VIEW = bothOps('view');
/**
 * Роли без ограничения видимости по строкам: выданное им право не открывает
 * чужих записей, потому что «своих» у них нет — они видят все объекты. Отсюда
 * право обойти allow-list узких маршрутов правки и массовой пометки.
 * inspector_kpp сюда не входит: его записи ограничены объектом, а сверки siteId
 * на этих путях нет.
 *
 * observer остаётся здесь, хотя видит только свои объекты (user_sites): через
 * этот список ему открываются маршруты ЧТЕНИЯ — заказы и договор приёмки,
 * import-result, — и их обработчики сверяют объект (lib/site-scope.ts). Запись
 * через расширение он не получит: она ему не выдаётся вовсе (WRITE_BLOCKED_ROLES).
 */
const UNSCOPED: ManagedRole[] = ['monitor', 'observer'];
/**
 * Чтение УПД: раздел «Документы» ИЛИ любая из страниц Операций — вкладка
 * «Ожидаемые» и карточка операции работают на тех же маршрутах.
 */
const SD_OPEN: MatrixOnlyPolicy = { mode: 'cells', openedBy: [{ page: 'documents.list', action: 'view' }, ...bothOps('view')] };
/**
 * Чтение окна подбора УПД из ЭДО: открывается той же ячейкой и тем же
 * расширением, что и привязка (`POST …/edo-matches`), — иначе возможность
 * link_source рисует кнопку, а окно за ней отвечает 403.
 */
const EDO_READ: RouteRule = st('operations.deliveries', 'edit', {
  capability: 'operations.edit.link_source',
  expandableBy: UNSCOPED,
});
/**
 * Заказы поставщикам из EstiMat (вкладка «Заказы»). Список отдаёт заказы ВСЕХ
 * объектов и подрядчиков, поэтому расширение — только ролям без скоупа строк:
 * подрядчик или инспектор с выданной галочкой иначе увидели бы чужие заказы.
 * Вкладка в вебе видна по capability, чтобы не было видимой вкладки с 403.
 */
const ORDERS_VIEW: RouteRule = st('references.supplier_orders', 'view', {
  capability: 'references.supplier_orders.view',
  expandableBy: UNSCOPED,
});
/**
 * «Обновить» — мутация, поэтому ячейка edit, а не view: под view read-only-гард
 * пропустил бы POST любой web-only роли с выданным просмотром.
 */
const ORDERS_SYNC: RouteRule = st('references.supplier_orders', 'edit', {
  capability: 'references.supplier_orders.sync',
  expandableBy: UNSCOPED,
});
/** Помощники формы перемещения: одна форма у новой заявки и у правки своей, писать они не пишут. */
const TRANSFER_FORM: RouteRule = inHandler(
  'Форма одна у «Нового перемещения» и у «Править».',
  [
    { page: 'operations.transfers', action: 'create' },
    { page: 'operations.transfers', action: 'edit' },
  ],
  { anyOf: true },
);
/**
 * Привязанные к приёмке заказы и их состав — просмотр операции. Подрядчику
 * закрыто (суммы и поставщики заказа — не для него); инспектору — свой объект,
 * сверка siteId в хендлере. Веб спрашивает данные по capability.
 */
const ORDER_VIEW_IN_DELIVERY: RouteRule = st('operations.deliveries', 'view', {
  capability: 'operations.view.supplier_orders',
  expandableBy: UNSCOPED,
});
/**
 * Привязка заказа к приёмке и окно подбора — одно правило, как у ЭДО: иначе
 * кнопка «+ Заказ» есть, а окно за ней отвечает 403.
 */
const ORDER_LINK: RouteRule = st('operations.deliveries', 'edit', {
  capability: 'operations.edit.supplier_order',
  expandableBy: UNSCOPED,
});
/**
 * Договоры 1С (вкладка «Договоры»). Список отдаёт договоры ВСЕХ объектов,
 * поэтому расширение — только ролям без скоупа строк, как у «Заказов».
 */
const CONTRACTS_VIEW: RouteRule = st('references.supplier_contracts', 'view', {
  capability: 'references.supplier_contracts.view',
  expandableBy: UNSCOPED,
});
/**
 * Договор приёмки — просмотр операции. Подрядчику закрыто; инспектору — свой
 * объект (сверка siteId в хендлере).
 */
const CONTRACT_VIEW_IN_DELIVERY: RouteRule = st('operations.deliveries', 'view', {
  capability: 'operations.view.contract',
  expandableBy: UNSCOPED,
});
/**
 * Выбор/замена/отвязка договора и окно подбора — одно правило (иначе кнопка
 * есть, а окно 403). allow-list — admin/manager; monitor получает возможность
 * расширением ячейки edit (на бою она у него включена — решение 10.11.2026).
 */
const CONTRACT_LINK: RouteRule = st('operations.deliveries', 'edit', {
  capability: 'operations.edit.contract',
  expandableBy: UNSCOPED,
});
/**
 * Режим «Разные получатели по документам» и получатель отдельного УПД — одна
 * функция, одна возможность: иначе тумблер включается, а выбор получателя у
 * строки отвечает 403. allow-list — admin/manager; monitor получает её
 * расширением ячейки edit (решение 11.11.2026). Признак документа сюда не
 * входит — это `review`, у монитора базовое.
 */
const DOCUMENT_RECIPIENT: RouteRule = st('operations.deliveries', 'edit', {
  capability: 'operations.edit.document_recipient',
  expandableBy: UNSCOPED,
});
/**
 * Общий получатель приёмки и получатель отгрузки — сразу, отдельным PATCH
 * (жалоба мониторинга 18.11.2026: выбор терялся до «Сохранить»). Одна
 * возможность на обе страницы, как у флагов: портал включает мгновенный режим
 * только при праве edit САМОЙ страницы плюс возможности — capabilitiesFor
 * выдаёт её за любой из маршрутов. allow-list admin/manager, monitor —
 * расширением ячейки edit.
 */
const DELIVERY_RECIPIENT: RouteRule = st('operations.deliveries', 'edit', {
  capability: 'operations.edit.recipient',
  expandableBy: UNSCOPED,
});
const SHIPMENT_RECIPIENT: RouteRule = st('operations.shipments', 'edit', {
  capability: 'operations.edit.recipient',
  expandableBy: UNSCOPED,
});
const legacy = (
  page: PageId,
  action: PageAction,
  roles: ManagedRole[],
  note: string,
): RouteRule => ({ kind: 'legacy', page, action, roles, note });

/**
 * Обоснования для always-групп, чтобы не повторять текст в каждой строке.
 */
const LOOKUP =
  'Общий lookup-справочник: кормит комбобоксы формы операции и мобильный /sync, ' +
  'а не только свою вкладку. Закрыв его по references.*:view, сломаем форму приёмки. ' +
  'View страницы обеспечивается роутером и UI; скоуп по роли остаётся в хендлере.';
const SELF_SERVICE =
  'Самообслуживание: заперев /auth/*, админ отрежет людям выход и смену пароля.';
const SHARE_TOKEN =
  'Доступ по знанию токена, req.user не заполняется — матрице нечего проверять.';
const SD_READ =
  'Чтение УПД: входит в дельту /sync и в карточку операции, а не только в раздел «Документы».';
const MOBILE_CHANNEL =
  'Мобильный транспортный канал: отдаёт и приёмки, и отгрузки одним ответом, ' +
  'привязка к одной странице некорректна. Скоуп по роли и siteId остаётся в хендлере.';
const SHARE_LINKS =
  'Ссылка-шаринг общая для приёмок и отгрузок — правило «одна страница» неприменимо.';
/** Переписка по share-ссылке: третья возможность share, открыта admin/manager. */
const MSG: RuleMeta = { capability: 'operations.share.messages' };

/**
 * Фото делятся на две возможности, потому что у них РАЗНЫЕ allow-list.
 *
 * Загрузка кадра (presign/confirm/content) открыта ещё и инспектору — он снимает
 * с планшета. Правка вида кадра и удаление — только admin/manager
 * (routes/photos.ts). Одна общая возможность нарисовала бы инспектору кнопку
 * удаления, которая отвечает 403: у него base-права operations.*:delete есть, а
 * маршрут закрыт.
 */
const PHOTO_UPLOAD: RuleMeta = { capability: 'operations.photo.upload' };
const PHOTO_MANAGE: RuleMeta = { capability: 'operations.photo.manage' };
const ONEC_CHANNEL =
  'Машинный канал 1С: доступ по machine-токену сервисной учётки и её scope, не по матрице ролей.';
const GAP =
  'РАЗРЫВ «API щедрее UI»: роль имеет доступ по API, но страницы в вебе у неё нет. ' +
  'Перечисленные роли идут мимо матрицы — сужение отложено до отдельного согласования ' +
  '(этап 7 плана), иначе выкат молча отобрал бы действующий доступ. Остальным ролям ' +
  'маршрут открывает явное расширение указанной пары.';

export const ROUTE_PERMISSIONS = new Map<string, RouteRule>([
  // ─────────────────────────── Служебное / auth ───────────────────────────
  // Самообслуживание — единственная группа с matrixOnly: 'allow'. Закрыв её,
  // мы отрезали бы наблюдателю вход, выход, смену пароля и получение
  // собственных прав, то есть сделали бы роль неработоспособной вовсе.
  ['GET /health', always('Health-check, вне авторизации вовсе.', { matrixOnly: SELF })],
  ['POST /api/v1/auth/login', always(SELF_SERVICE, { matrixOnly: SELF })],
  ['POST /api/v1/auth/register', always(SELF_SERVICE, { matrixOnly: SELF })],
  ['POST /api/v1/auth/refresh', always(SELF_SERVICE, { matrixOnly: SELF })],
  ['POST /api/v1/auth/logout', always(SELF_SERVICE, { matrixOnly: SELF })],
  ['GET /api/v1/auth/me', always(SELF_SERVICE, { matrixOnly: SELF })],
  ['PATCH /api/v1/auth/me', always(SELF_SERVICE, { matrixOnly: SELF })],
  ['POST /api/v1/auth/change-password', always(SELF_SERVICE, { matrixOnly: SELF })],
  // Единый вход su10 (routes/sso.ts): навигации браузера вне /api/v1, вход до
  // авторизации по определению; настройка страницы входа — публичная.
  ['GET /api/auth/oidc/login', always('Вход через единый вход su10.', { matrixOnly: SELF })],
  ['GET /api/auth/oidc/callback', always('Возврат из единого входа su10.', { matrixOnly: SELF })],
  ['GET /api/auth/oidc/end-session', always('Выход из единого входа su10.', { matrixOnly: SELF })],
  ['GET /api/v1/public/auth-config', always('Режим входа для страницы входа.', { matrixOnly: SELF })],
  [
    'GET /api/v1/me/permissions',
    always('Свои же права: закрыв, лишим UI возможности их узнать.', { matrixOnly: SELF }),
  ],

  // ─────────────────────────── Публичный периметр ─────────────────────────
  // matrixOnly здесь — констатация, а не решение: req.user на публичных путях
  // не заполняется вовсе, и ветка matrix-only ролей до них не доходит. Поле
  // проставлено, чтобы тест полноты остался простым «у каждого always она есть»
  // и ловил забытую политику у по-настоящему закрытого маршрута.
  ['GET /api/v1/public/sites', always('Публичная загрузка документов поставщиком.', { matrixOnly: SELF })],
  [
    'POST /api/v1/public/upload-documents',
    always('Публичная загрузка документов поставщиком.', { matrixOnly: SELF }),
  ],
  [
    'GET /api/v1/public/upload-documents/:ticket',
    always('Публичная загрузка документов поставщиком.', { matrixOnly: SELF }),
  ],
  ['POST /api/v1/public/password-reset/request', always('Публичный сброс пароля.', { matrixOnly: SELF })],
  ['POST /api/v1/public/password-reset/inspect', always('Публичный сброс пароля.', { matrixOnly: SELF })],
  ['POST /api/v1/public/password-reset/consume', always('Публичный сброс пароля.', { matrixOnly: SELF })],
  [
    'POST /api/v1/public/integration/token',
    always('Выдача machine-токена внешней системе по секрету учётки (fin_auth §2).', {
      matrixOnly: SELF,
    }),
  ],
  ['GET /api/v1/share/:token', always(SHARE_TOKEN, { matrixOnly: SELF })],
  ['GET /api/v1/share/:token/messages', always(SHARE_TOKEN, { matrixOnly: SELF })],
  ['POST /api/v1/share/:token/messages', always(SHARE_TOKEN, { matrixOnly: SELF })],
  ['GET /api/v1/share/:token/photos/:photoId', always(SHARE_TOKEN, { matrixOnly: SELF })],
  ['GET /api/v1/share/:token/photos/:photoId/thumb', always(SHARE_TOKEN, { matrixOnly: SELF })],

  // ─────────────────────────── Операции: приёмки ──────────────────────────
  ['GET /api/v1/deliveries', st('operations.deliveries', 'view')],
  ['GET /api/v1/deliveries/:id', st('operations.deliveries', 'view')],
  // Источники сверки строк УПД — часть карточки: читают те же, кто её видит
  // (скоуп инспектора, наблюдателя и подрядчика — в хендлере, как у :id).
  // Блок ЭДО внутри ответа — только с возможностью link_source (EDO_READ).
  ['GET /api/v1/deliveries/:id/reconciliation-sources', st('operations.deliveries', 'view')],
  ['GET /api/v1/deliveries/export.xlsx', st('operations.deliveries', 'view')],
  [
    'POST /api/v1/deliveries',
    inHandler(
      'Upsert: create или edit решается наличием строки в БД, а не наличием input.id — ' +
        'офлайн-запись с планшета приходит с уже сгенерированным UUID. ' +
        'При переданном purpose обработчик дополнительно проверяет review.',
      [
        { page: 'operations.deliveries', action: 'create' },
        { page: 'operations.deliveries', action: 'edit' },
      ],
    ),
  ],
  // Отметка проверки качества — своё действие, не edit: у ячейки edit другой
  // allow-list (admin/manager), и совмещение делало право монитора базовым,
  // то есть неспособным быть расширенным до настоящей правки.
  ['PATCH /api/v1/deliveries/:id/review', st('operations.deliveries', 'review')],
  ['PATCH /api/v1/deliveries/:id/purpose', st('operations.deliveries', 'review')],
  ['PATCH /api/v1/deliveries/:id/recipient', DELIVERY_RECIPIENT],
  ['PATCH /api/v1/deliveries/:id/recipient-mode', DOCUMENT_RECIPIENT],
  ['PATCH /api/v1/deliveries/:id/sources/:docId/recipient', DOCUMENT_RECIPIENT],
  ['PATCH /api/v1/deliveries/:id/sources/:docId/purpose', st('operations.deliveries', 'review')],
  // УПД из ЭДО без скана — документ того же режима (0152): те же права.
  ['PATCH /api/v1/deliveries/:id/edo-matches/:matchId/recipient', DOCUMENT_RECIPIENT],
  ['PATCH /api/v1/deliveries/:id/edo-matches/:matchId/purpose', st('operations.deliveries', 'review')],
  ['PATCH /api/v1/deliveries/:id/dispatcher-check', st('operations.deliveries', 'review')],
  ['POST /api/v1/deliveries/bulk-dispatcher-check', st('operations.deliveries', 'review')],
  // Два этапа диспетчера: ① — dispatcher-check выше, ② «Проверено» и состояние
  // для карточки — то же действие «Проверка». Расширение — только ролям без скоупа
  // строк (UNSCOPED): иначе выданный инспектору КПП «Проверять» снял бы allow-list
  // маршрута, а сверки siteId в `verifyDelivery` и у состояния нет — он ставил бы ②
  // на приёмках любых объектов (решение владельца 21.12.2026, план ред. 3, B2).
  [
    'GET /api/v1/deliveries/:id/dispatcher',
    st('operations.deliveries', 'review', { expandableBy: UNSCOPED }),
  ],
  [
    'POST /api/v1/deliveries/:id/dispatcher-verify',
    st('operations.deliveries', 'review', { expandableBy: UNSCOPED }),
  ],
  [
    'DELETE /api/v1/deliveries/:id/dispatcher-verify',
    st('operations.deliveries', 'review', { expandableBy: UNSCOPED }),
  ],
  // Разметка строк УПД «доп. услуга / материал» — часть проверки диспетчера (как ②) и
  // с тем же ограничением расширения: `writeMarks` объект приёмки не сверяет.
  [
    'PUT /api/v1/deliveries/:id/edo-matches/:matchId/items/:key/expense',
    st('operations.deliveries', 'review', { expandableBy: UNSCOPED }),
  ],
  [
    'PUT /api/v1/deliveries/:id/edo-matches/:matchId/expense-all',
    st('operations.deliveries', 'review', { expandableBy: UNSCOPED }),
  ],
  // Группы приёмок (рейсы одной поставки): «Проверять», как «Диспетчер» —
  // по умолчанию менеджер и мониторинг. Привязка УПД к группе идёт прежним
  // POST …/edo-matches/batch со своим правом (link_source).
  ['POST /api/v1/delivery-groups', st('operations.deliveries', 'review')],
  ['POST /api/v1/delivery-groups/leave', st('operations.deliveries', 'review')],
  ['DELETE /api/v1/delivery-groups/:id', st('operations.deliveries', 'review')],
  ['GET /api/v1/delivery-groups/:id/members', st('operations.deliveries', 'review')],
  // Три маршрута ниже открыты только admin/manager, хотя базовый edit есть и у
  // inspector_kpp: для него это остаётся закрытым (его записи ограничены
  // объектом, а сверки siteId на этих путях нет). Монитору же выданный edit
  // обязан здесь работать — ровно ради этого разделяли права.
  [
    'PATCH /api/v1/deliveries/:id/flags',
    st('operations.deliveries', 'edit', {
      capability: 'operations.edit.flags',
      expandableBy: UNSCOPED,
    }),
  ],
  [
    'PATCH /api/v1/deliveries/:id/supplier-from-directory',
    st('operations.deliveries', 'edit', {
      capability: 'operations.edit.supplier_directory',
      expandableBy: UNSCOPED,
    }),
  ],
  // Подсказка «Получатель» по сторонам документов. Её применяют выбором
  // подрядчика (from-directory с context='delivery' → правка приёмок), поэтому
  // и видна она тем же: admin/manager и расширение правки приёмок. Без
  // capability: общая с from-directory возможность изменила бы расчёт
  // operations.edit.contractor_directory, от которого зависит рабочий чип.
  // Инспектору (базовая правка, свой объект) закрыта, как и сам выбор
  // подрядчика; монитору с выданной правкой — открыта, как и from-directory.
  [
    'GET /api/v1/deliveries/:id/recipient-suggestion',
    st('operations.deliveries', 'edit', { expandableBy: UNSCOPED }),
  ],
  [
    'GET /api/v1/deliveries/:id/source-link-events',
    st('operations.deliveries', 'edit', { expandableBy: ['monitor'], matrixOnly: NO }),
  ],
  [
    'POST /api/v1/deliveries/:id/link-source',
    st('operations.deliveries', 'edit', {
      capability: 'operations.edit.link_source',
      expandableBy: UNSCOPED,
    }),
  ],
  // Отвязка — парное действие к привязке и та же ячейка, но своя возможность:
  // кнопка «Отвязать» в шапке приёмки рисуется отдельно от «Добавить УПД».
  [
    'POST /api/v1/deliveries/:id/unlink-source',
    st('operations.deliveries', 'edit', {
      capability: 'operations.edit.unlink_source',
      expandableBy: UNSCOPED,
    }),
  ],
  // Сверка с УПД из ЭДО — та же пара «привязать/отвязать», что у документов
  // выше: связь не меняет позиций и сумм, но решение принимает тот же человек.
  [
    'POST /api/v1/deliveries/:id/edo-matches',
    st('operations.deliveries', 'edit', {
      capability: 'operations.edit.link_source',
      expandableBy: UNSCOPED,
    }),
  ],
  // «Загрузить УПД» в окне «+ ЭДО»: УПД вручную, когда её нет в ЭДО. Итог —
  // та же связь, что у привязки из реестра, поэтому и право то же.
  [
    'POST /api/v1/deliveries/:id/legal-upd',
    st('operations.deliveries', 'edit', {
      capability: 'operations.edit.link_source',
      expandableBy: UNSCOPED,
    }),
  ],
  [
    'DELETE /api/v1/deliveries/:id/edo-matches/:matchId',
    st('operations.deliveries', 'edit', {
      capability: 'operations.edit.unlink_source',
      expandableBy: UNSCOPED,
    }),
  ],
  // Одна УПД — к нескольким приёмкам объекта якоря `:id`: то же решение,
  // что у одиночной привязки, только для нескольких машин сразу.
  [
    'POST /api/v1/deliveries/:id/edo-matches/batch',
    st('operations.deliveries', 'edit', {
      capability: 'operations.edit.link_source',
      expandableBy: UNSCOPED,
    }),
  ],
  // Чтение для окна подбора и метки в шапке. Запрашивается только там, где
  // показана кнопка привязки (canLinkUpd), — это часть функции привязки, а не
  // просмотра операций, поэтому выданный «Просмотр» её не открывает.
  //
  // Правило — то же, что у самой привязки, а не `always`: `always` расширением
  // не открывается, и Мониторинг с выданным «Редактировать» видел кнопку, а
  // окно отвечало 403 (allow-list маршрута не снимался).
  ['GET /api/v1/deliveries/:id/edo-matches', EDO_READ],
  ['GET /api/v1/deliveries/:id/edo-matches/:matchId/file', EDO_READ],
  ['GET /api/v1/deliveries/:id/edo-matches/:matchId/items', EDO_READ],
  // «Повторить» категории УПД после сбоя — только admin, вне матрицы (см. константу).
  [
    'POST /api/v1/deliveries/:id/edo-matches/:matchId/categorization/retry',
    always(UPD_CATEGORIZATION_RETRY_ADMIN_ONLY, { matrixOnly: NO }),
  ],
  ['GET /api/v1/deliveries/:id/edo-matches/shared', EDO_READ],
  ['GET /api/v1/deliveries/:id/edo-share-candidates', EDO_READ],
  ['GET /api/v1/deliveries/:id/edo-candidates', EDO_READ],
  ['GET /api/v1/deliveries/:id/edo-candidates/export/:documentId/file', EDO_READ],
  ['GET /api/v1/deliveries/:id/edo-candidates/export/:documentId/pdf', EDO_READ],
  ['GET /api/v1/deliveries/:id/edo-candidates/:source/:documentId/preview', EDO_READ],
  // Заказы поставщикам из EstiMat в приёмке (миграция 0141).
  ['GET /api/v1/deliveries/:id/supplier-orders', ORDER_VIEW_IN_DELIVERY],
  ['GET /api/v1/deliveries/:id/supplier-orders/:orderId/items', ORDER_VIEW_IN_DELIVERY],
  ['GET /api/v1/deliveries/:id/supplier-order-candidates', ORDER_LINK],
  ['GET /api/v1/deliveries/:id/supplier-order-candidates/:orderId', ORDER_LINK],
  ['GET /api/v1/deliveries/:id/supplier-order-candidates/:orderId/items', ORDER_LINK],
  ['POST /api/v1/deliveries/:id/supplier-orders', ORDER_LINK],
  ['DELETE /api/v1/deliveries/:id/supplier-orders/:orderId', ORDER_LINK],
  // Договор 1С приёмки (миграция 0144).
  ['GET /api/v1/deliveries/:id/contract', CONTRACT_VIEW_IN_DELIVERY],
  ['GET /api/v1/deliveries/:id/contract-candidates', CONTRACT_LINK],
  ['PUT /api/v1/deliveries/:id/contract', CONTRACT_LINK],
  ['DELETE /api/v1/deliveries/:id/contract', CONTRACT_LINK],
  // Ссылки-шаринги — не часть обычного редактирования: у создания, списка,
  // отзыва и переписки РАЗНЫЕ allow-list (инспектор создаёт и видит, но не
  // отзывает). Выдача edit их не открывает, интерфейс скрывает по capability.
  [
    'POST /api/v1/deliveries/:id/share-link',
    st('operations.deliveries', 'edit', {
      capability: 'operations.share.manage',
      expandableBy: [],
    }),
  ],
  ['DELETE /api/v1/deliveries/:id', st('operations.deliveries', 'delete')],
  ['POST /api/v1/deliveries/:id/mark-deletion', st('operations.deliveries', 'delete')],
  ['POST /api/v1/deliveries/:id/unmark-deletion', st('operations.deliveries', 'delete')],
  // Массовая пометка — кнопка в истории приёмок, открыта admin/manager.
  // Инспектору закрыта намеренно (с планшета он помечает записи по одной), а
  // монитору с выданным «Удалять» открывается: у него нет ограничения по своим
  // данным, он и так видит все объекты.
  [
    'POST /api/v1/deliveries/bulk-mark-deletion',
    st('operations.deliveries', 'delete', {
      capability: 'operations.delete.bulk_mark',
      expandableBy: UNSCOPED,
    }),
  ],
  [
    'POST /api/v1/deliveries/bulk-unmark-deletion',
    st('operations.deliveries', 'delete', {
      capability: 'operations.delete.bulk_mark',
      expandableBy: UNSCOPED,
    }),
  ],
  // Удаление НАВСЕГДА — admin-only по существу операции. Ячейкой delete
  // помечены и обычные пути (manager/inspector), поэтому выданное монитору
  // «Удалять» не должно открывать ещё и это: иначе расширение дало бы ему
  // больше, чем есть у менеджера.
  [
    'POST /api/v1/deliveries/bulk-hard-delete',
    st('operations.deliveries', 'delete', {
      capability: 'operations.delete.bulk_hard',
      expandableBy: [],
    }),
  ],

  // ─────────────────────────── Операции: отгрузки ─────────────────────────
  ['GET /api/v1/shipments', st('operations.shipments', 'view')],
  ['GET /api/v1/shipments/:id', st('operations.shipments', 'view')],
  ['GET /api/v1/shipments/export.xlsx', st('operations.shipments', 'view')],
  [
    'POST /api/v1/shipments',
    inHandler('Upsert — см. POST /api/v1/deliveries.', [
      { page: 'operations.shipments', action: 'create' },
      { page: 'operations.shipments', action: 'edit' },
    ]),
  ],
  ['PATCH /api/v1/shipments/:id/review', st('operations.shipments', 'review')],
  // Зеркально приёмкам — см. комментарии там.
  [
    'PATCH /api/v1/shipments/:id/flags',
    st('operations.shipments', 'edit', {
      capability: 'operations.edit.flags',
      expandableBy: UNSCOPED,
    }),
  ],
  ['PATCH /api/v1/shipments/:id/recipient', SHIPMENT_RECIPIENT],
  [
    'PATCH /api/v1/shipments/:id/supplier-from-directory',
    st('operations.shipments', 'edit', {
      capability: 'operations.edit.supplier_directory',
      expandableBy: UNSCOPED,
    }),
  ],
  [
    'POST /api/v1/shipments/:id/link-source',
    st('operations.shipments', 'edit', {
      capability: 'operations.edit.link_source',
      expandableBy: UNSCOPED,
    }),
  ],
  // Отвязка — та же ячейка, но своя возможность (зеркало приёмки): кнопка
  // «Отвязать» в шапке отгрузки рисуется отдельно от «Документ».
  [
    'POST /api/v1/shipments/:id/unlink-source',
    st('operations.shipments', 'edit', {
      capability: 'operations.edit.unlink_source',
      expandableBy: UNSCOPED,
    }),
  ],
  [
    'POST /api/v1/shipments/:id/share-link',
    st('operations.shipments', 'edit', {
      capability: 'operations.share.manage',
      expandableBy: [],
    }),
  ],
  ['DELETE /api/v1/shipments/:id', st('operations.shipments', 'delete')],
  ['POST /api/v1/shipments/:id/mark-deletion', st('operations.shipments', 'delete')],
  // Перемещения между объектами (0172). Согласовать/отклонить — review; свою заявку решают
  // только админ и «Мониторинг» (decisionRefusal).
  ['GET /api/v1/transfers', st('operations.transfers', 'view')],
  ['GET /api/v1/transfers/:id', st('operations.transfers', 'view')],
  ['POST /api/v1/transfers', st('operations.transfers', 'create')],
  ['PATCH /api/v1/transfers/:id', st('operations.transfers', 'edit')],
  // Предпросмотр «Что изменится» ничего не пишет: в форме — право создать или править, у
  // открытой заявки — подтвердить её или принять. Чужой остаток скрывает сам предпросмотр
  // (seesStockOf).
  ['POST /api/v1/transfers/preview', TRANSFER_FORM],
  [
    'POST /api/v1/transfers/:id/preview',
    inHandler(
      '«Что изменится» есть и в подтверждении, и в приёмке.',
      [
        { page: 'operations.transfers', action: 'review' },
        { page: 'operations.deliveries', action: 'create' },
      ],
      { anyOf: true },
    ),
  ],
  // Подтверждённая передача на одном объекте: исправить количество, отменить передачу.
  ['POST /api/v1/transfers/:id/correct', st('operations.transfers', 'edit')],
  ['POST /api/v1/transfers/:id/revoke', st('operations.transfers', 'delete')],
  ['POST /api/v1/transfers/:id/approve', st('operations.transfers', 'review')],
  ['POST /api/v1/transfers/:id/confirm', st('operations.transfers', 'review')],
  ['POST /api/v1/transfers/:id/reject', st('operations.transfers', 'review')],
  ['POST /api/v1/transfers/:id/cancel', st('operations.transfers', 'delete')],
  // Факты с портала — права самих операций на объекте отправителя/получателя.
  ['POST /api/v1/transfers/:id/ship', st('operations.shipments', 'create')],
  ['POST /api/v1/transfers/:id/arrive', st('operations.deliveries', 'create')],
  ['POST /api/v1/transfers/:id/receive', st('operations.deliveries', 'create')],
  [
    'GET /api/v1/transfers/:id/link-candidates',
    inHandler('Сторона в запросе: отгрузки объекта-отправителя или приёмки объекта-получателя.', [
      { page: 'operations.shipments', action: 'view' },
      { page: 'operations.deliveries', action: 'view' },
    ]),
  ],
  [
    'POST /api/v1/transfers/:id/link',
    inHandler('Сторона в теле: привязывается отгрузка или приёмка.', [
      { page: 'operations.shipments', action: 'edit' },
      { page: 'operations.deliveries', action: 'edit' },
    ]),
  ],
  ['POST /api/v1/transfers/:id/attachments', st('operations.transfers', 'edit')],
  ['DELETE /api/v1/transfers/:id/attachments/:attachmentId', st('operations.transfers', 'edit')],
  ['GET /api/v1/transfers/:id/attachments/:attachmentId/file', st('operations.transfers', 'view')],
  ['GET /api/v1/transfers/:id/print/waybill.pdf', st('operations.transfers', 'view')],
  ['GET /api/v1/transfers/items-template.xlsx', TRANSFER_FORM],
  ['POST /api/v1/transfers/items-import', TRANSFER_FORM],
  [
    'POST /api/v1/transfers/:id/make-primary',
    inHandler('Сторона в теле: основной становится отгрузка или приёмка.', [
      { page: 'operations.shipments', action: 'edit' },
      { page: 'operations.deliveries', action: 'edit' },
    ]),
  ],
  ['POST /api/v1/shipments/:id/unmark-deletion', st('operations.shipments', 'delete')],
  [
    'POST /api/v1/shipments/bulk-mark-deletion',
    st('operations.shipments', 'delete', {
      capability: 'operations.delete.bulk_mark',
      expandableBy: UNSCOPED,
    }),
  ],
  [
    'POST /api/v1/shipments/bulk-unmark-deletion',
    st('operations.shipments', 'delete', {
      capability: 'operations.delete.bulk_mark',
      expandableBy: UNSCOPED,
    }),
  ],
  [
    'POST /api/v1/shipments/bulk-hard-delete',
    st('operations.shipments', 'delete', {
      capability: 'operations.delete.bulk_hard',
      expandableBy: [],
    }),
  ],

  // Счётчики и ссылки-шаринги — общие для обеих страниц Операций.
  [
    'GET /api/v1/reports/operations-counters',
    always('Счётчики для меню: один ответ по приёмкам и отгрузкам сразу.', {
      matrixOnly: openedBy(...OPS_VIEW),
    }),
  ],
  // Список и отзыв — разные возможности, а не одна «работа со ссылками»:
  // список открыт ещё и инспектору, отзыв — нет. Одна capability на оба
  // оставила бы инспектору кнопку «Отозвать», которая отвечает 403.
  // Ссылки-шаринги запрашиваются не при открытии страницы, а только при
  // открытой модалке (ShareLinkModal, enabled: open) — это отдельная функция со
  // своей capability, а не часть просмотра операций. Роли без исторического
  // доступа она не выдаётся: выданный «Просмотр» открывать её не должен.
  [
    'GET /api/v1/share-links',
    always(SHARE_LINKS, { capability: 'operations.share.manage', matrixOnly: NO }),
  ],
  [
    'POST /api/v1/share-links/:id/revoke',
    always(SHARE_LINKS, { capability: 'operations.share.revoke', matrixOnly: NO }),
  ],

  // Мобильный транспорт. Наблюдателю закрыт по построению: роль web-only, на
  // планшет она не пускается вовсе (routes/auth.ts).
  ['GET /api/v1/sync', always(MOBILE_CHANNEL, { matrixOnly: NO })],
  ['POST /api/v1/sync/reconcile', always(MOBILE_CHANNEL, { matrixOnly: NO })],
  ['GET /api/v1/events', always(MOBILE_CHANNEL, { matrixOnly: NO })],

  // ─────────────────────────── Фото операций ──────────────────────────────
  // Единственный маршрут, знающий вид операции из тела запроса.
  [
    'POST /api/v1/photos/presign',
    {
      kind: 'dynamic',
      // Возможные исходы resolve — для хука расширения и для теста «матрица не
      // сужает». Сам resolve выбирает из них по телу запроса.
      cells: bothOps('create'),
      ...PHOTO_UPLOAD,
      resolve: (req) => {
        const body = (req.body ?? {}) as { operationKind?: string; deliveryId?: string };
        // Фолбэк повторяет хендлер (photos.ts): operationKind ?? 'delivery',
        // legacy-клиенты шлют deliveryId без operationKind.
        const kind = body.operationKind === 'shipment' ? 'shipment' : 'delivery';
        return {
          page: kind === 'shipment' ? 'operations.shipments' : 'operations.deliveries',
          action: 'create',
        };
      },
    },
  ],
  // Остальные узнают вид операции только после findPhoto().
  [
    'POST /api/v1/photos/:id/confirm',
    inHandler('found.kind + create, после findPhoto.', bothOps('create'), PHOTO_UPLOAD),
  ],
  // Право то же, что у presign/confirm: загрузка файла — часть создания фото.
  [
    'POST /api/v1/photos/:id/content',
    inHandler('found.kind + create, после findPhoto.', bothOps('create'), PHOTO_UPLOAD),
  ],
  [
    'PATCH /api/v1/photos/:id',
    inHandler('found.kind + edit, после findPhoto.', bothOps('edit'), PHOTO_MANAGE),
  ],
  [
    'POST /api/v1/photos/:id/recognize',
    inHandler('found.kind + edit, после findPhoto.', bothOps('edit'), PHOTO_MANAGE),
  ],
  [
    'DELETE /api/v1/photos/:id',
    inHandler('found.kind + delete, после findPhoto.', bothOps('delete'), PHOTO_MANAGE),
  ],
  ['GET /api/v1/photos/:id/url', inHandler('found.kind + view, после findPhoto.', bothOps('view'))],
  [
    'GET /api/v1/photos/:id/content',
    inHandler('found.kind + view, после findPhoto.', bothOps('view')),
  ],
  [
    'GET /api/v1/photos/:id/recognition',
    inHandler('found.kind + view, после findPhoto.', bothOps('view')),
  ],

  // ─────────────────────────── Документы (УПД) ────────────────────────────
  // Открываются не только разделом «Документы»: вкладка «Ожидаемые» на странице
  // Операций открыта по умолчанию и грузит именно этот список
  // (ExpectedSourceDocsList), а карточка операции показывает связанный УПД.
  // Выдать «Операции: просмотр» и оставить эти маршруты закрытыми значило бы
  // отдать раздел с ошибкой загрузки.
  ['GET /api/v1/source-documents', always(SD_READ, { affects: [{ page: 'documents.list', action: 'view' }], matrixOnly: SD_OPEN })],
  ['GET /api/v1/source-documents/:id', always(SD_READ, { affects: [{ page: 'documents.list', action: 'view' }], matrixOnly: SD_OPEN })],
  ['GET /api/v1/source-documents/:id/file', always(SD_READ, { affects: [{ page: 'documents.list', action: 'view' }], matrixOnly: SD_OPEN })],
  ['GET /api/v1/source-documents/:id/file/raw', always(SD_READ, { affects: [{ page: 'documents.list', action: 'view' }], matrixOnly: SD_OPEN })],
  ['GET /api/v1/source-documents/:id/pages', always(SD_READ, { affects: [{ page: 'documents.list', action: 'view' }], matrixOnly: SD_OPEN })],
  ['GET /api/v1/source-documents/:id/extra/:itemId/url', always(SD_READ, { affects: [{ page: 'documents.list', action: 'view' }], matrixOnly: SD_OPEN })],
  ['GET /api/v1/source-documents/:id/extra/:itemId/raw', always(SD_READ, { affects: [{ page: 'documents.list', action: 'view' }], matrixOnly: SD_OPEN })],
  // Кнопка экспорта живёт и на Операциях, и в Документах — ключи те же, что у
  // списков выше.
  [
    'GET /api/v1/source-documents/export.xlsx',
    {
      ...legacy('documents.list', 'view', ['manager', 'inspector_kpp', 'contractor', 'monitor'], GAP),
      matrixOnly: SD_OPEN,
    },
  ],
  // Результат импорта УПД: admin/manager. Подрядчику закрыт намеренно — его
  // видимость документов ограничена своими записями, а этот маршрут скоуп не
  // сверяет. Монитору выданный просмотр документов его открывает: у монитора
  // ограничения по своим данным нет вовсе.
  [
    'GET /api/v1/source-documents/import-result/:bundleId',
    st('documents.list', 'view', { expandableBy: UNSCOPED }),
  ],
  ['POST /api/v1/source-documents/upload-upd', st('documents.list', 'create')],
  ['POST /api/v1/source-documents/upload-upd-pdf', st('documents.list', 'create')],
  ['POST /api/v1/source-documents/upload-waybill', st('documents.list', 'create')],
  ['POST /api/v1/source-documents/upload-documents', st('documents.list', 'create')],
  ['PATCH /api/v1/source-documents/:id', st('documents.list', 'edit')],
  ['PATCH /api/v1/source-documents/:id/direction', st('documents.list', 'edit')],
  ['POST /api/v1/source-documents/:id/acknowledge-mismatch', st('documents.list', 'edit')],
  ['POST /api/v1/source-documents/:id/resolve-duplicate', st('documents.list', 'edit')],
  // Объединение машин — как разрешение дубликата: правка состава поставки.
  ['GET /api/v1/source-documents/machine-merge/config', st('documents.list', 'edit')],
  ['POST /api/v1/source-documents/machine-merge/preview', st('documents.list', 'edit')],
  ['POST /api/v1/source-documents/machine-merge', st('documents.list', 'edit')],
  ['POST /api/v1/source-documents/machine-unmerge', st('documents.list', 'edit')],
  // Окно разрешения дубликата — та же ячейка, что и само действие: кому нельзя
  // разрешать, тому и окно не нужно. Мониторинг получает обе галочкой
  // «Документы × Редактировать» (расширение снимает allow-list admin/manager).
  ['GET /api/v1/source-documents/:id/duplicate-info', st('documents.list', 'edit')],
  ['POST /api/v1/source-documents/:id/reparse', st('documents.list', 'reparse')],
  ['POST /api/v1/source-documents/:id/recover', st('documents.list', 'reparse')],
  ['DELETE /api/v1/source-documents/:id', st('documents.list', 'delete')],
  ['POST /api/v1/source-documents/bulk-delete', st('documents.list', 'delete')],
  [
    'GET /api/v1/source-documents/:id/llm-calls',
    always('Логи распознавания — диагностический инструмент админа, не CRUD страницы.', {
      matrixOnly: NO,
    }),
  ],

  // Комплекты без распознанных документов.
  ['GET /api/v1/source-bundles/extra-only', st('documents.extra_only', 'view')],
  ['GET /api/v1/source-bundles/:bundleId/extra/:itemId/url', st('documents.extra_only', 'view')],

  // ─────────────────────────── Разбор почты ───────────────────────────────
  ['GET /api/v1/mail/messages', st('documents.mail', 'view')],
  ['GET /api/v1/mail/messages/:id', st('documents.mail', 'view')],
  ['GET /api/v1/mail/messages/:id/body', st('documents.mail', 'view')],
  ['GET /api/v1/mail/messages/:id/attachments/:attachmentId/raw', st('documents.mail', 'view')],
  ['GET /api/v1/mail/receipts', st('documents.mail', 'view')],
  ['GET /api/v1/mail/review/summary', st('documents.mail', 'view')],
  ['POST /api/v1/mail/messages/:id/resolve', st('documents.mail', 'edit')],
  ['POST /api/v1/mail/messages/:id/reject', st('documents.mail', 'edit')],
  [
    'POST /api/v1/mail/messages/:id/attachments/:attachmentId/restore',
    st('documents.mail', 'edit'),
  ],
  ['POST /api/v1/mail/receipts/:id/replay', st('documents.mail', 'edit')],

  // Переписка по share-ссылке (колокольчик в шапке) — виджет без страницы.
  // Переписка по ссылке — третья возможность share: открыта admin/manager,
  // инспектору нет (хотя ссылку он создать может).
  // Наблюдателю переписка не выдаётся: у неё нет страницы в матрице, а значит и
  // галочки, которой её можно было бы открыть осознанно.
  [
    'GET /api/v1/share-messages/threads',
    always('Виджет уведомлений в шапке layout, у него нет страницы в матрице.', {
      ...MSG,
      matrixOnly: NO,
    }),
  ],
  [
    'GET /api/v1/share-messages/threads/:tokenId',
    always('Виджет уведомлений в шапке layout.', { ...MSG, matrixOnly: NO }),
  ],
  [
    'GET /api/v1/share-messages/unread-count',
    always('Виджет уведомлений в шапке layout.', { ...MSG, matrixOnly: NO }),
  ],
  [
    'POST /api/v1/share-messages/threads/:tokenId',
    always('Виджет уведомлений в шапке layout.', { ...MSG, matrixOnly: NO }),
  ],
  [
    'POST /api/v1/share-messages/threads/:tokenId/mark-read',
    always('Виджет уведомлений в шапке layout.', { ...MSG, matrixOnly: NO }),
  ],

  // ─────────────────────── История поступлений и отчёты ───────────────────
  [
    'GET /api/v1/materials/journal',
    {
      ...legacy('materials_journal', 'view', ['manager', 'inspector_kpp', 'monitor'], GAP),
      matrixOnly: openedBy(v('materials_journal')),
    },
  ],
  ['GET /api/v1/reports/intake', st('materials_journal', 'view')],
  ['GET /api/v1/reports/shipment', st('materials_journal', 'view')],
  // Объединённая лента поступлений и отгрузок — тот же экран, что два журнала
  // выше, поэтому и право то же.
  ['GET /api/v1/reports/movements', st('materials_journal', 'view')],
  ['GET /api/v1/reports/stock', st('materials_journal', 'view')],

  // ─────────────────────────── Склады (0173) ───────────────────────────────
  // Остатки держателей на дату, история и путь материала: admin, manager, monitor
  // (authorize в маршруте = base страницы); наблюдателю — галочкой, только свои объекты
  // (site-scope-map). Начало учёта меняет только admin.
  ['GET /api/v1/warehouses/settings', WAREHOUSE_VIEW],
  ['PUT /api/v1/warehouses/settings', always(WAREHOUSE_ADMIN_ONLY, { matrixOnly: NO })],
  ['GET /api/v1/warehouses', WAREHOUSE_VIEW],
  ['GET /api/v1/warehouses/items', WAREHOUSE_VIEW],
  ['GET /api/v1/warehouses/sites', WAREHOUSE_VIEW],
  ['GET /api/v1/warehouses/sites/:id', WAREHOUSE_VIEW],
  ['GET /api/v1/warehouses/holders/:holder', WAREHOUSE_VIEW],
  ['GET /api/v1/warehouses/holders/:holder/history', WAREHOUSE_VIEW],
  ['GET /api/v1/warehouses/trail', WAREHOUSE_VIEW],
  // «Мои материалы» (Э4b): держатель — из привязки учётки, authorize('member', 'manager').
  ['GET /api/v1/warehouses/me', always(WAREHOUSE_ME, { matrixOnly: NO })],
  ['GET /api/v1/warehouses/me/history', always(WAREHOUSE_ME, { matrixOnly: NO })],
  ['GET /api/v1/warehouses/me/trail', always(WAREHOUSE_ME, { matrixOnly: NO })],
  ['GET /api/v1/warehouses/me/transfer-options', always(WAREHOUSE_ME, { matrixOnly: NO })],
  // Загрузки остатков (Э2): история загрузок — admin, manager, monitor (объектного
  // скоупа у неё нет — наблюдателю и расширением не выдаётся); шаблон, разбор,
  // сохранение и отмена — только admin.
  [
    'GET /api/v1/warehouses/holders/:holder/uploads',
    { ...st('warehouses', 'view', { expandableBy: [] }), matrixOnly: NO },
  ],
  ['GET /api/v1/warehouses/uploads/template.xlsx', always(WAREHOUSE_ADMIN_ONLY, { matrixOnly: NO })],
  ['POST /api/v1/warehouses/holders/:holder/uploads/parse', always(WAREHOUSE_ADMIN_ONLY, { matrixOnly: NO })],
  ['POST /api/v1/warehouses/holders/:holder/uploads', always(WAREHOUSE_ADMIN_ONLY, { matrixOnly: NO })],
  ['POST /api/v1/warehouses/uploads/:id/cancel', always(WAREHOUSE_ADMIN_ONLY, { matrixOnly: NO })],
  ['GET /api/v1/reports/inspector-stats', st('stats', 'view')],
  // Справочник инспекторов для селекта «Статистики»: отдаёт только id, ФИО и
  // email — то же право, что у самого отчёта.
  ['GET /api/v1/reports/inspectors', st('stats', 'view')],
  ['GET /api/v1/reports/stats-summary', st('stats', 'view')],

  // ─────────────────────────── Справочники ────────────────────────────────
  // matrixOnly у каждого справочника СВОЙ, по фактическим потребителям в вебе.
  // Общий набор ключей был бы дырой: одна галочка «Статистика» открыла бы
  // заодно единицы измерения, поставщиков и МОЛ, которых та страница не
  // запрашивает вовсе.
  //
  // Статусы веб не запрашивает ни на одной странице — маршрут кормит мобильный
  // /sync, а он наблюдателю закрыт.
  ['GET /api/v1/statuses', always(LOOKUP, { matrixOnly: NO })],
  ['GET /api/v1/sites', always(LOOKUP, { affects: [v('references.sites')], matrixOnly: openedBy(v('references.sites'), ...OPS_VIEW, v('documents.list'), v('documents.mail'), v('materials_journal'), v('stats'), v('admin.users')) })],
  ['GET /api/v1/sites/:id', always(LOOKUP, { affects: [v('references.sites')], matrixOnly: openedBy(v('references.sites'), ...OPS_VIEW, v('documents.list'), v('documents.mail'), v('materials_journal'), v('stats'), v('admin.users')) })],
  ['GET /api/v1/units', always(LOOKUP, { affects: [v('references.units')], matrixOnly: openedBy(v('references.units'), ...OPS_VIEW, v('documents.list')) })],
  ['GET /api/v1/counterparties', always(LOOKUP, { affects: [v('references.counterparties_legacy')], matrixOnly: openedBy(v('references.counterparties_legacy'), ...OPS_VIEW, v('documents.list'), v('documents.mail'), v('materials_journal')) })],
  ['GET /api/v1/customer-counterparties', always(LOOKUP, { affects: [v('references.customer_counterparties')], matrixOnly: openedBy(v('references.customer_counterparties'), ...OPS_VIEW, v('admin.users')) })],
  ['GET /api/v1/suppliers', always(LOOKUP, { affects: [v('references.suppliers')], matrixOnly: openedBy(v('references.suppliers'), ...OPS_VIEW) })],
  // Строки выбора поставщика (фильтр списков, окно в карточке) — тот же справочник
  // на тех же страницах, что GET /suppliers, поэтому и правило то же.
  ['GET /api/v1/suppliers/filter-options', always(LOOKUP, { affects: [v('references.suppliers')], matrixOnly: openedBy(v('references.suppliers'), ...OPS_VIEW) })],
  ['GET /api/v1/materials', always(LOOKUP, { affects: [v('references.materials')], matrixOnly: openedBy(v('references.materials')) })],
  // references.mol — вкладка Справочники → МОЛ читает отсюда блок ручных МОЛ.
  ['GET /api/v1/responsible-persons', always(LOOKUP, { affects: [v('references.responsible_persons')], matrixOnly: openedBy(v('references.responsible_persons'), v('references.mol'), ...OPS_VIEW, v('documents.list')) })],
  ['GET /api/v1/assets', always(LOOKUP, { affects: [v('references.assets')], matrixOnly: openedBy(v('references.assets')) })],
  ['GET /api/v1/mol', always(LOOKUP, { affects: [v('references.mol')], matrixOnly: openedBy(v('references.mol')) })],
  ['GET /api/v1/estimat/supplier-orders', ORDERS_VIEW],
  ['GET /api/v1/estimat/supplier-orders/:id', ORDERS_VIEW],
  ['GET /api/v1/estimat/supplier-orders/:id/items', ORDERS_VIEW],
  ['GET /api/v1/estimat/sync-status', ORDERS_VIEW],
  ['POST /api/v1/estimat/sync', ORDERS_SYNC],
  ['GET /api/v1/supplier-contracts', CONTRACTS_VIEW],

  ['POST /api/v1/sites', st('references.sites', 'create')],
  ['PATCH /api/v1/sites/:id', st('references.sites', 'edit')],
  ['DELETE /api/v1/sites/:id', st('references.sites', 'delete')],
  ['POST /api/v1/sites/bulk-delete', st('references.sites', 'delete')],

  ['POST /api/v1/customer-counterparties', st('references.customer_counterparties', 'create')],
  ['PATCH /api/v1/customer-counterparties/:id', st('references.customer_counterparties', 'edit')],
  [
    'DELETE /api/v1/customer-counterparties/:id',
    st('references.customer_counterparties', 'delete'),
  ],
  [
    'POST /api/v1/customer-counterparties/bulk-delete',
    st('references.customer_counterparties', 'delete'),
  ],

  ['POST /api/v1/suppliers', st('references.suppliers', 'create')],
  ['PATCH /api/v1/suppliers/:id', st('references.suppliers', 'edit')],
  ['DELETE /api/v1/suppliers/:id', st('references.suppliers', 'delete')],
  ['POST /api/v1/suppliers/bulk-delete', st('references.suppliers', 'delete')],

  ['POST /api/v1/units', st('references.units', 'create')],
  ['PATCH /api/v1/units/:id', st('references.units', 'edit')],
  ['DELETE /api/v1/units/:id', st('references.units', 'delete')],
  ['POST /api/v1/units/bulk-delete', st('references.units', 'delete')],

  // Операционный справочник контрагентов (вкладка скрыта, роут живёт).
  ['POST /api/v1/counterparties', st('references.counterparties_legacy', 'create')],
  // Выбор подрядчика из справочника заказчика. Для пользователя это выбор
  // получателя в форме, а не заведение контрагента: операционная запись лишь
  // зеркалит справочник ради FK. Поэтому в приёмке и отгрузке право берётся
  // из правки самой операции (на бою у менеджера ячейка legacy:create снята,
  // и выбор отвечал бы 403). Без context — прежняя ячейка: окна загрузки и
  // карточка документа работают как раньше.
  [
    'POST /api/v1/counterparties/from-directory',
    {
      kind: 'dynamic',
      cells: [
        { page: 'references.counterparties_legacy', action: 'create' },
        { page: 'operations.deliveries', action: 'edit' },
        { page: 'operations.shipments', action: 'edit' },
      ],
      capability: 'operations.edit.contractor_directory',
      resolve: (req) => {
        const body = (req.body ?? {}) as { context?: string };
        if (body.context === 'delivery') return { page: 'operations.deliveries', action: 'edit' };
        if (body.context === 'shipment') return { page: 'operations.shipments', action: 'edit' };
        return { page: 'references.counterparties_legacy', action: 'create' };
      },
    },
  ],
  ['PATCH /api/v1/counterparties/:id', st('references.counterparties_legacy', 'edit')],
  ['DELETE /api/v1/counterparties/:id', st('references.counterparties_legacy', 'delete')],
  ['POST /api/v1/counterparties/bulk-delete', st('references.counterparties_legacy', 'delete')],

  ['POST /api/v1/responsible-persons', st('references.responsible_persons', 'create')],
  ['POST /api/v1/responsible-persons/import', st('references.responsible_persons', 'create')],
  ['PATCH /api/v1/responsible-persons/:id', st('references.responsible_persons', 'edit')],
  ['DELETE /api/v1/responsible-persons/:id', st('references.responsible_persons', 'delete')],
  [
    'POST /api/v1/responsible-persons/bulk-delete',
    st('references.responsible_persons', 'delete'),
  ],

  ['POST /api/v1/materials', st('references.materials', 'create')],
  ['PATCH /api/v1/materials/:id', st('references.materials', 'edit')],
  ['DELETE /api/v1/materials/:id', st('references.materials', 'delete')],

  ['POST /api/v1/assets', st('references.assets', 'create')],
  ['PATCH /api/v1/assets/:id', st('references.assets', 'edit')],
  ['DELETE /api/v1/assets/:id', st('references.assets', 'delete')],

  // ─────────────────────────── Администрирование ──────────────────────────
  ['GET /api/v1/admin/users', st('admin.users', 'view')],
  ['PATCH /api/v1/admin/users/:id', st('admin.users', 'edit')],
  ['DELETE /api/v1/admin/users/:id', st('admin.users', 'delete')],
  ['POST /api/v1/admin/users/:id/password', st('admin.users', 'edit')],
  ['POST /api/v1/admin/users/:id/password-reset-link', st('admin.users', 'edit')],
  ['GET /api/v1/admin/password-resets', st('admin.users', 'view')],
  ['POST /api/v1/admin/password-resets/:id/rotate', st('admin.users', 'edit')],
  ['POST /api/v1/admin/password-resets/:id/reveal', st('admin.users', 'edit')],
  ['POST /api/v1/admin/password-resets/:id/revoke', st('admin.users', 'edit')],
  ['POST /api/v1/admin/password-resets/requests/:id/close', st('admin.users', 'edit')],

  ['GET /api/v1/admin/role-permissions', st('admin.roles', 'view')],
  ['PATCH /api/v1/admin/role-permissions', st('admin.roles', 'edit')],
  ['DELETE /api/v1/admin/role-permissions/:role', st('admin.roles', 'edit')],

  ['GET /api/v1/admin/llm-providers', st('admin.llm_providers', 'view')],
  ['POST /api/v1/admin/llm-providers', st('admin.llm_providers', 'create')],
  ['PATCH /api/v1/admin/llm-providers/:id', st('admin.llm_providers', 'edit')],
  ['DELETE /api/v1/admin/llm-providers/:id', st('admin.llm_providers', 'delete')],
  ['POST /api/v1/admin/llm-providers/:id/test', st('admin.llm_providers', 'edit')],
  ['GET /api/v1/admin/llm-provider-credentials', st('admin.llm_providers', 'view')],
  ['PUT /api/v1/admin/llm-provider-credentials/:kind', st('admin.llm_providers', 'edit')],
  ['DELETE /api/v1/admin/llm-provider-credentials/:kind', st('admin.llm_providers', 'delete')],
  ['POST /api/v1/admin/llm-provider-credentials/:kind/test', st('admin.llm_providers', 'edit')],

  ['GET /api/v1/admin/prompts', st('admin.prompts', 'view')],
  ['POST /api/v1/admin/prompts', st('admin.prompts', 'create')],
  ['PATCH /api/v1/admin/prompts/:id', st('admin.prompts', 'edit')],
  ['DELETE /api/v1/admin/prompts/:id', st('admin.prompts', 'delete')],
  ['POST /api/v1/admin/prompts/:id/activate', st('admin.prompts', 'edit')],

  ['GET /api/v1/admin/edo-accounts', st('admin.edo_accounts', 'view')],
  ['POST /api/v1/admin/edo-accounts', st('admin.edo_accounts', 'create')],
  ['DELETE /api/v1/admin/edo-accounts/:id', st('admin.edo_accounts', 'delete')],
  // Синхронизация ЭДО ссылается на admin.edo_accounts:edit, а такого действия у
  // страницы нет вовсе (actions: view/create/delete — учётку пересоздают).
  // Выдать эту ячейку невозможно, поэтому и открыть маршрут галочкой нельзя:
  // deny — не выбор из осторожности, а единственное непротиворечивое значение.
  [
    'POST /api/v1/admin/edo-accounts/:id/sync',
    { ...legacy('admin.edo_accounts', 'edit', ['manager'], GAP), matrixOnly: NO },
  ],
  // Правка учётки, проверка доступа и разведка ящика появились вместе с
  // приёмом документов из Диадока. Все три — admin-only и идут по той же
  // паре, что и sync: действия `edit` у страницы нет (actions:
  // view/create/delete), выдать такую ячейку невозможно, поэтому матрица их не
  // открывает, а источником истины остаётся authorize в самом маршруте.
  //
  // Добавлять странице действие `edit` здесь сознательно НЕ стали: оно сделало
  // бы применимой и ячейку sync, то есть поменяло бы поведение read-only-гарда
  // у уже существующего маршрута. Это отдельное решение по матрице прав, а не
  // побочный эффект приёма документов.
  [
    'PATCH /api/v1/admin/edo-accounts/:id',
    { ...legacy('admin.edo_accounts', 'edit', [], GAP), matrixOnly: NO },
  ],
  [
    'POST /api/v1/admin/edo-accounts/:id/check',
    { ...legacy('admin.edo_accounts', 'edit', [], GAP), matrixOnly: NO },
  ],
  [
    'POST /api/v1/admin/edo-accounts/:id/inventory',
    { ...legacy('admin.edo_accounts', 'edit', [], GAP), matrixOnly: NO },
  ],
  // Пробный разбор читает содержимое документов и ничего не создаёт. Права те
  // же, что у разведки: это чтение чужого ящика, доступное только админу.
  [
    'POST /api/v1/admin/edo-accounts/:id/dry-run',
    { ...legacy('admin.edo_accounts', 'edit', [], GAP), matrixOnly: NO },
  ],
  // Журнал приёма — чтение состояния учётной записи, поэтому по «Просмотру».
  ['GET /api/v1/admin/edo-accounts/:id/journal', st('admin.edo_accounts', 'view')],

  ['GET /api/v1/admin/mail-accounts', st('admin.mail_accounts', 'view')],
  ['POST /api/v1/admin/mail-accounts', st('admin.mail_accounts', 'create')],
  ['PATCH /api/v1/admin/mail-accounts/:id', st('admin.mail_accounts', 'edit')],
  ['DELETE /api/v1/admin/mail-accounts/:id', st('admin.mail_accounts', 'delete')],
  [
    'POST /api/v1/admin/mail-accounts/:id/sync',
    {
      ...legacy('admin.mail_accounts', 'edit', ['manager'], GAP),
      matrixOnly: openedBy({ page: 'admin.mail_accounts', action: 'edit' }),
    },
  ],
  ['POST /api/v1/admin/mail-accounts/:id/poll', st('admin.mail_accounts', 'edit')],
  // Машинные ключи (1С). Страница в NEVER_GRANTABLE: матрица её никому не
  // выдаёт, маршруты к тому же под authorize('admin').
  ['GET /api/v1/admin/api-keys', st('admin.api_access', 'view')],
  ['POST /api/v1/admin/api-keys', st('admin.api_access', 'create')],
  ['PATCH /api/v1/admin/api-keys/:id', st('admin.api_access', 'edit')],
  ['POST /api/v1/admin/api-keys/:id/rotate-secret', st('admin.api_access', 'edit')],
  ['POST /api/v1/admin/api-keys/:id/revoke', st('admin.api_access', 'delete')],
  // Справочник категорий сортировки (служебное окно RD). Страница в
  // NEVER_GRANTABLE, маршруты под authorize('admin') — как «API-доступ».
  ['GET /api/v1/admin/sort-categories', st('admin.sort_categories', 'view')],
  ['POST /api/v1/admin/sort-categories', st('admin.sort_categories', 'create')],
  ['PATCH /api/v1/admin/sort-categories/:id', st('admin.sort_categories', 'edit')],
  // Служебное окно «Распознать в RD» (admin и manager) и «Группы (бета)» (только admin): диагностика
  // без своей страницы в матрице — вне матрицы, прочим ролям галочкой не открываются.
  ['GET /api/v1/admin/rd/source-documents/:id/runs', always(RD_STAFF_ONLY, { matrixOnly: NO })],
  ['POST /api/v1/admin/rd/source-documents/:id/draft', always(RD_STAFF_ONLY, { matrixOnly: NO })],
  ['GET /api/v1/admin/rd/runs/:id', always(RD_STAFF_ONLY, { matrixOnly: NO })],
  ['GET /api/v1/admin/rd/runs/:id/result', always(RD_STAFF_ONLY, { matrixOnly: NO })],
  ['POST /api/v1/admin/rd/runs/:id/send', always(RD_STAFF_ONLY, { matrixOnly: NO })],
  ['POST /api/v1/admin/rd/runs/:id/cancel', always(RD_STAFF_ONLY, { matrixOnly: NO })],
  ['POST /api/v1/admin/rd/runs/:id/extract', always(RD_STAFF_ONLY, { matrixOnly: NO })],
  ['POST /api/v1/sorting/run', always(SORTING_ADMIN_ONLY, { matrixOnly: NO })],
  // «Заявки на доступ» единого входа su10 (routes/admin/identity-requests.ts).
  ['GET /api/v1/admin/identity-requests', st('admin.access_requests', 'view')],
  ['POST /api/v1/admin/identity-requests/sync', st('admin.access_requests', 'view')],
  ['POST /api/v1/admin/identity-requests/:id/create-user', st('admin.access_requests', 'edit')],
  ['POST /api/v1/admin/identity-requests/:id/link', st('admin.access_requests', 'edit')],
  ['POST /api/v1/admin/identity-requests/:id/reject', st('admin.access_requests', 'edit')],
  ['POST /api/v1/admin/identity-requests/:id/reopen', st('admin.access_requests', 'edit')],
  ['DELETE /api/v1/admin/users/:id/identity', st('admin.access_requests', 'edit')],
  // «Пользователь планшета» — правка пользователей (admin.users:edit, NEVER_GRANTABLE).
  ['POST /api/v1/admin/users', st('admin.users', 'edit')],

  [
    'GET /api/v1/admin/settings',
    {
      ...legacy('admin.settings', 'view', ['manager'], GAP),
      matrixOnly: openedBy(v('admin.settings')),
    },
  ],
  ['PUT /api/v1/admin/settings', st('admin.settings', 'edit')],
  [
    'GET /api/v1/admin/upd-categorization/stats',
    always(UPD_CATEGORIZATION_STATS_ADMIN_ONLY, { matrixOnly: NO }),
  ],
  // ─────────────────────────── Машинный канал 1С ──────────────────────────
  // req.user здесь не заполняется никогда (plugins/auth.ts, ветка integration):
  // доступ — machine-токен сервисной учётки и её scope (app.requireScope), а не
  // матрица ролей. matrixOnly — констатация, как у публичного периметра.
  ['GET /api/v1/integration/1c/deliveries/queue', always(ONEC_CHANNEL, { matrixOnly: NO })],
  ['GET /api/v1/integration/1c/deliveries', always(ONEC_CHANNEL, { matrixOnly: NO })],
  ['GET /api/v1/integration/1c/deliveries/:id', always(ONEC_CHANNEL, { matrixOnly: NO })],
  [
    'GET /api/v1/integration/1c/deliveries/by-number/:displayId',
    always(ONEC_CHANNEL, { matrixOnly: NO }),
  ],
  [
    'GET /api/v1/integration/1c/deliveries/:id/edo/:matchId/xml',
    always(ONEC_CHANNEL, { matrixOnly: NO }),
  ],
  // Файл УПД, загруженной вручную вместо ЭДО (тело версии 3).
  [
    'GET /api/v1/integration/1c/deliveries/:id/legal-upd/:matchId/file',
    always(ONEC_CHANNEL, { matrixOnly: NO }),
  ],
  ['POST /api/v1/integration/1c/deliveries/ack', always(ONEC_CHANNEL, { matrixOnly: NO })],
  ['GET /api/v1/integration/1c/transfers/queue', always(ONEC_CHANNEL, { matrixOnly: NO })],
  ['GET /api/v1/integration/1c/transfers', always(ONEC_CHANNEL, { matrixOnly: NO })],
  ['GET /api/v1/integration/1c/transfers/:id', always(ONEC_CHANNEL, { matrixOnly: NO })],
  [
    'GET /api/v1/integration/1c/transfers/by-number/:displayId',
    always(ONEC_CHANNEL, { matrixOnly: NO }),
  ],
  ['POST /api/v1/integration/1c/transfers/ack', always(ONEC_CHANNEL, { matrixOnly: NO })],
]);

/**
 * Ключ реестра. HEAD нормализуем в GET: Fastify заводит HEAD автоматически
 * для каждого GET, и дублировать ~90 строк ради этого бессмысленно.
 */
export function routeKey(method: string, urlPattern: string): string {
  const m = method.toUpperCase();
  return `${m === 'HEAD' ? 'GET' : m} ${urlPattern}`;
}

export function lookupRule(method: string, urlPattern: string): RouteRule | undefined {
  return ROUTE_PERMISSIONS.get(routeKey(method, urlPattern));
}
