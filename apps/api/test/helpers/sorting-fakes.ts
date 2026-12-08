/**
 * Поддельные клиенты сортировки и тестовый справочник. Живых вызовов в тестах
 * сортировки нет и быть не должно (решение владельца 07.12.2026):
 * `forbidLiveFetch()` подменяет глобальный fetch бросающим.
 */
import { vi } from 'vitest';
import { CLASSIFICATION_NONE_KEY, type SortLeafSource } from '@matcheck/contracts';
import type {
  DecisionsCallResult,
  DecisionsClient,
  DecisionsRequest,
  DecisionsResponse,
} from '../../src/domain/sorting/decisions.client.js';
import { buildSortDirectory, type SortDirectory } from '../../src/domain/sorting/directory.js';
import type {
  EmbeddingsCallResult,
  EmbeddingsClient,
} from '../../src/domain/sorting/embeddings.client.js';

export function forbidLiveFetch(): void {
  vi.stubGlobal('fetch', () => {
    throw new Error('Живой вызов в тестах сортировки запрещён: передайте fetchImpl');
  });
}

let seq = 0;
function rec(
  code: string,
  name: string,
  parent: SortLeafSource | null,
  over: Partial<SortLeafSource> = {},
): SortLeafSource {
  seq += 1;
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    parentId: parent?.id ?? null,
    code,
    name,
    description: null,
    sortOrder: seq,
    isActive: true,
    ...over,
  };
}

/**
 * 12 действующих вариантов: подкатегории трёх категорий, одна категория без
 * подкатегорий (`armatura`), плюс выключенная подкатегория и подкатегория
 * выключенной категории — они в выбор не входят.
 */
export function testCatalogue(): SortLeafSource[] {
  const beton = rec('beton_rastvor', 'БЕТОН, РАСТВОР', null);
  const armatura = rec('armatura', 'АРМАТУРА', null);
  const metall = rec('metall', 'МЕТАЛЛОПРОКАТ', null);
  const otdelka = rec('otdelka', 'ОТДЕЛКА', null, { isActive: false });
  const krepezh = rec('krepezh', 'КРЕПЁЖ', null);
  return [
    beton,
    rec('beton', 'БЕТОН', beton),
    rec('rastvor', 'РАСТВОР', beton),
    rec('smes_old', 'СМЕСЬ', beton, { isActive: false }),
    armatura,
    metall,
    rec('truby', 'ТРУБЫ', metall),
    rec('list', 'ЛИСТ', metall),
    rec('ugolok', 'УГОЛОК', metall),
    rec('shveller', 'ШВЕЛЛЕР', metall),
    rec('balka', 'БАЛКА', metall),
    otdelka,
    rec('kraska', 'КРАСКА', otdelka),
    krepezh,
    rec('bolty', 'БОЛТЫ', krepezh),
    rec('gaiki', 'ГАЙКИ', krepezh),
    rec('shaiby', 'ШАЙБЫ', krepezh),
    rec('samorezy', 'САМОРЕЗЫ', krepezh),
  ];
}

export function testDirectory(catalogue = testCatalogue()): SortDirectory {
  return buildSortDirectory(catalogue);
}

/**
 * Эмбеддинги без сети. Вариант справочника — единичный вектор по его номеру.
 * Строка вида `<код>: …` — вектор, ближайший к этому варианту, затем к двум
 * следующим по справочнику (шорт-лист K=3 = [код, следующий, через один]).
 * Прочие строки — равные веса (ничья, порядок справочника).
 */
export class FakeEmbeddings implements EmbeddingsClient {
  readonly url = 'https://fake.example/api/v1/embeddings';
  readonly calls: { model: string; input: string[] }[] = [];
  /** Ошибки на ближайшие вызовы, по очереди. */
  readonly failures: Error[] = [];
  /** Размерность ответа (подмена — «не та модель»). */
  dimensionsOverride: number | null = null;
  /** Запрошенная длина вектора (как у боевого клиента); на ответ подделки не влияет. */
  dimensions?: number | null;

