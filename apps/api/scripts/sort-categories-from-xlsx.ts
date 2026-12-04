/**
 * Генератор миграции 0167: категории материалов из файла заказчика.
 *
 * Запуск (из корня репозитория):
 *   pnpm --filter @matcheck/api tsx scripts/sort-categories-from-xlsx.ts "<путь к .xlsx>"
 *
 * Читает лист «уменьшенный» (источник справочника) и лист «исходный» (UID
 * родительских категорий), проверяет правила и пишет SQL миграции. Повторный
 * запуск на том же файле даёт тот же SQL байт в байт: без времени, без случайных
 * UUID, порядок строк детерминирован.
 *
 * Правила заказчика (решения от 03.12.2026):
 *  - «Комментарий бух» = «В архив» → запись выключена; пусто → включена; иначе — ошибка;
 *  - строка с пустой подкатегорией — категория верхнего уровня без подкатегорий;
 *  - строка с подкатегорией — подкатегория своей категории;
 *  - родитель с подкатегориями создаётся без своей строки: его UID — с листа «исходный»
 *    (категория, пустая подкатегория, «Решение» = «Оставить — родитель»). Если таких
 *    строк несколько — выбор по UID из PARENT_UID_OVERRIDES; иначе — ошибка;
 *  - порядок: категории — по первому появлению на листе, шаг 10; подкатегории — по «№», шаг 10.
 *
 * Коды (`code`) строятся без UID: транслитерация, обрезка до 32 символов по границе `_`,
 * при совпадении — суффикс `_2`, `_3`… (первая запись в порядке файла остаётся как есть).
 *
 * Что генератор не делает: не пишет в базу, не читает `external_uid` в приложении.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as XLSX from 'xlsx';

export const MIGRATION_TAG = '0167_sort_categories_materials';
export const SHEET_MAIN = 'уменьшенный';
export const SHEET_SOURCE = 'исходный';
export const ARCHIVE_COMMENT = 'В архив';
export const PARENT_DECISION = 'Оставить — родитель';
/** Родительские строки с одинаковой категорией: какой UID брать (решение заказчика). */
export const PARENT_UID_OVERRIDES: Readonly<Record<string, string>> = {
  ПИЛОМАТЕРИАЛЫ: '8d01621b-fbb2-11df-ad1e-f07bcbad1eb9',
};
export const MAIN_HEADER = ['№', 'Категория', 'Подкатегория', 'UID', 'Комментарий бух'];
export const SOURCE_HEADER = ['№', 'Категория', 'Подкатегория', 'UID', 'Решение'];
export const CODE_MAX_LENGTH = 32;
export const EXTERNAL_UID_COMMENT =
  'UID из файла заказчика; заполнен миграцией 0167; приложением не используется';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const TRANSLIT: Readonly<Record<string, string>> = {
  а: 'a',
  б: 'b',
  в: 'v',
  г: 'g',
  д: 'd',
  е: 'e',
  ё: 'e',
  ж: 'zh',
  з: 'z',
  и: 'i',
  й: 'y',
  к: 'k',
  л: 'l',
  м: 'm',
  н: 'n',
  о: 'o',
  п: 'p',
  р: 'r',
  с: 's',
  т: 't',
  у: 'u',
  ф: 'f',
  х: 'kh',
  ц: 'ts',
  ч: 'ch',
  ш: 'sh',
  щ: 'shch',
  ъ: '',
  ы: 'y',
  ь: '',
  э: 'e',
  ю: 'yu',
  я: 'ya',
};

export class GeneratorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GeneratorError';
  }
}

