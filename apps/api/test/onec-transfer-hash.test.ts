/**
 * Отпечаток перемещения для 1С: каждое поле ответа отнесено либо к ядру, либо к исключённым с
 * причиной; правка любого поля ядра меняет отпечаток, любого исключённого — нет.
 *
 * Образец собран по схеме ответа, поэтому новое поле без решения роняет тест сразу.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { OnecTransferSchema, type OnecTransfer, type OnecTransferBody } from '@matcheck/contracts';
import {
  TRANSFER_CORE_PATHS,
  TRANSFER_EXCLUDED_PATHS,
  TRANSFER_HASH_VERSION,
  TRANSFER_HASH_VERSIONS,
  transferContentHash,
} from '../src/domain/onec/transfers/hash.js';

/** Листовые пути схемы: a.b, a[].b; массив простых значений — лист. */
function schemaPaths(schema: z.ZodTypeAny, prefix = ''): string[] {
  if (schema instanceof z.ZodNullable || schema instanceof z.ZodOptional) return schemaPaths(schema.unwrap(), prefix);
  if (schema instanceof z.ZodArray) {
    return schema.element instanceof z.ZodObject ? schemaPaths(schema.element, `${prefix}[]`) : [prefix];
  }
  if (schema instanceof z.ZodObject) {
    return Object.entries(schema.shape as Record<string, z.ZodTypeAny>).flatMap(([k, v]) =>
      schemaPaths(v, prefix ? `${prefix}.${k}` : k),
    );
  }
  return [prefix];
}

const end = (code: string, kind: 'mol' | 'contractor', id: string) => ({
  site: { code, name: `Объект ${code}`, fotSiteId: 7 },
  holder: { kind, id, name: `Держатель ${id}`, inn: kind === 'mol' ? null : '7700000001' },
});
const line = (id: string) => ({
  id,
  lineNo: 1,
  itemKind: 'material' as const,
  name: 'Кабель',
  onecNames: ['Кабель (м)'],
  unit: 'м',
  okei: '006',
  qty: '5',
  qtyRequested: '6',
  qtyShipped: '6',
  inventoryNumber: 'И-1',
  serialNumber: 'С-1',
  purpose: 'own_forces',
});
const sample = (): OnecTransfer => ({
  id: 't-1',
  displayId: 8,
  receivedAt: '2026-12-28T11:44:59.000000Z',
  documentDate: '2026-12-28',
  sameSite: false,
  viaCentral: false,
  approved: true,
  discrepancy: false,
  shippedAt: '2026-12-28T09:00:00.000000Z',
  vehiclePlate: 'А123ВС77',
  shipmentDisplayId: 1,
  deliveryDisplayId: 2,
  movements: [
    { key: '1:mol:a', from: end('Д56', 'mol', 'a'), to: end('АЛ13', 'contractor', 'b'), lines: [line('l1'), line('l2')] },
    { key: '2:mol:c', from: end('Д56', 'mol', 'c'), to: end('АЛ13', 'contractor', 'b'), lines: [line('l3')] },
  ],
  skippedLines: [{ name: 'Лишнее', unit: 'шт', qty: '1', reason: 'not_in_request' }],
  contentHash: 'a'.repeat(64),
  hashVersion: 1,
  export: {
    state: 'exported',
    exportedAt: '2026-12-28T12:00:00.000000Z',
    exportedHash: 'a'.repeat(64),
    queueReason: null,
    lastError: 'ошибка',
    lastErrorAt: '2026-12-28T12:00:00.000000Z',
  },
});

/** Меняет значение по пути в первом элементе каждого массива. */
function mutate(target: unknown, path: string): void {
  const keys = path.split('.').flatMap((k) => (k.endsWith('[]') ? [k.slice(0, -2), 0] : [k]));
  let node = target as Record<string | number, unknown>;
  for (const k of keys.slice(0, -1)) node = node[k] as Record<string | number, unknown>;
  const last = keys[keys.length - 1]!;
  const was = node[last];
  node[last] =
    typeof was === 'boolean' ? !was : typeof was === 'number' ? was + 1 : Array.isArray(was) ? [...was, 'ещё'] : `${String(was)}*`;
}

const hash = (t: OnecTransferBody) => transferContentHash(t);

describe('отпечаток перемещения', () => {
  const paths = schemaPaths(OnecTransferSchema);

  it('каждое поле ответа — ровно в одном списке, лишних путей нет', () => {
    const excluded = Object.keys(TRANSFER_EXCLUDED_PATHS);
    expect([...TRANSFER_CORE_PATHS, ...excluded].sort()).toEqual([...paths].sort());
    expect(new Set([...TRANSFER_CORE_PATHS, ...excluded]).size).toBe(TRANSFER_CORE_PATHS.length + excluded.length);
  });

  it('образец соответствует схеме ответа', () => {
    expect(OnecTransferSchema.parse(sample())).toEqual(sample());
  });

  it.each([...TRANSFER_CORE_PATHS])('правка %s возвращает в очередь', (path) => {
    const changed = sample();
    mutate(changed, path);
    expect(changed).not.toEqual(sample());
    expect(hash(changed)).not.toBe(hash(sample()));
  });

  it.each(Object.keys(TRANSFER_EXCLUDED_PATHS))('правка %s — нет', (path) => {
    const changed = sample();
    mutate(changed, path);
    expect(changed).not.toEqual(sample());
    expect(hash(changed)).toBe(hash(sample()));
  });

  it('появилась или исчезла строка, движение — другой отпечаток', () => {
    const base = hash(sample());
    const noLine = sample();
    noLine.movements[0]!.lines.pop();
    const noMove = sample();
    noMove.movements.pop();
    expect(new Set([base, hash(noLine), hash(noMove)]).size).toBe(3);
  });

  it('порядок строк и движений на отпечаток не влияет', () => {
    const swapped = sample();
    swapped.movements[0]!.lines.reverse();
    swapped.movements.reverse();
    expect(hash(swapped)).toBe(hash(sample()));
  });

  it('отпечаток закреплён: случайная смена формулы разослала бы всё проведённое', () => {
    expect(TRANSFER_HASH_VERSION).toBe(1);
    expect(TRANSFER_HASH_VERSIONS).toContain(TRANSFER_HASH_VERSION);
    expect(hash(sample())).toMatchInlineSnapshot(`"f25a3c58cbee3d89962113671abb3c54b0ad760f5a93955c1dbcf000b4424add"`);
  });
});
