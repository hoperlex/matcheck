/**
 * Сортировщик документа (`classifyRows`) на поддельных клиентах: части по 25,
 * два вызова на документ, проверка ответа на сервере, порог, сбои вызовов,
 * смена версии справочника. Живых вызовов нет (`forbidLiveFetch`).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { CLASSIFICATION_NONE_KEY, ClassificationSchema } from '@matcheck/contracts';
import { OpenRouterCallError } from '../src/domain/sorting/openrouter-endpoint.js';
import { OptionVectorCache } from '../src/domain/sorting/shortlist.js';
import {
  classifyRows,
  questionKey,
  SORTER_DEFAULTS,
  type SorterConfig,
  type SortRowInput,
} from '../src/domain/sorting/sorter.js';
import {
  FakeDecisions,
  FakeEmbeddings,
  forbidLiveFetch,
  testCatalogue,
  testDirectory,
  type AnswerFor,
} from './helpers/sorting-fakes.js';

const CONFIG: SorterConfig = {
  decisionModel: 'perplexity/pplx-decider-v1.2',
  embeddingModel: 'google/gemini-embedding-001',
  shortlistK: 3,
  threshold: 0.6,
  concurrency: 2,
  rowsPerCall: 25,
  debug: false,
};

function rows(n: number, code = 'beton'): SortRowInput[] {
  return Array.from({ length: n }, (_, i) => ({
    rowKey: `sdi:${i + 1}`,
    name: `${code}: позиция ${i + 1}`,
    unit: 'шт',
  }));
}

function setup(answerFor?: AnswerFor) {
  const directory = testDirectory();
  const embeddings = new FakeEmbeddings(directory);
  const decisions = new FakeDecisions(answerFor);
  const cache = new OptionVectorCache();
  const deps = { decisions, embeddings, cache };
  return { directory, embeddings, decisions, cache, deps };
}

beforeEach(() => {
  forbidLiveFetch();
});

describe('classifyRows — вызовы и части', () => {
  it('справочник: 12 действующих вариантов, выключенные и подкатегории выключенной категории не входят', () => {
    const codes = testDirectory().options.map((o) => o.code);
    expect(codes).toEqual([
      'beton',
      'rastvor',
      'armatura',
      'truby',
      'list',
      'ugolok',
      'shveller',
      'balka',
      'bolty',
      'gaiki',
      'shaiby',
      'samorezy',
    ]);
  });

  it('документ до 25 строк при тёплом кэше — ровно два вызова: эмбеддинги и Decisions', async () => {
    const { directory, embeddings, decisions, deps } = setup();
    const cold = await classifyRows(rows(3), directory, CONFIG, deps);
    expect(cold.usage.calls).toBe(3); // + векторизация справочника
    embeddings.calls.length = 0;
    decisions.calls.length = 0;

    const warm = await classifyRows(rows(25), directory, CONFIG, deps);
    expect(warm.usage.calls).toBe(2);
    expect(embeddings.calls).toHaveLength(1);
    expect(embeddings.calls[0]!.input).toHaveLength(25);
    expect(decisions.calls).toHaveLength(1);
    expect(Object.keys(decisions.calls[0]!.questions)).toHaveLength(25);
  });

  it('60 строк — части 25 / 25 / 10, по два вызова на часть; каждая строка ровно один раз, в порядке входа', async () => {
    const { directory, embeddings, decisions, deps } = setup();
    const input = rows(60);
    const result = await classifyRows(input, directory, CONFIG, deps);

    expect(embeddings.rowCalls().map((c) => c.input.length)).toEqual([25, 25, 10]);
    const sizes = decisions.calls
      .map((c) => (c.state as { rows: unknown[] }).rows.length)
      .sort((a, b) => b - a);
    expect(sizes).toEqual([25, 25, 10]);
    expect(result.usage.calls).toBe(1 + 6);

    expect(result.items.map((i) => i.rowKey)).toEqual(input.map((r) => r.rowKey));
    expect(result.items.map((i) => i.n)).toEqual(input.map((_, i) => i + 1));
    expect(new Set(result.items.map((i) => i.rowKey)).size).toBe(60);
    // Вопросы части — только по строкам этой части, номер строки сквозной.
    for (const call of decisions.calls) {
      const ns = (call.state as { rows: { n: number }[] }).rows.map((r) => r.n);
      expect(Object.keys(call.questions)).toEqual(ns.map(questionKey));
    }
    expect(result.summary).toEqual({
      total: 60,
      classified: 60,
      lowConfidence: 0,
      unclassified: 0,
      errors: 0,
    });
  });

  it('state — JSON строк {n, name, unit}; вопрос — шорт-лист строки плюс «нет подходящего»', async () => {
    const { directory, decisions, deps } = setup();
    await classifyRows(
      [
        { rowKey: 'a', name: '  ugolok: Уголок 50х50  ', unit: ' кг ' },
        { rowKey: 'b', name: 'bolty: Болт М12', unit: null },
      ],
      directory,
      CONFIG,
      deps,
    );
    const call = decisions.calls[0]!;
    expect(call.model).toBe(CONFIG.decisionModel);
    expect(call.state).toEqual({
      rows: [
        { n: 1, name: 'ugolok: Уголок 50х50', unit: 'кг' },
        { n: 2, name: 'bolty: Болт М12' },
      ],
    });
    expect(Object.keys(call.questions.r1!.criteria)).toEqual([
      'ugolok',
      'shveller',
      'balka',
      CLASSIFICATION_NONE_KEY,
    ]);
    expect(call.questions.r1!.criteria.ugolok).toBe('МЕТАЛЛОПРОКАТ / УГОЛОК');
    expect(Object.keys(call.questions.r2!.criteria)).toEqual([
      'bolty',
      'gaiki',
      'shaiby',
      CLASSIFICATION_NONE_KEY,
    ]);
    expect(call.questions.r1!.instructions).toContain('n=1');
  });

  it('категория выводится из подкатегории; у категории без подкатегорий group и subgroup — одна запись', async () => {
    const { directory, deps } = setup();
    const result = await classifyRows(
      [
        { rowKey: 'a', name: 'truby: Труба 57х3,5', unit: 'м' },
        { rowKey: 'b', name: 'armatura: Арматура А500С ф12', unit: 'т' },
      ],
      directory,
      CONFIG,
      deps,
    );
    expect(result.items[0]).toMatchObject({
      status: 'classified',
      group: { code: 'metall', name: 'МЕТАЛЛОПРОКАТ' },
      subgroup: { code: 'truby', name: 'ТРУБЫ' },
      confidence: 0.9,
      reason: null,
    });
    expect(result.items[1]).toMatchObject({
      group: { code: 'armatura', name: 'АРМАТУРА' },
      subgroup: { code: 'armatura', name: 'АРМАТУРА' },
    });
    expect(() => ClassificationSchema.parse(result)).not.toThrow();
  });

  it('без шорт-листа (базовая линия) — один вызов, в вопросе весь список и «нет подходящего»', async () => {
    const { directory, embeddings, decisions, deps } = setup();
    const result = await classifyRows(
      rows(2),
      directory,
      { ...CONFIG, embeddingModel: null },
      deps,
    );
    expect(embeddings.calls).toHaveLength(0);
    expect(result.usage.calls).toBe(1);
    expect(Object.keys(decisions.calls[0]!.questions.r1!.criteria)).toHaveLength(13);
    expect(result.classifier).toMatchObject({
      embeddingModel: null,
      shortlistK: 12,
      activeOptions: 12,
    });
  });

  it('параллельность ограничена настройкой', async () => {
    const { directory, deps } = setup();
    let inFlight = 0;
    let peak = 0;
    const decide = deps.decisions.decide.bind(deps.decisions);
    deps.decisions.decide = async (req) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return decide(req);
    };
    await classifyRows(rows(100), directory, { ...CONFIG, concurrency: 2 }, deps);
    expect(peak).toBe(2);
  });
});

describe('classifyRows — проверка ответа', () => {
  it('«нет подходящего» и refusal → «не определено»', async () => {
    const { directory, deps } = setup((key, q) =>
      key === 'r1'
        ? {
            type: 'choice',
            choice: CLASSIFICATION_NONE_KEY,
            probabilities: { [CLASSIFICATION_NONE_KEY]: 0.7, beton: 0.2, rastvor: 0.1 },
          }
        : key === 'r2'
          ? { type: 'refusal' }
          : { type: 'choice', choice: Object.keys(q.criteria)[0], probabilities: {} },
    );
    const result = await classifyRows(rows(3), directory, CONFIG, deps);
    expect(result.items[0]).toMatchObject({
      status: 'unclassified',
      reason: 'none',
      group: null,
      subgroup: null,
      confidence: 0.7,
      alternatives: [
        { subgroupCode: 'beton', confidence: 0.2 },
        { subgroupCode: 'rastvor', confidence: 0.1 },
      ],
    });
    expect(result.items[1]).toMatchObject({
      status: 'unclassified',
      reason: 'refusal',
      confidence: null,
    });
    expect(result.summary.unclassified).toBe(2);
    expect(result.status).toBe('ok');
  });

  it('код вне шорт-листа строки и код вне справочника → ошибка строки, а не чужой код', async () => {
    const { directory, deps } = setup(
      (key) =>
        key === 'r1'
          ? { type: 'choice', choice: 'samorezy', probabilities: { samorezy: 0.99 } } // есть в справочнике, нет в шорт-листе
          : { type: 'choice', choice: 'kraska', probabilities: { kraska: 0.99 } }, // выключена — не вариант
    );
    const result = await classifyRows(rows(2), directory, CONFIG, deps);
    for (const item of result.items) {
      expect(item).toMatchObject({
        status: 'error',
        reason: 'invalid_choice',
        group: null,
        subgroup: null,
      });
    }
    expect(result.summary.errors).toBe(2);
    // Ошибка ответа модели — не сбой вызова: документ «ok», ошибки — в строках.
    expect(result.status).toBe('ok');
  });

  it('пропавшая строка и ответ незнакомого типа → ошибка этой строки; остальные целы', async () => {
    const { directory, decisions, deps } = setup((key, q) =>
      key === 'r2'
        ? { type: 'score', score: 1.2 }
        : {
            type: 'choice',
            choice: Object.keys(q.criteria)[0],
            probabilities: { [Object.keys(q.criteria)[0]!]: 0.95 },
          },
    );
    decisions.drop.add('r1');
    const result = await classifyRows(rows(3), directory, CONFIG, deps);
    expect(result.items.map((i) => [i.status, i.reason])).toEqual([
      ['error', 'missing_answer'],
      ['error', 'unexpected_answer'],
      ['classified', null],
    ]);
  });

  it('порог: ниже — low_confidence с выбранным вариантом; без вероятности — confidence null', async () => {
    const { directory, deps } = setup((key, q) => {
      const first = Object.keys(q.criteria)[0]!;
      if (key === 'r1') return { type: 'choice', choice: first, probabilities: { [first]: 0.55 } };
      if (key === 'r2') return { type: 'choice', choice: first };
      return { type: 'choice', choice: first, confidence: 0.6 };
    });
    const result = await classifyRows(rows(3), directory, CONFIG, deps);
    expect(result.items[0]).toMatchObject({
      status: 'low_confidence',
      reason: 'below_threshold',
      subgroup: { code: 'beton' },
      confidence: 0.55,
    });
    expect(result.items[1]).toMatchObject({
      status: 'low_confidence',
      reason: 'no_confidence',
      confidence: null,
    });
    // Вероятности нет — берётся confidence ответа; порог включительный.
    expect(result.items[2]).toMatchObject({ status: 'classified', confidence: 0.6 });
    expect(result.summary.lowConfidence).toBe(2);
  });

  it('альтернативы — до трёх, по убыванию, без выбранного и без «нет подходящего»', async () => {
    const { directory, deps } = setup(() => ({
      type: 'choice',
      choice: 'beton',
      probabilities: {
        beton: 0.6,
        rastvor: 0.25,
        [CLASSIFICATION_NONE_KEY]: 0.1,
        armatura: 0.05,
      },
    }));
    const result = await classifyRows(rows(1), directory, CONFIG, deps);
    expect(result.items[0]!.alternatives).toEqual([
      { subgroupCode: 'rastvor', confidence: 0.25 },
      { subgroupCode: 'armatura', confidence: 0.05 },
    ]);
  });

  it('пустое наименование — «не определено» без вызова', async () => {
    const { directory, embeddings, decisions, deps } = setup();
    const result = await classifyRows(
      [{ rowKey: 'x', name: '   ', unit: 'шт' }],
      directory,
      CONFIG,
      deps,
    );
    expect(result.items[0]).toMatchObject({ status: 'unclassified', reason: 'empty_name' });
    expect(embeddings.calls).toHaveLength(0);
    expect(decisions.calls).toHaveLength(0);
    expect(result.status).toBe('ok');
  });

  it('повтор rowKey — ошибка вызывающего', async () => {
    const { directory, deps } = setup();
    await expect(
      classifyRows(
        [
          { rowKey: 'a', name: 'x', unit: null },
          { rowKey: 'a', name: 'y', unit: null },
        ],
        directory,
        CONFIG,
        deps,
      ),
    ).rejects.toThrow(/rowKey повторяется/);
  });

  it('пустой справочник — строки с ошибкой directory_empty, документ error', async () => {
    const { embeddings, deps } = setup();
    const empty = testDirectory([]);
    const result = await classifyRows(rows(2), empty, CONFIG, deps);
    expect(result.status).toBe('error');
    expect(result.error?.code).toBe('directory_empty');
    expect(result.items.every((i) => i.reason === 'directory_empty')).toBe(true);
    expect(embeddings.calls).toHaveLength(0);
  });
});

describe('classifyRows — сбои вызовов', () => {
  const httpError = (status: number) =>
    new OpenRouterCallError(
      'decisions',
      'http_error',
      `OpenRouter decisions: HTTP ${status}`,
      status,
      3,
      10,
    );

  it('Decisions одной части упал — строки части call_failed, документ partial, остальные части целы', async () => {
    const { directory, decisions, deps } = setup();
    decisions.failures.push(httpError(429));
    const result = await classifyRows(rows(30), directory, { ...CONFIG, concurrency: 1 }, deps);
    expect(result.status).toBe('partial');
    expect(result.error).toEqual({ code: 'http_error', message: 'OpenRouter decisions: HTTP 429' });
    expect(result.items.slice(0, 25).every((i) => i.reason === 'call_failed')).toBe(true);
    expect(result.items.slice(25).every((i) => i.status === 'classified')).toBe(true);
    expect(result.summary.errors).toBe(25);
  });

  it('векторизация справочника не удалась — все строки call_failed, документ error; следующий запрос пробует снова', async () => {
    const { directory, embeddings, cache, deps } = setup();
    embeddings.failures.push(new Error('fetch failed'));
    const first = await classifyRows(rows(2), directory, CONFIG, deps);
    expect(first.status).toBe('error');
    expect(first.items.every((i) => i.reason === 'call_failed')).toBe(true);
    expect(cache.versionOf(CONFIG.embeddingModel!)).toBeNull();

    const second = await classifyRows(rows(2), directory, CONFIG, deps);
    expect(second.status).toBe('ok');
  });

  it('эмбеддинги строк не той размерности — строки части call_failed', async () => {
    const { directory, embeddings, deps } = setup();
    await classifyRows(rows(1), directory, CONFIG, deps); // тёплый кэш
    embeddings.dimensionsOverride = 5;
    const result = await classifyRows(rows(2), directory, CONFIG, deps);
    expect(result.status).toBe('error');
    expect(result.error?.message).toMatch(/Размерность/);
  });
});

describe('classifyRows — версия справочника и кэш векторов', () => {
  it('длина вектора — часть ключа кэша; запрошенная длина — в теле запроса «Отладки»', async () => {
    const { directory, embeddings, cache, deps } = setup();
    embeddings.dimensions = 768;
    const result = await classifyRows(rows(1), directory, { ...CONFIG, debug: true }, deps);
    const requests = result
      .debug!.calls.filter((c) => c.kind === 'embeddings')
      .map((c) => c.request as { dimensions?: number });
    expect(requests.map((r) => r.dimensions)).toEqual([768, 768]);
    expect(cache.versionOf(CONFIG.embeddingModel!, 768)).toBe(directory.version);
    expect(cache.versionOf(CONFIG.embeddingModel!)).toBeNull();

    // Клиент без длины (длина модели) — свои векторы справочника, не из кэша 768.
    embeddings.dimensions = null;
    const optionCalls = () => embeddings.calls.length - embeddings.rowCalls().length;
    expect(optionCalls()).toBe(1);
    const plain = await classifyRows(rows(1), directory, { ...CONFIG, debug: true }, deps);
    expect(optionCalls()).toBe(2);
    expect(cache.versionOf(CONFIG.embeddingModel!)).toBe(directory.version);
    expect(
      plain.debug!.calls.filter((c) => c.kind === 'embeddings').map((c) => c.request),
    ).not.toContainEqual(expect.objectContaining({ dimensions: expect.anything() }));
  });

  it('тот же справочник — векторы из кэша; правка описания — новая версия и пересчёт', async () => {
    const catalogue = testCatalogue();
    const directory = testDirectory(catalogue);
    const embeddings = new FakeEmbeddings(directory);
    const deps = { decisions: new FakeDecisions(), embeddings, cache: new OptionVectorCache() };

    await classifyRows(rows(1), directory, CONFIG, deps);
    await classifyRows(rows(1), testDirectory(catalogue), CONFIG, deps);
    const optionCalls = () => embeddings.calls.length - embeddings.rowCalls().length;
    expect(optionCalls()).toBe(1);
    expect(deps.cache.versionOf(CONFIG.embeddingModel!)).toBe(directory.version);

    const edited = catalogue.map((c) =>
      c.code === 'beton' ? { ...c, description: 'Товарный бетон, не раствор' } : c,
    );
    const next = testDirectory(edited);
    expect(next.version).not.toBe(directory.version);
    embeddings.setDirectory(next);
    const result = await classifyRows(rows(1), next, CONFIG, deps);
    expect(result.classifier.directoryVersion).toBe(next.version);
    expect(deps.cache.versionOf(CONFIG.embeddingModel!)).toBe(next.version);
    expect(
      embeddings.calls.filter((c) =>
        c.input.includes('БЕТОН, РАСТВОР / БЕТОН. Товарный бетон, не раствор'),
      ),
    ).toHaveLength(1);
    expect(result.usage.calls).toBe(3);
  });

  it('одновременные запросы при пустом кэше — справочник векторизуется один раз', async () => {
    const { directory, embeddings, deps } = setup();
    const [a, b] = await Promise.all([
      classifyRows(rows(1), directory, CONFIG, deps),
      classifyRows(rows(1), directory, CONFIG, deps),
    ]);
    expect(embeddings.calls.length - embeddings.rowCalls().length).toBe(1);
    expect(a.usage.calls + b.usage.calls).toBe(5);
  });

  it('порядок записей и sortOrder версию не меняют', () => {
    const catalogue = testCatalogue();
    const shuffled = [...catalogue].reverse().map((c) => ({ ...c, sortOrder: c.sortOrder + 100 }));
    expect(testDirectory(shuffled).version).toBe(testDirectory(catalogue).version);
  });
});

describe('classifyRows — debug', () => {
  it('без флага поля debug нет', async () => {
    const { directory, deps } = setup();
    const result = await classifyRows(rows(2), directory, CONFIG, deps);
    expect(result).not.toHaveProperty('debug');
  });

  it('с флагом — вызовы (у эмбеддингов без векторов) и шорт-листы с расстояниями', async () => {
    const { directory, deps } = setup();
    const result = await classifyRows(
      rows(2),
      directory,
      { ...CONFIG, debug: true, debugShortlistDepth: 5 },
      deps,
    );
    const debug = result.debug!;
    expect(debug.calls.map((c) => [c.kind, c.purpose, c.chunk])).toEqual([
      ['embeddings', 'options', null],
      ['embeddings', 'rows', 0],
      ['decisions', 'rows', 0],
    ]);
    const rowsCall = debug.calls[1]!;
    expect(rowsCall.response).toEqual({
      model: CONFIG.embeddingModel,
      count: 2,
      dimensions: 12,
      usage: { inputTokens: expect.any(Number), costUsd: 0.000001 },
    });
    expect(JSON.stringify(debug.calls[0]!.response)).not.toMatch(/\[\s*1\s*,\s*0/);
    expect(debug.calls[2]!.servedModel).toBe(CONFIG.decisionModel);
    expect(debug.shortlists).toHaveLength(2);
    expect(debug.shortlists[0]!.options.map((o) => o.code)).toEqual([
      'beton',
      'rastvor',
      'armatura',
      'truby',
      'list',
    ]);
    expect(debug.shortlists[0]!.options[0]!.distance).toBeCloseTo(1 - 1 / Math.sqrt(1.3125), 4);
    // В вопросе — только K вариантов, в «Отладке» — глубже.
    expect(() => ClassificationSchema.parse(result)).not.toThrow();
  });

  it('упавший вызов в debug — с адресом и текстом ошибки', async () => {
    const { directory, decisions, deps } = setup();
    decisions.failures.push(
      new OpenRouterCallError(
        'decisions',
        'http_error',
        'OpenRouter decisions: HTTP 404',
        404,
        1,
        3,
        {
          message: 'Route POST:/api/alpha/decisions not found',
        },
      ),
    );
    const result = await classifyRows(rows(1), directory, { ...CONFIG, debug: true }, deps);
    const failed = result.debug!.calls.find((c) => c.kind === 'decisions')!;
    expect(failed).toMatchObject({
      url: decisions.url,
      httpStatus: 404,
      error: 'OpenRouter decisions: HTTP 404',
      response: { message: 'Route POST:/api/alpha/decisions not found' },
    });
  });
});

describe('SORTER_DEFAULTS', () => {
  it('модели закреплены точными версиями, не ~…-latest', () => {
    expect(SORTER_DEFAULTS.decisionModel).not.toMatch(/latest|~/);
    expect(SORTER_DEFAULTS.embeddingModel).not.toMatch(/latest|~/);
    expect(SORTER_DEFAULTS.rowsPerCall).toBe(25);
    expect(SORTER_DEFAULTS.shortlistK).toBe(8);
  });
});
