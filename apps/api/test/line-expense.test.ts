/**
 * Правило «доп. расход» на реальных названиях строк УПД с боя (08.12.2026):
 * сканы `source_document_items` и живые снимки ②. Каждое исключение из плана
 * (temp/upd-additional-expenses/plan.md) — отдельной строкой таблицы.
 */
import { describe, expect, it } from 'vitest';
import {
  autoExpense,
  documentComposition,
  effectiveExpense,
  normalizeExpenseName,
} from '../src/domain/expenses/line-expense.js';

const GOODS = 1;
const WORK = 2;
const SERVICE = 3;

describe('autoExpense — расход по названию (ПрТовРаб 1 или нет)', () => {
  it.each([
    // Доставка
    ['Доставка товара до 20 ТН, Бортовая', 'delivery'], // 22860: в XML ПрТовРаб=1
    ['Доставка', 'delivery'],
    ['доставка товара', 'delivery'],
    ['Автодоставка', 'delivery'],
    ['Доставка манипулятором по Москве в пределах МКАД до 10000 кг с выгрузкой', 'delivery'],
    ['10-11 Доставка до 1,5 тонны "Зона 1" (категория 1)', 'delivery'],
    ['Транспортные услуги', 'delivery'],
    ['ТРАНСПОРТНЫЕ УСЛУГИ доставка до 500кг до 60км (расстояние до 60 км)', 'delivery'],
    ['Транспортные затраты', 'delivery'],
    ['Транспортные расходы (доставка товара)', 'delivery'],
    ['Транспортные услуги сторонние', 'delivery'],
    ['Автотранспортные услуги', 'delivery'],
    ['Транспортно-экспедиционные услуги.Адрес : г.Москва, САО', 'delivery'],
    ['Услуги по организации доставки товара', 'delivery'],
    ['Услуга по организации доставки (экспедированию) груза по г. Москва', 'delivery'],
    ['Организация доставки в пределах МКАД', 'delivery'],
    ['Услуга по доставке груза "DPD Economy"', 'delivery'],
    ['Услуга по доставке', 'delivery'],
    ['Логистическая услуга', 'delivery'],
    ['Возмещение транспортных затрат', 'delivery'],
    ['Компенсация затрат на доставку', 'delivery'],
    ['Перевозка', 'delivery'],
    ['Автоперевозка', 'delivery'],
    ['Услуги манипулятора', 'delivery'],
    ['Работа манипулятора 4 часа', 'delivery'],
    // Погрузка / разгрузка
    ['Погрузка', 'loading'],
    ['Разгрузка товара', 'loading'],
    ['Погрузочно-разгрузочные работы', 'loading'],
    ['Услуги грузчиков', 'loading'],
    // Покраска
    ['Покраска профиля (станд) ДАВ профиль опорный (7016 RAL, 6,0м)', 'painting'],
    ['Порошковая покраска RAL7016 (мат)', 'painting'],
    ['Покраска порошковая RAL 1013 муар', 'painting'],
    ['Окрашивание изделий', 'painting'],
    // Резка и обработка
    ['Резка', 'processing'],
    ['Резка 4%; но не менее 500 руб.', 'processing'],
    ['Резка газом по 6м', 'processing'],
    ['Оказание услуги резки', 'processing'],
    ['Раскрой листа', 'processing'],
    ['Гибка', 'processing'],
    ['Гибка листа 2 мм', 'processing'],
    ['Сверление отверстий', 'processing'],
    ['Распил', 'processing'],
    ['Распиловка бруса', 'processing'],
  ])('%s → %s', (name, kind) => {
    expect(autoExpense({ name, itemKind: GOODS })).toEqual({ kind, source: 'rule' });
    expect(autoExpense({ name, itemKind: null })).toEqual({ kind, source: 'rule' });
  });

  it.each([
    // Слово-корень в середине — материал
    'Керамзит фр 10-20 М300-350 с доставкой',
    'Дверь противопожарная ДПМО1-EIS 60 под покраску с 2х сторон',
    'Люк-дверь под покраску противопожарный (EIS60) Техно',
    'Стрейч-пленка для ручной упаковки 500 мм*23 мкм (1 кг) прозр.',
    'Электроды рутил 2,5x350 (упаковка 2,1 кг) "ASKAYNAK"',
    'Диск отрезной алмазный сплошной (влажная резка), для кафеля',
    'Груз упакован на поддоне в термоусадочной пленке',
    'Вода питьевая Комус Аква 19л (возвратная тара)',
    'Плита силикатная перегородочная (60 шт/поддон)',
    // Похожее начало, но материал или оборудование
    'Транспортная тележка',
    'Транспортер ленточный',
    'Манипулятор вакуумный для стекла',
    'Подъемник фасадный (люлька) KETONG ZLP 630',
    'Подъёмная платформа с балюстрадами',
    'Гибкая вставка PATAIR-KP-GV-60-30',
    'Труба гофрированная ПВХ гибкая легкая d20мм',
    'Сверло по металлу 6 мм',
    'Резак для плитки',
    'Рубероид РКП-350',
    'Распилочный станок',
    // Спорные — по названию только после замера
    'Упаковка',
    'Упаковка в ящики',
    'Упаковка груза в деревянную обрешётку',
    'Поддон деревянный',
    'Поддон акриловый душевой 800х800',
    'Тара возвратная',
    'Загрузка АБС до полной вместимости',
    // Работы и изделия — только по признаку XML
    'Изготовление алюминиевых стоечно-ригельных конструкций',
    'Монтаж теплотрассы и подключение',
    // Обычные материалы
    'Гипсокартон Кнауф 12,5х1200х2500мм влагостойкий (ГСП-Н3)',
    'Профиль направляющий ПН-2 Кнауф 50х40х3000 мм, 0,6 мм',
    'Лента монтажная 25 10м',
  ])('%s → материал', (name) => {
    expect(autoExpense({ name, itemKind: GOODS })).toBeNull();
    expect(autoExpense({ name, itemKind: null })).toBeNull();
  });
});

