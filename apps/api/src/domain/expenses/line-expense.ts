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
 * Словарь узкий намеренно и расширяется только по замеру на боевых строках
 * (v2 — замер 09.12.2026 по реестру ЭДО): тара («поддон», «тара возвратная») и
 * «загрузка» по одному названию НЕ ловятся — только когда продавец сам пометил
 * строку услугой (тогда словарь лишь называет вид).
 */
import type {
  DocumentComposition,
  ExpenseKind,
  ExpenseMark,
  ExpenseSource,
} from '@matcheck/contracts';

/** Версия правила: растёт при любой правке словаря (замер, отчёты). */
export const EXPENSE_RULE_VERSION = 2;
// v2 (09.12.2026, замер 29 148 строк реестра за 90 дней + решения владельца):
// доставка — без «вывоз/утилизац…», плюс «порожний прогон», «простой транспорта»;
// упаковка от поставщиков («Упаковка МЧ и ПВ…», «Поддон для рулонов…») — по названию.

export type AutoExpense = { kind: ExpenseKind; source: Extract<ExpenseSource, 'xml' | 'rule'> };
export type EffectiveExpense = { kind: ExpenseKind; source: ExpenseSource };

/** ПрТовРаб: 2 — работа, 3 — услуга. 1 — имущество, 4 — права, 5 — иное. */
const SERVICE_ITEM_KINDS: ReadonlySet<number> = new Set([2, 3]);

export type ExpensePattern = {
  kind: ExpenseKind;
  re: RegExp;
  needsServicePrefix?: true;
  unless?: RegExp;
};
type Pattern = ExpensePattern;

/** «Транспортные услуги по вывозу бетонного боя» — вывоз отходов, не доставка материалов. */
const NOT_DELIVERY = /(вывоз|утилизац)/;
/**
 * «Поддон акриловый душевой», «поддон керамический», «поддон для кондиционера»
 * (сливной) — сантехника и оборудование, не тара.
 */
const NOT_PACKAGING = /(акрил|душев|керам|ванн|санузл|кондиционер|конденсат|слив)/;

/**
 * Строгий набор — ловит расход по одному названию (`source: 'rule'`).
 * Каждый корень проверен на боевых строках сканов (08.12) и реестра ЭДО (09.12.2026).
 */
export const RULE_PATTERNS: readonly Pattern[] = [
  // Доставка
  { kind: 'delivery', re: /^(авто)?доставк/, unless: NOT_DELIVERY },
  { kind: 'delivery', re: /^(авто|грузо)?перевозк/, unless: NOT_DELIVERY },
  // «Транспортная тележка» — материал: после «транспортн…» нужно слово-услуга.
  {
    kind: 'delivery',
    re: /^(авто)?транспортн\S*\s+(услуг|затрат|расход|работ)/,
    unless: NOT_DELIVERY,
  },
  { kind: 'delivery', re: /^порожн\S*\s+прогон/ },
  { kind: 'delivery', re: /^простой\s+(авто)?(транспорт|машин|автомобил|а\/м)/ },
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
  // Упаковка и тара (решение владельца 09.12): упаковка отдельной строкой у
  // поставщиков металла; поддон — только как тара («для…», «со стретч…», «деревянный»).
  {
    kind: 'packaging',
    re: /^(упаковк|переупаковк|обрешетк|паллетирован|палетирован)/,
    unless: NOT_PACKAGING,
  },
  { kind: 'packaging', re: /^поддон\S*\s+(для|со?\s+стре|деревянн)/, unless: NOT_PACKAGING },
];

/**
 * Широкий набор — только называет вид, когда продавец уже пометил строку
 * работой или услугой (`source: 'xml'`): риска принять материал за расход нет.
 */
const KIND_ONLY_PATTERNS: readonly Pattern[] = [
  { kind: 'loading', re: /^загрузк/ },
  {
    kind: 'packaging',
    re: /^(поддон|паллет|европоддон|тар[аыу]|возвратн\S*\s+тар)/,
    unless: NOT_PACKAGING,
  },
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
    if (p.unless?.test(text)) continue;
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
export type { DocumentComposition };

export function documentComposition(
  lines: readonly (EffectiveExpense | null)[] | null,
): DocumentComposition {
  if (lines === null) return 'unknown';
  if (lines.length === 0) return 'empty';
  const expenses = lines.filter((l) => l !== null).length;
  if (expenses === 0) return 'materials';
  return expenses === lines.length ? 'expenses_only' : 'mixed';
}
