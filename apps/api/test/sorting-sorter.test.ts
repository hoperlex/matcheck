/**
 * Сортировщик документа в два захода (`classifyRows`, план
 * `temp/material-groups/plan-two-pass.md`, ред. 3) на поддельном клиенте Decisions:
 * справочник в два уровня, вызовы по заходам и частям, правила назначения категории и
 * подкатегории (отсечка, порог, кандидат, «нет подходящего»), итог строки и документа,
 * сбои вызовов, версия справочника, `debug`. Живых вызовов нет (`forbidLiveFetch`).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  CLASSIFICATION_NONE_KEY,
  ClassificationSchema,
  type Classification,
  type ClassificationItem,
} from '@matcheck/contracts';
import { OpenRouterCallError } from '../src/domain/sorting/openrouter-endpoint.js';
import {
  classifyRows,
  questionKey,
  SORTER_DEFAULTS,
  type SorterConfig,
  type SortRowInput,
} from '../src/domain/sorting/sorter.js';
import {
  answerByName,
  confident,
  FakeDecisions,
  forbidLiveFetch,
  passOf,
  testCatalogue,
  testDirectory,
  type AnswerFor,
  type Question,
} from './helpers/sorting-fakes.js';

const NONE = CLASSIFICATION_NONE_KEY;

const CONFIG: SorterConfig = {
  decisionModel: 'perplexity/pplx-decider-v1.2',
  thresholds: {
    category: { floor: 0.02, lowConfidence: 0.6 },
    subcategory: { floor: 0.02, lowConfidence: 0.6 },
  },
  concurrency: 2,
  rowsPerCall: 25,
  debug: false,
};

const withThresholds = (
  category: Partial<SorterConfig['thresholds']['category']>,
  subcategory: Partial<SorterConfig['thresholds']['subcategory']> = {},
): SorterConfig => ({
  ...CONFIG,
  thresholds: {
    category: { ...CONFIG.thresholds.category, ...category },
    subcategory: { ...CONFIG.thresholds.subcategory, ...subcategory },
  },
});

/** Строки `<код>: позиция i`: ответ по умолчанию ведёт строку к этому коду. */
function rows(n: number, code = 'beton'): SortRowInput[] {
  return Array.from({ length: n }, (_, i) => ({
    rowKey: `sdi:${i + 1}`,
    name: `${code}: позиция ${i + 1}`,
    unit: 'шт',
  }));
}

const row = (rowKey: string, name: string, unit: string | null = 'шт'): SortRowInput => ({
  rowKey,
  name,
  unit,
});

/** Ответы по ключу строки и заходу; чего нет в сценарии — по наименованию (`answerByName`). */
type Scripted = Record<
  string,
  Partial<Record<'category' | 'subcategory', unknown | ((q: Question) => unknown)>>
>;

function setup(script: Scripted = {}) {
  const directory = testDirectory();
  const byName = answerByName(directory);
  const answerFor: AnswerFor = (key, q, request) => {
    const scripted = script[key]?.[passOf(q)];
    if (scripted === undefined) return byName(key, q, request);
    return typeof scripted === 'function' ? (scripted as (q: Question) => unknown)(q) : scripted;
  };
  const decisions = new FakeDecisions(answerFor);
  return { directory, decisions, deps: { decisions } };
}

/** Классификация + проверка схемы блока (контракт ответа). */
async function classify(
  input: readonly SortRowInput[],
  config: SorterConfig,
  env: ReturnType<typeof setup>,
): Promise<Classification> {
  const result = await classifyRows(input, env.directory, config, env.deps);
  expect(() => ClassificationSchema.parse(result)).not.toThrow();
  return result;
}

const choice = (code: string, probabilities?: Record<string, number>, confidence?: number) => ({
  type: 'choice',
  choice: code,
  ...(probabilities ? { probabilities } : {}),
  ...(confidence !== undefined ? { confidence } : {}),
});

beforeEach(() => {
  forbidLiveFetch();
});

// ───────────────────────────── справочник ─────────────────────────────

describe('справочник в два уровня', () => {
  it('категории — включённые, в порядке справочника; подкатегории — только включённые', () => {
    const d = testDirectory();
    expect(d.categories.map((c) => [c.code, c.subcategories.map((s) => s.code)])).toEqual([
      ['beton_rastvor', ['beton', 'rastvor']],
      ['armatura', []],
      ['metall', ['truby', 'list', 'ugolok', 'shveller', 'balka']],
      ['kirpich', []],
      ['krepezh', ['bolty', 'gaiki', 'shaiby', 'samorezy']],
    ]);
    expect(d.subcategoryCount).toBe(11);
    expect(d.categoryByCode.get('metall')!.text).toBe('МЕТАЛЛОПРОКАТ');
    expect(d.categoryByCode.get('metall')!.subcategories[2]!.text).toBe('УГОЛОК');
  });

  it('описание — в тексте варианта на обоих уровнях', () => {
    const catalogue = testCatalogue().map((c) =>
      c.code === 'metall'
        ? { ...c, description: 'Сталь проката' }
        : c.code === 'truby'
          ? { ...c, description: 'Трубы стальные' }
          : c,
    );
    const metall = testDirectory(catalogue).categoryByCode.get('metall')!;
    expect(metall.text).toBe('МЕТАЛЛОПРОКАТ. Сталь проката');
    expect(metall.subcategories[0]!.text).toBe('ТРУБЫ. Трубы стальные');
  });

  it('версия меняется при правке названия категории, подкатегории и включении подкатегории', () => {
    const catalogue = testCatalogue();
    const base = testDirectory(catalogue).version;
    const edit = (code: string, over: object) =>
      testDirectory(catalogue.map((c) => (c.code === code ? { ...c, ...over } : c))).version;
    expect(edit('metall', { name: 'МЕТАЛЛ' })).not.toBe(base);
    expect(edit('truby', { name: 'ТРУБА' })).not.toBe(base);
    expect(edit('smes_old', { isActive: true })).not.toBe(base);
    expect(edit('kirpich_old', { isActive: true })).not.toBe(base);
    expect(edit('metall', { description: 'Сталь' })).not.toBe(base);
  });

  it('порядок записей и sortOrder версию не меняют', () => {
    const catalogue = testCatalogue();
    const shuffled = [...catalogue].reverse().map((c) => ({ ...c, sortOrder: c.sortOrder + 100 }));
    expect(testDirectory(shuffled).version).toBe(testDirectory(catalogue).version);
  });
});

