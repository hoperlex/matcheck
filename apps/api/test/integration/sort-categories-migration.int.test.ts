/**
 * Миграция 0167 (категории материалов из файла заказчика) на настоящем PostgreSQL.
 *
 * Работает в собственной схеме: `sort_categories` в ней — копия таблицы из
 * `public` без колонки `external_uid` (состояние до 0167). Так набор не трогает
 * общие таблицы и не зависит от их содержимого.
 *
 * Проверяет:
 *  - на пустой таблице: 31 категория, 243 подкатегории, действующих вариантов 91,
 *    третьего уровня нет, `external_uid` заполнен у всех 274 записей;
 *  - непустая таблица → понятная ошибка, в таблице ничего не добавлено, колонка не появилась;
 *  - `_down` откатывает начисто (записи и колонка).
 *
 * Запуск: TEST_DATABASE_URL=postgres://…/matcheck_sort_test pnpm --filter @matcheck/api test
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

const MIGRATIONS = fileURLToPath(new URL('../../src/db/migrations/', import.meta.url));
const UP_SQL = readFileSync(`${MIGRATIONS}0167_sort_categories_materials.sql`, 'utf8');
const DOWN_SQL = readFileSync(`${MIGRATIONS}0167_down.sql`, 'utf8');
const BREAKPOINT = '--> statement-breakpoint';

/** Числа из файла заказчика от 03.12.2026 (см. docs/MATERIAL_CATEGORIES.md). */
const EXPECTED = { top: 31, subs: 243, activeLeaves: 91, records: 274 };

suite('миграция 0167: категории материалов (реальный PostgreSQL)', () => {
  let admin: ReturnType<typeof postgres>;
  let schema: string;
  let scoped: ReturnType<typeof postgres>;

  const statements = (script: string) =>
    script
      .split(BREAKPOINT)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

  /** Выполняет скрипт по одному оператору в одной транзакции — как migrate.ts. */
  async function runScript(script: string) {
    await scoped.begin(async (tx) => {
      for (const stmt of statements(script)) {
        await tx.unsafe(stmt);
      }
    });
  }

  async function freshTable(withRows: boolean) {
    await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.unsafe(`CREATE SCHEMA ${schema}`);
    await admin.unsafe(
      `CREATE TABLE ${schema}.sort_categories (LIKE public.sort_categories INCLUDING DEFAULTS)`,
    );
    // Состояние до 0167: колонки external_uid ещё нет.
    await admin.unsafe(`ALTER TABLE ${schema}.sort_categories DROP COLUMN IF EXISTS external_uid`);
    await admin.unsafe(
      `ALTER TABLE ${schema}.sort_categories ADD CONSTRAINT sort_categories_code_uq UNIQUE (code)`,
    );
    if (withRows) {
      await admin.unsafe(
        `INSERT INTO ${schema}.sort_categories (code, name) VALUES ('chuzhaya', 'Чужая запись')`,
      );
    }
  }

  async function counts() {
    const [row] = await scoped<
      { top: number; subs: number; leaves: number; uids: number; deep: number }[]
    >`
      SELECT
        count(*) FILTER (WHERE parent_id IS NULL)::int AS top,
        count(*) FILTER (WHERE parent_id IS NOT NULL)::int AS subs,
        (SELECT count(*)::int FROM sort_categories c
          WHERE c.is_active AND (c.parent_id IS NOT NULL
            OR NOT EXISTS (SELECT 1 FROM sort_categories s WHERE s.parent_id = c.id))) AS leaves,
        count(external_uid)::int AS uids,
        (SELECT count(*)::int FROM sort_categories c
          JOIN sort_categories p ON p.id = c.parent_id WHERE p.parent_id IS NOT NULL) AS deep
      FROM sort_categories
    `;
    if (!row) throw new Error('нет строки счётчиков');
    return {
      top: row.top,
      subs: row.subs,
      activeLeaves: row.leaves,
      records: row.uids,
      deep: row.deep,
    };
  }

  async function hasUidColumn() {
    const rows = await admin`
      SELECT 1 FROM information_schema.columns
       WHERE table_schema = ${schema} AND table_name = 'sort_categories' AND column_name = 'external_uid'`;
    return rows.length === 1;
  }

  beforeAll(async () => {
    admin = postgres(TEST_DATABASE_URL!, { max: 2, onnotice: () => {} });
    schema = `mig0167_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    scoped = postgres(TEST_DATABASE_URL!, {
      max: 1,
      onnotice: () => {},
      connection: { search_path: schema },
    });
  });

  afterAll(async () => {
    await scoped?.end({ timeout: 5 });
    await admin?.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await admin?.end({ timeout: 5 });
  });

  it('на пустой таблице: 31 категория, 243 подкатегории, 91 действующий вариант, UID у всех 274', async () => {
    await freshTable(false);
    await runScript(UP_SQL);

    expect(await counts()).toEqual({
      top: EXPECTED.top,
      subs: EXPECTED.subs,
      activeLeaves: EXPECTED.activeLeaves,
      records: EXPECTED.records,
      deep: 0,
    });
    const n = (
      await scoped<{ n: number }[]>`
      SELECT count(*)::int AS n FROM sort_categories WHERE is_active = false`
    )[0]!.n;
    expect(n).toBe(EXPECTED.subs - 80);
  });

  it('колонка external_uid задокументирована в самой базе', async () => {
    const [row] = await admin<{ comment: string | null }[]>`
      SELECT col_description(c.oid, a.attnum) AS comment
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'external_uid'
       WHERE n.nspname = ${schema} AND c.relname = 'sort_categories'`;
    expect(row?.comment).toContain('заполнен миграцией 0167');
    expect(row?.comment).toContain('приложением не используется');
  });

  it('непустая таблица: понятная ошибка, ничего не вставлено, колонка не появилась', async () => {
    await freshTable(true);
    await expect(runScript(UP_SQL)).rejects.toThrow(/sort_categories не пуста \(записей: 1\)/);

    const n = (await scoped<{ n: number }[]>`SELECT count(*)::int AS n FROM sort_categories`)[0]!.n;
    expect(n).toBe(1);
    expect(await hasUidColumn()).toBe(false);
  });

  it('_down откатывает начисто: записи и колонка external_uid', async () => {
    await freshTable(false);
    await runScript(UP_SQL);
    await runScript(DOWN_SQL);

    const n = (await scoped<{ n: number }[]>`SELECT count(*)::int AS n FROM sort_categories`)[0]!.n;
    expect(n).toBe(0);
    expect(await hasUidColumn()).toBe(false);
  });
});
