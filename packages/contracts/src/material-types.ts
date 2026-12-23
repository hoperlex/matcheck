import { z } from 'zod';

// ─── Тип материала ──────────────────────────────────────────────────────────
//
// Тип позиции — от строк действующей загрузки остатков из 1С (счёт 1С → тип считает
// сервер, сам счёт наружу не отдаётся). У приёмок и ручных загрузок типа нет: «—».
// Одна позиция может числиться на двух счетах — тогда типов два, количество общее.

export const MATERIAL_TYPES = [
  'construction_equipment',
  'office_equipment',
  'construction_materials',
  'office_materials',
  'low_value',
  'workwear',
] as const;
export const MaterialTypeSchema = z.enum(MATERIAL_TYPES);
export type MaterialType = z.infer<typeof MaterialTypeSchema>;

export const MATERIAL_TYPE_LABELS: Record<MaterialType, string> = {
  construction_equipment: 'Строительное оборудование',
  office_equipment: 'Офисное оборудование',
  construction_materials: 'Строительные материалы',
  office_materials: 'Офисные материалы',
  low_value: 'МБП',
  workwear: 'Спецодежда',
};

/**
 * Значения фильтра «Тип»: `asset` и `material` — по виду позиции (все ОС / все материалы,
 * в том числе без типа), коды типов — по типам позиции, `none` — тип неизвестен.
 */
export const WAREHOUSE_TYPE_FILTERS = ['asset', 'material', ...MATERIAL_TYPES, 'none'] as const;
export const WarehouseTypeFilterSchema = z.enum(WAREHOUSE_TYPE_FILTERS);
export type WarehouseTypeFilter = z.infer<typeof WarehouseTypeFilterSchema>;
