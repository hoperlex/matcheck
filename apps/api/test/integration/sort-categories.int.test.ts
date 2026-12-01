/**
 * Справочник категорий сортировки на настоящем PostgreSQL (`app.inject`).
 *
 * Правила: два уровня (родитель — только категория верхнего уровня, категорию с
 * подкатегориями подкатегорией не сделать, сам себе родитель нельзя), код
 * неизменный и уникальный, отключение категории гасит подкатегории
 * (`effectiveActive`), manager — 403.
 *
 * Гонки: пара «перенос категории A под B ∥ добавить подкатегорию под A» и
 * встречные переносы. Обе транзакции без замка успевают пройти проверки до
 * чьей-либо записи, поэтому окно записи растягивает тестовый триггер (`pg_sleep`
 * в BEFORE INSERT/UPDATE строк с именем `race-…`): без advisory-замка
 * справочника оба проходят и в итоге остаётся узел с дедом — тест падает.
 */
import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as schema from '../../src/db/schema.js';
import type { Db } from '../../src/db/client.js';
import { sortCategoryRoutes } from '../../src/routes/admin/sort-categories.js';
import type { AuthUser } from '../../src/plugins/auth.js';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

const RUN = randomUUID().slice(0, 8);
/** Код теста: `t<run>_<имя>` — укладывается в 32 символа и в формат кода. */
const CODE = (s: string) => `t${RUN}_${s}`;
const URL_BASE = '/api/v1/admin/sort-categories';

/** Окно записи для гонок, мс: заведомо дольше, чем обе транзакции проходят проверки. */
const RACE_WINDOW_MS = 700;
/** Тесту гонки нужно ~2–4 с (окно записи у каждой из двух операций + ожидание замка): умолчания 5 с мало. */
const RACE_TEST_TIMEOUT_MS = 15_000;
const TRIGGER_FN = 'test_sort_categories_race_sleep';
const TRIGGER = 'test_sort_categories_race_sleep_trg';

type Cat = {
  id: string;
  parentId: string | null;
  code: string;
  name: string;
  description: string | null;
  sortOrder: number;
  isActive: boolean;
  effectiveActive: boolean;
  createdAt: string;
  updatedAt: string;
  updatedBy: string | null;
};

