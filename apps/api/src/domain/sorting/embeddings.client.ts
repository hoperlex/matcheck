/**
 * Тонкий клиент эмбеддингов OpenRouter (`POST /api/v1/embeddings`, форма как у
 * OpenAI): массив строк за один вызов → вектор на строку.
 *
 * Проверки ответа (иначе `bad_response`): векторов столько же, сколько строк;
 * индексы — ровно 0…n−1; размерность у всех одна и больше нуля. Порядок
 * векторов — по `index`, а не по порядку в массиве ответа.
 *
 * Форма — по документации OpenRouter (рецепт RAG); проверена пробой на бою 08.12.2026.
 *
 * Векторы укорочены до `EMBEDDING_DIMENSIONS` (параметр `dimensions`): прокси боя
 * (`proxyllm.fvds.ru`) режет ответы больше ≈2 МБ (502 `upstream_response_too_large`), а
 * вектор полной длины `google/gemini-embedding-001` (3072) весит ≈65 КБ JSON — справочник из
 * 91 варианта не проходил. Тест с hub 08.12: 91×768 — 200 и 1,47 МБ одним ответом; 30×3072 —
 * 1,9 МБ проходят, 45×3072 и 91×1536 — 502. Короткие векторы не нормированы — нормирует
 * `shortlist.ts` (`normalize`).
 */
import { z } from 'zod';
import {
  embeddingsUrl,
  OpenRouterCallError,
  type OpenRouterEndpoint,
} from './openrouter-endpoint.js';
import { postOpenRouterJson, type HttpClientOptions } from './openrouter-http.js';

export const EMBEDDINGS_TIMEOUT_MS = 30_000;

/** Длина вектора, которую просим у модели (см. шапку). */
export const EMBEDDING_DIMENSIONS = 768;

export interface EmbeddingsClientOptions extends HttpClientOptions {
  /** Длина вектора (`dimensions` запроса); `null` — без параметра, длина модели. По умолчанию — `EMBEDDING_DIMENSIONS`. */
  dimensions?: number | null;
}

export const EmbeddingsResponseSchema = z
  .object({
    model: z.string().optional(),
    data: z.array(
      z
        .object({
          index: z.number().int().min(0),
          embedding: z.array(z.number()),
        })
        .passthrough(),
    ),
    usage: z
      .object({
        prompt_tokens: z.number().int().min(0).optional(),
        total_tokens: z.number().int().min(0).optional(),
        cost: z.number().min(0).optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export interface EmbeddingsCallResult {
  url: string;
  model: string;
  /** Вектор на каждую строку входа, в порядке входа. */
  vectors: number[][];
  dimensions: number;
  servedModel: string | null;
  inputTokens: number | null;
  costUsd: number | null;
  httpStatus: number;
  attempts: number;
  durationMs: number;
}

export interface EmbeddingsClient {
  /** Адрес вызова (без ключа) — для «Отладки». */
  readonly url: string;
  /** Запрошенная длина вектора (`dimensions`); `null`/нет — длина модели. Входит в ключ кэша справочника. */
  readonly dimensions?: number | null;
  embed(args: { model: string; input: readonly string[] }): Promise<EmbeddingsCallResult>;
}

export function createEmbeddingsClient(
  endpoint: OpenRouterEndpoint,
  opts: EmbeddingsClientOptions = {},
): EmbeddingsClient {
  const url = embeddingsUrl(endpoint.apiBaseUrl);
  const requestedDimensions =
    opts.dimensions === undefined ? EMBEDDING_DIMENSIONS : opts.dimensions;
  return {
    url,
    dimensions: requestedDimensions,
    async embed({ model, input }) {
      const res = await postOpenRouterJson({
        kind: 'embeddings',
        url,
        apiKey: endpoint.apiKey,
        body: embeddingsRequestBody(model, input, requestedDimensions),
        timeoutMs: opts.timeoutMs ?? EMBEDDINGS_TIMEOUT_MS,
        opts,
      });
      const bad = (message: string): never => {
        throw new OpenRouterCallError(
          'embeddings',
          'bad_response',
          `OpenRouter embeddings: ${message}`,
          res.httpStatus,
          res.attempts,
          res.durationMs,
          null,
        );
      };
      const parsed = EmbeddingsResponseSchema.safeParse(res.body);
      if (!parsed.success) {
        return bad(
          `ответ не по схеме: ${parsed.error.issues
            .slice(0, 3)
            .map((i) => `${i.path.join('.') || '(корень)'}: ${i.message}`)
            .join('; ')}`,
        );
      }
      const data = parsed.data.data;
      if (data.length !== input.length) {
        return bad(`векторов ${data.length}, а строк ${input.length}`);
      }
      const vectors: (number[] | undefined)[] = new Array(input.length);
      for (const item of data) {
        if (item.index >= input.length || vectors[item.index]) {
          return bad(`индекс ${item.index} вне 0…${input.length - 1} или повторяется`);
        }
        vectors[item.index] = item.embedding;
      }
      const dimensions = vectors[0]?.length ?? 0;
      if (dimensions === 0 || vectors.some((v) => !v || v.length !== dimensions)) {
        return bad('векторы разной или нулевой размерности');
      }
      return {
        url,
        model,
        vectors: vectors as number[][],
        dimensions,
        servedModel: parsed.data.model ?? null,
        inputTokens: parsed.data.usage?.prompt_tokens ?? parsed.data.usage?.total_tokens ?? null,
        costUsd: parsed.data.usage?.cost ?? null,
        httpStatus: res.httpStatus,
        attempts: res.attempts,
        durationMs: res.durationMs,
      };
    },
  };
}

/** Тело запроса эмбеддингов — оно же в «Отладке». */
export function embeddingsRequestBody(
  model: string,
  input: readonly string[],
  dimensions: number | null | undefined,
): { model: string; input: readonly string[]; dimensions?: number } {
  return dimensions == null ? { model, input } : { model, input, dimensions };
}