describe('autoExpense — продавец пометил работой или услугой (ПрТовРаб 2/3)', () => {
  it.each([
    ['Доставка автобетоносмесителем', SERVICE, 'delivery'], // 22979, 22778
    ['Транспортные услуги', SERVICE, 'delivery'], // 23026
    ['Загрузка АБС до полной вместимости', SERVICE, 'loading'], // 22952: вид — широким набором
    ['Упаковка в ящики', SERVICE, 'packaging'],
    ['Поддон деревянный', SERVICE, 'packaging'],
    ['Резка', WORK, 'processing'],
    ['Изготовление балки 200*200*6600', WORK, 'other'],
    ['Аренда воздухонагревателя BV 471', SERVICE, 'other'],
    ['Страхование груза и срока', SERVICE, 'other'],
  ])('%s (ПрТовРаб %i) → %s', (name, itemKind, kind) => {
    expect(autoExpense({ name, itemKind })).toEqual({ kind, source: 'xml' });
  });

  it('ПрТовРаб 4 (права) и 5 (иное) — только по названию', () => {
    expect(autoExpense({ name: 'Лицензия на ПО', itemKind: 4 })).toBeNull();
    expect(autoExpense({ name: 'Прочее', itemKind: 5 })).toBeNull();
    expect(autoExpense({ name: 'Доставка', itemKind: 5 })).toEqual({
      kind: 'delivery',
      source: 'rule',
    });
  });
});

describe('normalizeExpenseName', () => {
  it.each([
    ['  Доставка ', 'доставка', false],
    ['Ёмкость', 'емкость', false],
    ['10-11 Доставка до 1,5 тонны', 'доставка до 1,5 тонны', false],
    ['1. Резка', 'резка', false],
    ['«Доставка»', 'доставка»', false],
    ['Оказание услуги резки', 'резки', true],
    ['Услуги по организации доставки', 'организации доставки', true],
    ['Услуга доставки', 'доставки', true],
    ['Услуги', 'услуги', false],
  ])('%s → %s (приставка услуги: %s)', (name, text, servicePrefix) => {
    expect(normalizeExpenseName(name)).toEqual({ text, servicePrefix });
  });
});

describe('effectiveExpense', () => {
  const auto = { kind: 'delivery' as const, source: 'rule' as const };
  it('без правки — правило', () => {
    expect(effectiveExpense(auto, null)).toEqual(auto);
    expect(effectiveExpense(null, undefined)).toBeNull();
  });
  it('правка «материал» снимает расход', () => {
    expect(effectiveExpense(auto, 'material')).toBeNull();
  });
  it('правка вида — вручную, и для строки, которую правило не поймало', () => {
    expect(effectiveExpense(auto, 'loading')).toEqual({ kind: 'loading', source: 'manual' });
    expect(effectiveExpense(null, 'painting')).toEqual({ kind: 'painting', source: 'manual' });
  });
});

describe('documentComposition', () => {
  const exp = { kind: 'delivery' as const, source: 'rule' as const };
  it.each([
    [null, 'unknown'],
    [[], 'empty'],
    [[null, null], 'materials'],
    [[null, exp], 'mixed'],
    [[exp, exp], 'expenses_only'],
  ] as const)('%j → %s', (lines, composition) => {
    expect(documentComposition(lines)).toBe(composition);
  });
});
