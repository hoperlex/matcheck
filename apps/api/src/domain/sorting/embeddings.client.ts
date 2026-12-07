/**
 * Тонкий клиент эмбеддингов OpenRouter (`POST /api/v1/embeddings`, форма как у
 * OpenAI): массив строк за один вызов → вектор на строку.
 *
 * Проверки ответа (иначе `bad_response`): векторов столько же, сколько строк;
 * индексы — ровно 0…n−1; размерность у всех одна и больше нуля. Порядок
 * векторов — по `index`, а не по порядку в массиве ответа.
 *
 * Форма — по документации OpenRouter (рецепт RAG); живых проб не было.
 */
import { z } from 'zod';
import {
  embeddingsUrl,
  OpenRouterCallError,
  type OpenRouterEndpoint,
} from './openrouter-endpoint.js';
import { postOpenRouterJson, type HttpClientOptions } from './openrouter-http.js';

export const EMBEDDINGS_TIMEOUT_MS = 30_000;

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
  embed(args: { model: string; input: readonly string[] }): Promise<EmbeddingsCallResult>;
}

export function createEmbeddingsClient(
  endpoint: OpenRouterEndpoint,
  opts: HttpClientOptions = {},
): EmbeddingsClient {
  const url = embeddingsUrl(endpoint.apiBaseUrl);
  return {
    url,
    async embed({ model, input }) {
      const res = await postOpenRouterJson({
        kind: 'embeddings',
        url,
        apiKey: endpoint.apiKey,
        body: { model, input },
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
