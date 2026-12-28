/**
 * Главный инвариант фичи: ДЕФОЛТНАЯ МАТРИЦА == СЕГОДНЯШНИЕ ПРАВА.
 *
 * Обещание пользователю — «в день выката не меняется ничего». Это тест,
 * который его стережёт, и он проверяет обе стороны:
 *   • матрица не РАСШИРЯЕТ права (нельзя выдать то, чего нет в коде);
 *   • матрица не СУЖАЕТ права (нельзя молча отобрать действующий доступ).
 *
 * Права берутся не из grep по authorize(...), а из фактической инвентаризации
 * маршрутов (test/helpers/route-inventory.ts) плюс audited-фикстуры для 33
 * маршрутов с inline-проверками (test/fixtures/permissions-baseline.ts).
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MATRIX,
  MANAGED_ROLES,
  canExpand,
  PAGE_ACTIONS,
  PAGE_CATALOG,
  PAGE_IDS,
  type ManagedRole,
  type PageAction,
  type PageId,
} from '@matcheck/contracts';
import { ROUTE_PERMISSIONS, routeKey } from '../src/lib/permissions/route-map.js';
import { collectRoutes, isSyntheticMethod, type RouteRow } from './helpers/route-inventory.js';
// Модель «как было бы без матрицы» — общая с permissions-noop: две копии
// разошлись бы, и ошибку заметил бы не CI, а бой. Read-only-гард учтён внутри
// неё (он живёт в плагине прав, а не в server.ts).
import { apiAllows } from './helpers/access-model.js';
import {
  INLINE_ROLE_ACCESS,
  MATRIX_CHECKED_INLINE,
  KNOWN_API_UI_GAPS,
  NAV_ACCESS,
  RUNTIME_RULE_COVERAGE,
  SCOPED_ROLES,
  SCOPE_NARROWING_INLINE,
  UI_ONLY_CELLS,
} from './fixtures/permissions-baseline.js';

let cache: RouteRow[] | undefined;
async function routes(): Promise<RouteRow[]> {
  cache ??= await collectRoutes();
  return cache.filter((r) => !isSyntheticMethod(r.method));
}

function cell(role: ManagedRole, page: PageId, action: PageAction): string {
  return `${role}:${page}:${action}`;
}

/**
 * Пары (страница, действие), которые маршрут способен потребовать. Для
 * static это одна пара; для dynamic и in-handler — все возможные исходы из
 * фикстуры, иначе самое важное право (operations:create через upsert)
 * осталось бы вне проверки.
 */
function coveredCells(r: RouteRow, role: ManagedRole): { page: PageId; action: PageAction }[] {
  const key = routeKey(r.method, r.url);
  const rule = ROUTE_PERMISSIONS.get(key);
  if (!rule) return [];
  if (rule.kind === 'static') return [{ page: rule.page, action: rule.action }];
  if (rule.kind === 'always') return [];
  // legacy: для перечисленных ролей маршрут вне матрицы — доступ у них
  // исторический и матрицей не управляется (в том числе не сужается).
  // Остальным ролям он enforced указанной парой, и открыть его может только
  // явное расширение.
  if (rule.kind === 'legacy') {
    return rule.roles.includes(role) ? [] : [{ page: rule.page, action: rule.action }];
  }

  // Исходы dynamic/in-handler берём ИЗ РЕЕСТРА: там же, где они нужны хуку,
  // решающему, пускать ли запрос до обработчика. Пока список жил отдельной
  // фикстурой, это был второй источник правды, способный молча разойтись.
  const runtime = rule.cells;
  if (!runtime?.length) {
    throw new Error(
      `Маршрут «${key}» помечен ${rule.kind}, но его исходы не описаны полем cells ` +
        'в реестре прав. Без этого право, которое он охраняет, не проверяется.',
    );
  }
  return runtime;
}

/**
 * Роли под матрицей. «Пользователь» (member, склады) вне её целиком: его доступ —
 * разрешающий список маршрутов (lib/permissions/member-routes.ts), а данные ограничивает
 * обработчик по держателю. Его allow-list в authorize — не «права, которые отберёт
 * матрица»; проверяется отдельно в permissions-member.test.ts.
 */
const MATRIX_ROLES = MANAGED_ROLES.filter((role) => role !== 'member');

