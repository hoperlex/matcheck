/**
 * Клиенты Decisions и эмбеддингов на подставном fetch: адреса от базового
 * `…/api/v1`, заголовки, повтор 429/5xx, ошибки без ключа, разбор ответов.
 * Контрактные фикстуры — примеры из документации OpenRouter (`*.from-docs.json`):
 * записанных ответов нет, живые вызовы запрещены (решение владельца 07.12.2026).
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  createDecisionsClient,
  parseDecisionAnswer,
  type DecisionsRequest,
} from '../src/domain/sorting/decisions.client.js';
import {
  createEmbeddingsClient,
  EMBEDDING_DIMENSIONS,
} from '../src/domain/sorting/embeddings.client.js';
import {
  decisionsUrl,
  embeddingsUrl,
  isSortingRetryStatus,
  OpenRouterCallError,
  type OpenRouterEndpoint,
} from '../src/domain/sorting/openrouter-endpoint.js';
import type { FetchLike } from '../src/domain/sorting/openrouter-http.js';
import { forbidLiveFetch } from './helpers/sorting-fakes.js';

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'sorting');
const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(join(fixturesDir, name), 'utf8'));

const KEY = 'sk-or-test-0000000000secret';
const ENDPOINT: OpenRouterEndpoint = { apiBaseUrl: 'https://proxy.example/api/v1/', apiKey: KEY };
const noSleep = { sleep: async () => undefined, random: () => 0 };

interface Seen {
  url: string;
  init: RequestInit;
}

function fakeFetch(responses: (() => Response)[]): { fetchImpl: FetchLike; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    seen.push({ url, init });
    const next = responses.shift();
    if (!next) throw new Error('лишний вызов');
    return next();
  };
  return { fetchImpl, seen };
}

const json =
  (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json', ...headers },
    });

const REQUEST: DecisionsRequest = {
  model: 'typesafe/jev-1.14',
  state: { rows: [{ n: 1, name: 'Нейтральная строка', unit: 'шт' }] },
  questions: {
    r1: { type: 'choice', instructions: 'row n=1', criteria: { a: 'A', 'none-of-these': 'none' } },
  },
};

beforeEach(() => {
  forbidLiveFetch();
});

describe('адреса', () => {
  it('Decisions — альфа-путь от базового …/api/v1, эмбеддинги — …/api/v1/embeddings', () => {
    expect(decisionsUrl('https://proxyllm.fvds.ru/api/v1')).toBe(
      'https://proxyllm.fvds.ru/api/alpha/decisions',
    );
    expect(decisionsUrl('https://openrouter.ai/api/v1/')).toBe(
      'https://openrouter.ai/api/alpha/decisions',
    );
    expect(embeddingsUrl('https://proxyllm.fvds.ru/api/v1/')).toBe(
      'https://proxyllm.fvds.ru/api/v1/embeddings',
    );
  });

  it('базовый адрес без /v1 — ошибка настройки, путь не угадывается', () => {
    expect(() => decisionsUrl('https://proxy.example/llm')).toThrow(/\/v1/);
  });

  it('повторяются 429 и любые 5xx, но не 4xx', () => {
    expect([429, 500, 502, 503, 504, 524, 529].every(isSortingRetryStatus)).toBe(true);
    expect([200, 400, 401, 402, 403, 404, 413].some(isSortingRetryStatus)).toBe(false);
  });
});

describe('Decisions-клиент', () => {
  it('POST на альфа-путь с Bearer-ключом и телом запроса; ответ из документации разбирается', async () => {
    const { fetchImpl, seen } = fakeFetch([json(fixture('decisions-response.from-docs.json'))]);
    const client = createDecisionsClient(ENDPOINT, { fetchImpl, retry: noSleep });
    expect(client.url).toBe('https://proxy.example/api/alpha/decisions');

    const res = await client.decide(REQUEST);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe('https://proxy.example/api/alpha/decisions');
    expect(seen[0]!.init.method).toBe('POST');
    expect((seen[0]!.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(seen[0]!.init.body as string)).toEqual(REQUEST);

    expect(res.response.model).toBe('typesafe/jev-1.14');
    expect(res.response.usage).toMatchObject({
      input_tokens: 128,
      output_tokens: 0,
      cost: 0.0000384,
    });
    expect(res.attempts).toBe(1);
    expect(parseDecisionAnswer(res.response.answers.department)).toEqual({
      kind: 'choice',
      choice: 'billing',
      probabilities: { billing: 0.9821, technical_support: 0.0142, sales: 0.0037 },
      confidence: 0.9821,
    });
    expect(parseDecisionAnswer(res.response.answers.flagged_question)).toEqual({ kind: 'refusal' });
    expect(parseDecisionAnswer(res.response.answers.urgency)).toEqual({
      kind: 'unexpected',
      detail: 'type=score',
    });
    expect(parseDecisionAnswer(res.response.answers.nope)).toEqual({ kind: 'missing' });
    // Ключ — только в заголовке.
    expect(JSON.stringify(res)).not.toContain(KEY);
  });

  it('429 с Retry-After — пауза и повтор; 500 — тоже повтор', async () => {
    const slept: number[] = [];
    const { fetchImpl, seen } = fakeFetch([
      json({ error: { code: 429, message: 'Rate limit exceeded' } }, 429, { 'Retry-After': '2' }),
      json({ error: { code: 500, message: 'Internal Server Error' } }, 500),
      json(fixture('decisions-response.from-docs.json')),
    ]);
    const client = createDecisionsClient(ENDPOINT, {
      fetchImpl,
      retry: { sleep: async (ms) => void slept.push(ms), random: () => 0 },
    });
    const res = await client.decide(REQUEST);
    expect(seen).toHaveLength(3);
    expect(res.attempts).toBe(3);
    expect(slept[0]).toBe(2000);
    expect(slept).toHaveLength(2);
  });

  it('429 до исчерпания попыток — http_error с числом попыток', async () => {
    const { fetchImpl } = fakeFetch([
      json({ error: { code: 429 } }, 429),
      json({ error: { code: 429 } }, 429),
      json({ error: { code: 429 } }, 429),
    ]);
    const client = createDecisionsClient(ENDPOINT, { fetchImpl, retry: noSleep });
    const err = await client.decide(REQUEST).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpenRouterCallError);
    expect(err).toMatchObject({
      code: 'http_error',
      httpStatus: 429,
      attempts: 3,
      kind: 'decisions',
    });
  });

  it('400 — без повтора; ключ, отражённый сервером, в сообщение не попадает', async () => {
    const { fetchImpl, seen } = fakeFetch([
      json({ error: { code: 400, message: `bad key ${KEY}` } }, 400),
    ]);
    const client = createDecisionsClient(ENDPOINT, { fetchImpl, retry: noSleep });
    const err = (await client.decide(REQUEST).catch((e: unknown) => e)) as OpenRouterCallError;
    expect(seen).toHaveLength(1);
    expect(err.httpStatus).toBe(400);
    expect(err.message).not.toContain(KEY);
    expect(err.message).toContain('***');
  });

  it('404 прокси (маршрут не пропущен) — понятная ошибка с телом для «Отладки»', async () => {
    const body = {
      message: 'Route POST:/api/alpha/decisions not found',
      error: 'Not Found',
      statusCode: 404,
    };
    const { fetchImpl } = fakeFetch([json(body, 404)]);
    const client = createDecisionsClient(ENDPOINT, { fetchImpl, retry: noSleep });
    const err = (await client.decide(REQUEST).catch((e: unknown) => e)) as OpenRouterCallError;
    expect(err.message).toMatch(/HTTP 404/);
    expect(err.responseBody).toEqual(body);
  });

  it('ответ не по схеме и не JSON — bad_response', async () => {
    const { fetchImpl } = fakeFetch([
      json({ model: 'x', answers: {} }), // нет usage
      () => new Response('<html>gateway</html>', { status: 200 }),
    ]);
    const client = createDecisionsClient(ENDPOINT, { fetchImpl, retry: noSleep });
    await expect(client.decide(REQUEST)).rejects.toMatchObject({ code: 'bad_response' });
    await expect(client.decide(REQUEST)).rejects.toMatchObject({ code: 'bad_response' });
  });

  it('незнакомые поля альфа-API не ломают разбор', async () => {
    const { fetchImpl } = fakeFetch([
      json({
        model: 'm',
        answers: { r1: { type: 'choice', choice: 'a', extra: { deep: true } } },
        usage: { input_tokens: 3, output_tokens: 0, brand_new_field: 1 },
        annotations: [],
        future: 'x',
      }),
    ]);
    const client = createDecisionsClient(ENDPOINT, { fetchImpl, retry: noSleep });
    const res = await client.decide(REQUEST);
    expect(parseDecisionAnswer(res.response.answers.r1)).toMatchObject({
      kind: 'choice',
      choice: 'a',
    });
  });

  it('обрыв связи — network_error после повторов', async () => {
    const boom = () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    };
    const { fetchImpl } = fakeFetch([boom, boom, boom]);
    const client = createDecisionsClient(ENDPOINT, { fetchImpl, retry: noSleep });
    await expect(client.decide(REQUEST)).rejects.toMatchObject({
      code: 'network_error',
      attempts: 3,
    });
  });
});

describe('клиент эмбеддингов', () => {
  it('массив строк за один вызов; векторы — по index; usage из ответа', async () => {
    const { fetchImpl, seen } = fakeFetch([json(fixture('embeddings-response.from-docs.json'))]);
    const client = createEmbeddingsClient(ENDPOINT, { fetchImpl, retry: noSleep });
    const res = await client.embed({
      model: 'google/gemini-embedding-001',
      input: ['a', 'b', 'c'],
    });
    expect(seen[0]!.url).toBe('https://proxy.example/api/v1/embeddings');
    // Короткие векторы по умолчанию: прокси боя режет ответы больше ≈2 МБ.
    expect(EMBEDDING_DIMENSIONS).toBe(768);
    expect(client.dimensions).toBe(768);
    expect(JSON.parse(seen[0]!.init.body as string)).toEqual({
      model: 'google/gemini-embedding-001',
      input: ['a', 'b', 'c'],
      dimensions: 768,
    });
    expect(res.vectors).toEqual([
      [1, 0, 0, 0],
      [0, 1, 0, 0],
      [0, 0, 0.6, 0.8],
    ]);
    expect(res).toMatchObject({
      dimensions: 4,
      servedModel: 'google/gemini-embedding-001',
      inputTokens: 21,
      costUsd: 0.00000315,
    });
  });

  it('dimensions: своя длина или null — без параметра (длина модели)', async () => {
    const answer = { data: [{ index: 0, embedding: [1, 0] }] };
    const { fetchImpl, seen } = fakeFetch([json(answer), json(answer)]);
    const short = createEmbeddingsClient(ENDPOINT, { fetchImpl, retry: noSleep, dimensions: 256 });
    const full = createEmbeddingsClient(ENDPOINT, { fetchImpl, retry: noSleep, dimensions: null });
    await short.embed({ model: 'm', input: ['a'] });
    await full.embed({ model: 'm', input: ['a'] });
    expect(JSON.parse(seen[0]!.init.body as string)).toEqual({
      model: 'm',
      input: ['a'],
      dimensions: 256,
    });
    expect(JSON.parse(seen[1]!.init.body as string)).toEqual({ model: 'm', input: ['a'] });
    expect(full.dimensions).toBeNull();
  });

  it('векторов не столько, сколько строк, повтор индекса, разная размерность — bad_response', async () => {
    const one = { data: [{ index: 0, embedding: [1, 0] }] };
    const dup = {
      data: [
        { index: 0, embedding: [1, 0] },
        { index: 0, embedding: [0, 1] },
      ],
    };
    const ragged = {
      data: [
        { index: 0, embedding: [1, 0] },
        { index: 1, embedding: [0, 1, 0] },
      ],
    };
    const { fetchImpl } = fakeFetch([json(one), json(dup), json(ragged)]);
    const client = createEmbeddingsClient(ENDPOINT, { fetchImpl, retry: noSleep });
    for (let i = 0; i < 3; i++) {
      await expect(client.embed({ model: 'm', input: ['a', 'b'] })).rejects.toMatchObject({
        code: 'bad_response',
        kind: 'embeddings',
      });
    }
  });
});
