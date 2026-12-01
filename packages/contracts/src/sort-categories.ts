/**
 * Справочник категорий сортировки (Администрирование → Категории сортировки).
 * Два уровня: категория (`parentId: null`) → подкатегория.
 *
 * Формат `code` и правила уровней (родитель — только категория верхнего уровня,
 * сам себе родитель нельзя, `code` не меняется) схема НЕ проверяет: их проверяет
 * обработчик под advisory-замком справочника и отвечает 422 явным кодом.
 */
import { z } from 'zod';

/** Формат кода категории; проверяет обработчик (422), а форма может использовать для подсказки. */
export const SORT_CATEGORY_CODE_PATTERN = /^[a-z0-9_]{1,32}$/;

export const SortCategorySchema = z.object({
  id: z.string().uuid(),
  parentId: z.string().uuid().nullable(),
  code: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  sortOrder: z.number().int(),
  isActive: z.boolean(),
  /** Выключена сама или её категория — для сортировки не действует. */
  effectiveActive: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** Кто правил последним (id пользователя); у записи, созданной скриптом, или после удаления пользователя — null. */
  updatedBy: z.string().nullable(),
});
export type SortCategory = z.infer<typeof SortCategorySchema>;

export const SortCategoriesResponseSchema = z.object({
  items: z.array(SortCategorySchema),
});
export type SortCategoriesResponse = z.infer<typeof SortCategoriesResponseSchema>;

const NameSchema = z.string().trim().min(1, 'Укажите название').max(200);
const DescriptionSchema = z.string().trim().max(2000);
/** Колонка `integer` в PG — диапазон int32; шире дал бы 500 вместо 400. */
const SortOrderSchema = z.number().int().min(-2147483648).max(2147483647);

export const SortCategoryCreateSchema = z.object({
  /** null или не задан — категория верхнего уровня. */
  parentId: z.string().uuid().nullable().optional(),
  code: z.string(),
  name: NameSchema,
  description: DescriptionSchema.nullable().optional(),
  sortOrder: SortOrderSchema.optional(),
  isActive: z.boolean().optional(),
});
export type SortCategoryCreate = z.infer<typeof SortCategoryCreateSchema>;

/**
 * Правка: не заданное поле не меняется. `parentId: null` — поднять подкатегорию
 * в категории. `code` в схеме есть только затем, чтобы обработчик ответил 422
 * «код не меняется», а не безликим 400 от `.strict()`.
 */
export const SortCategoryPatchSchema = z
  .object({
    parentId: z.string().uuid().nullable().optional(),
    code: z.unknown().optional(),
    name: NameSchema.optional(),
    description: DescriptionSchema.nullable().optional(),
    sortOrder: SortOrderSchema.optional(),
    isActive: z.boolean().optional(),
  })
  .strict();
export type SortCategoryPatch = z.infer<typeof SortCategoryPatchSchema>;