// ───────────────────────────── вызовы и части ─────────────────────────────

describe('classifyRows — заходы и вызовы', () => {
  it('категория без подкатегорий — один вызов, заход 2 пропущен (no_subcategories), итог «уверенно»', async () => {
    const env = setup();
    const result = await classify([row('a', 'armatura: Арматура А500С ф12', 'т')], CONFIG, env);
    expect(env.decisions.calls).toHaveLength(1);
    expect(result.usage).toMatchObject({ calls: 1, callsByPass: { category: 1, subcategory: 0 } });
    expect(result.items[0]).toMatchObject({
      status: 'classified',
      reason: null,
      group: { code: 'armatura', name: 'АРМАТУРА' },
      subgroup: null,
      subcategory: null,
      subcategorySkipped: 'no_subcategories',
      category: { status: 'classified', choice: { code: 'armatura' }, confidence: 0.9 },
    });
  });

  it('категория с подкатегориями — два вызова; в заходе 2 только подкатегории своей категории и строки захода 2 с теми же n', async () => {
    const env = setup();
    const result = await classify(
      [
        row('a', 'armatura: Арматура', 'т'),
        row('b', 'ugolok: Уголок 50х50', 'кг'),
        row('c', 'bolty: Болт М12', null),
      ],
      CONFIG,
      env,
    );
    expect(env.decisions.calls).toHaveLength(2);
    const [pass1, pass2] = env.decisions.calls;
    expect(Object.keys(pass1!.questions)).toEqual(['r1', 'r2', 'r3']);
    expect(Object.keys(pass1!.questions.r1!.criteria)).toEqual([
      'beton_rastvor',
      'armatura',
      'metall',
      'kirpich',
      'krepezh',
      NONE,
    ]);
    expect(pass1!.questions.r1!.instructions).toContain('n=1');

    expect(pass2!.state).toEqual({
      rows: [
        { n: 2, name: 'ugolok: Уголок 50х50', unit: 'кг' },
        { n: 3, name: 'bolty: Болт М12' },
      ],
    });
    expect(Object.keys(pass2!.questions)).toEqual(['r2', 'r3']);
    expect(Object.keys(pass2!.questions.r2!.criteria)).toEqual([
      'truby',
      'list',
      'ugolok',
      'shveller',
      'balka',
      NONE,
    ]);
    expect(Object.keys(pass2!.questions.r3!.criteria)).toEqual([
      'bolty',
      'gaiki',
      'shaiby',
      'samorezy',
      NONE,
    ]);
    expect(pass2!.questions.r2!.instructions).toContain('"МЕТАЛЛОПРОКАТ"');
    expect(pass2!.questions.r2!.instructions).toContain('n=2');

    expect(result.items[1]).toMatchObject({
      status: 'classified',
      group: { code: 'metall', name: 'МЕТАЛЛОПРОКАТ' },
      subgroup: { code: 'ugolok', name: 'УГОЛОК' },
      subcategorySkipped: null,
      subcategory: { status: 'classified', choice: { code: 'ugolok' }, confidence: 0.9 },
    });
    expect(result.usage).toMatchObject({ calls: 2, callsByPass: { category: 1, subcategory: 1 } });
  });

  it('state захода 1 — все строки части {n, name, unit}, наименование и единица без пробелов по краям', async () => {
    const env = setup();
    await classify(
      [row('a', '  ugolok: Уголок  ', ' кг '), row('b', 'bolty: Болт', null)],
      CONFIG,
      env,
    );
    expect(env.decisions.calls[0]!.state).toEqual({
      rows: [
        { n: 1, name: 'ugolok: Уголок', unit: 'кг' },
        { n: 2, name: 'bolty: Болт' },
      ],
    });
    expect(env.decisions.calls[0]!.model).toBe(CONFIG.decisionModel);
  });

  it('в части нет строк для захода 2 — второго вызова нет; категория со всеми выключенными подкатегориями — без захода 2', async () => {
    const env = setup();
    const result = await classify(
      [row('a', 'armatura: Арматура'), row('b', 'kirpich: Кирпич М150')],
      CONFIG,
      env,
    );
    expect(env.decisions.calls).toHaveLength(1);
    expect(result.items.map((i) => [i.group?.code, i.subcategorySkipped])).toEqual([
      ['armatura', 'no_subcategories'],
      ['kirpich', 'no_subcategories'],
    ]);
  });

  it('26 строк — две части, на каждую по два захода; каждая строка ровно один раз, в порядке входа', async () => {
    const env = setup();
    const input = rows(26, 'truby');
    const result = await classify(input, CONFIG, env);
    expect(env.decisions.callsOf('category').map((c) => Object.keys(c.questions).length)).toEqual(
      expect.arrayContaining([25, 1]),
    );
    expect(env.decisions.callsOf('subcategory')).toHaveLength(2);
    expect(result.usage).toMatchObject({ calls: 4, callsByPass: { category: 2, subcategory: 2 } });
    expect(result.items.map((i) => i.rowKey)).toEqual(input.map((r) => r.rowKey));
    expect(result.items.map((i) => i.n)).toEqual(input.map((_, i) => i + 1));
    for (const call of env.decisions.calls) {
      const ns = (call.state as { rows: { n: number }[] }).rows.map((r) => r.n);
      expect(Object.keys(call.questions)).toEqual(ns.map(questionKey));
    }
    expect(result.summary).toEqual({
      total: 26,
      classified: 26,
      lowConfidence: 0,
      unclassified: 0,
      errors: 0,
    });
  });

  it('параллельность ограничена настройкой; внутри части заходы идут друг за другом', async () => {
    const env = setup();
    let inFlight = 0;
    let peak = 0;
    const decide = env.decisions.decide.bind(env.decisions);
    env.decisions.decide = async (req) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return decide(req);
    };
    const result = await classify(rows(100, 'truby'), { ...CONFIG, concurrency: 2 }, env);
    expect(peak).toBe(2);
    expect(result.usage.calls).toBe(8);
  });

  it('пустое наименование — «не определено» без вызова, шагов нет; документ ok', async () => {
    const env = setup();
    const result = await classify([row('x', '   ')], CONFIG, env);
    expect(env.decisions.calls).toHaveLength(0);
    expect(result.items[0]).toEqual({
      rowKey: 'x',
      n: 1,
      text: '',
      unit: 'шт',
      status: 'unclassified',
      reason: 'empty_name',
      group: null,
      subgroup: null,
      category: null,
      subcategory: null,
      subcategorySkipped: null,
    });
    expect(result.status).toBe('ok');
    expect(result.usage).toMatchObject({ calls: 0, callsByPass: { category: 0, subcategory: 0 } });
  });

  it('classifier — модель, версия, числа категорий и подкатегорий, пороги обоих заходов', async () => {
    const env = setup();
    const config = withThresholds(
      { floor: 0.05, lowConfidence: 0.7 },
      { floor: 0.1, lowConfidence: 0.8 },
    );
    const result = await classify(rows(1), config, env);
    expect(result.classifier).toEqual({
      service: 'openrouter_decisions',
      decisionModel: CONFIG.decisionModel,
      directoryVersion: env.directory.version,
      categories: 5,
      subcategories: 11,
      thresholds: {
        category: { floor: 0.05, lowConfidence: 0.7 },
        subcategory: { floor: 0.1, lowConfidence: 0.8 },
      },
    });
  });

  it('повтор rowKey и порог вне 0..1 — ошибка вызывающего; пара «отсечка выше порога» — не ошибка', async () => {
    const env = setup();
    await expect(
      classifyRows([row('a', 'x'), row('a', 'y')], env.directory, CONFIG, env.deps),
    ).rejects.toThrow(/rowKey повторяется/);
    await expect(
      classifyRows([row('a', 'x')], env.directory, withThresholds({ floor: 1.2 }), env.deps),
    ).rejects.toThrow(/thresholds.category/);
    const inverted = await classify(
      [row('a', 'truby: Труба')],
      withThresholds({ floor: 0.7, lowConfidence: 0.3 }),
      env,
    );
    expect(inverted.items[0]!.status).toBe('classified');
  });
});

