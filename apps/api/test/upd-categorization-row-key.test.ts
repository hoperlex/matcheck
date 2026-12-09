import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  categorizationRowKey,
  isServiceItemKind,
} from '../src/domain/upd-categorization/row-key.js';

const key = (name: string, unit: string | null | undefined = 'м2', service = false) =>
  categorizationRowKey({ name, unit, service });

describe('categorizationRowKey', () => {
  it('это sha256 от наименования, единицы и признака «услуга» через U+001F', () => {
    const expected = createHash('sha256').update('Кабель ВВГнг\u001fм\u001f', 'utf8').digest('hex');
    expect(key('Кабель ВВГнг', 'м')).toBe(expected);
    expect(key('Кабель ВВГнг', 'м')).toMatch(/^[0-9a-f]{64}$/);

    const expectedService = createHash('sha256')
      .update('Доставка\u001fшт\u001fservice', 'utf8')
      .digest('hex');
    expect(key('Доставка', 'шт', true)).toBe(expectedService);
  });

  it('пробелы по краям наименования обрезаются', () => {
    expect(key('  Кабель ВВГнг \t\n')).toBe(key('Кабель ВВГнг'));
  });

  it('пробелы по краям единицы обрезаются', () => {
    expect(key('Кабель', '  м2  ')).toBe(key('Кабель', 'м2'));
  });

  it('единица null, undefined и пустая строка дают один ключ', () => {
    expect(key('Кабель', null)).toBe(key('Кабель', ''));
    expect(categorizationRowKey({ name: 'Кабель', unit: undefined, service: false })).toBe(
      key('Кабель', ''),
    );
    expect(key('Кабель', '   ')).toBe(key('Кабель', ''));
  });

  it('другая единица — другой ключ', () => {
    expect(key('Кабель', 'м')).not.toBe(key('Кабель', 'км'));
    expect(key('Кабель', 'м')).not.toBe(key('Кабель', null));
  });

  it('признак «услуга» меняет ключ', () => {
    expect(key('Доставка', 'шт', true)).not.toBe(key('Доставка', 'шт', false));
  });

  it('внутри текста ничего не нормализуется: регистр и двойные пробелы различают ключи', () => {
    expect(key('Кабель  ВВГнг')).not.toBe(key('Кабель ВВГнг'));
    expect(key('кабель ввгнг')).not.toBe(key('Кабель ВВГнг'));
    expect(key('Кабель ВВГнг-LS')).not.toBe(key('Кабель ВВГнг–LS'));
  });

  it('поля не склеиваются: граница наименования и единицы входит в ключ', () => {
    expect(key('Кабель м', '2')).not.toBe(key('Кабель', 'м 2'));
    expect(key('A', 'B')).not.toBe(key('AB', ''));
  });

  it('два одинаковых наименования с одной единицей — один ключ', () => {
    const rows = [
      { name: 'Раствор М150', unit: 'м3', service: false },
      { name: 'Раствор М150 ', unit: 'м3', service: false },
      { name: 'Цемент', unit: 'т', service: false },
    ];
    const keys = new Set(rows.map((r) => categorizationRowKey(r)));
    expect(keys.size).toBe(2);
  });
});

describe('isServiceItemKind', () => {
  it('работа (2) и услуга (3) — услуги', () => {
    expect(isServiceItemKind(2)).toBe(true);
    expect(isServiceItemKind(3)).toBe(true);
  });

  it('имущество, права, иное и отсутствие признака — не услуги', () => {
    expect(isServiceItemKind(1)).toBe(false);
    expect(isServiceItemKind(4)).toBe(false);
    expect(isServiceItemKind(5)).toBe(false);
    expect(isServiceItemKind(null)).toBe(false);
    expect(isServiceItemKind(undefined)).toBe(false);
  });
});
