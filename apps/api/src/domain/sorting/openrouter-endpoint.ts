/**
 * Адрес и ключ OpenRouter для сортировки строк (Decisions API) — и ошибка вызова.
 *
 * Адрес и ключ — те же, что у провайдера распознавания: запись
 * `llm_provider_credentials` вида `openrouter` (см. `credentials.ts`). Живые
 * вызовы делает только бой по боевому ключу (решение владельца 07.12.2026):
 * ни скрипт замера, ни тесты ключа из env не берут.
 *
 * Базовый адрес хранится как `…/api/v1` (у боя — прокси оператора
 * `https://proxyllm.fvds.ru/api/v1`). Decisions — альфа-путь `…/api/alpha/decisions`,
 * поэтому хвост `/v1` базового адреса заменяется на `/alpha/decisions`.
 *
 * До 08.12.2026 прокси отвечал на этот путь 404 «Route … not found»; 08.12 оператор
 * его открыл (проба на бою: 200). Эмбеддинги сортировщик больше не вызывает (два захода
 * Decisions, план `temp/material-groups/plan-two-pass.md`, ред. 3).
 */

export interface OpenRouterEndpoint {
  /** Базовый адрес вида `https://host/api/v1`. */
  apiBaseUrl: string;
  apiKey: string;
}

function trimSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

/**
 * `…/api/v1` → `…/api/alpha/decisions`. Базовый адрес без хвоста `/v1` —
 * ошибка настройки: угадывать путь альфа-API не будем.
 */
export function decisionsUrl(apiBaseUrl: string): string {
  const base = trimSlash(apiBaseUrl);
  if (!/\/v1$/.test(base)) {
    throw new Error(
      `Базовый адрес OpenRouter должен оканчиваться на /v1 (вида https://host/api/v1), а не «${base}»`,
    );
  }
  return `${base.slice(0, -'/v1'.length)}/alpha/decisions`;
}

export type OpenRouterCallKind = 'decisions';

/**
 * Вызов OpenRouter не удался: HTTP-ошибка (после повторов), обрыв, таймаут или
 * ответ, не прошедший проверку формы. Сообщение — без ключа.
 */
export class OpenRouterCallError extends Error {
  constructor(
    readonly kind: OpenRouterCallKind,
    readonly code: 'http_error' | 'network_error' | 'bad_response',
    message: string,
    readonly httpStatus: number | null,
    readonly attempts: number,
    readonly durationMs: number,
    /** Разобранное тело ответа (если было) — для вкладки «Отладка». */
    readonly responseBody: unknown = null,
  ) {
    super(message);
    this.name = 'OpenRouterCallError';
  }
}

/** Ключ не должен попасть ни в сообщение, ни в «Отладку», даже если сервер его отразил. */
export function maskKey(text: string, apiKey: string): string {
  if (!apiKey) return text;
  return text.split(apiKey).join('***');
}

/** Статусы, на которых сортировка повторяет вызов с паузой: 429 и любые 5xx. */
export function isSortingRetryStatus(status: number): boolean {
  return status === 429 || status >= 500;
}