// ───────────────────────────── заход 1 ─────────────────────────────

describe('заход 1 — категория', () => {
  it('лучшая категория ниже порога, но не ниже отсечки → «низкая уверенность», заход 2 идёт', async () => {
    const env = setup({
      r1: { category: choice('metall', { metall: 0.45, krepezh: 0.35, [NONE]: 0.2 }) },
    });
    const result = await classify([row('a', 'truby: Труба')], CONFIG, env);
    expect(result.items[0]).toMatchObject({
      status: 'low_confidence',
      reason: 'below_threshold',
      group: { code: 'metall' },
      subgroup: { code: 'truby' },
      category: {
        status: 'low_confidence',
        reason: 'below_threshold',
        confidence: 0.45,
        candidate: null,
        alternatives: [{ code: 'krepezh', confidence: 0.35 }],
        noneConfidence: 0.2,
      },
    });
    expect(env.decisions.calls).toHaveLength(2);
  });

  it('модель выбрала «нет подходящего», лучшая категория ≥ отсечки → назначена, none_preferred, заход 2 идёт', async () => {
    const env = setup({
      r1: { category: choice(NONE, { [NONE]: 0.8, metall: 0.15, beton_rastvor: 0.05 }) },
    });
    const result = await classify([row('a', 'truby: Труба')], CONFIG, env);
    expect(result.items[0]).toMatchObject({
      status: 'low_confidence',
      reason: 'none_preferred',
      group: { code: 'metall' },
      category: {
        status: 'low_confidence',
        reason: 'none_preferred',
        choice: { code: 'metall', name: 'МЕТАЛЛОПРОКАТ' },
        confidence: 0.15,
        alternatives: [{ code: 'beton_rastvor', confidence: 0.05 }],
        noneConfidence: 0.8,
      },
    });
    expect(env.decisions.calls).toHaveLength(2);
  });

  it('none_preferred — «низкая уверенность» даже при вероятности выше порога', async () => {
    const env = setup({ r1: { category: choice(NONE, { [NONE]: 0.2, metall: 0.7 }) } });
    const result = await classify([row('a', 'truby: Труба')], CONFIG, env);
    expect(result.items[0]!.category).toMatchObject({
      status: 'low_confidence',
      reason: 'none_preferred',
      confidence: 0.7,
    });
  });

  it('лучшая категория ниже отсечки → «не определено», below_floor, кандидат с вероятностью, заход 2 не идёт', async () => {
    const env = setup({
      r1: { category: choice(NONE, { [NONE]: 0.97, metall: 0.015, krepezh: 0.015 }) },
    });
    const result = await classify([row('a', 'Доставка')], CONFIG, env);
    expect(result.items[0]).toEqual(
      expect.objectContaining({
        status: 'unclassified',
        reason: 'below_floor',
        group: null,
        subgroup: null,
        subcategory: null,
        subcategorySkipped: 'category_not_assigned',
        category: {
          status: 'unclassified',
          reason: 'below_floor',
          choice: null,
          confidence: null,
          // Равенство — первая в порядке справочника.
          candidate: { code: 'metall', name: 'МЕТАЛЛОПРОКАТ', confidence: 0.015 },
          alternatives: [{ code: 'krepezh', confidence: 0.015 }],
          noneConfidence: 0.97,
        },
      }),
    );
    expect(env.decisions.calls).toHaveLength(1);
  });

  it('отказ → «не определено», refusal', async () => {
    const env = setup({ r1: { category: { type: 'refusal' } } });
    const result = await classify([row('a', 'truby: Труба')], CONFIG, env);
    expect(result.items[0]).toMatchObject({
      status: 'unclassified',
      reason: 'refusal',
      subcategorySkipped: 'category_not_assigned',
      category: { status: 'unclassified', reason: 'refusal', choice: null, noneConfidence: null },
    });
    expect(env.decisions.calls).toHaveLength(1);
  });

  it('без probabilities и confidence: категория → назначена, no_confidence; «нет подходящего» → none', async () => {
    const env = setup({
      r1: { category: choice('armatura') },
      r2: { category: choice(NONE) },
    });
    const result = await classify([row('a', 'Арматура'), row('b', 'Доставка')], CONFIG, env);
    expect(result.items[0]).toMatchObject({
      status: 'low_confidence',
      reason: 'no_confidence',
      group: { code: 'armatura' },
      category: { status: 'low_confidence', reason: 'no_confidence', confidence: null },
    });
    expect(result.items[1]).toMatchObject({
      status: 'unclassified',
      reason: 'none',
      category: { status: 'unclassified', reason: 'none', choice: null, candidate: null },
    });
  });

  it('без probabilities, с confidence: 0,6 → «уверенно» 0,6; 0,01 → below_floor', async () => {
    const env = setup({
      r1: { category: choice('armatura', undefined, 0.6) },
      r2: { category: choice('armatura', undefined, 0.01) },
    });
    const result = await classify([row('a', 'Арматура'), row('b', 'Арматура')], CONFIG, env);
    expect(result.items[0]).toMatchObject({
      status: 'classified',
      category: { confidence: 0.6 },
    });
    expect(result.items[1]).toMatchObject({
      status: 'unclassified',
      reason: 'below_floor',
      category: { candidate: { code: 'armatura', confidence: 0.01 } },
    });
  });

  it('равенство вероятностей двух категорий → первая в порядке справочника', async () => {
    const env = setup({
      r1: { category: choice('krepezh', { krepezh: 0.45, metall: 0.45, [NONE]: 0.1 }) },
    });
    const result = await classify([row('a', 'Болт')], CONFIG, env);
    expect(result.items[0]!.group).toEqual({ code: 'metall', name: 'МЕТАЛЛОПРОКАТ' });
  });

  it('ключ вне вопроса в probabilities не учитывается; probabilities: {} — как ответ без вероятностей', async () => {
    const env = setup({
      r1: { category: choice('armatura', { armatura: 0.3, truby: 0.65, chuzhoy: 0.05 }) },
      r2: { category: choice('armatura', {}) },
      r3: { category: choice('armatura', {}, 0.7) },
    });
    const result = await classify(
      [row('a', 'Арматура'), row('b', 'Арматура'), row('c', 'Арматура')],
      CONFIG,
      env,
    );
    expect(result.items[0]).toMatchObject({
      group: { code: 'armatura' },
      category: { confidence: 0.3, reason: 'below_threshold', alternatives: [] },
    });
    expect(result.items[1]).toMatchObject({
      category: { reason: 'no_confidence', alternatives: [] },
    });
    expect(result.items[2]).toMatchObject({ status: 'classified', category: { confidence: 0.7 } });
  });

  it('выбранной категории нет в probabilities — её вероятность из confidence', async () => {
    const env = setup({
      r1: { category: choice('armatura', { kirpich: 0.05, [NONE]: 0.05 }, 0.9) },
      r2: { category: choice('armatura', { kirpich: 0.01, [NONE]: 0.99 }, 0.9) },
    });
    const result = await classify([row('a', 'Арматура'), row('b', 'Арматура')], CONFIG, env);
    expect(result.items[0]).toMatchObject({
      status: 'classified',
      group: { code: 'armatura' },
      category: { confidence: 0.9, alternatives: [{ code: 'kirpich', confidence: 0.05 }] },
    });
    expect(result.items[1]).toMatchObject({
      status: 'classified',
      group: { code: 'armatura' },
      category: { confidence: 0.9, noneConfidence: 0.99 },
    });
  });

  it('отсечка 0: все категории 0, «нет подходящего» 1 → не назначена, none', async () => {
    const zeros = Object.fromEntries(
      ['beton_rastvor', 'armatura', 'metall', 'kirpich', 'krepezh'].map((c) => [c, 0]),
    );
    const env = setup({ r1: { category: choice(NONE, { ...zeros, [NONE]: 1 }) } });
    const result = await classify([row('a', 'Доставка')], withThresholds({ floor: 0 }), env);
    expect(result.items[0]).toMatchObject({
      status: 'unclassified',
      reason: 'none',
      category: { choice: null, candidate: null, noneConfidence: 1 },
    });
  });

  it('выбрана категория с известной p = 0 → below_floor, кандидат — она же с 0 (при отсечке 0 тоже)', async () => {
    const env = setup({ r1: { category: choice('armatura', { armatura: 0, [NONE]: 1 }) } });
    const result = await classify([row('a', 'Арматура')], withThresholds({ floor: 0 }), env);
    expect(result.items[0]).toMatchObject({
      status: 'unclassified',
      reason: 'below_floor',
      category: { choice: null, candidate: { code: 'armatura', confidence: 0 } },
    });
  });

  it('choice не из вопроса при наличии probabilities → error / invalid_choice; заход 2 не идёт', async () => {
    const env = setup({
      r1: { category: choice('truby', { truby: 0.9, metall: 0.1 }) }, // подкатегория — не вариант захода 1
      r2: { category: choice('otdelka', { otdelka: 0.99 }) }, // выключенная категория
    });
    const result = await classify([row('a', 'Труба'), row('b', 'Краска')], CONFIG, env);
    for (const item of result.items) {
      expect(item).toMatchObject({
        status: 'error',
        reason: 'invalid_choice',
        group: null,
        subgroup: null,
        subcategory: null,
        subcategorySkipped: 'category_not_assigned',
        category: { status: 'error', reason: 'invalid_choice', choice: null },
      });
    }
    expect(env.decisions.calls).toHaveLength(1);
    // Неверный ответ модели — не сбой вызова: документ ok.
    expect(result.status).toBe('ok');
  });

  it('границы сравниваются до округления: 0,01996 < отсечки 0,02, 0,02 — назначена; 0,59996 < порога 0,6, 0,6 — «уверенно»', async () => {
    const at = (p: number) => ({ category: choice('armatura', { armatura: p, [NONE]: 1 - p }) });
    const env = setup({ r1: at(0.01996), r2: at(0.02), r3: at(0.59996), r4: at(0.6) });
    const result = await classify(
      ['a', 'b', 'c', 'd'].map((k) => row(k, 'Арматура')),
      CONFIG,
      env,
    );
    expect(result.items.map((i) => [i.status, i.reason])).toEqual([
      ['unclassified', 'below_floor'],
      ['low_confidence', 'below_threshold'],
      ['low_confidence', 'below_threshold'],
      ['classified', null],
    ]);
    // Округление — только в ответе.
    expect(result.items[0]!.category!.candidate!.confidence).toBe(0.02);
    expect(result.items[2]!.category!.confidence).toBe(0.6);
  });

  it('альтернативы — до трёх, по убыванию, без назначенного и «нет подходящего»', async () => {
    const env = setup({
      r1: {
        category: choice('metall', {
          metall: 0.5,
          krepezh: 0.2,
          [NONE]: 0.15,
          beton_rastvor: 0.08,
          armatura: 0.05,
          kirpich: 0.02,
        }),
      },
    });
    const result = await classify([row('a', 'truby: Труба')], CONFIG, env);
    expect(result.items[0]!.category!.alternatives).toEqual([
      { code: 'krepezh', confidence: 0.2 },
      { code: 'beton_rastvor', confidence: 0.08 },
      { code: 'armatura', confidence: 0.05 },
    ]);
  });
});

