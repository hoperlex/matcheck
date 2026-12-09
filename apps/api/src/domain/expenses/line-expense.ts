/**
 * Доп. расход в строке юридической УПД — единственный источник вида строки
 * для карточки, предупреждений ②, сверки, тела 1С и категоризации
 * (план temp/upd-additional-expenses/plan.md).
 *
 * Три слоя у строки:
 *  - `auto` — правило: признак продавца в XML (ПрТовРаб 2 — работа, 3 — услуга)
 *    или слово-корень в НАЧАЛЕ названия;
 *  - `mark` — ручная правка диспетчера (вид или «это материал»);
 *  - `effective` — итог: правка, если есть, иначе правило.
 *
 * Совпадение в середине названия расходом не считается: «Дверь … под покраску»,
 * «Керамзит … с доставкой», «Стрейч-плёнка для ручной упаковки» — материалы.
 * Словарь узкий намеренно и расширяется только по замеру на боевых строках:
 * упаковка, тара, «загрузка» по одному названию НЕ ловятся — только когда
 * продавец сам пометил строку услугой (тогда словарь лишь называет вид).
 */
import type { ExpenseKind, ExpenseMark, ExpenseSource } from '@matcheck/contracts';

/** Версия правила: растёт при любой правке словаря (замер, отчёты). */
export const EXPENSE_RULE_VERSION = 1;

export type AutoExpense = { kind: ExpenseKind; source: Extract<ExpenseSource, 'xml' | 'rule'> };
export type EffectiveExpense = { kind: ExpenseKind; source: ExpenseSource };

/** ПрТовРаб: 2 — работа, 3 — услуга. 1 — имущество, 4 — права, 5 — иное. */
const SERVICE_ITEM_KINDS: ReadonlySet<number> = new Set([2, 3]);

type Pattern = { kind: ExpenseKind; re: RegExp; needsServicePrefix?: true };

/**
 * Строгий набор — ловит расход по одному названию (`source: 'rule'`).
 * Каждый корень проверен на боевых строках сканов (08.12.2026), спорные — нет.
 */
const RULE_PATTERNS: readonly Pattern[] = [
  // Доставка
  { kind: 'delivery', re: /^(авто)?доставк/ },
  { kind: 'delivery', re: /^(авто|грузо)?перевозк/ },
  // «Транспортная тележка» — материал: после «транспортн…» нужно слово-услуга.
  { kind: 'delivery', re: /^(авто)?транспортн\S*\s+(услуг|затрат|расход|работ)/ },
  { kind: 'delivery', re: /^транспортно[-\s]экспедиц/ },
  { kind: 'delivery', re: /^экспедирован/ },
  { kind: 'delivery', re: /^экспедиторск\S*\s+услуг/ },
  { kind: 'delivery', re: /^организаци\S*\s+(доставк|перевозк)/ },
  { kind: 'delivery', re: /^логистическ\S*\s+услуг/ },
  { kind: 'delivery', re: /^(возмещени|компенсаци)\S*\s+транспортн/ },
  {
    kind: 'delivery',
    re: /^(возмещени|компенсаци)\S*\s+(затрат|расход)\S*\s+(на|по)\s+(доставк|перевозк)/,
  },
  // «Манипулятор вакуумный» — оборудование: только «услуги/работа манипулятора».
  { kind: 'delivery', re: /^работ\S*\s+манипулятор/ },
  { kind: 'delivery', re: /^манипулятор/, needsServicePrefix: true },
  // Погрузка / разгрузка. Не «подъём»: «Подъёмник фасадный» — материал.
  { kind: 'loading', re: /^(погрузк|разгрузк|выгрузк)/ },
  { kind: 'loading', re: /^(погрузочн|разгрузочн|погрузо-разгрузочн|погрузочно-разгрузочн)/ },
  { kind: 'loading', re: /^(работ\S*\s+)?грузчик/ },
  // Покраска
  { kind: 'painting', re: /^(покраск|окраск|окрашиван)/ },
  { kind: 'painting', re: /^порошков\S*\s+(покраск|окраск|окрашиван)/ },
  // Резка и обработка. «Резак», «Сверло», «Рубероид», «Гибкая вставка» — материалы.
  { kind: 'processing', re: /^(резк|порезк|раскро|рубк|сверлени)/ },
  // Целым словом: \b в JS не работает для кириллицы.
  { kind: 'processing', re: /^гибк[аи](?=$|[\s,.;:()])/ },
  { kind: 'processing', re: /^распил(?=$|[\s,.;:()]|ка|ки|ке|ку|ов)/ },
];

