// Тип материала по счёту 1С: таблица владельца 23.12.2026 целиком.
import { describe, expect, it } from 'vitest';
import { MATERIAL_TYPE_LABELS } from '@matcheck/contracts';
import {
  normalizeAccount,
  TYPED_ACCOUNTS,
  typeOfAccount,
  typesOfAccounts,
} from '../src/domain/warehouse/material-type.js';

const TABLE: Record<string, string> = {
  '01.00': 'Строительное оборудование',
  '01.01': 'Строительное оборудование',
  '01.03': 'Строительное оборудование',
  '01.04': 'Строительное оборудование',
  '01.05': 'Строительное оборудование',
  '01.07': 'Строительное оборудование',
  '01.08': 'Офисное оборудование',
  '01.09': 'Офисное оборудование',
  '01.10': 'Строительное оборудование',
  '01.11': 'Строительное оборудование',
  '10.00': 'Строительные материалы',
  '10.01': 'Строительные материалы',
  '10.02': 'Строительные материалы',
  '10.03': 'Строительные материалы',
  '10.04': 'Строительные материалы',
  '10.05': 'Строительные материалы',
  '10.06': 'Офисные материалы',
  '10.08': 'Строительные материалы',
  '10.09': 'МБП',
  '10.10.1': 'Строительные материалы',
  '10.10.2': 'Строительные материалы',
  '10.10.3': 'Спецодежда',
  '10.М': 'Строительные материалы',
};

describe('тип материала', () => {
  it('каждый счёт таблицы владельца; лишних счетов в коде нет', () => {
    for (const [account, label] of Object.entries(TABLE)) {
      const type = typeOfAccount(account);
      expect(type && MATERIAL_TYPE_LABELS[type], account).toBe(label);
    }
    expect([...TYPED_ACCOUNTS].sort()).toEqual(Object.keys(TABLE).sort());
  });

  it('сравнение точное: неизвестный, родительский и похожий счёт — без типа', () => {
    for (const a of ['10', '10.10', '10.10.4', '10.7', '1.03', '41.01', '', ' ', null, undefined]) {
      expect(typeOfAccount(a), String(a)).toBeNull();
    }
  });

  it('10.M латиницей — тот же счёт, что 10.М кириллицей; пробелы по краям не важны', () => {
    expect(normalizeAccount('10.M')).toBe('10.\u041c');
    expect(normalizeAccount(' 10.08 ')).toBe('10.08');
    expect(typeOfAccount('10.M')).toBe('construction_materials');
    expect(normalizeAccount('1'.repeat(17))).toBeNull();
  });

  it('несколько счетов — типы без повторов в постоянном порядке', () => {
    expect(typesOfAccounts(['10.09', '10.06', '10.09'])).toEqual(['office_materials', 'low_value']);
    expect(typesOfAccounts(['10.08', '10.01'])).toEqual(['construction_materials']);
    expect(typesOfAccounts(['10.77'])).toEqual([]);
    expect(typesOfAccounts(null)).toEqual([]);
  });
});