// ───────────────────────────── заход 2 ─────────────────────────────

describe('заход 2 — подкатегория', () => {
  it('«нет подходящего», отказ, ниже отсечки → только категория; итог по категории', async () => {
    const env = setup({
      r1: { subcategory: choice(NONE, { [NONE]: 0.7, truby: 0.2, list: 0.1 }) },
      r2: { subcategory: { type: 'refusal' } },
      r3: { subcategory: choice('list', { list: 0.05, [NONE]: 0.95 }) },
    });
    const result = await classify(
      ['a', 'b', 'c'].map((k) => row(k, 'truby: Кран шаровой')),
      withThresholds({}, { floor: 0.1 }),
      env,
    );
    expect(result.items[0]).toMatchObject({
      status: 'classified',
      reason: null,
      group: { code: 'metall' },
      subgroup: null,
      subcategory: {
        status: 'unclassified',
        reason: 'none',
        choice: null,
        noneConfidence: 0.7,
        alternatives: [
          { code: 'truby', confidence: 0.2 },
          { code: 'list', confidence: 0.1 },
        ],
      },
    });
    expect(result.items[1]).toMatchObject({
      status: 'classified',
      subgroup: null,
      subcategory: { status: 'unclassified', reason: 'refusal' },
    });
    expect(result.items[2]).toMatchObject({
      status: 'classified',
      reason: null,
      subgroup: null,
      subcategory: {
        status: 'unclassified',
        reason: 'below_floor',
        choice: null,
        confidence: null,
        candidate: { code: 'list', name: 'ЛИСТ', confidence: 0.05 },
      },
    });
  });

  it('ниже порога → «низкая уверенность»; без вероятности → no_confidence', async () => {
    const env = setup({
      r1: { subcategory: choice('list', { list: 0.4, truby: 0.35, [NONE]: 0.25 }) },
      r2: { subcategory: choice('list') },
    });
    const result = await classify([row('a', 'truby: Лист'), row('b', 'truby: Лист')], CONFIG, env);
    expect(result.items[0]).toMatchObject({
      status: 'low_confidence',
      reason: 'below_threshold',
      subgroup: { code: 'list', name: 'ЛИСТ' },
      subcategory: {
        confidence: 0.4,
        alternatives: [{ code: 'truby', confidence: 0.35 }],
        noneConfidence: 0.25,
      },
    });
    expect(result.items[1]).toMatchObject({
      status: 'low_confidence',
      reason: 'no_confidence',
      subgroup: { code: 'list' },
      subcategory: { confidence: null },
    });
  });

  it('подкатегория — выбор модели, а не наибольшая вероятность', async () => {
    const env = setup({ r1: { subcategory: choice('list', { list: 0.3, truby: 0.5 }, 0.3) } });
    const result = await classify([row('a', 'truby: Лист')], CONFIG, env);
    expect(result.items[0]!.subgroup).toEqual({ code: 'list', name: 'ЛИСТ' });
  });

  it('категория и подкатегория «низкие» с разными причинами → причина строки — категории', async () => {
    const env = setup({
      r1: {
        category: choice(NONE, { [NONE]: 0.6, metall: 0.4 }),
        subcategory: choice('list', { list: 0.3, [NONE]: 0.7 }),
      },
    });
    const result = await classify([row('a', 'Лист')], CONFIG, env);
    expect(result.items[0]).toMatchObject({
      status: 'low_confidence',
      reason: 'none_preferred',
      category: { reason: 'none_preferred' },
      subcategory: { reason: 'below_threshold' },
    });
  });

  it('категория «уверенно», подкатегория «низкая» → итог «низкая уверенность» с причиной подкатегории', async () => {
    const env = setup({ r1: { subcategory: choice('list', { list: 0.5, [NONE]: 0.5 }) } });
    const result = await classify([row('a', 'truby: Лист')], CONFIG, env);
    expect(result.items[0]).toMatchObject({ status: 'low_confidence', reason: 'below_threshold' });
  });

  it('отсечка 0: выбор модели с p = 0 → не определена, below_floor, кандидат с 0', async () => {
    const env = setup({ r1: { subcategory: choice('list', { list: 0, [NONE]: 1 }) } });
    const result = await classify([row('a', 'truby: Лист')], withThresholds({}, { floor: 0 }), env);
    expect(result.items[0]).toMatchObject({
      status: 'classified',
      subgroup: null,
      subcategory: { reason: 'below_floor', candidate: { code: 'list', confidence: 0 } },
    });
  });

  it('код подкатегории другой категории → error / invalid_choice, категория сохраняется', async () => {
    const env = setup({ r1: { subcategory: choice('bolty', { bolty: 0.9 }) } });
    const result = await classify([row('a', 'truby: Труба')], CONFIG, env);
    expect(result.items[0]).toMatchObject({
      status: 'error',
      reason: 'invalid_choice',
      group: { code: 'metall' },
      subgroup: null,
      category: { status: 'classified' },
      subcategory: { status: 'error', reason: 'invalid_choice' },
    });
    expect(result.status).toBe('ok');
  });

  it('пороги заходов действуют раздельно', async () => {
    const answers = {
      category: choice('metall', { metall: 0.5, [NONE]: 0.5 }),
      subcategory: choice('truby', { truby: 0.5, [NONE]: 0.5 }),
    };
    const env = setup({ r1: answers, r2: answers });
    // Порог категории 0,4 — категория «уверенно»; порог подкатегории 0,6 — подкатегория «низкая».
    const loose = await classify(
      [row('a', 'Труба')],
      withThresholds({ lowConfidence: 0.4 }, { lowConfidence: 0.6 }),
      env,
    );
    expect(loose.items[0]).toMatchObject({
      category: { status: 'classified' },
      subcategory: { status: 'low_confidence' },
    });
    // Отсечка подкатегории 0,55 — подкатегория отсечена, категория нет.
    const strict = await classify(
      [row('a', 'Труба')],
      withThresholds({ floor: 0.02, lowConfidence: 0.4 }, { floor: 0.55, lowConfidence: 0.6 }),
      env,
    );
    expect(strict.items[0]).toMatchObject({
      status: 'classified',
      group: { code: 'metall' },
      subgroup: null,
      subcategory: { reason: 'below_floor' },
    });
  });
});

