// То же правило «доп. расход по названию» (line-expense.ts), но условием SQL: книга
// складов отсекает услуги доставки прямо в запросе. Шаблоны — те же объекты RegExp, здесь
// только перенос в PostgreSQL; второго словаря нет. Совпадение с autoExpense проверяет
// test/integration/line-expense-sql.int.test.ts.

import { sql, type SQL } from 'drizzle-orm';
import type { ExpenseKind } from '@matcheck/contracts';
import { RULE_PATTERNS, type ExpensePattern } from './line-expense.js';

// \s в JavaScript — ещё и неразрывные и типографские пробелы, в PostgreSQL — нет.
const SPACES = '[\\s\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]+';
const LEADING_MARKS = '^[«"\'(\\-–—•*\\s]+';
const LEADING_NUMBER = '^[0-9]+([.\\-/][0-9]+)*\\.?\\s+';
const RENDERING = '^оказани[ея]\\s+';
const SERVICE_WORD = '^услуг[аи]?\\s+(по\\s+)?';

const cut = (text: SQL, re: string) => sql`regexp_replace(${text}, ${re}, '')`;

/** Шаблоны одним выражением: PostgreSQL хранит разобранными только 32 регулярных. */
const anyOf = (list: readonly ExpensePattern[]) => list.map((p) => `(?:${p.re.source})`).join('|');

/**
 * Название строки — услуга одного из видов (доставка, погрузка…). text — как
 * normalizeExpenseName: без номера, кавычек и слов «оказание», «услуги по».
 */
export function expenseNameSql(name: SQL, kinds: readonly ExpenseKind[]): SQL {
  const groups = new Map<string, ExpensePattern[]>();
  for (const p of RULE_PATTERNS) {
    if (!kinds.includes(p.kind)) continue;
    const id = `${p.needsServicePrefix ? 1 : 0}|${p.unless?.source ?? ''}`;
    groups.set(id, [...(groups.get(id) ?? []), p]);
  }
  const conds = [...groups.values()].map((list) => {
    const parts = [sql`n.text ~ ${anyOf(list)}`];
    if (list[0]!.unless) parts.push(sql`n.text !~ ${list[0]!.unless.source}`);
    if (list[0]!.needsServicePrefix) parts.push(sql`n.text <> n.base`);
    return sql`(${sql.join(parts, sql` AND `)})`;
  });
  const base = cut(
    cut(
      sql`btrim(regexp_replace(replace(lower(${name}), 'ё', 'е'), ${SPACES}, ' ', 'g'))`,
      LEADING_MARKS,
    ),
    LEADING_NUMBER,
  );
  // OFFSET 0 — чтобы планировщик не раскрыл подзапросы и не нормализовал название заново
  // в каждом условии.
  return sql`(SELECT ${sql.join(conds, sql` OR `)}
    FROM (SELECT y.base, COALESCE(NULLIF(${cut(sql`y.cut`, SERVICE_WORD)}, ''), y.cut) AS text
            FROM (SELECT x.base, ${cut(sql`x.base`, RENDERING)} AS cut
                    FROM (SELECT ${base} AS base OFFSET 0) x OFFSET 0) y OFFSET 0) n)`;
}
