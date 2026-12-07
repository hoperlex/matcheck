/**
 * Варианты сортировки из справочника «Категории материалов» и версия справочника.
 *
 * Вариант — действующий лист (`activeSortLeaves`): подкатегория включённой
 * категории или категория без включённых подкатегорий. На 07.12.2026 их 91.
 * Отключённые подкатегории в выбор не входят.
 *
 * Текст варианта — для модели решений и для эмбеддингов шорт-листа:
 * «КАТЕГОРИЯ / ПОДКАТЕГОРИЯ» (у листа-категории — её название) и, если заполнено,
 * описание листа через точку. Описание — главный способ подсказать модели «что
 * входит», его владелец дописывает в редакторе без правки кода.
 *
 * Версия (`directoryVersion`) — sha256 от отсортированных по коду вариантов: код,
 * текст и код категории. Правка названия, описания, включение или перенос
 * меняют версию, и векторы справочника пересчитываются при следующем запросе.
 * Порядок записей и `sortOrder` версию не меняют: от них векторы не зависят.
 */
import { createHash } from 'node:crypto';
import { buildSortingCategories, type SortLeafSource } from '@matcheck/contracts';
import type { ClassificationRef } from '@matcheck/contracts';

export interface SortOption {
  /** Код листа — ключ варианта в вопросе Decisions. */
  code: string;
  /** Текст варианта для модели и эмбеддингов. */
  text: string;
  /** Категория; у листа-категории — он сам. */
  group: ClassificationRef;
  /** Лист. */
  subgroup: ClassificationRef;
}

export interface SortDirectory {
  /** В порядке справочника (деревом), как `activeSortLeaves`. */
  options: SortOption[];
  byCode: ReadonlyMap<string, SortOption>;
  /** `sha256:<hex>`. */
  version: string;
}

export function optionText(args: {
  name: string;
  description: string | null;
  parentName: string | null;
}): string {
  const title = args.parentName ? `${args.parentName} / ${args.name}` : args.name;
  const description = args.description?.trim();
  return description ? `${title}. ${description}` : title;
}

export function directoryVersion(options: readonly SortOption[]): string {
  const canonical = [...options]
    .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))
    .map((o) => [o.code, o.text, o.group.code]);
  return `sha256:${createHash('sha256').update(JSON.stringify(canonical)).digest('hex')}`;
}

/** `catalogue` — весь справочник (как отдаёт `listSortCategories`). */
export function buildSortDirectory(catalogue: readonly SortLeafSource[]): SortDirectory {
  const options: SortOption[] = buildSortingCategories(catalogue).map((leaf) => {
    const subgroup = { code: leaf.code, name: leaf.name };
    return {
      code: leaf.code,
      text: optionText({
        name: leaf.name,
        description: leaf.description,
        parentName: leaf.parent?.name ?? null,
      }),
      group: leaf.parent ? { code: leaf.parent.code, name: leaf.parent.name } : subgroup,
      subgroup,
    };
  });
  const byCode = new Map(options.map((o) => [o.code, o]));
  if (byCode.size !== options.length) {
    // Код уникален в таблице (UNIQUE), сюда можно попасть только с битым входом.
    throw new Error('В справочнике повторяется код варианта');
  }
  return { options, byCode, version: directoryVersion(options) };
}