// ───────────────────────────── сбои и статус документа ─────────────────────────────

describe('classifyRows — сбои и статус документа', () => {
  const httpError = (status: number) =>
    new OpenRouterCallError(
      'decisions',
      'http_error',
      `OpenRouter decisions: HTTP ${status}`,
      status,
      3,
      10,
    );

  it('сбой захода 1 единственной части — строки call_failed, шаг категории error, документ error', async () => {
    const env = setup();
    env.decisions.failures.push(httpError(500));
    const result = await classify(rows(2, 'truby'), CONFIG, env);
    expect(result.status).toBe('error');
    expect(result.error).toEqual({ code: 'http_error', message: 'OpenRouter decisions: HTTP 500' });
    for (const item of result.items) {
      expect(item).toMatchObject({
        status: 'error',
        reason: 'call_failed',
        group: null,
        subgroup: null,
        category: { status: 'error', reason: 'call_failed' },
        subcategory: null,
        subcategorySkipped: 'category_not_assigned',
      });
    }
    expect(result.usage).toMatchObject({ calls: 1, callsByPass: { category: 1, subcategory: 0 } });
  });

  it('сбой захода 1 одной части из двух — документ partial, остальные части целы', async () => {
    const env = setup();
    env.decisions.failures.push(httpError(429));
    const result = await classify(rows(30, 'armatura'), { ...CONFIG, concurrency: 1 }, env);
    expect(result.status).toBe('partial');
    expect(result.items.slice(0, 25).every((i) => i.reason === 'call_failed')).toBe(true);
    expect(result.items.slice(25).every((i) => i.status === 'classified')).toBe(true);
  });

  it('заход 1 успешен, заход 2 упал у всех строк — документ partial, категория сохранена, итог строк «ошибка»', async () => {
    const env = setup();
    env.decisions.failures.push(undefined, httpError(503));
    const result = await classify(rows(3, 'truby'), CONFIG, env);
    expect(result.status).toBe('partial');
    expect(result.error).toEqual({ code: 'http_error', message: 'OpenRouter decisions: HTTP 503' });
    for (const item of result.items) {
      expect(item).toMatchObject({
        status: 'error',
        reason: 'call_failed',
        group: { code: 'metall' },
        subgroup: null,
        category: { status: 'classified' },
        subcategory: { status: 'error', reason: 'call_failed' },
        subcategorySkipped: null,
      });
    }
    expect(result.summary.errors).toBe(3);
    expect(result.usage).toMatchObject({ calls: 2, callsByPass: { category: 1, subcategory: 1 } });
  });

  it('все строки с пустым наименованием — ok', async () => {
    const env = setup();
    const result = await classify([row('a', ''), row('b', '  ')], CONFIG, env);
    expect(result.status).toBe('ok');
    expect(result.error).toBeNull();
  });

  it('answers: {} на заходе 1 → строки missing_answer, документ ok; ответ незнакомого типа → unexpected_answer', async () => {
    const env = setup({ r3: { category: { type: 'score', score: 1.2 } } });
    env.decisions.drop.add('r1').add('r2');
    const result = await classify(rows(3, 'truby'), CONFIG, env);
    expect(result.items.map((i) => [i.status, i.reason, i.subcategorySkipped])).toEqual([
      ['error', 'missing_answer', 'category_not_assigned'],
      ['error', 'missing_answer', 'category_not_assigned'],
      ['error', 'unexpected_answer', 'category_not_assigned'],
    ]);
    expect(result.status).toBe('ok');
  });

  it('пустой справочник — строки error / directory_empty без шагов, документ error, вызовов нет', async () => {
    const env = setup();
    const empty = testDirectory([]);
    const result = await classifyRows([row('a', 'Труба'), row('b', '')], empty, CONFIG, env.deps);
    expect(() => ClassificationSchema.parse(result)).not.toThrow();
    expect(result.status).toBe('error');
    expect(result.error?.code).toBe('directory_empty');
    expect(result.items[0]).toMatchObject({
      status: 'error',
      reason: 'directory_empty',
      group: null,
      subgroup: null,
      category: null,
      subcategory: null,
      subcategorySkipped: null,
    });
    expect(result.items[1]).toMatchObject({ status: 'unclassified', reason: 'empty_name' });
    expect(env.decisions.calls).toHaveLength(0);
    expect(result.classifier).toMatchObject({ categories: 0, subcategories: 0 });
  });
});

