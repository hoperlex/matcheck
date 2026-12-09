import { describe, expect, it } from 'vitest';
import type {
  Classification,
  ClassificationItem,
  ClassificationReason,
  ClassificationStep,
} from '@matcheck/contracts';
import {
  chunkRows,
  failedResultFromItem,
  lineResultFromItem,
  prepareRows,
  resultsFromClassification,
  serviceLineResult,
} from '../src/domain/upd-categorization/line-results.js';
import { categorizationRowKey } from '../src/domain/upd-categorization/row-key.js';

const DIR = 'sha256:dir-1';

const step = (over: Partial<ClassificationStep> = {}): ClassificationStep => ({
  status: 'classified',
  choice: null,
  confidence: null,
  candidate: null,
  alternatives: [],
  noneConfidence: null,
  reason: null,
  ...over,
});

const ref = (code: string) => ({ code, name: code.toUpperCase() });

const item = (over: Partial<ClassificationItem> = {}): ClassificationItem => ({
  rowKey: 'k1',
  n: 1,
  text: 'Бетон В25',
  unit: 'м3',
  status: 'classified',
  reason: null,
  group: null,
  subgroup: null,
  category: null,
  subcategory: null,
  subcategorySkipped: null,
  ...over,
});

describe('lineResultFromItem: исходы строки сортировщика (план «два захода», раздел 6)', () => {
  it('назначены категория и подкатегория: коды, уверенности и оба шага целиком', () => {
    const category = step({ choice: ref('beton'), confidence: 0.91, noneConfidence: 0.01 });
    const subcategory = step({
      choice: ref('rastvor'),
      confidence: 0.73,
      alternatives: [{ code: 'smes', confidence: 0.2 }],
    });
    const result = lineResultFromItem(
      item({ group: ref('beton'), subgroup: ref('rastvor'), category, subcategory }),
      DIR,
    );
    expect(result).toEqual({
      rowKey: 'k1',
      status: 'classified',
      reason: null,
      categoryCode: 'beton',
      categoryConfidence: 0.91,
      subcategoryCode: 'rastvor',
      subcategoryConfidence: 0.73,
      subcategorySkipped: null,
      steps: { category, subcategory },
      directoryVersion: DIR,
    });
  });

  it('категория назначена, подкатегорий нет: подкатегория пуста, причина захода 2 — no_subcategories', () => {
    const category = step({ choice: ref('armatura'), confidence: 0.88 });
    const result = lineResultFromItem(
      item({
        group: ref('armatura'),
        category,
        subcategory: null,
        subcategorySkipped: 'no_subcategories',
      }),
      DIR,
    );
    expect(result).toMatchObject({
      status: 'classified',
      categoryCode: 'armatura',
      categoryConfidence: 0.88,
      subcategoryCode: null,
      subcategoryConfidence: null,
      subcategorySkipped: 'no_subcategories',
      steps: { category, subcategory: null },
    });
  });

  it('low_confidence: статус и причина (below_threshold, none_preferred) переносятся как есть', () => {
    for (const reason of ['below_threshold', 'none_preferred', 'no_confidence'] as const) {
      const category = step({
        status: 'low_confidence',
        choice: ref('metall'),
        confidence: reason === 'no_confidence' ? null : 0.4,
        noneConfidence: reason === 'none_preferred' ? 0.5 : null,
        reason,
      });
      const result = lineResultFromItem(
        item({
          status: 'low_confidence',
          reason,
          group: ref('metall'),
          category,
          subcategorySkipped: 'no_subcategories',
        }),
        DIR,
      );
      expect(result).toMatchObject({
        status: 'low_confidence',
        reason,
        categoryCode: 'metall',
        categoryConfidence: reason === 'no_confidence' ? null : 0.4,
      });
    }
  });

  it('unclassified: пустое наименование — шагов нет, всё пусто', () => {
    const result = lineResultFromItem(
      item({ status: 'unclassified', reason: 'empty_name', text: '' }),
      DIR,
    );
    expect(result).toEqual({
      rowKey: 'k1',
      status: 'unclassified',
      reason: 'empty_name',
      categoryCode: null,
      categoryConfidence: null,
      subcategoryCode: null,
      subcategoryConfidence: null,
      subcategorySkipped: null,
      steps: { category: null, subcategory: null },
      directoryVersion: DIR,
    });
  });

  it('unclassified: refusal, none, below_floor — категории нет, заход 2 пропущен', () => {
    for (const reason of ['refusal', 'none', 'below_floor'] as const) {
      const category = step({
        status: 'unclassified',
        reason,
        candidate:
          reason === 'below_floor' ? { code: 'beton', name: 'БЕТОН', confidence: 0.01 } : null,
      });
      const result = lineResultFromItem(
        item({
          status: 'unclassified',
          reason,
          category,
          subcategorySkipped: 'category_not_assigned',
        }),
        DIR,
      );
      expect(result).toMatchObject({
        status: 'unclassified',
        reason,
        categoryCode: null,
        categoryConfidence: null,
        subcategoryCode: null,
        subcategorySkipped: 'category_not_assigned',
        steps: { category, subcategory: null },
      });
    }
  });

  it('заход 2 не определил подкатегорию: категория есть, подкатегории нет, шаг 2 сохранён', () => {
    const category = step({ choice: ref('beton'), confidence: 0.9 });
    const subcategory = step({ status: 'unclassified', reason: 'none', noneConfidence: 0.6 });
    const result = lineResultFromItem(item({ group: ref('beton'), category, subcategory }), DIR);
    expect(result).toMatchObject({
      categoryCode: 'beton',
      subcategoryCode: null,
      subcategoryConfidence: null,
      steps: { category, subcategory },
    });
  });

  it('error на заходе 1 (call_failed, ответ не годится) — не итог', () => {
    for (const reason of [
      'call_failed',
      'missing_answer',
      'invalid_choice',
      'unexpected_answer',
      'directory_empty',
    ] as ClassificationReason[]) {
      expect(
        lineResultFromItem(
          item({
            status: 'error',
            reason,
            category: step({ status: 'error', reason }),
            subcategorySkipped: 'category_not_assigned',
          }),
          DIR,
        ),
      ).toBeNull();
    }
  });

  it('error на заходе 2 при назначенной категории — тоже не итог (строка повторится целиком)', () => {
    expect(
      lineResultFromItem(
        item({
          status: 'error',
          reason: 'call_failed',
          group: ref('beton'),
          category: step({ choice: ref('beton'), confidence: 0.9 }),
          subcategory: step({ status: 'error', reason: 'call_failed' }),
        }),
        DIR,
      ),
    ).toBeNull();
  });
});