  constructor(private directory: SortDirectory) {}

  setDirectory(directory: SortDirectory): void {
    this.directory = directory;
  }

  private vector(text: string): number[] {
    const opts = this.directory.options;
    const dims = this.dimensionsOverride ?? opts.length;
    const v = new Array<number>(dims).fill(0);
    const asOption = opts.findIndex((o) => o.text === text);
    if (asOption >= 0) {
      v[asOption] = 1;
      return v;
    }
    const code = /^([a-z0-9_]+):/.exec(text)?.[1];
    const target = code ? opts.findIndex((o) => o.code === code) : -1;
    if (target < 0) return v.fill(1);
    [1, 0.5, 0.25].forEach((w, i) => {
      const at = target + i;
      if (at < dims) v[at] = w;
    });
    return v;
  }

  async embed(args: { model: string; input: readonly string[] }): Promise<EmbeddingsCallResult> {
    this.calls.push({ model: args.model, input: [...args.input] });
    const failure = this.failures.shift();
    if (failure) throw failure;
    const vectors = args.input.map((t) => this.vector(t));
    return {
      url: this.url,
      model: args.model,
      vectors,
      dimensions: vectors[0]?.length ?? 0,
      servedModel: args.model,
      inputTokens: args.input.join(' ').length,
      costUsd: 0.000001,
      httpStatus: 200,
      attempts: 1,
      durationMs: 5,
    };
  }

  /** Вызовы по строкам (без векторизации справочника). */
  rowCalls(): { model: string; input: string[] }[] {
    const optionTexts = new Set(this.directory.options.map((o) => o.text));
    return this.calls.filter((c) => !c.input.every((t) => optionTexts.has(t)));
  }
}

export type AnswerFor = (
  key: string,
  question: DecisionsRequest['questions'][string],
  request: DecisionsRequest,
) => unknown;

/** По умолчанию — первый вариант вопроса (ближайший в шорт-листе) с вероятностью 0,9. */
export const pickFirst: AnswerFor = (_key, q) => {
  const codes = Object.keys(q.criteria).filter((c) => c !== CLASSIFICATION_NONE_KEY);
  const choice = codes[0]!;
  const rest = (0.1 / Math.max(1, Object.keys(q.criteria).length - 1)).toFixed(4);
  const probabilities = Object.fromEntries(
    Object.keys(q.criteria).map((c) => [c, c === choice ? 0.9 : Number(rest)]),
  );
  return { type: 'choice', choice, probabilities, confidence: 0.9 };
};

export class FakeDecisions implements DecisionsClient {
  readonly url = 'https://fake.example/api/alpha/decisions';
  readonly calls: DecisionsRequest[] = [];
  readonly failures: Error[] = [];
  /** Ключи вопросов, на которые ответа не будет. */
  readonly drop = new Set<string>();

  constructor(public answerFor: AnswerFor = pickFirst) {}

  async decide(request: DecisionsRequest): Promise<DecisionsCallResult> {
    this.calls.push(request);
    const failure = this.failures.shift();
    if (failure) throw failure;
    const answers: Record<string, unknown> = {};
    for (const [key, q] of Object.entries(request.questions)) {
      if (!this.drop.has(key)) answers[key] = this.answerFor(key, q, request);
    }
    const inputTokens = Math.floor(JSON.stringify(request).length / 4);
    const response: DecisionsResponse = {
      id: `gen-dec-fake-${this.calls.length}`,
      model: request.model,
      provider: 'Fake',
      answers,
      usage: { input_tokens: inputTokens, output_tokens: 0, cost: inputTokens * 2e-8 },
    };
    return {
      url: this.url,
      request,
      raw: response,
      response,
      httpStatus: 200,
      attempts: 1,
      durationMs: 7,
    };
  }
}