// ───────────────────────────── таблица исходов (план, раздел 6) ─────────────────────────────

describe('значения полей по исходам строки', () => {
  type Row = Pick<
    ClassificationItem,
    'status' | 'reason' | 'subcategorySkipped' | 'group' | 'subgroup'
  > & { category: string | null; subcategory: string | null };
  const shape = (i: ClassificationItem): Row => ({
    status: i.status,
    reason: i.reason,
    category: i.category?.status ?? null,
    subcategory: i.subcategory?.status ?? null,
    subcategorySkipped: i.subcategorySkipped,
    group: i.group && { code: i.group.code, name: i.group.name },
    subgroup: i.subgroup && { code: i.subgroup.code, name: i.subgroup.name },
  });
  const METALL = { code: 'metall', name: 'МЕТАЛЛОПРОКАТ' };

  it('по строке на исход, в одном документе', async () => {
    const env = setup({
      r2: { category: { type: 'score' } }, // заход 1: ответ не годится
      r3: { category: choice(NONE, { [NONE]: 0.99, metall: 0.01 }) }, // не назначена
      r5: { subcategory: choice(NONE, { [NONE]: 0.9 }) }, // заход 2: не определена
      r6: { subcategory: choice('bolty', { bolty: 0.9 }) }, // заход 2: ответ не годится
    });
    const result = await classify(
      [
        row('empty', ''),
        row('bad1', 'truby: Труба'),
        row('none1', 'Доставка'),
        row('nosub', 'armatura: Арматура'),
        row('sub-none', 'truby: Кран'),
        row('bad2', 'truby: Труба'),
        row('ok', 'truby: Труба'),
      ],
      CONFIG,
      env,
    );
    expect(result.items.map(shape)).toEqual([
      {
        status: 'unclassified',
        reason: 'empty_name',
        category: null,
        subcategory: null,
        subcategorySkipped: null,
        group: null,
        subgroup: null,
      },
      {
        status: 'error',
        reason: 'unexpected_answer',
        category: 'error',
        subcategory: null,
        subcategorySkipped: 'category_not_assigned',
        group: null,
        subgroup: null,
      },
      {
        status: 'unclassified',
        reason: 'below_floor',
        category: 'unclassified',
        subcategory: null,
        subcategorySkipped: 'category_not_assigned',
        group: null,
        subgroup: null,
      },
      {
        status: 'classified',
        reason: null,
        category: 'classified',
        subcategory: null,
        subcategorySkipped: 'no_subcategories',
        group: { code: 'armatura', name: 'АРМАТУРА' },
        subgroup: null,
      },
      {
        status: 'classified',
        reason: null,
        category: 'classified',
        subcategory: 'unclassified',
        subcategorySkipped: null,
        group: METALL,
        subgroup: null,
      },
      {
        status: 'error',
        reason: 'invalid_choice',
        category: 'classified',
        subcategory: 'error',
        subcategorySkipped: null,
        group: METALL,
        subgroup: null,
      },
      {
        status: 'classified',
        reason: null,
        category: 'classified',
        subcategory: 'classified',
        subcategorySkipped: null,
        group: METALL,
        subgroup: { code: 'truby', name: 'ТРУБЫ' },
      },
    ]);
    expect(result.summary).toEqual({
      total: 7,
      classified: 3,
      lowConfidence: 0,
      unclassified: 2,
      errors: 2,
    });
    expect(result.status).toBe('ok');
  });
});