describe('resultsFromClassification', () => {
  it('готовые строки — в итоги, строки с error — в ключи без итога, версия справочника из classifier', () => {
    const classification = {
      status: 'partial',
      classifier: { directoryVersion: 'sha256:dir-7' },
      items: [
        item({
          rowKey: 'a',
          group: ref('beton'),
          category: step({ choice: ref('beton'), confidence: 0.9 }),
        }),
        item({ rowKey: 'b', status: 'error', reason: 'call_failed' }),
        item({ rowKey: 'c', status: 'unclassified', reason: 'empty_name' }),
      ],
    } as unknown as Classification;
    const { results, unresolvedRowKeys } = resultsFromClassification(classification);
    expect(results.map((r) => [r.rowKey, r.status, r.directoryVersion])).toEqual([
      ['a', 'classified', 'sha256:dir-7'],
      ['c', 'unclassified', 'sha256:dir-7'],
    ]);
    expect(unresolvedRowKeys).toEqual(['b']);
  });
});

describe('failedResultFromItem: что известно о строке, когда попытки кончились', () => {
  it('сбой захода 2 при назначенной категории: failed с категорией, уверенностью и обоими шагами', () => {
    const category = step({ choice: ref('beton'), confidence: 0.9 });
    const subcategory = step({ status: 'error', reason: 'invalid_choice' });
    expect(
      failedResultFromItem(
        item({
          status: 'error',
          reason: 'invalid_choice',
          group: ref('beton'),
          category,
          subcategory,
        }),
        DIR,
      ),
    ).toEqual({
      rowKey: 'k1',
      status: 'failed',
      reason: 'invalid_choice',
      categoryCode: 'beton',
      categoryConfidence: 0.9,
      subcategoryCode: null,
      subcategoryConfidence: null,
      subcategorySkipped: null,
      steps: { category, subcategory },
      directoryVersion: DIR,
    });
  });

  it('сбой захода 1: шаг с ошибкой сохраняется, категории нет', () => {
    const category = step({ status: 'error', reason: 'call_failed' });
    expect(
      failedResultFromItem(
        item({
          status: 'error',
          reason: 'call_failed',
          category,
          subcategorySkipped: 'category_not_assigned',
        }),
        DIR,
      ),
    ).toMatchObject({
      status: 'failed',
      reason: 'call_failed',
      categoryCode: null,
      subcategorySkipped: 'category_not_assigned',
      steps: { category, subcategory: null },
    });
  });

  it('строка без шагов (не отправлялась) и не-error — null: пишется голая failed либо итог', () => {
    expect(failedResultFromItem(item({ status: 'error', reason: 'call_failed' }), DIR)).toBeNull();
    expect(failedResultFromItem(item({ status: 'classified' }), DIR)).toBeNull();
  });

  it('resultsFromClassification отдаёт failedResults только для error с шагами', () => {
    const classification = {
      status: 'partial',
      classifier: { directoryVersion: DIR },
      items: [
        item({ rowKey: 'a', status: 'error', reason: 'call_failed' }),
        item({
          rowKey: 'b',
          status: 'error',
          reason: 'invalid_choice',
          group: ref('beton'),
          category: step({ choice: ref('beton'), confidence: 0.9 }),
          subcategory: step({ status: 'error', reason: 'invalid_choice' }),
        }),
      ],
    } as unknown as Classification;
    const { unresolvedRowKeys, failedResults, errorReason } =
      resultsFromClassification(classification);
    expect(unresolvedRowKeys).toEqual(['a', 'b']);
    expect(failedResults.map((r) => r.rowKey)).toEqual(['b']);
    // Причина — у первой строки без итога.
    expect(errorReason).toBe('call_failed');
  });

  it('errorReason: нет строк без итога — null; неверный ответ модели — его причина', () => {
    const none = {
      status: 'ok',
      classifier: { directoryVersion: DIR },
      items: [item({ rowKey: 'a', status: 'unclassified', reason: 'none' })],
    } as unknown as Classification;
    expect(resultsFromClassification(none).errorReason).toBeNull();
    const invalid = {
      status: 'ok',
      classifier: { directoryVersion: DIR },
      items: [
        item({ rowKey: 'a' }),
        item({ rowKey: 'b', status: 'error', reason: 'invalid_choice' }),
        item({ rowKey: 'c', status: 'error', reason: 'missing_answer' }),
      ],
    } as unknown as Classification;
    expect(resultsFromClassification(invalid).errorReason).toBe('invalid_choice');
  });
});

