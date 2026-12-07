/**
 * Логика замера сортировки (`scripts/sorting-bench-lib.ts`): выборка вразбивку,
 * согласие моделей, xlsx для разметки и обратное чтение, метрики. Без БД и сети.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ExcelJS from 'exceljs';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { CLASSIFICATION_NONE_KEY } from '@matcheck/contracts';
import { OptionVectorCache } from '../src/domain/sorting/shortlist.js';
import { classifyRows, type SorterConfig } from '../src/domain/sorting/sorter.js';
import {
  benchConfigs,
  buildConsensus,
  choiceOf,
  computeMetrics,
  configId,
  configSlug,
  metricsMarkdown,
  parseLabel,
  readLabels,
  stratifiedSample,
  writeLabelingWorkbook,
  type BenchCandidate,
  type BenchConfig,
  type BenchRow,
  type RunResult,
} from '../scripts/sorting-bench-lib.js';
import {
  FakeDecisions,
  FakeEmbeddings,
  forbidLiveFetch,
  testDirectory,
  type AnswerFor,
} from './helpers/sorting-fakes.js';

const tmp = mkdtempSync(join(tmpdir(), 'sorting-bench-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
beforeEach(() => forbidLiveFetch());

function cand(i: number, over: Partial<BenchCandidate> = {}): BenchCandidate {
  return {
    rowKey: `sdi:${i}`,
    sourceDocumentId: `doc-${i}`,
    kind: 'upd',
    supplierKey: `sup-${i}`,
    name: `Позиция ${i}`,
    unit: 'шт',
    h: String(i).padStart(6, '0'),
    ...over,
  };
}

describe('stratifiedSample', () => {
  it('не больше N строк на поставщика и на документ, дубли наименований отброшены', () => {
    const cands = [
      cand(1, { supplierKey: 'A', sourceDocumentId: 'd1' }),
      cand(2, { supplierKey: 'A', sourceDocumentId: 'd1' }),
      cand(3, { supplierKey: 'A', sourceDocumentId: 'd2' }),
      cand(4, { supplierKey: 'A', sourceDocumentId: 'd3' }),
      cand(5, { name: '  позиция   1 ' }),
      cand(6),
    ];
    const sample = stratifiedSample(cands, {
      size: 10,
      perSupplier: 3,
      perDocument: 2,
      minPerKind: 0,
    });
    expect(sample.map((r) => r.rowKey)).toEqual(['sdi:1', 'sdi:2', 'sdi:3', 'sdi:6']);
    expect(sample[0]).not.toHaveProperty('h');
  });

  it('редкий тип документа получает минимум, размер выдержан, порядок — по h', () => {
    const cands = [
      ...Array.from({ length: 200 }, (_, i) => cand(i + 1)),
      ...Array.from({ length: 20 }, (_, i) => cand(1000 + i, { kind: 'os2_transfer' })),
    ];
    const sample = stratifiedSample(cands, {
      size: 50,
      perSupplier: 3,
      perDocument: 2,
      minPerKind: 10,
    });
    expect(sample).toHaveLength(50);
    expect(sample.filter((r) => r.kind === 'os2_transfer')).toHaveLength(10);
    const again = stratifiedSample([...cands].reverse(), {
      size: 50,
      perSupplier: 3,
      perDocument: 2,
      minPerKind: 10,
    });
    expect(again).toEqual(sample);
  });
});

describe('конфигурации', () => {
  it('кандидаты × эмбеддинги + базовая линия на модель; имена каталогов безопасны', () => {
    const configs = benchConfigs({
      decisionModels: ['perplexity/pplx-decider-v1.2', 'typesafe/jev-1.14'],
      embeddingModels: ['google/gemini-embedding-001', 'qwen/qwen3-embedding-8b'],
      k: 8,
      baseline: true,
    });
    expect(configs).toHaveLength(6);
    expect(configs.filter((c) => c.embeddingModel === null)).toHaveLength(2);
    expect(configId(configs[0]!)).toBe(
      'perplexity/pplx-decider-v1.2 | google/gemini-embedding-001 | K=8',
    );
    for (const c of configs) expect(configSlug(c)).toMatch(/^[a-zA-Z0-9.=_-]+$/);
  });
});

// Три конфигурации: A и базовая линия отвечают верно, B на строке 2 выбирает
// второй вариант (расхождение); на строке 3 все говорят «нет подходящего».
const directory = testDirectory();
const ROWS: BenchRow[] = [
  {
    rowKey: 'sdi:1',
    sourceDocumentId: 'd1',
    kind: 'upd',
    supplierKey: 'A',
    name: 'beton: Бетон В25',
    unit: 'м3',
  },
  {
    rowKey: 'sdi:2',
    sourceDocumentId: 'd2',
    kind: 'upd',
    supplierKey: 'B',
    name: 'truby: Труба 57',
    unit: 'м',
  },
  {
    rowKey: 'sdi:3',
    sourceDocumentId: 'd3',
    kind: 'transport_waybill',
    supplierKey: 'C',
    name: 'Перевозка',
    unit: 'рейс',
  },
  {
    rowKey: 'sdi:4',
    sourceDocumentId: 'd4',
    kind: 'upd',
    supplierKey: 'D',
    name: 'bolty: Болт М12',
    unit: 'шт',
  },
];

/** «Модель» узнаёт код по префиксу наименования (`beton: …`); вариант b на строке 2 берёт второй. */
function answerer(variant: 'a' | 'b'): AnswerFor {
  return (key, q, request) => {
    const codes = Object.keys(q.criteria).filter((c) => c !== CLASSIFICATION_NONE_KEY);
    if (key === 'r3') {
      return {
        type: 'choice',
        choice: CLASSIFICATION_NONE_KEY,
        probabilities: { [CLASSIFICATION_NONE_KEY]: 0.8 },
      };
    }
    const n = Number(key.slice(1));
    const name = (request.state as { rows: { n: number; name: string }[] }).rows.find(
      (r) => r.n === n,
    )!.name;
    const target = /^([a-z_]+):/.exec(name)?.[1];
    const ranked =
      target && codes.includes(target) ? [target, ...codes.filter((c) => c !== target)] : codes;
    const choice = variant === 'b' && key === 'r2' ? ranked[1]! : ranked[0]!;
    return { type: 'choice', choice, probabilities: { [choice]: key === 'r4' ? 0.55 : 0.9 } };
  };
}

