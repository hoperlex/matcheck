/**
 * Справочник категорий сортировки: чтение и правка (два уровня — категория →
 * подкатегория). Удаления нет.
 *
 * Гонки. Каждая ПИШУЩАЯ транзакция первой командой берёт общий
 * `pg_advisory_xact_lock` справочника, все проверки — после него (`inLockedTx`
 * не даёт сделать иначе). Без замка «перенос категории A под B» и «добавить
 * подкатегорию под A» оба проходят проверки на своих снимках: вставка видит A
 * верхним уровнем, перенос не видит у A детей, а FK-проверка вставки берёт у A
 * лишь `KEY SHARE`, с переносом (UPDATE без смены ключа) он не конфликтует —
 * итог: узел с дедом. Встречные переносы (A под B ∥ B под A) дали бы цикл или
 * взаимоблокировку на строках. Правки редкие, только admin — один замок на весь
 * справочник дешевле любой тонкой схемы.
 *
 * Чтение (`listSortCategories`) замка не берёт: оно ничего не решает.
 */
import { asc, eq, sql } from 'drizzle-orm';
import { SORT_CATEGORY_CODE_PATTERN } from '@matcheck/contracts';
import type { SortCategory, SortCategoryCreate, SortCategoryPatch } from '@matcheck/contracts';
import type { Db } from '../../db/client.js';
import { sortCategories } from '../../db/schema.js';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type Row = typeof sortCategories.$inferSelect;

export type SortCategoryErrorCode =
  | 'invalid_code'
  | 'code_immutable'
  | 'parent_not_found'
  | 'parent_not_top_level'
  | 'has_children'
  | 'self_parent'
  | 'sort_category_code_taken'
  | 'sort_category_not_found';

/** HTTP-статус каждого кода. 404 — адресуемой записи нет; всё, что не так в теле, — 422. */
export const SORT_CATEGORY_ERROR_STATUS: Record<SortCategoryErrorCode, 404 | 409 | 422> = {
  invalid_code: 422,
  code_immutable: 422,
  parent_not_found: 422,
  parent_not_top_level: 422,
  has_children: 422,
  self_parent: 422,
  sort_category_code_taken: 409,
  sort_category_not_found: 404,
};

export class SortCategoryError extends Error {
  constructor(
    readonly code: SortCategoryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SortCategoryError';
  }
}

/**
 * Ключ замка справочника. Строка, а не число: ключи других замков проекта —
 * `hashtext(...)`/`hashtextextended(...)` от своих строк, и читаемое имя
 * исключает случайное совпадение «по магическому числу».
 */
export const SORT_CATEGORIES_LOCK_NAME = 'sort_categories';

