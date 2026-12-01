/**
 * Инициализация Sentry ДО всего остального.
 *
 * Импортируется ПЕРВОЙ строкой в index.ts и worker.ts — чтобы Sentry.init
 * отработал раньше, чем вычислятся модули Fastify/http/undici/postgres/bullmq
 * (иначе авто-инструментация не подхватит их). Файл намеренно зависит только от
 * @sentry/node и читает process.env НАПРЯМУЮ (без loadEnv), чтобы не тянуть цепочку.
 *
 * Если SENTRY_DSN не задан — init не вызывается, всё превращается в no-op
 * (captureException/flush безопасны). Так локальная/тестовая среда не шлёт события.
 *
 * Безопасность: sendDefaultPii:false + beforeSend/beforeSendTransaction/
 * beforeSendSpan/beforeBreadcrumb вырезают токены, пароли, хэши, ПДн и подписи
 * ссылок. Список ключей синхронизирован с redact в lib/logger.ts. Функции хуков
 * экспортируются для тестов (test/sentry-scrub.test.ts); Sentry.init использует
 * ровно их.
 */
import * as Sentry from '@sentry/node';
import type { Breadcrumb, ErrorEvent, Event, NodeOptions, RequestEventData } from '@sentry/node';

type TransactionEvent = Parameters<NonNullable<NodeOptions['beforeSendTransaction']>>[0];
type SpanJson = Parameters<NonNullable<NodeOptions['beforeSendSpan']>>[0];

const dsn = process.env.SENTRY_DSN;

// Ключи, значения которых НИКОГДА не уходят в Sentry (сравнение по lower-case).
const SENSITIVE_KEYS = new Set([
  'password',
  'currentpassword',
  'newpassword',
  'token',
  'refreshtoken',
  'accesstoken',
  'tokenhash',
  'passwordhash',
  'authorization',
  'cookie',
  'set-cookie',
  'apikey',
  'api_key',
  // Машинный канал 1С (OAuth-имена полей): секрет учётки и выданный токен.
  'client_secret',
  'clientsecret',
  'access_token',
  'csrf',
  'x-csrf-token',
  'email',
  'senderemail',
  'fullname',
  'full_name',
  'phone',
]);

function redactDeep(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[TRUNCATED]';
  if (value == null) return value;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEYS.has(k.toLowerCase()) ? '[REDACTED]' : redactDeep(v, depth + 1);
    }
    return out;
  }
  return value;
}

