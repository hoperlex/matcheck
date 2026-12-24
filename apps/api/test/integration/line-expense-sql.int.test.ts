/**
 * Правило «доп. расход по названию» в SQL (domain/expenses/line-expense-sql.ts) и в коде
 * (autoExpense) отвечают одинаково: настоящие названия строк приёмок с боя (23.12.2026,
 * спорные из 35 075) и края нормализации.
 *
 * Запуск: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5444/<база>
 */
import { sql as dsql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ExpenseKind } from '@matcheck/contracts';
import { autoExpense, RULE_PATTERNS } from '../../src/domain/expenses/line-expense.js';
import { expenseNameSql } from '../../src/domain/expenses/line-expense-sql.js';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

const SERVICES = [
  'Доставка',
  'ДОСТАВКА по адресу: г. Москва, Садовническая набережная, 69',
  'доставка а/тр',
  'Автодоставка (12м)',
  'Автоперевозка',
  'Транспортные услуги\t',
  'Транспортные услуги.',
  'Транспортные услуги доставка до 500кг до 60км (расстояние до 60 км)',
  'Транспортные затраты',
  'Транспортно-экспедиционные услуги.Адрес : г.Москва, САО',
  'Возмещение транспортных затрат',
  'Компенсация затрат на доставку',
  'Организация доставки в пределах МКАД (ШКАФЫ, ЯЩИКИ, ГИДРАНТЫ.ПЕРЕДВИЖ.ОГН)',
  'Услуги по организации доставки товара',
  'Услуга по доставке груза "DPD ECONOMY"',
  'Услуга доставки крупногабаритного товара',
  'Логистическая услуга',
  'Погрузочные работы до 50 кг',
  '10-11 Доставка до 1,5 тонны "Зона 1" (категория 1)',
  'Доставка\u00a0товара\u202fдо 20 ТН',
  '«Доставка» товара',
  '— 1.2. Оказание услуг по перевозке грузов',
  'Оказание услуг манипулятора',
  'Простой автомобиля сверх нормы',
  'Порожний прогон',
  'Услуги грузчиков',
];

const MATERIALS = [
  'Керамзит фр 10-20 М300-350 с доставкой',
  'Кирпич по-зофу фзе. Би-Бес с доставкой',
  'Столешница в санузел с интегрированной раковиной и поддоном из искусственного камня (белый)(изготовление,доставка)',
  'Декоративная штукатурка (ProleterkaMD Decore, 16 кг, А 2 доставка)',
  'Кронштейн ТВЗ транспортный с металлической защелкой для ОУ-3, ОП-3,4, d-133',
  'Транспортный стенд',
  'Транспортная тележка',
  'Манипулятор вакуумный',
  'Строп грузовой СТП-6.00т/6.00м',
  'Контргруз из бетона БП-25',
  'Экскаватор-погрузчик',
  'ОП-1Д (плита разгрузочная)',
  'Выключатель нагрузки 3п 40А ВН-102',
  'Транспортные услуги по вывозу бетонного боя',
  'Доставка и вывоз',
  'Упаковка груза в деревянную обрешётку',
  'Услуги по переработке Кассета (4.a. RAL 7015, H=1290 L=1109)',
  'Услуги',
  'Оказание услуг',
  '   ',
  'Подъёмник фасадный',
];

suite('доп. расход по названию: SQL = код (реальный PostgreSQL)', () => {
  let client: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle>;
  beforeAll(() => {
    client = postgres(TEST_DATABASE_URL!, { max: 2, prepare: false });
    db = drizzle(client);
  });
  afterAll(() => client.end());

  const bySql = async (names: string[], kinds: ExpenseKind[]) => {
    const found = (await db.execute(
      dsql`SELECT t.name, ${expenseNameSql(dsql`t.name`, kinds)} AS hit
             FROM unnest(${dsql.param(names)}::text[]) WITH ORDINALITY AS t(name, n) ORDER BY t.n`,
    )) as unknown as { name: string; hit: boolean }[];
    return found.map((r) => r.hit);
  };

  it('доставка и погрузка: услуги отсекаются, материалы остаются', async () => {
    expect(await bySql(SERVICES, ['delivery', 'loading'])).toEqual(SERVICES.map(() => true));
    expect(await bySql(MATERIALS, ['delivery', 'loading'])).toEqual(MATERIALS.map(() => false));
  });

  it('каждый вид расхода — тот же ответ, что у autoExpense', async () => {
    const names = [...SERVICES, ...MATERIALS, 'Покраска в RAL 7015', 'Резка металла', 'Гибка', 'Рубероид', 'Поддон для рулонов'];
    const kinds = [...new Set(RULE_PATTERNS.map((p) => p.kind))];
    const expected = names.map((name) => autoExpense({ name, itemKind: null }) !== null);
    expect(await bySql(names, kinds)).toEqual(expected);
  });

  it('флагов у шаблонов нет: в SQL они бы потерялись', () => {
    expect(RULE_PATTERNS.filter((p) => p.re.flags || p.unless?.flags)).toEqual([]);
  });
});
