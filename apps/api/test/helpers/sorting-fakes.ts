/**
 * Поддельный клиент Decisions и тестовый справочник. Живых вызовов в тестах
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
 * Пять действующих категорий:
 *  - `beton_rastvor` — 2 включённые подкатегории (и одна выключенная);
 *  - `armatura` — без подкатегорий;
 *  - `metall` — 5 подкатегорий;
 *  - `kirpich` — все подкатегории выключены (заход 2 не идёт);
 *  - `krepezh` — 4 подкатегории.
 * Выключенная категория `otdelka` и её включённая подкатегория в выбор не входят.
 */
export function testCatalogue(): SortLeafSource[] {
  const beton = rec('beton_rastvor', 'БЕТОН, РАСТВОР', null);
  const armatura = rec('armatura', 'АРМАТУРА', null);
  const metall = rec('metall', 'МЕТАЛЛОПРОКАТ', null);
  const kirpich = rec('kirpich', 'КИРПИЧ', null);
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
    kirpich,
    rec('kirpich_old', 'КИРПИЧ КЕРАМИЧЕСКИЙ', kirpich, { isActive: false }),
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

export type Question = DecisionsRequest['questions'][string];

export type AnswerFor = (key: string, question: Question, request: DecisionsRequest) => unknown;

/** Заход вопроса: у захода 2 категория названа в тексте вопроса. */
export function passOf(question: Question): 'category' | 'subcategory' {
  return /subcategory/.test(question.instructions) ? 'subcategory' : 'category';
}

/** Наименование строки вопроса из `state` запроса. */
export function rowNameOf(key: string, request: DecisionsRequest): string {
  const n = Number(key.slice(1));
  const rows = (request.state as { rows: { n: number; name: string }[] }).rows;
  return rows.find((r) => r.n === n)?.name ?? '';
}

/** Ответ «выбран `choice` с вероятностью `p`, остаток поровну по прочим вариантам вопроса». */
export function confident(question: Question, choice: string, p = 0.9): unknown {
  const keys = Object.keys(question.criteria);
  const rest = Number(((1 - p) / Math.max(1, keys.length - 1)).toFixed(6));
  return {
    type: 'choice',
    choice,
    probabilities: Object.fromEntries(keys.map((c) => [c, c === choice ? p : rest])),
  };
}

/**
 * Ответ по наименованию строки `<код>: …`, где код — категории или подкатегории:
 * заход 1 выбирает категорию этого кода, заход 2 — подкатегорию этого кода, если она есть
 * в вопросе; иначе — первый вариант вопроса. Вероятность выбора 0,9.
 */
export function answerByName(directory: SortDirectory): AnswerFor {
  return (key, question, request) => {
    const code = /^([a-z0-9_]+):/.exec(rowNameOf(key, request))?.[1] ?? '';
    const options = Object.keys(question.criteria).filter((c) => c !== CLASSIFICATION_NONE_KEY);
    const ofSubcategory = directory.categories.find((c) =>
      c.subcategories.some((s) => s.code === code),
    )?.code;
    const choice = options.includes(code)
      ? code
      : ofSubcategory && options.includes(ofSubcategory)
        ? ofSubcategory
        : options[0]!;
    return confident(question, choice);
  };
}

export class FakeDecisions implements DecisionsClient {
  readonly url = 'https://fake.example/api/alpha/decisions';
  readonly calls: DecisionsRequest[] = [];
  /** Ошибки на ближайшие вызовы, по очереди (`undefined` — вызов проходит). */
  readonly failures: (Error | undefined)[] = [];
  /** Ключи вопросов, на которые ответа не будет. */
  readonly drop = new Set<string>();

  constructor(public answerFor: AnswerFor) {}

  /** Вызовы одного захода. */
  callsOf(pass: 'category' | 'subcategory'): DecisionsRequest[] {
    return this.calls.filter((c) => passOf(Object.values(c.questions)[0]!) === pass);
  }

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
