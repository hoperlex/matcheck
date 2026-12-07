/**
 * Тонкий клиент OpenRouter Decisions API (`POST /api/alpha/decisions`).
 *
 * Модели решений («System One») не генерируют текст: на каждый вопрос они
 * возвращают типизированный ответ с вероятностями. Через `chat/completions` их
 * не вызвать — поэтому отдельный клиент, а не `OpenRouterProvider`.
 *
 * Форма запроса и ответа — по документации OpenRouter на 07.12.2026
 * (`decisions-schema.md`, справочник `submit-a-decisions-request`). Живых проб
 * не было (решение владельца 07.12): первая живая проба — режим `probe`
 * скрипта `sorting-bench.ts` на бою. API — альфа, поэтому:
 *  - неизвестные поля ответа пропускаются (`passthrough`), а не роняют разбор;
 *  - ответ на каждый вопрос разбирается отдельно (`parseDecisionAnswer`):
 *    один странный ответ портит одну строку, а не весь документ.
 */
import { z } from 'zod';
import {
  decisionsUrl,
  OpenRouterCallError,
  type OpenRouterEndpoint,
} from './openrouter-endpoint.js';
import { postOpenRouterJson, type HttpClientOptions } from './openrouter-http.js';

/** Потолок ожидания одной попытки. Модели решений быстрые; 25 вопросов — один запрос. */
export const DECISIONS_TIMEOUT_MS = 60_000;

export interface DecisionsChoiceQuestion {
  type: 'choice';
  instructions: string;
  /** Ключ варианта → его описание для модели. */
  criteria: Record<string, string>;
}

export interface DecisionsRequest {
  model: string;
  /** Контекст для всех вопросов: строка, объект или массив. */
  state: unknown;
  questions: Record<string, DecisionsChoiceQuestion>;
}

export const DecisionsUsageSchema = z
  .object({
    input_tokens: z.number().int().min(0),
    output_tokens: z.number().int().min(0),
    cost: z.number().min(0).optional(),
  })
  .passthrough();

export const DecisionsResponseSchema = z
  .object({
    id: z.string().optional(),
    model: z.string(),
    provider: z.string().optional(),
    /** Ключ вопроса → ответ; каждый ответ разбирается отдельно. */
    answers: z.record(z.unknown()),
    usage: DecisionsUsageSchema,
  })
  .passthrough();
export type DecisionsResponse = z.infer<typeof DecisionsResponseSchema>;

const ChoiceAnswerSchema = z
  .object({
    type: z.literal('choice'),
    choice: z.string(),
    probabilities: z.record(z.number()).optional(),
    confidence: z.number().optional(),
  })
  .passthrough();

const RefusalAnswerSchema = z.object({ type: z.literal('refusal') }).passthrough();

export type DecisionAnswer =
  | {
      kind: 'choice';
      choice: string;
      probabilities: Record<string, number> | null;
      confidence: number | null;
    }
  | { kind: 'refusal' }
  | { kind: 'missing' }
  | { kind: 'unexpected'; detail: string };

/** Ответ на один вопрос: выбор, отказ, отсутствие или незнакомая форма. */
export function parseDecisionAnswer(raw: unknown): DecisionAnswer {
  if (raw === undefined || raw === null) return { kind: 'missing' };
  const choice = ChoiceAnswerSchema.safeParse(raw);
  if (choice.success) {
    return {
      kind: 'choice',
      choice: choice.data.choice,
      probabilities: choice.data.probabilities ?? null,
      confidence: choice.data.confidence ?? null,
    };
  }
  if (RefusalAnswerSchema.safeParse(raw).success) return { kind: 'refusal' };
  const type =
    typeof raw === 'object' && raw !== null && 'type' in raw
      ? String((raw as { type: unknown }).type)
      : typeof raw;
  return { kind: 'unexpected', detail: `type=${type}` };
}

export interface DecisionsCallResult {
  url: string;
  request: DecisionsRequest;
  /** Тело ответа как пришло — для «Отладки». */
  raw: unknown;
  response: DecisionsResponse;
  httpStatus: number;
  attempts: number;
  durationMs: number;
}

export interface DecisionsClient {
  /** Адрес вызова (без ключа) — для «Отладки». */
  readonly url: string;
  decide(req: DecisionsRequest): Promise<DecisionsCallResult>;
}

export function createDecisionsClient(
  endpoint: OpenRouterEndpoint,
  opts: HttpClientOptions = {},
): DecisionsClient {
  const url = decisionsUrl(endpoint.apiBaseUrl);
  return {
    url,
    async decide(request) {
      const res = await postOpenRouterJson({
        kind: 'decisions',
        url,
        apiKey: endpoint.apiKey,
        body: request,
        timeoutMs: opts.timeoutMs ?? DECISIONS_TIMEOUT_MS,
        opts,
      });
      const parsed = DecisionsResponseSchema.safeParse(res.body);
      if (!parsed.success) {
        throw new OpenRouterCallError(
          'decisions',
          'bad_response',
          `OpenRouter decisions: ответ не по схеме: ${parsed.error.issues
            .slice(0, 3)
            .map((i) => `${i.path.join('.') || '(корень)'}: ${i.message}`)
            .join('; ')}`,
          res.httpStatus,
          res.attempts,
          res.durationMs,
          res.body,
        );
      }
      return {
        url,
        request,
        raw: res.body,
        response: parsed.data,
        httpStatus: res.httpStatus,
        attempts: res.attempts,
        durationMs: res.durationMs,
      };
    },
  };
}