/** Транслитерация без UID: нижний регистр, всё кроме [a-z0-9] → `_`, повторы схлопнуты. */
export function transliterate(name: string): string {
  let out = '';
  for (const ch of name.toLowerCase()) {
    out += TRANSLIT[ch] ?? ch;
  }
  return out.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

/** Обрезка до CODE_MAX_LENGTH по последней границе `_` (если граница внутри). */
export function truncateCode(base: string): string {
  if (base.length <= CODE_MAX_LENGTH) return base;
  let cut = base.slice(0, CODE_MAX_LENGTH);
  if (base[CODE_MAX_LENGTH] !== '_') {
    const at = cut.lastIndexOf('_');
    if (at > 0) cut = cut.slice(0, at);
  }
  return cut.replace(/_+$/, '');
}

interface CodeAllocator {
  allocate(name: string): { code: string; base: string; collided: boolean };
}

/** Коды в порядке вызовов: первая запись остаётся как есть, следующие — `_2`, `_3`… */
export function createCodeAllocator(): CodeAllocator {
  const used = new Set<string>();
  return {
    allocate(name) {
      const base = truncateCode(transliterate(name));
      if (!base) throw new GeneratorError(`Из названия «${name}» не получился код`);
      if (!used.has(base)) {
        used.add(base);
        return { code: base, base, collided: false };
      }
      for (let n = 2; ; n++) {
        const suffix = `_${n}`;
        const head = base.slice(0, CODE_MAX_LENGTH - suffix.length).replace(/_+$/, '');
        const code = `${head}${suffix}`;
        if (!used.has(code)) {
          used.add(code);
          return { code, base, collided: true };
        }
      }
    },
  };
}

type Cell = string | number | null | undefined;

interface MainRow {
  rowNo: number;
  no: number;
  category: string;
  sub: string | null;
  uid: string;
  isActive: boolean;
}

interface SourceRow {
  rowNo: number;
  category: string;
  sub: string | null;
  uid: string;
  decision: string;
}

function cellText(v: Cell): string {
  if (v === null || v === undefined) return '';
  return String(v).trim();
}

function readSheet(
  wb: XLSX.WorkBook,
  sheetName: string,
  header: readonly string[],
): Array<{ rowNo: number; cells: Cell[] }> {
  const sheet = wb.Sheets[sheetName];
  if (!sheet) throw new GeneratorError(`Нет листа «${sheetName}»`);
  const rows = XLSX.utils.sheet_to_json<Cell[]>(sheet, {
    header: 1,
    defval: null,
    blankrows: false,
  });
  const head = (rows[0] ?? []).map(cellText);
  if (head.length < header.length || header.some((h, i) => head[i] !== h)) {
    throw new GeneratorError(
      `Лист «${sheetName}»: заголовки должны быть «${header.join(' | ')}», получено «${head.join(' | ')}»`,
    );
  }
  return rows.slice(1).map((cells, i) => ({ rowNo: i + 2, cells }));
}

function parseMain(wb: XLSX.WorkBook): MainRow[] {
  const out: MainRow[] = [];
  const seenUid = new Map<string, number>();
  for (const { rowNo, cells } of readSheet(wb, SHEET_MAIN, MAIN_HEADER)) {
    const [noCell, catCell, subCell, uidCell, commentCell] = cells;
    const category = cellText(catCell);
    const sub = cellText(subCell) || null;
    const uid = cellText(uidCell).toLowerCase();
    const comment = cellText(commentCell);
    if (!category && !sub && !uid && !comment) continue;
    const where = `${SHEET_MAIN}, строка ${rowNo}`;
    if (!category) throw new GeneratorError(`${where}: пустая «Категория»`);
    if (!UUID_RE.test(uid)) throw new GeneratorError(`${where}: некорректный UID «${uid}»`);
    const no = typeof noCell === 'number' ? noCell : Number(cellText(noCell));
    if (!Number.isFinite(no)) throw new GeneratorError(`${where}: «№» не число`);
    let isActive: boolean;
    if (comment === '') isActive = true;
    else if (comment === ARCHIVE_COMMENT) isActive = false;
    else throw new GeneratorError(`${where}: неизвестный «Комментарий бух» «${comment}»`);
    const prev = seenUid.get(uid);
    if (prev !== undefined) {
      throw new GeneratorError(`${where}: UID ${uid} повторяет строку ${prev}`);
    }
    seenUid.set(uid, rowNo);
    out.push({ rowNo, no, category, sub, uid, isActive });
  }
  return out;
}

function parseSource(wb: XLSX.WorkBook): SourceRow[] {
  const out: SourceRow[] = [];
  for (const { rowNo, cells } of readSheet(wb, SHEET_SOURCE, SOURCE_HEADER)) {
    const [, catCell, subCell, uidCell, decisionCell] = cells;
    const category = cellText(catCell);
    if (!category) continue;
    out.push({
      rowNo,
      category,
      sub: cellText(subCell) || null,
      uid: cellText(uidCell).toLowerCase(),
      decision: cellText(decisionCell),
    });
  }
  return out;
}

interface Group {
  name: string;
  firstRowNo: number;
  standalone: MainRow | null;
  subs: MainRow[];
}

export interface SortCategoryRow {
  /** Код записи (уникален, по правилам генератора). */
  code: string;
  /** Код родителя; null — категория верхнего уровня. */
  parentCode: string | null;
  name: string;
  sortOrder: number;
  isActive: boolean;
  externalUid: string;
}

export interface GenerationStats {
  mainRows: number;
  topLevel: number;
  topWithoutSubs: number;
  topWithSubs: number;
  subs: number;
  subsActive: number;
  subsArchived: number;
  /** Действующие варианты для сортировки: категории без подкатегорий + включённые подкатегории. */
  activeSortLeaves: number;
  records: number;
  /** Базовые коды, которым пришлось дать суффикс `_N`: «базовый код → итоговый код». */
  collisions: Array<{ base: string; code: string }>;
}

export interface GenerationResult {
  rows: SortCategoryRow[];
  stats: GenerationStats;
  sql: string;
}

/** Разбор листов и правил; возвращает записи справочника в порядке вставки. */
export function buildSortCategoryRows(wb: XLSX.WorkBook): {
  rows: SortCategoryRow[];
  stats: GenerationStats;
} {
  const main = parseMain(wb);
  const source = parseSource(wb);
  if (main.length === 0) throw new GeneratorError(`Лист «${SHEET_MAIN}» пуст`);

  const groups = new Map<string, Group>();
  for (const row of main) {
    let g = groups.get(row.category);
    if (!g) {
      g = { name: row.category, firstRowNo: row.rowNo, standalone: null, subs: [] };
      groups.set(row.category, g);
    }
    if (row.sub === null) {
      if (g.standalone) {
        throw new GeneratorError(
          `${SHEET_MAIN}, строка ${row.rowNo}: вторая строка без подкатегории для «${row.category}»`,
        );
      }
      g.standalone = row;
    } else {
      g.subs.push(row);
    }
  }

  for (const g of groups.values()) {
    if (g.standalone && g.subs.length > 0) {
      throw new GeneratorError(
        `«${g.name}»: есть строка без подкатегории и строки с подкатегориями — так не бывает`,
      );
    }
    const names = new Set<string>();
    for (const s of g.subs) {
      if (names.has(s.sub as string)) {
        throw new GeneratorError(`«${g.name}»: повтор подкатегории «${s.sub}»`);
      }
      names.add(s.sub as string);
    }
  }

  // UID родителя — с листа «исходный». Выбор по PARENT_UID_OVERRIDES, если строк несколько.
  const parentUid = new Map<string, string>();
  for (const g of groups.values()) {
    if (g.subs.length === 0) continue;
    const candidates = source.filter(
      (r) => r.category === g.name && r.sub === null && r.decision === PARENT_DECISION,
    );
    const override = PARENT_UID_OVERRIDES[g.name];
    if (override !== undefined) {
      if (!candidates.some((c) => c.uid === override)) {
        throw new GeneratorError(
          `«${g.name}»: UID ${override} (решение заказчика) не найден среди строк «${PARENT_DECISION}»`,
        );
      }
      parentUid.set(g.name, override);
    } else if (candidates.length === 0) {
      throw new GeneratorError(`«${g.name}»: родитель не найден на листе «${SHEET_SOURCE}»`);
    } else if (candidates.length > 1) {
      throw new GeneratorError(
        `«${g.name}»: строк «${PARENT_DECISION}» ${candidates.length}, нужен выбор (PARENT_UID_OVERRIDES)`,
      );
    } else {
      parentUid.set(g.name, candidates[0]!.uid);
    }
  }

  // Коды — в порядке файла: категория получает код при первом появлении, подкатегория — в своей строке.
  const codes = createCodeAllocator();
  const collisions: Array<{ base: string; code: string }> = [];
  const categoryCode = new Map<string, string>();
  const subCode = new Map<MainRow, string>();
  for (const row of main) {
    if (!categoryCode.has(row.category)) {
      const a = codes.allocate(row.category);
      categoryCode.set(row.category, a.code);
      if (a.collided) collisions.push({ base: a.base, code: a.code });
    }
    if (row.sub !== null) {
      const a = codes.allocate(row.sub);
      subCode.set(row, a.code);
      if (a.collided) collisions.push({ base: a.base, code: a.code });
    }
  }

  const ordered = [...groups.values()].sort((a, b) => a.firstRowNo - b.firstRowNo);
  const rows: SortCategoryRow[] = [];
  ordered.forEach((g, i) => {
    const hasSubs = g.subs.length > 0;
    rows.push({
      code: categoryCode.get(g.name) as string,
      parentCode: null,
      name: g.name,
      sortOrder: (i + 1) * 10,
      isActive: hasSubs ? true : (g.standalone as MainRow).isActive,
      externalUid: hasSubs ? (parentUid.get(g.name) as string) : (g.standalone as MainRow).uid,
    });
  });
  for (const g of ordered) {
    const subs = [...g.subs].sort((a, b) => a.no - b.no);
    subs.forEach((s, i) => {
      rows.push({
        code: subCode.get(s) as string,
        parentCode: categoryCode.get(g.name) as string,
        name: s.sub as string,
        sortOrder: (i + 1) * 10,
        isActive: s.isActive,
        externalUid: s.uid,
      });
    });
  }

  const uids = new Set<string>();
  for (const r of rows) {
    if (uids.has(r.externalUid)) {
      throw new GeneratorError(`UID ${r.externalUid} встречается в результате дважды`);
    }
    uids.add(r.externalUid);
  }

  const topLevel = rows.filter((r) => r.parentCode === null);
  const subs = rows.filter((r) => r.parentCode !== null);
  const topWithSubs = topLevel.filter((t) => subs.some((s) => s.parentCode === t.code)).length;
  const subsActive = subs.filter((s) => s.isActive).length;
  const topWithoutSubs = topLevel.length - topWithSubs;
  const stats: GenerationStats = {
    mainRows: main.length,
    topLevel: topLevel.length,
    topWithoutSubs,
    topWithSubs,
    subs: subs.length,
    subsActive,
    subsArchived: subs.length - subsActive,
    activeSortLeaves:
      topLevel.filter((t) => t.isActive && !subs.some((s) => s.parentCode === t.code)).length +
      subsActive,
    records: rows.length,
    collisions,
  };
  return { rows, stats };
}

const q = (s: string | null): string => (s === null ? 'NULL' : `'${s.replace(/'/g, "''")}'`);
const LOCK = "SELECT pg_advisory_xact_lock(hashtextextended('sort_categories', 0));";

/** SQL миграции. Детерминирован: одинаковый вход → одинаковые байты. */
export function renderMigrationSql(rows: SortCategoryRow[], stats: GenerationStats): string {
  const top = rows.filter((r) => r.parentCode === null);
  const subs = rows.filter((r) => r.parentCode !== null);
  const values = (list: SortCategoryRow[]) =>
    list
      .map(
        (r) =>
          `  (${q(r.code)}, ${q(r.name)}, ${r.sortOrder}, ${r.isActive ? 'true' : 'false'}, ${q(r.externalUid)})`,
      )
      .join(',\n');
  const subValues = subs
    .map(
      (r) =>
        `  ((SELECT id FROM sort_categories WHERE code = ${q(r.parentCode)}), ${q(r.code)}, ${q(r.name)}, ${r.sortOrder}, ${r.isActive ? 'true' : 'false'}, ${q(r.externalUid)})`,
    )
    .join(',\n');
  const BP = '--> statement-breakpoint';
  return [
    `-- ${MIGRATION_TAG}: категории материалов из файла заказчика от 03.12.2026`,
    `-- (лист «${SHEET_MAIN}»). Сгенерировано scripts/sort-categories-from-xlsx.ts — не править вручную.`,
    `-- Данные грузятся только в пустую таблицу; слияния и upsert нет. Правило «В архив» → is_active = false.`,
    `-- Колонка external_uid — только данные миграции: приложение её не читает и не пишет.`,
    `SET LOCAL lock_timeout = '5s';`,
    BP,
    `ALTER TABLE sort_categories ADD COLUMN IF NOT EXISTS external_uid uuid NULL;`,
    BP,
    `COMMENT ON COLUMN sort_categories.external_uid IS ${q(EXTERNAL_UID_COMMENT)};`,
    BP,
    `-- Первая команда блока данных — замок справочника (как у сервиса).`,
    LOCK,
    BP,
    `DO $$
DECLARE
  n integer;
BEGIN
  SELECT count(*) INTO n FROM sort_categories;
  IF n > 0 THEN
    RAISE EXCEPTION 'Миграция ${MIGRATION_TAG}: sort_categories не пуста (записей: %). Данные заказчика грузятся только в пустую таблицу; слияния нет. Проверьте, не применена ли миграция уже, иначе очистите справочник и повторите', n;
  END IF;
END $$;`,
    BP,
    `INSERT INTO sort_categories (code, name, sort_order, is_active, external_uid) VALUES
${values(top)};`,
    BP,
    `INSERT INTO sort_categories (parent_id, code, name, sort_order, is_active, external_uid) VALUES
${subValues};`,
    BP,
    `-- Проверка результата: при расхождении миграция откатится целиком.
DO $$
DECLARE
  top_n integer;
  sub_n integer;
  leaves integer;
  uid_n integer;
  deep_n integer;
BEGIN
  SELECT count(*) FILTER (WHERE parent_id IS NULL), count(*) FILTER (WHERE parent_id IS NOT NULL),
         count(*) FILTER (WHERE external_uid IS NOT NULL)
    INTO top_n, sub_n, uid_n
    FROM sort_categories;
  SELECT count(*) INTO leaves
    FROM sort_categories c
   WHERE c.is_active
     AND (c.parent_id IS NOT NULL
          OR NOT EXISTS (SELECT 1 FROM sort_categories s WHERE s.parent_id = c.id));
  SELECT count(*) INTO deep_n
    FROM sort_categories c
    JOIN sort_categories p ON p.id = c.parent_id
   WHERE p.parent_id IS NOT NULL;
  IF top_n <> ${stats.topLevel} OR sub_n <> ${stats.subs} OR leaves <> ${stats.activeSortLeaves}
     OR uid_n <> ${stats.records} OR deep_n <> 0 THEN
    RAISE EXCEPTION 'Миграция ${MIGRATION_TAG}: проверка не сошлась (верхний уровень %, подкатегории %, действующие %, UID %, третий уровень %)',
      top_n, sub_n, leaves, uid_n, deep_n;
  END IF;
END $$;`,
    '',
  ].join('\n');
}

/** Полный результат: записи, статистика и SQL. */
export function generateSortCategoriesSql(wb: XLSX.WorkBook): GenerationResult {
  const { rows, stats } = buildSortCategoryRows(wb);
  return { rows, stats, sql: renderMigrationSql(rows, stats) };
}

function printStats(stats: GenerationStats): void {
  const lines = [
    `Строк данных на листе «${SHEET_MAIN}»: ${stats.mainRows}`,
    `Категорий верхнего уровня: ${stats.topLevel} (без подкатегорий ${stats.topWithoutSubs}, с подкатегориями ${stats.topWithSubs})`,
    `Подкатегорий: ${stats.subs} (включено ${stats.subsActive}, в архив ${stats.subs - stats.subsActive})`,
    `Действующих вариантов (activeSortLeaves): ${stats.activeSortLeaves}`,
    `Записей всего: ${stats.records}`,
    `Совпадения кодов после обрезки: ${stats.collisions.length}` +
      (stats.collisions.length
        ? ` — ${stats.collisions.map((c) => `${c.base} → ${c.code}`).join('; ')}`
        : ''),
  ];
  for (const l of lines) console.info(l);
}

function main(argv: string[]): void {
  const input = argv[2];
  if (!input) {
    throw new GeneratorError('Укажите путь к .xlsx: sort-categories-from-xlsx.ts "<файл>"');
  }
  const wb = XLSX.read(readFileSync(resolve(input)), { type: 'buffer' });
  const { stats, sql } = generateSortCategoriesSql(wb);
  printStats(stats);
  const out = resolve(
    fileURLToPath(new URL('../src/db/migrations/', import.meta.url)),
    `${MIGRATION_TAG}.sql`,
  );
  writeFileSync(out, sql);
  console.info(`Записано: ${out}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main(process.argv);
  } catch (err) {
    if (err instanceof GeneratorError) {
      console.error(`Ошибка генератора: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
}