/** Транзакция справочника: замок — ПЕРВАЯ команда, всё остальное — после него. */
async function inLockedTx<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${SORT_CATEGORIES_LOCK_NAME}, 0))`,
    );
    return fn(tx);
  });
}

function toDto(row: Row, parentActive: boolean | null): SortCategory {
  return {
    id: row.id,
    parentId: row.parentId,
    code: row.code,
    name: row.name,
    description: row.description,
    sortOrder: row.sortOrder,
    isActive: row.isActive,
    // У подкатегории «действует» только вместе с включённой категорией.
    effectiveActive: row.isActive && (row.parentId === null || parentActive === true),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    updatedBy: row.updatedBy,
  };
}

/** Все записи: порядок — `sort_order`, затем `name` (id — чтобы порядок был однозначным). */
export async function listSortCategories(db: Db): Promise<SortCategory[]> {
  const rows = await db
    .select()
    .from(sortCategories)
    .orderBy(asc(sortCategories.sortOrder), asc(sortCategories.name), asc(sortCategories.id));
  const active = new Map(rows.map((r) => [r.id, r.isActive]));
  return rows.map((r) => toDto(r, r.parentId ? (active.get(r.parentId) ?? null) : null));
}

async function loadById(tx: Tx, id: string): Promise<Row | undefined> {
  const [row] = await tx.select().from(sortCategories).where(eq(sortCategories.id, id)).limit(1);
  return row;
}

async function dtoOf(tx: Tx, row: Row): Promise<SortCategory> {
  const parent = row.parentId ? await loadById(tx, row.parentId) : undefined;
  return toDto(row, parent?.isActive ?? null);
}

/**
 * Родитель из тела: должен существовать и быть категорией верхнего уровня.
 * Вызывается под замком — между проверкой и записью родитель не изменится.
 */
async function requireTopLevelParent(tx: Tx, parentId: string): Promise<Row> {
  const parent = await loadById(tx, parentId);
  if (!parent) {
    throw new SortCategoryError('parent_not_found', 'Категория-родитель не найдена');
  }
  if (parent.parentId !== null) {
    throw new SortCategoryError(
      'parent_not_top_level',
      'Родителем может быть только категория верхнего уровня: третьего уровня нет',
    );
  }
  return parent;
}

async function hasChildren(tx: Tx, id: string): Promise<boolean> {
  const [child] = await tx
    .select({ id: sortCategories.id })
    .from(sortCategories)
    .where(eq(sortCategories.parentId, id))
    .limit(1);
  return child !== undefined;
}

function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string } } | null;
  return e?.code === '23505' || e?.cause?.code === '23505';
}

const CODE_TAKEN = () =>
  new SortCategoryError('sort_category_code_taken', 'Такой код уже занят — выберите другой');

/** Пустое описание хранится как NULL: «не задано» и «пустая строка» — одно и то же. */
const normDescription = (v: string | null | undefined): string | null | undefined =>
  v === undefined ? undefined : v === null || v === '' ? null : v;

export async function createSortCategory(
  db: Db,
  userId: string,
  input: SortCategoryCreate,
): Promise<SortCategory> {
  return inLockedTx(db, async (tx) => {
    if (!SORT_CATEGORY_CODE_PATTERN.test(input.code)) {
      throw new SortCategoryError(
        'invalid_code',
        'Код — от 1 до 32 символов: строчные латинские буквы, цифры и «_»',
      );
    }
    const parentId = input.parentId ?? null;
    if (parentId !== null) await requireTopLevelParent(tx, parentId);
    try {
      const [row] = await tx
        .insert(sortCategories)
        .values({
          parentId,
          code: input.code,
          name: input.name,
          description: normDescription(input.description) ?? null,
          sortOrder: input.sortOrder ?? 0,
          isActive: input.isActive ?? true,
          updatedBy: userId,
        })
        .returning();
      return await dtoOf(tx, row!);
    } catch (err) {
      if (isUniqueViolation(err)) throw CODE_TAKEN();
      throw err;
    }
  });
}

export async function patchSortCategory(
  db: Db,
  userId: string,
  id: string,
  patch: SortCategoryPatch,
): Promise<SortCategory> {
  return inLockedTx(db, async (tx) => {
    const row = await loadById(tx, id);
    if (!row) throw new SortCategoryError('sort_category_not_found', 'Категория не найдена');

    if (patch.code !== undefined) {
      throw new SortCategoryError('code_immutable', 'Код после создания не меняется');
    }

    if (patch.parentId !== undefined && patch.parentId !== null) {
      if (patch.parentId === id) {
        throw new SortCategoryError('self_parent', 'Категория не может быть родителем самой себе');
      }
      await requireTopLevelParent(tx, patch.parentId);
      // Сделать подкатегорией можно только запись без подкатегорий; а у той,
      // что уже подкатегория, детей быть не может.
      if (await hasChildren(tx, id)) {
        throw new SortCategoryError(
          'has_children',
          'У категории есть подкатегории: сначала перенесите их в другую категорию',
        );
      }
    }

    const set: Partial<typeof sortCategories.$inferInsert> = {};
    if (patch.parentId !== undefined) set.parentId = patch.parentId;
    if (patch.name !== undefined) set.name = patch.name;
    if (patch.description !== undefined) set.description = normDescription(patch.description);
    if (patch.sortOrder !== undefined) set.sortOrder = patch.sortOrder;
    if (patch.isActive !== undefined) set.isActive = patch.isActive;
    // Пустая правка ничего не меняет — и не приписывает «правку» пользователю.
    if (Object.keys(set).length === 0) return dtoOf(tx, row);

    const [updated] = await tx
      .update(sortCategories)
      // clock_timestamp(), не now(): now() — начало транзакции, т. е. момент до
      // ожидания замка, и «последняя правка» шла бы против порядка фиксации.
      .set({ ...set, updatedAt: sql`clock_timestamp()`, updatedBy: userId })
      .where(eq(sortCategories.id, id))
      .returning();
    return await dtoOf(tx, updated!);
  });
}
