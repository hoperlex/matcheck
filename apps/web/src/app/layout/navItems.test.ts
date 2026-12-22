// @vitest-environment node
/**
 * Инвариант выката: пока матрица никого не сузила, меню обязано остаться
 * ровно прежним.
 *
 * Это единственная автоматическая гарантия того, что переход навигации с
 * ролей на права ничего не сломал в день релиза. Дефолт матрицы
 * (PAGE_CATALOG[].base) и списки ролей в navItems.ts описывают одно и то же
 * разными словами; если они разъедутся, человек не увидит привычный пункт
 * меню — молча, без ошибки.
 */
import { describe, it, expect } from 'vitest';
import { MANAGED_ROLES, PAGE_CATALOG, type UserRole } from '@matcheck/contracts';
import { can, canView, defaultPermissions } from '../../shared/utils/permissions';
import {
  MY_MATERIALS_PATH,
  filterByPermissions,
  filterByRole,
  hasMyMaterials,
  homePath,
  menuItems,
  navItems,
} from './navItems';

const ALL_ROLES: UserRole[] = ['admin', ...MANAGED_ROLES];

describe('меню по правам == меню по ролям (до сужения)', () => {
  for (const role of ALL_ROLES) {
    it(`роль ${role}: тот же набор пунктов`, () => {
      const byRole = filterByRole(role).map((n) => n.key);
      const byPerms = filterByPermissions(defaultPermissions(role), role).map((n) => n.key);
      expect(byPerms).toEqual(byRole);
    });
  }

  it('права не загрузились — меню как у роли, а не пустое', () => {
    // Сеть отвалилась/404 на старом API: человек должен продолжить работать.
    for (const role of ALL_ROLES) {
      expect(filterByPermissions(null, role).map((n) => n.key)).toEqual(
        filterByRole(role).map((n) => n.key),
      );
    }
  });

  it('у каждого пункта есть группа матрицы', () => {
    // Пункт без группы был бы виден всегда — тихая дыра в enforcement.
    for (const item of navItems) {
      expect(item.group).toBeTruthy();
    }
  });
});

describe('нулевой UI-diff: расширение не меняет интерфейс без строки в матрице', () => {
  // Матрица научилась расширять права, и главный риск теперь — что интерфейс
  // «поедет» сам собой, до того как администратор что-то выдал. Дефолты обязаны
  // давать ровно сегодняшнюю картину: и меню, и доступ к каждой странице.
  it('доступ к страницам при дефолтах совпадает с базовым набором роли', () => {
    for (const role of ALL_ROLES) {
      const perms = defaultPermissions(role);
      for (const page of PAGE_CATALOG) {
        for (const action of page.actions) {
          const expected =
            role === 'admin' ? true : (page.base[action]?.includes(role as never) ?? false);
          expect(
            can(perms, page.id, action),
            `${role}: ${page.id}:${action}`,
          ).toBe(expected);
        }
      }
    }
  });

  it('вкладки админки при дефолтах видны только админу', () => {
    // Раздел «Администрирование» теперь можно выдать любой роли — но только
    // явной строкой, а не фактом появления кода.
    for (const page of PAGE_CATALOG.filter((p) => p.group === 'admin')) {
      for (const role of MANAGED_ROLES) {
        expect(canView(defaultPermissions(role), page.id), `${role}: ${page.id}`).toBe(false);
      }
      expect(canView(defaultPermissions('admin'), page.id)).toBe(true);
    }
  });
});

describe('homePath', () => {
  it('ведёт на первый доступный раздел роли', () => {
    for (const role of ALL_ROLES) {
      // `?? null` — потому что у роли без единого раздела (observer до выдачи
      // галочек) эталон даёт undefined, а homePath по контракту возвращает
      // именно null: это значение читает редирект с корня.
      // «Пользователь» вне матрицы: его единственный раздел — «Мои материалы».
      const expected = role === 'member' ? MY_MATERIALS_PATH : (filterByRole(role)[0]?.path ?? null);
      expect(homePath(defaultPermissions(role), role), role).toBe(expected);
    }
  });

  it('без единого доступного раздела возвращает null, а не корень', () => {
    // Иначе редирект «на корень» замкнулся бы сам на себя: корень ведёт на
    // первый доступный раздел, а доступных нет.
    const perms = defaultPermissions('manager');
    for (const page of Object.keys(perms.pages) as (keyof typeof perms.pages)[]) {
      perms.pages[page] = { view: false, create: false, edit: false, delete: false, review: false, reparse: false };
    }
    expect(homePath(perms, 'manager')).toBeNull();
  });

  it('закрытие всех страниц не портит общий дефолт (набор — копия)', () => {
    // Мутация возвращённого набора не должна утекать в DEFAULT_MATRIX: иначе
    // одна страница испортила бы права всему приложению.
    const perms = defaultPermissions('manager');
    perms.pages['references.sites'] = { view: false, create: false, edit: false, delete: false, review: false, reparse: false };
    expect(defaultPermissions('manager').pages['references.sites'].view).toBe(true);
  });
});

describe('«Мои материалы» (склады)', () => {
  it('Пользователю — только свой раздел, даже если в правах что-то есть', () => {
    const items = menuItems(defaultPermissions('manager'), { role: 'member', responsiblePersonId: null });
    expect(items.map((i) => i.path)).toEqual([MY_MATERIALS_PATH]);
  });

  it('менеджеру с записью МОЛ — первым пунктом, без записи — нет', () => {
    const perms = defaultPermissions('manager');
    const bound = menuItems(perms, { role: 'manager', responsiblePersonId: '11111111-1111-1111-1111-111111111111' });
    expect(bound[0]?.path).toBe(MY_MATERIALS_PATH);
    expect(bound.slice(1).map((i) => i.path)).toEqual(filterByPermissions(perms, 'manager').map((i) => i.path));
    const plain = menuItems(perms, { role: 'manager', responsiblePersonId: null });
    expect(plain.map((i) => i.path)).not.toContain(MY_MATERIALS_PATH);
  });

  it('раздел есть у Пользователя и у учётки с записью МОЛ', () => {
    expect(hasMyMaterials({ role: 'member', responsiblePersonId: null })).toBe(true);
    expect(hasMyMaterials({ role: 'inspector_kpp', responsiblePersonId: null })).toBe(false);
    expect(hasMyMaterials(null)).toBe(false);
  });
});