async function run(config: BenchConfig, repeat: number, variant: 'a' | 'b'): Promise<RunResult> {
  const sorterConfig: SorterConfig = {
    decisionModel: config.decisionModel,
    embeddingModel: config.embeddingModel,
    shortlistK: config.k,
    threshold: 0.6,
    concurrency: 1,
    rowsPerCall: 25,
    debug: true,
    debugShortlistDepth: 5,
  };
  const classification = await classifyRows(
    ROWS.map((r) => ({ rowKey: r.rowKey, name: r.name, unit: r.unit })),
    directory,
    sorterConfig,
    {
      decisions: new FakeDecisions(answerer(variant)),
      embeddings: new FakeEmbeddings(directory),
      cache: new OptionVectorCache(),
    },
  );
  return { config, repeat, classification };
}

const A: BenchConfig = { decisionModel: 'm/a', embeddingModel: 'e/x', k: 3 };
const B: BenchConfig = { decisionModel: 'm/b', embeddingModel: 'e/x', k: 3 };
const BASE: BenchConfig = { decisionModel: 'm/a', embeddingModel: null, k: 0 };

describe('согласие, xlsx и метрики', () => {
  it('полный путь: согласие → xlsx → разметка владельца → метрики', async () => {
    const runs = [
      await run(A, 1, 'a'),
      await run(A, 2, 'a'),
      await run(A, 3, 'b'), // нестабильна на строке 2
      await run(B, 1, 'b'),
      await run(BASE, 1, 'a'),
    ];
    expect(choiceOf(runs[0]!.classification.items[2]!)).toBe(CLASSIFICATION_NONE_KEY);

    const consensus = buildConsensus(ROWS, runs, 2);
    expect(consensus.map((c) => c.agreed)).toEqual([
      'beton',
      null,
      CLASSIFICATION_NONE_KEY,
      'bolty',
    ]);
    expect(consensus.filter((c) => c.spotCheck)).toHaveLength(2);
    expect(consensus[1]!.choices).toEqual({
      [configId(A)]: 'truby',
      [configId(B)]: 'list',
      [configId(BASE)]: 'truby',
    });

    const path = join(tmp, 'labeling.xlsx');
    await writeLabelingWorkbook({ path, directory, consensus, runs });

    // «Владелец» размечает расхождение и исправляет одну из согласных.
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(path);
    const disagreed = wb.getWorksheet('Расхождения')!;
    const header = disagreed.getRow(1).values as unknown[];
    const labelCol = header.indexOf('Верно');
    expect(disagreed.getRow(2).getCell(1).value).toBe('sdi:2');
    expect(disagreed.getRow(2).getCell(labelCol).dataValidation?.type).toBe('list');
    disagreed.getRow(2).getCell(labelCol).value = 'truby — МЕТАЛЛОПРОКАТ / ТРУБЫ';
    const agreed = wb.getWorksheet('Согласные')!;
    const rowOf = (key: string) => {
      let found = 0;
      agreed.eachRow((r, i) => {
        if (r.getCell(1).value === key) found = i;
      });
      return agreed.getRow(found);
    };
    expect(rowOf('sdi:1').getCell(6).value).toBe('beton — БЕТОН, РАСТВОР / БЕТОН');
    rowOf('sdi:1').getCell(6).value = 'rastvor — БЕТОН, РАСТВОР / РАСТВОР';
    const options = wb.getWorksheet('Варианты')!;
    expect(options.rowCount).toBe(1 + directory.options.length + 1);
    await wb.xlsx.writeFile(path);

    const labels = await readLabels({ path, directory, consensus });
    expect(Object.fromEntries(labels.byRow)).toEqual({
      'sdi:1': 'rastvor',
      'sdi:2': 'truby',
      'sdi:3': CLASSIFICATION_NONE_KEY,
      'sdi:4': 'bolty',
    });
    const spotIsRow1 = consensus.find((c) => c.row.rowKey === 'sdi:1')!.spotCheck;
    expect(labels.spotCheckErrors).toEqual(spotIsRow1 ? ['sdi:1'] : []);

    const metrics = computeMetrics({ runs, labels: labels.byRow, directory });
    const a = metrics.find((m) => m.config === configId(A))!;
    // A #1: beton≠rastvor, truby=truby, none=none, bolty=bolty → 3/4; категория beton ~ rastvor — одна.
    expect(a.accuracySubgroup).toBe(0.75);
    expect(a.accuracyGroup).toBe(1);
    expect(a.noneRate).toBe(0.25);
    expect(a.repeats).toBe(3);
    expect(a.repeatability).toBe(0.75);
    // Порог 0.6: строка 4 (0.55) не покрыта; из покрытых 2 строк (1, 2) верна одна.
    expect(a.byThreshold.find((t) => t.threshold === 0.6)).toEqual({
      threshold: 0.6,
      coverage: 0.5,
      precision: 0.5,
    });
    // Эталон rastvor — второй в шорт-листе строки 1 → K=3 попадает; K глубже записанного — неизвестно.
    expect(a.shortlistHit.find((s) => s.k === 3)!.hit).toBe(1);
    expect(a.shortlistHit.find((s) => s.k === 8)!.hit).toBeNull();
    const base = metrics.find((m) => m.config === configId(BASE))!;
    expect(base.shortlistHit).toEqual([]);
    expect(base.repeatability).toBeNull();

    const md = metricsMarkdown(metrics, labels);
    expect(md).toContain('| Конфигурация |');
    expect(md).toContain(configId(B));
  });

  it('parseLabel: код до « — », ручной ввод кода, пусто', () => {
    expect(parseLabel('beton — БЕТОН, РАСТВОР / БЕТОН')).toBe('beton');
    expect(parseLabel(' truby ')).toBe('truby');
    expect(parseLabel(null)).toBeNull();
    expect(parseLabel({ richText: [{ text: 'list — X' }] })).toBe('list');
  });
});
