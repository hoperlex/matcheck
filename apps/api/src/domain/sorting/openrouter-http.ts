/**
 * Один POST в OpenRouter для клиентов сортировки: повтор с паузой на 429 и 5xx
 * (`llmFetchWithOverloadRetry`), таймаут на попытку, счёт попыток и времени.
 * Ключ — только в заголовке `Authorization`; в ошибки и «Отладку» он не
 * попадает (`maskKey`).
 */
import { llmFetchWithOverloadRetry } from '../llm/overload-retry.js';
import {
  isSortingRetryStatus,
  maskKey,
  OpenRouterCallError,
  type OpenRouterCallKind,
} from './openrouter-endpoint.js';

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** Подмена паузы и случайности — для тестов (429 без реального ожидания). */
export interface RetryOptions {
  maxAttempts?: number;
  baseMs?: number;
  totalBudgetMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export interface HttpClientOptions {
  /** Подставной fetch для тестов; по умолчанию — глобальный. */
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  retry?: RetryOptions;
  now?: () => number;
}

export interface PostJsonResult {
  httpStatus: number;
  body: unknown;
  attempts: number;
  durationMs: number;
}

/** Сколько символов тела ошибки показывать в сообщении. */
const ERROR_BODY_SNIPPET = 300;

export async function postOpenRouterJson(args: {
  kind: OpenRouterCallKind;
  url: string;
  apiKey: string;
  body: unknown;
  timeoutMs: number;
  opts: HttpClientOptions;
}): Promise<PostJsonResult> {
  const { kind, url, apiKey, opts } = args;
  const fetchImpl: FetchLike = opts.fetchImpl ?? ((input, init) => fetch(input, init));
  const now = opts.now ?? Date.now;
  const payload = JSON.stringify(args.body);
  const startedAt = now();
  let attempts = 0;

  let res: Response;
  try {
    res = await llmFetchWithOverloadRetry(
      () => {
        attempts += 1;
        return fetchImpl(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            'X-Title': 'matcheck',
          },
          body: payload,
          signal: AbortSignal.timeout(args.timeoutMs),
        });
      },
      { ...opts.retry, retryOnStatus: isSortingRetryStatus },
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new OpenRouterCallError(
      kind,
      'network_error',
      maskKey(`OpenRouter ${kind}: ${message}`, apiKey),
      null,
      attempts,
      Math.max(0, now() - startedAt),
    );
  }

  const text = await res.text().catch(() => '');
  const durationMs = Math.max(0, now() - startedAt);
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!res.ok) {
    throw new OpenRouterCallError(
      kind,
      'http_error',
      maskKey(
        `OpenRouter ${kind}: HTTP ${res.status}: ${text.slice(0, ERROR_BODY_SNIPPET)}`,
        apiKey,
      ),
      res.status,
      attempts,
      durationMs,
      body,
    );
  }
  if (body === null) {
    throw new OpenRouterCallError(
      kind,
      'bad_response',
      maskKey(`OpenRouter ${kind}: ответ не JSON: ${text.slice(0, ERROR_BODY_SNIPPET)}`, apiKey),
      res.status,
      attempts,
      durationMs,
    );
  }
  return { httpStatus: res.status, body, attempts, durationMs };
}