/**
 * Широкий набор — только называет вид, когда продавец уже пометил строку
 * работой или услугой (`source: 'xml'`): риска принять материал за расход нет.
 */
const KIND_ONLY_PATTERNS: readonly Pattern[] = [
  { kind: 'loading', re: /^загрузк/ },
  { kind: 'packaging', re: /^(упаковк|переупаковк|обрешетк|паллетирован|палетирован)/ },
  { kind: 'packaging', re: /^(поддон|паллет|европоддон|тар[аыу]|возвратн\S*\s+тар)/ },
];

/**
 * Название → вид для сопоставления: нижний регистр, «ё» → «е», пробелы
 * схлопнуты; снимаются ведущие кавычки и тире, номер или код («10-11 », «1. »)
 * и приставки «оказание», «услуга/услуги (по)».
 */
export function normalizeExpenseName(name: string): { text: string; servicePrefix: boolean } {
  let text = name
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[\u00a0\u202f\t\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[«"'(\-–—•*\s]+/, '')
    .replace(/^\d+([.\-/]\d+)*\.?\s+/, '');
  let servicePrefix = false;
  const stripped = text.replace(/^оказани[ея]\s+/, '');
  if (stripped !== text) {
    servicePrefix = true;
    text = stripped;
  }
  const withoutService = text.replace(/^услуг[аи]?\s+(по\s+)?/, '');
  if (withoutService !== text && withoutService.length > 0) {
    servicePrefix = true;
    text = withoutService;
  }
  return { text, servicePrefix };
}

function match(
  patterns: readonly Pattern[],
  text: string,
  servicePrefix: boolean,
): ExpenseKind | null {
  for (const p of patterns) {
    if (p.needsServicePrefix && !servicePrefix) continue;
    if (p.re.test(text)) return p.kind;
  }
  return null;
}

/** Правило: расход ли строка и какого вида. null — материал. */
export function autoExpense(line: {
  name: string;
  itemKind: number | null | undefined;
}): AutoExpense | null {
  const { text, servicePrefix } = normalizeExpenseName(line.name);
  const byRule = match(RULE_PATTERNS, text, servicePrefix);
  if (line.itemKind != null && SERVICE_ITEM_KINDS.has(line.itemKind)) {
    return {
      kind: byRule ?? match(KIND_ONLY_PATTERNS, text, servicePrefix) ?? 'other',
      source: 'xml',
    };
  }
  return byRule ? { kind: byRule, source: 'rule' } : null;
}

/** Итог строки: правка диспетчера, если есть, иначе правило. «material» — не расход. */
export function effectiveExpense(
  auto: AutoExpense | null,
  mark: ExpenseMark | null | undefined,
): EffectiveExpense | null {
  if (mark === 'material') return null;
  if (mark) return { kind: mark, source: 'manual' };
  return auto;
}

/**
 * Состав документа по итогу строк. `unknown` — строки недоступны (не прочитаны,
 * не проиндексированы): решать по нему нельзя, вызывающий оставляет прежнее
 * поведение. `content_category` реестра сюда НЕ подставляется: «services» там —
 * ПрТовРаб 2–5 или косвенные признаки, понятие другое.
 */
export type DocumentComposition = 'materials' | 'mixed' | 'expenses_only' | 'empty' | 'unknown';

export function documentComposition(
  lines: readonly (EffectiveExpense | null)[] | null,
): DocumentComposition {
  if (lines === null) return 'unknown';
  if (lines.length === 0) return 'empty';
  const expenses = lines.filter((l) => l !== null).length;
  if (expenses === 0) return 'materials';
  return expenses === lines.length ? 'expenses_only' : 'mixed';
}