suite('Справочник категорий сортировки (реальный PostgreSQL)', () => {
  let sql: ReturnType<typeof postgres>;
  let app: FastifyInstance;
  let currentUser: AuthUser;
  const adminId = randomUUID();
  const managerId = randomUUID();

  const as = (id: string, role: AuthUser['role']): AuthUser =>
    ({ id, role, siteId: null, contractorCustomerId: null, sessionId: 'sess' }) as AuthUser;

  async function dropRaceTrigger() {
    await sql.unsafe(`DROP TRIGGER IF EXISTS ${TRIGGER} ON sort_categories`);
    // Параллельный прогон этого же файла мог успеть создать триггер заново — тогда функция
    // ему ещё нужна, и её снимет он сам.
    await sql.unsafe(`DROP FUNCTION IF EXISTS ${TRIGGER_FN}()`).catch(() => {});
  }

  beforeAll(async () => {
    sql = postgres(TEST_DATABASE_URL!, { max: 8, onnotice: () => {} });
    const db = drizzle(sql, { schema, casing: 'snake_case' }) as unknown as Db;
    app = Fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.decorate('db', db as never);
    app.decorate('authenticate', async (req: { user?: AuthUser }) => {
      req.user = currentUser;
    });
    app.decorate(
      'authorize',
      (...roles: AuthUser['role'][]) =>
        async (
          req: { user?: AuthUser },
          reply: { code: (c: number) => { send: (b: unknown) => void } },
        ) => {
          if (!req.user || !roles.includes(req.user.role))
            reply.code(403).send({ error: 'forbidden' });
        },
    );
    await app.register(sortCategoryRoutes);
    await app.ready();
    await sql`INSERT INTO users (id, email, password_hash, role, full_name) VALUES
      (${adminId}, ${`sca-${RUN}@t.local`}, 'x', 'admin', 'Админ Категорий'),
      (${managerId}, ${`scm-${RUN}@t.local`}, 'x', 'manager', 'Менеджер Категорий')`;
    // Окно записи для гонок: только строки `race-…`, остальные тесты триггер не видят.
    // OR REPLACE: остаток убитого прогона и параллельный прогон файла не дают 42723/42710.
    await sql.unsafe(`DROP TRIGGER IF EXISTS ${TRIGGER} ON sort_categories`);
    await sql.unsafe(`
      CREATE OR REPLACE FUNCTION ${TRIGGER_FN}() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN
        PERFORM pg_sleep(${RACE_WINDOW_MS / 1000});
        RETURN NEW;
      END
      $f$`);
    await sql.unsafe(`
      CREATE OR REPLACE TRIGGER ${TRIGGER} BEFORE INSERT OR UPDATE ON sort_categories
      FOR EACH ROW WHEN (NEW.name LIKE 'race-%') EXECUTE FUNCTION ${TRIGGER_FN}()`);
  });

  async function clean() {
    // Сначала записи с родителем, потом остальные. Без UPDATE: триггер окна гонок
    // спит на каждой обновлённой строке `race-…` (BEFORE INSERT OR UPDATE), а DELETE его не будит.
    // Все записи с родителем уходят одним оператором — цикл после упавшей гонки тоже.
    await sql`DELETE FROM sort_categories WHERE parent_id IS NOT NULL AND code LIKE ${`t${RUN}\\_%`}`;
    await sql`DELETE FROM sort_categories WHERE code LIKE ${`t${RUN}\\_%`}`;
  }

  beforeEach(async () => {
    currentUser = as(adminId, 'admin');
    await clean();
  });

  afterAll(async () => {
    await app?.close();
    if (!sql) return;
    await dropRaceTrigger();
    await clean();
    await sql`DELETE FROM users WHERE id IN (${adminId}, ${managerId})`;
    await sql.end({ timeout: 5 });
  });

  // ─── HTTP ───
  const post = (body: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: URL_BASE, payload: body });
  const patch = (id: string, body: Record<string, unknown>) =>
    app.inject({ method: 'PATCH', url: `${URL_BASE}/${id}`, payload: body });
  async function list(): Promise<Cat[]> {
    const res = await app.inject({ method: 'GET', url: URL_BASE });
    expect(res.statusCode).toBe(200);
    return (res.json() as { items: Cat[] }).items.filter((c) => c.code.startsWith(`t${RUN}_`));
  }
  async function make(code: string, extra: Record<string, unknown> = {}): Promise<Cat> {
    const res = await post({ code: CODE(code), name: `Имя ${code}`, ...extra });
    expect(res.statusCode, res.body).toBe(201);
    return res.json() as Cat;
  }
  const errorOf = (res: { json: () => unknown }) => (res.json() as { error: string }).error;

  /** Узлы с дедом: у кого родитель сам имеет родителя (третий уровень или цикл). */
  async function nodesWithGrandparent(): Promise<string[]> {
    const rows = await sql<{ code: string }[]>`
      SELECT c.code FROM sort_categories c
      JOIN sort_categories p ON p.id = c.parent_id
      WHERE p.parent_id IS NOT NULL AND c.code LIKE ${`t${RUN}\\_%`}`;
    return rows.map((r) => r.code);
  }

  // ─── Создание, перенос, подъём ───
  describe('создание и перенос', () => {
    it('категория и подкатегория; updated_by — текущий пользователь', async () => {
      const cat = await make('steel', { description: 'Металл', sortOrder: 5 });
      expect(cat).toMatchObject({
        parentId: null,
        code: CODE('steel'),
        description: 'Металл',
        sortOrder: 5,
        isActive: true,
        effectiveActive: true,
        updatedBy: adminId,
      });
      const sub = await make('rebar', { parentId: cat.id });
      expect(sub).toMatchObject({ parentId: cat.id, isActive: true, effectiveActive: true });
      const all = await list();
      expect(all.map((c) => c.code)).toEqual(
        expect.arrayContaining([CODE('steel'), CODE('rebar')]),
      );
    });

    it('пустое описание хранится как null', async () => {
      const cat = await make('empty_descr', { description: '' });
      expect(cat.description).toBeNull();
      const res = await patch(cat.id, { description: 'Есть' });
      expect((res.json() as Cat).description).toBe('Есть');
      const res2 = await patch(cat.id, { description: '' });
      expect((res2.json() as Cat).description).toBeNull();
    });

    it('перенос подкатегории в другую категорию и подъём в категории', async () => {
      const a = await make('a');
      const b = await make('b');
      const sub = await make('sub', { parentId: a.id });

      const moved = await patch(sub.id, { parentId: b.id });
      expect(moved.statusCode, moved.body).toBe(200);
      expect((moved.json() as Cat).parentId).toBe(b.id);

      const lifted = await patch(sub.id, { parentId: null });
      expect(lifted.statusCode, lifted.body).toBe(200);
      expect((lifted.json() as Cat).parentId).toBeNull();

      // Поднятая стала категорией: под неё можно добавлять подкатегории.
      const under = await post({
        code: CODE('under_lifted'),
        name: 'Под поднятой',
        parentId: sub.id,
      });
      expect(under.statusCode, under.body).toBe(201);
    });

    it('правка имени, порядка, активности; updated_at растёт, updated_by — правивший', async () => {
      const cat = await make('edit_me');
      const res = await patch(cat.id, { name: 'Новое имя', sortOrder: -3, isActive: false });
      expect(res.statusCode, res.body).toBe(200);
      const upd = res.json() as Cat;
      expect(upd).toMatchObject({
        name: 'Новое имя',
        sortOrder: -3,
        isActive: false,
        updatedBy: adminId,
      });
      expect(new Date(upd.updatedAt).getTime()).toBeGreaterThanOrEqual(
        new Date(cat.updatedAt).getTime(),
      );
    });

    it('пустая правка ничего не меняет', async () => {
      const cat = await make('noop');
      const res = await patch(cat.id, {});
      expect(res.statusCode).toBe(200);
      expect((res.json() as Cat).updatedAt).toBe(cat.updatedAt);
    });

    it('порядок списка: sort_order, затем name', async () => {
      await make('o_b', { sortOrder: 2, name: 'Яблоко' });
      await make('o_c', { sortOrder: 1, name: 'Ящик' });
      await make('o_a', { sortOrder: 1, name: 'Арматура' });
      const mine = (await list()).filter((c) => c.code.includes('_o_'));
      expect(mine.map((c) => c.code)).toEqual([CODE('o_a'), CODE('o_c'), CODE('o_b')]);
    });
  });

  // ─── Отключение ───
  describe('отключение', () => {
    it('категория выключена — у подкатегорий effectiveActive: false, их is_active не тронут', async () => {
      const cat = await make('off_cat');
      const sub = await make('off_sub', { parentId: cat.id });
      const other = await make('on_cat');
      const otherSub = await make('on_sub', { parentId: other.id });

      const res = await patch(cat.id, { isActive: false });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ isActive: false, effectiveActive: false });

      const all = await list();
      const byId = new Map(all.map((c) => [c.id, c]));
      expect(byId.get(sub.id)).toMatchObject({ isActive: true, effectiveActive: false });
      expect(byId.get(otherSub.id)).toMatchObject({ isActive: true, effectiveActive: true });

      // PATCH подкатегории тоже считает effectiveActive по категории.
      const patched = await patch(sub.id, { name: 'Переименована' });
      expect(patched.json()).toMatchObject({ isActive: true, effectiveActive: false });

      // Включили обратно — подкатегории снова действуют.
      await patch(cat.id, { isActive: true });
      const again = await list();
      expect(again.find((c) => c.id === sub.id)?.effectiveActive).toBe(true);
    });

    it('подкатегория, выключенная сама, — effectiveActive: false при включённой категории', async () => {
      const cat = await make('self_off_cat');
      const sub = await make('self_off_sub', { parentId: cat.id, isActive: false });
      expect(sub).toMatchObject({ isActive: false, effectiveActive: false });
    });
  });

  // ─── Отказы ───
  describe('отказы', () => {
    it('сам себе родитель — 422 self_parent', async () => {
      const cat = await make('selfie');
      const res = await patch(cat.id, { parentId: cat.id });
      expect(res.statusCode).toBe(422);
      expect(errorOf(res)).toBe('self_parent');
    });

    it('третий уровень: подкатегория под подкатегорией — 422 parent_not_top_level', async () => {
      const a = await make('l_a');
      const sub = await make('l_sub', { parentId: a.id });
      const create = await post({ code: CODE('l_deep'), name: 'Глубже', parentId: sub.id });
      expect(create.statusCode).toBe(422);
      expect(errorOf(create)).toBe('parent_not_top_level');

      const other = await make('l_other');
      const move = await patch(other.id, { parentId: sub.id });
      expect(move.statusCode).toBe(422);
      expect(errorOf(move)).toBe('parent_not_top_level');
    });

    it('категорию с подкатегориями нельзя сделать подкатегорией — 422 has_children', async () => {
      const a = await make('h_a');
      await make('h_child', { parentId: a.id });
      const b = await make('h_b');
      const res = await patch(a.id, { parentId: b.id });
      expect(res.statusCode).toBe(422);
      expect(errorOf(res)).toBe('has_children');
      expect((await list()).find((c) => c.id === a.id)?.parentId).toBeNull();
    });

    it('родителя нет — 422 parent_not_found (и при создании, и при правке)', async () => {
      const ghost = randomUUID();
      const create = await post({
        code: CODE('ghost_child'),
        name: 'Без родителя',
        parentId: ghost,
      });
      expect(create.statusCode).toBe(422);
      expect(errorOf(create)).toBe('parent_not_found');
      const cat = await make('ghost_cat');
      const move = await patch(cat.id, { parentId: ghost });
      expect(move.statusCode).toBe(422);
      expect(errorOf(move)).toBe('parent_not_found');
    });

    it('занятый код — 409 sort_category_code_taken; в БД одна запись', async () => {
      await make('dup');
      const res = await post({ code: CODE('dup'), name: 'Дубль' });
      expect(res.statusCode).toBe(409);
      expect(errorOf(res)).toBe('sort_category_code_taken');
      expect((await list()).filter((c) => c.code === CODE('dup'))).toHaveLength(1);
    });

    it('code в PATCH — 422 code_immutable (даже тот же самый)', async () => {
      const cat = await make('fixed');
      for (const code of ['other_code', CODE('fixed'), 7]) {
        const res = await patch(cat.id, { code });
        expect(res.statusCode).toBe(422);
        expect(errorOf(res)).toBe('code_immutable');
      }
      expect((await list()).find((c) => c.id === cat.id)?.code).toBe(CODE('fixed'));
    });

    it('неверный формат кода — 422 invalid_code', async () => {
      for (const code of ['', 'Upper', 'with-dash', 'пробел', 'a b', 'x'.repeat(33)]) {
        const res = await post({ code, name: 'Плохой код' });
        expect(res.statusCode, code).toBe(422);
        expect(errorOf(res)).toBe('invalid_code');
      }
      // Граница: ровно 32 допустимых символа.
      const ok = await post({ code: `t${RUN}_`.padEnd(32, 'x'), name: 'Максимум' });
      expect(ok.statusCode, ok.body).toBe(201);
    });

    it('нет записи — 404', async () => {
      const res = await patch(randomUUID(), { name: 'Нет такой' });
      expect(res.statusCode).toBe(404);
      expect(errorOf(res)).toBe('sort_category_not_found');
    });

    it('лишнее поле в PATCH и пустое имя — 400 (валидация тела)', async () => {
      const cat = await make('bad_body');
      expect((await patch(cat.id, { extra: 1 })).statusCode).toBe(400);
      expect((await patch(cat.id, { name: '' })).statusCode).toBe(400);
      expect((await post({ code: CODE('bad_name'), name: '' })).statusCode).toBe(400);
    });
  });

  // ─── Права ───
  describe('права', () => {
    it('manager — 403 на все три маршрута; данных не видит и не меняет', async () => {
      const cat = await make('guarded');
      currentUser = as(managerId, 'manager');
      expect((await app.inject({ method: 'GET', url: URL_BASE })).statusCode).toBe(403);
      expect((await post({ code: CODE('mgr'), name: 'Менеджер' })).statusCode).toBe(403);
      expect((await patch(cat.id, { name: 'Взлом' })).statusCode).toBe(403);
      currentUser = as(adminId, 'admin');
      expect((await list()).find((c) => c.id === cat.id)?.name).toBe('Имя guarded');
      expect((await list()).some((c) => c.code === CODE('mgr'))).toBe(false);
    });
  });

  // ─── Гонки ───
  describe('гонки под advisory-замком справочника', () => {
    it(
      'перенос категории A под B ∥ добавить подкатегорию под A: узла с дедом нет',
      async () => {
        const a = await make('r1_a', { name: 'race-a' });
        const b = await make('r1_b', { name: 'race-b' });

        const [move, add] = await Promise.all([
          patch(a.id, { parentId: b.id }),
          post({ code: CODE('r1_child'), name: 'race-child', parentId: a.id }),
        ]);

        // Ровно одна из операций прошла, вторая получила 422 по правилу уровней.
        const note = `${move.body} | ${add.body}`;
        const statuses = [move.statusCode, add.statusCode];
        expect(
          statuses.filter((s) => s === 422),
          note,
        ).toHaveLength(1);
        expect(
          statuses.filter((s) => s === 200 || s === 201),
          note,
        ).toHaveLength(1);
        const lost = move.statusCode === 422 ? move : add;
        expect(['has_children', 'parent_not_top_level']).toContain(errorOf(lost));

        expect(await nodesWithGrandparent()).toEqual([]);
      },
      RACE_TEST_TIMEOUT_MS,
    );

    it(
      'встречные переносы A под B ∥ B под A: цикла и деда нет',
      async () => {
        const a = await make('r2_a', { name: 'race-a2' });
        const b = await make('r2_b', { name: 'race-b2' });

        const [x, y] = await Promise.all([
          patch(a.id, { parentId: b.id }),
          patch(b.id, { parentId: a.id }),
        ]);

        const codes = [x.statusCode, y.statusCode].sort();
        expect(codes, `${x.body} | ${y.body}`).toEqual([200, 422]);
        expect(await nodesWithGrandparent()).toEqual([]);
      },
      RACE_TEST_TIMEOUT_MS,
    );
  });
});