describe('serviceLineResult', () => {
  it('услуга: статус и причина service, категорий и шагов нет', () => {
    expect(serviceLineResult('k')).toEqual({
      rowKey: 'k',
      status: 'service',
      reason: 'service',
      categoryCode: null,
      categoryConfidence: null,
      subcategoryCode: null,
      subcategoryConfidence: null,
      subcategorySkipped: null,
      steps: null,
      directoryVersion: null,
    });
  });
});

describe('prepareRows', () => {
  const line = (name: string, unit: string | null = 'шт', service = false) => ({
    name,
    unit,
    service,
  });

  it('услуги и работы в модель не уходят: итог service сразу, ключ — с признаком услуги', () => {
    const { serviceResults, toClassify } = prepareRows(
      [line('Бетон В25', 'м3'), line('Доставка', 'усл', true), line('Арматура', 'т')],
      new Set(),
    );
    expect(toClassify.map((r) => r.name)).toEqual(['Бетон В25', 'Арматура']);
    expect(serviceResults).toHaveLength(1);
    expect(serviceResults[0]).toMatchObject({
      rowKey: categorizationRowKey({ name: 'Доставка', unit: 'усл', service: true }),
      status: 'service',
    });
    expect(toClassify.map((r) => r.rowKey)).not.toContain(serviceResults[0]!.rowKey);
  });

  it('одинаковые строки (наименование и единица, пробелы по краям не в счёт) уходят один раз', () => {
    const { toClassify } = prepareRows(
      [
        line('Кабель ВВГнг', 'м'),
        line('  Кабель ВВГнг ', ' м '),
        line('Кабель ВВГнг', 'км'),
        line('Кабель ВВГнг', 'м'),
      ],
      new Set(),
    );
    expect(toClassify.map((r) => [r.name, r.unit])).toEqual([
      ['Кабель ВВГнг', 'м'],
      ['Кабель ВВГнг', 'км'],
    ]);
  });

  it('одинаковые услуги — один итог service', () => {
    const { serviceResults, toClassify } = prepareRows(
      [line('Доставка', 'усл', true), line('Доставка', 'усл', true)],
      new Set(),
    );
    expect(serviceResults).toHaveLength(1);
    expect(toClassify).toEqual([]);
  });

  it('ключи, у которых уже есть итог, пропускаются — и среди услуг тоже', () => {
    const done = categorizationRowKey({ name: 'Бетон В25', unit: 'м3', service: false });
    const doneService = categorizationRowKey({ name: 'Доставка', unit: 'усл', service: true });
    const { serviceResults, toClassify } = prepareRows(
      [line('Бетон В25', 'м3'), line('Доставка', 'усл', true), line('Песок', 'м3')],
      new Set([done, doneService]),
    );
    expect(toClassify.map((r) => r.name)).toEqual(['Песок']);
    expect(serviceResults).toEqual([]);
  });

  it('в модель идёт единица как есть (null — без единицы), ключ строки — rowKey входа', () => {
    const { toClassify } = prepareRows([line('Песок', null)], new Set());
    expect(toClassify).toEqual([
      {
        rowKey: categorizationRowKey({ name: 'Песок', unit: null, service: false }),
        name: 'Песок',
        unit: null,
      },
    ]);
  });
});

describe('chunkRows', () => {
  it('части не больше предела запроса (500), порядок сохранён', () => {
    const rows = Array.from({ length: 1201 }, (_, i) => i);
    const chunks = chunkRows(rows);
    expect(chunks.map((c) => c.length)).toEqual([500, 500, 201]);
    expect(chunks.flat()).toEqual(rows);
  });

  it('пусто — частей нет; ровно предел — одна часть', () => {
    expect(chunkRows([])).toEqual([]);
    expect(chunkRows(Array.from({ length: 500 }, (_, i) => i))).toHaveLength(1);
    expect(chunkRows([1, 2, 3], 2)).toEqual([[1, 2], [3]]);
  });
});