// ───────────────────────────── debug ─────────────────────────────

describe('classifyRows — debug', () => {
  it('без флага поля debug нет', async () => {
    const env = setup();
    const result = await classify(rows(2), CONFIG, env);
    expect(result).not.toHaveProperty('debug');
  });

  it('с флагом — вызовы с purpose по заходам и частям, без шорт-листов', async () => {
    const env = setup();
    const result = await classify(
      rows(26, 'truby'),
      { ...CONFIG, debug: true, concurrency: 2 },
      env,
    );
    expect(Object.keys(result.debug!)).toEqual(['calls']);
    expect(result.debug!.calls.map((c) => [c.purpose, c.chunk])).toEqual([
      ['category', 0],
      ['subcategory', 0],
      ['category', 1],
      ['subcategory', 1],
    ]);
    const first = result.debug!.calls[0]!;
    expect(first).toMatchObject({
      url: env.decisions.url,
      model: CONFIG.decisionModel,
      httpStatus: 200,
      attempts: 1,
      servedModel: CONFIG.decisionModel,
      error: null,
    });
    expect(first.request).toBe(env.decisions.calls.find((c) => c === first.request));
  });

  it('упавший вызов в debug — с адресом, заходом и текстом ошибки', async () => {
    const env = setup();
    env.decisions.failures.push(
      undefined,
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
    const result = await classify(rows(1, 'truby'), { ...CONFIG, debug: true }, env);
    const failed = result.debug!.calls.find((c) => c.error !== null)!;
    expect(failed).toMatchObject({
      purpose: 'subcategory',
      chunk: 0,
      url: env.decisions.url,
      httpStatus: 404,
      error: 'OpenRouter decisions: HTTP 404',
      response: { message: 'Route POST:/api/alpha/decisions not found' },
    });
  });
});

describe('SORTER_DEFAULTS', () => {
  it('модель закреплена точной версией; отсечки 0,02, пороги 0,6; 25 строк на часть', () => {
    expect(SORTER_DEFAULTS.decisionModel).not.toMatch(/latest|~/);
    expect(SORTER_DEFAULTS.rowsPerCall).toBe(25);
    expect(SORTER_DEFAULTS.thresholds).toEqual({
      category: { floor: 0.02, lowConfidence: 0.6 },
      subcategory: { floor: 0.02, lowConfidence: 0.6 },
    });
  });
});

it('confident — вспомогательный ответ подделки: выбор и вероятности по всем вариантам', () => {
  const q: Question = {
    type: 'choice',
    instructions: '',
    criteria: { a: 'A', b: 'B', [NONE]: '' },
  };
  expect(confident(q, 'a', 0.8)).toEqual({
    type: 'choice',
    choice: 'a',
    probabilities: { a: 0.8, b: 0.1, [NONE]: 0.1 },
  });
});