// Вырезаем share-токен из пути, любую query-строку (в т.ч. presigned-подписи)
// и фрагмент. Фрагмент до сервера не доходит, но URL сюда попадает и с фронта
// через общий Sentry-проект, а во фрагменте ездит токен смены пароля.
function scrubUrl(url: string | undefined): string | undefined {
  if (!url) return url;
  const noShareToken = url.replace(/\/share\/[^/?#]+/i, '/share/[token]');
  const cut = noShareToken.search(/[?#]/);
  return cut === -1 ? noShareToken : noShareToken.slice(0, cut);
}

// Ключи данных спана с адресом: путь оставляем, query и фрагмент вырезаем. `http.route`
// у спана Fastify — не шаблон маршрута, а сырой `request.url` входящего запроса (с
// share-токеном в пути и query-строкой).
const SPAN_URL_KEYS = ['url.full', 'http.url', 'url', 'http.target', 'http.route'] as const;
// Query и фрагмент отдельными ключами: инструментация undici/http пишет их в спан, а
// там подписи presigned-ссылок (X-Amz-Signature), в т.ч. ссылок загрузки RD.
const SPAN_DROP_KEYS = ['url.query', 'http.query', 'url.fragment', 'http.fragment'] as const;

function scrubSpanData(data: Record<string, unknown> | undefined): void {
  if (!data) return;
  for (const key of SPAN_URL_KEYS) {
    if (typeof data[key] === 'string') data[key] = scrubUrl(data[key]);
  }
  for (const key of SPAN_DROP_KEYS) delete data[key];
}

// Описание спана бывает вида «PUT https://host/path?X-Amz-Signature=…» (исходящий
// запрос) или «GET /api/v1/share/<токен>?q=…» (спан Fastify с сырым адресом входящего).
function scrubDescription(description: string | undefined): string | undefined {
  if (!description) return description;
  return description
    .replace(/\bhttps?:\/\/[^\s"']+/gi, (m) => scrubUrl(m) ?? m)
    .replace(
      /(^|\s)(\/[^\s"']*)/g,
      (_m, lead: string, path: string) => lead + (scrubUrl(path) ?? path),
    );
}

// Тело запроса: строку (так его кладёт RequestData) разбираем как JSON, чистим по
// SENSITIVE_KEYS и собираем обратно; не разобралась (форма, обрезок) — тела нет вовсе.
function scrubBody(data: unknown): unknown {
  if (typeof data !== 'string') return redactDeep(data);
  try {
    return JSON.stringify(redactDeep(JSON.parse(data)));
  } catch {
    return undefined;
  }
}

// Общая чистка запроса для ошибок и транзакций. У транзакции тело удаляется целиком:
// диагностике оно не нужно, а в нём бывают строки документов с ПДн.
function scrubRequest(req: RequestEventData, dropBody: boolean): void {
  delete req.cookies;
  delete req.query_string;
  if (req.headers) {
    for (const h of Object.keys(req.headers)) {
      if (SENSITIVE_KEYS.has(h.toLowerCase())) req.headers[h] = '[REDACTED]';
    }
  }
  req.url = scrubUrl(req.url);
  // В строках сортировки могут быть личные данные из распознанного документа.
  if (dropBody || req.url?.replace(/\/$/, '').endsWith('/api/v1/admin/sorting/run')) {
    delete req.data;
  } else if (req.data !== undefined) {
    const safe = scrubBody(req.data);
    if (safe === undefined) delete req.data;
    else req.data = safe;
  }
}

function scrubEvent(event: Event, dropBody: boolean): void {
  if (event.request) scrubRequest(event.request, dropBody);
  if (event.extra) event.extra = redactDeep(event.extra) as Record<string, unknown>;
  if (event.contexts) {
    event.contexts = redactDeep(event.contexts) as NonNullable<typeof event.contexts>;
  }
  if (event.user) {
    event.user = { id: event.user.id, username: undefined, ...pickIdRole(event.user) };
  }
}

export function sentryBeforeSend(event: ErrorEvent): ErrorEvent {
  scrubEvent(event, false);
  return event;
}

// Транзакции (при SENTRY_TRACES_SAMPLE_RATE > 0): та же чистка запроса, что и у
// ошибок, плюс без тела. Корневой спан живёт в contexts.trace.data и в beforeSendSpan
// не попадает, поэтому его данные и спаны-потомки чистятся и здесь.
export function sentryBeforeSendTransaction(event: TransactionEvent): TransactionEvent {
  scrubEvent(event, true);
  scrubSpanData(event.contexts?.trace?.data);
  for (const span of event.spans ?? []) {
    scrubSpanData(span.data);
    span.description = scrubDescription(span.description);
  }
  return event;
}

// Дочерние спаны (исходящий fetch к RD и хранилищу, SQL, Redis).
export function sentryBeforeSendSpan(span: SpanJson): SpanJson {
  scrubSpanData(span.data);
  span.description = scrubDescription(span.description);
  return span;
}

export function sentryBeforeBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb {
  if (breadcrumb.data) {
    if (typeof breadcrumb.data.url === 'string') {
      breadcrumb.data.url = scrubUrl(breadcrumb.data.url);
    }
    // Интеграция fetch кладёт query-строку и фрагмент отдельными полями — в них
    // подписи presigned-ссылок (X-Amz-Signature), в т.ч. ссылок загрузки RD.
    delete breadcrumb.data['http.query'];
    delete breadcrumb.data['http.fragment'];
    breadcrumb.data = redactDeep(breadcrumb.data) as Record<string, unknown>;
  }
  return breadcrumb;
}

if (dsn) {
  Sentry.init({
    dsn,
    environment: process.env.SENTRY_ENVIRONMENT ?? process.env.NODE_ENV ?? 'development',
    release: process.env.SENTRY_RELEASE,
    tracesSampleRate: Number(process.env.SENTRY_TRACES_SAMPLE_RATE ?? '0') || 0,
    sendDefaultPii: false,
    beforeSend: sentryBeforeSend,
    beforeSendTransaction: sentryBeforeSendTransaction,
    beforeSendSpan: sentryBeforeSendSpan,
    beforeBreadcrumb: sentryBeforeBreadcrumb,
  });
}

// Оставляем в user только id и role (без email/имени/ip).
function pickIdRole(user: { id?: string | number; [k: string]: unknown }): {
  id?: string | number;
  role?: unknown;
} {
  return { id: user.id, role: user.role };
}