describe('дефолтная матрица == сегодняшние права', () => {
  it('матрица НЕ СУЖАЕТ: доступ к каждому enforced-маршруту сохранён в дефолте', async () => {
    const lost: string[] = [];

    for (const r of await routes()) {
      // always и незарегистрированные — вне матрицы целиком; отсекаем ДО
      // apiAllows, который на публичных маршрутах (нет ни authorize, ни записи
      // в INLINE_ROLE_ACCESS) намеренно бросает исключение.
      const rule = ROUTE_PERMISSIONS.get(routeKey(r.method, r.url));
      if (!rule || rule.kind === 'always') continue;

      for (const role of MATRIX_ROLES) {
        if (!apiAllows(role, r)) continue;
        // legacy-для-своей-роли даёт пустой список: для неё этот маршрут тоже
        // выведен из-под матрицы. static/dynamic/in-handler дают все пары,
        // которые маршрут может потребовать.
        const cells = coveredCells(r, role);
        // anyOf: маршрут пускает с любой ячейкой — доступ цел, если есть хотя бы одна.
        const anyOf = rule.kind === 'in-handler' && rule.anyOf;
        if (anyOf && cells.some((c) => DEFAULT_MATRIX[role][c.page][c.action])) continue;
        for (const { page, action } of cells) {
          if (!DEFAULT_MATRIX[role][page][action]) {
            lost.push(`${role} теряет ${page}:${action} (${routeKey(r.method, r.url)})`);
          }
        }
      }
    }

    expect(
      [...new Set(lost)].sort(),
      'Дефолт отбирает доступ, который роль имеет сейчас. Либо расширьте base в ' +
        'PAGE_CATALOG, либо пометьте маршрут always и внесите его в KNOWN_API_UI_GAPS.',
    ).toEqual([]);
  }, 15_000);

  it('матрица НЕ РАСШИРЯЕТ: каждая разрешённая ячейка подтверждена реальным доступом', async () => {
    const all = await routes();
    const granted: string[] = [];

    for (const role of MANAGED_ROLES) {
      for (const page of PAGE_IDS) {
        for (const action of PAGE_ACTIONS) {
          if (!DEFAULT_MATRIX[role][page][action]) continue;
          if (UI_ONLY_CELLS.has(cell(role, page, action))) continue;

          const confirmed = all.some(
            (r) =>
              coveredCells(r, role).some((c) => c.page === page && c.action === action) &&
              apiAllows(role, r),
          );

          if (!confirmed) granted.push(cell(role, page, action));
        }
      }
    }

    expect(
      granted.sort(),
      'Дефолт разрешает то, чего у роли нет сегодня. Матрица обязана только сужать: ' +
        'уберите право из base либо внесите ячейку в UI_ONLY_CELLS с обоснованием.',
    ).toEqual([]);
  });

  it('base каталога не шире навигации веба', () => {
    const wider: string[] = [];
    for (const page of PAGE_CATALOG) {
      const nav = NAV_ACCESS[page.id];
      for (const action of PAGE_ACTIONS) {
        for (const role of page.base[action] ?? []) {
          if (!nav.includes(role)) wider.push(`${page.id}:${action} → ${role} нет в навигации`);
        }
      }
    }
    expect(wider.sort()).toEqual([]);
  });

  it('все разрывы «API щедрее UI» классифицированы явно', async () => {
    const unclassified: string[] = [];

    for (const r of await routes()) {
      const key = routeKey(r.method, r.url);
      const rule = ROUTE_PERMISSIONS.get(key);
      if (!rule || rule.kind !== 'static') continue;

      const nav = NAV_ACCESS[rule.page];
      const gap = MATRIX_ROLES.filter((role) => apiAllows(role, r) && !nav.includes(role));
      if (gap.length > 0 && !(key in KNOWN_API_UI_GAPS)) {
        unclassified.push(`${key} — доступен ${gap.join(', ')}, страницы «${rule.page}» у них нет`);
      }
    }

    expect(
      unclassified.sort(),
      'Найден маршрут, который матрица отберёт у роли, не имеющей соответствующей страницы. ' +
        'Пометьте его always и опишите в KNOWN_API_UI_GAPS (сужение — отдельное согласование).',
    ).toEqual([]);
  });

  it('каждый известный разрыв выведен из-под матрицы: always или legacy', () => {
    const wrong = Object.keys(KNOWN_API_UI_GAPS).filter((key) => {
      const kind = ROUTE_PERMISSIONS.get(key)?.kind;
      return kind !== 'always' && kind !== 'legacy';
    });
    expect(wrong, 'Разрыв описан, но маршрут не выведен из-под матрицы').toEqual([]);
  });

  it('legacy-роли совпадают с фактическим allow-list маршрута', async () => {
    // Список в реестре — обещание «эти роли ходят сюда сегодня». Разойдись он
    // с реальностью, и мы либо молча отберём доступ у забытой роли, либо
    // навсегда выведем из-под матрицы ту, которой там нет.
    const mismatched: string[] = [];

    for (const r of await routes()) {
      const key = routeKey(r.method, r.url);
      const rule = ROUTE_PERMISSIONS.get(key);
      if (rule?.kind !== 'legacy') continue;

      const actual = MANAGED_ROLES.filter((role) => apiAllows(role, r));
      const declared = [...rule.roles].sort();
      if (JSON.stringify(actual.sort()) !== JSON.stringify(declared)) {
        mismatched.push(`${key}: заявлено [${declared}], фактически [${actual}]`);
      }
    }

    expect(mismatched.sort()).toEqual([]);
  });

  it('расширения фазы 1 не упираются в inline-проверку роли', async () => {
    // Расширение снимает только app.authorize. Проверка роли ВНУТРИ хендлера
    // (DELETE операции, mark-deletion и т.п.) остаётся, и выданное право там
    // просто не сработает — админ увидел бы галочку, которая ничего не делает.
    // Пока таких ячеек нет, фаза 1 честна; появится — либо в NEVER_GRANTABLE,
    // либо разбирать capability/scope в хендлере (фаза 3).
    const broken: string[] = [];

    for (const r of await routes()) {
      const key = routeKey(r.method, r.url);
      const rule = ROUTE_PERMISSIONS.get(key);
      if (rule?.kind !== 'static' && rule?.kind !== 'legacy') continue;

      // Маршрут защищён allow-list'ом — его расширение снимает штатно.
      if (r.roles.length > 0) continue;
      // Ролевой гейт заменён на assertPermission: упираться больше не во что.
      if (MATRIX_CHECKED_INLINE.has(key)) continue;
      const inline = INLINE_ROLE_ACCESS[key];
      if (!inline) continue;

      for (const role of MANAGED_ROLES) {
        if (DEFAULT_MATRIX[role][rule.page][rule.action]) continue;
        if (!canExpand(role, rule.page, rule.action)) continue;
        if (inline.includes(role)) continue;
        // Проверка сужает по скоупу, а не отказывает: роль без скоупа проходит
        // её насквозь и получает полный ответ. INLINE_ROLE_ACCESS перечисляет
        // тех, кто имел доступ ДО матрицы, поэтому роли без исторического
        // доступа там нет — но это не значит, что хендлер её отсечёт.
        if (SCOPE_NARROWING_INLINE.has(key) && !SCOPED_ROLES.has(role)) continue;
        broken.push(`${role}:${rule.page}:${rule.action} → ${key} проверяет роль внутри`);
      }
    }

    expect(
      broken.sort(),
      'Право можно выдать, но маршрут всё равно откажет: внутри хендлера своя проверка роли.',
    ).toEqual([]);
  });

  it('перенос исходов в реестр ничего не потерял и не исказил', () => {
    // RUNTIME_RULE_COVERAGE больше не питает проверки — исходы живут в реестре
    // (поле cells), где ими пользуется и рантайм-хук. Фикстура остаётся
    // историческим эталоном: этот тест сверяет её с реестром ячейка в ячейку и
    // упадёт, если перенос что-то потерял. Тот же приём, что у filterByRole в
    // navItems.ts.
    const norm = (cells: { page: PageId; action: PageAction }[]) =>
      cells.map((c) => `${c.page}:${c.action}`).sort();

    const fromRegistry: Record<string, string[]> = {};
    for (const [key, rule] of ROUTE_PERMISSIONS) {
      if (rule.kind !== 'dynamic' && rule.kind !== 'in-handler') continue;
      fromRegistry[key] = norm(rule.cells ?? []);
    }

    const fromFixture = Object.fromEntries(
      Object.entries(RUNTIME_RULE_COVERAGE).map(([k, v]) => [k, norm(v)]),
    );

    expect(fromRegistry).toEqual(fromFixture);
  });

  it('каталог согласован: base не содержит неприменимых действий', () => {
    const bad: string[] = [];
    for (const page of PAGE_CATALOG) {
      for (const action of PAGE_ACTIONS) {
        const roles = page.base[action] ?? [];
        if (roles.length > 0 && !page.actions.includes(action)) {
          bad.push(`${page.id}: действие ${action} неприменимо, но в base есть роли`);
        }
      }
    }
    expect(bad).toEqual([]);
    expect(PAGE_CATALOG).toHaveLength(30);
    expect(new Set(PAGE_CATALOG.map((p) => p.id)).size).toBe(30);
  });
});
