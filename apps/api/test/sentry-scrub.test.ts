/**
 * Чистка событий Sentry сервера (`src/instrument.ts`): настоящий клиент Sentry с
 * транспортом-ловушкой и `tracesSampleRate: 1`, хуки — те самые функции, которыми
 * `Sentry.init` в instrument.ts инициализирован (они экспортируются). Проводка хуков
 * в сам `Sentry.init` проверяется отдельно, сквозным тестом на процессе с настоящим
 * instrument.ts (sentry-instrument-e2e.test.ts).
 *
 * Контрольные замеры «до чистки» в каждом тесте доказывают, что маркер в событие
 * действительно попадал бы: иначе «маркера нет» ничего не значило бы.
 *
 * Искомые строки собираются из частей: к кадрам стека Sentry прикладывает строки
 * исходника вокруг вызова (`pre_context`/`post_context`), и литерал нашёлся бы сам.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as Sentry from '@sentry/node';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// instrument.ts вызывает Sentry.init, если задан DSN: в тестах — только функции.
vi.hoisted(() => {
  delete process.env.SENTRY_DSN;
});
import {
  sentryBeforeBreadcrumb,
  sentryBeforeSend,
  sentryBeforeSendSpan,
  sentryBeforeSendTransaction,
} from '../src/instrument.js';

const m = (...parts: string[]) => parts.join('');
const SIG = m('SIG', 'MARK', 'X1');
const CRED = m('CRED', 'MARK', 'X1');
const JWT = m('JWT', 'MARK', 'X1');
const BODY = m('BODY', 'MARK', 'X1');
const PASS = m('PASS', 'MARK', 'X1');
const TOKEN = m('TOK', 'MARK', 'X1');
const COOKIE = m('COOKIE', 'MARK', 'X1');
const SHARE = m('SHARE', 'MARK', 'X1');
const QUERY = m('QUERY', 'MARK', 'X1');
const AMZ_SIGNATURE = ['X-Amz', 'Signature'].join('-');
const AMZ_CREDENTIAL = ['X-Amz', 'Credential'].join('-');

/** Снимок значимых частей события (целиком оно содержит циклические ссылки). */
function snapshot(event: Sentry.Event): string {
  return JSON.stringify({
    request: event.request,
    contexts: event.contexts,
    spans: event.spans,
    extra: event.extra,
  });
}

const sent: string[] = [];
const rawSpans: string[] = [];
const rawTransactions: string[] = [];
const rawErrors: string[] = [];
let server: http.Server;
let origin = '';

beforeAll(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => res.writeHead(200).end('ok'));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  Sentry.init({
    dsn: 'https://public@example.invalid/1',
    sendDefaultPii: false,
    tracesSampleRate: 1,
    transport: () => ({
      send: async (envelope) => {
        sent.push(JSON.stringify(envelope));
        return {};
      },
      flush: async () => true,
    }),
    // Контроль «до чистки»: обёртки запоминают событие, затем отдают его настоящему хуку.
    beforeSend: (event) => {
      rawErrors.push(snapshot(event));
      return sentryBeforeSend(event);
    },
    beforeSendTransaction: (event) => {
      rawTransactions.push(snapshot(event));
      return sentryBeforeSendTransaction(event);
    },
    beforeSendSpan: sentryBeforeSendSpan,
    beforeBreadcrumb: sentryBeforeBreadcrumb,
  });
  // Атрибуты спана в момент завершения — до beforeSendSpan.
  Sentry.getClient()?.on('spanEnd', (span) => {
    rawSpans.push(JSON.stringify(Sentry.spanToJSON(span).data));
  });
});

afterAll(async () => {
  await Sentry.close(2000);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  sent.length = 0;
  rawSpans.length = 0;
  rawTransactions.length = 0;
  rawErrors.length = 0;
});

type SentEvent = Record<string, unknown> & {
  type?: string;
  request?: { headers?: Record<string, string>; data?: unknown; url?: string };
  spans?: Array<{ data?: Record<string, unknown>; description?: string }>;
  contexts?: { trace?: { data?: Record<string, unknown> } };
};

/** События из пойманных конвейеров: [заголовок, [[заголовок элемента, событие], …]]. */
function sentEvents(): SentEvent[] {
  const out: SentEvent[] = [];
  for (const line of sent) {
    const envelope = JSON.parse(line) as [unknown, Array<[unknown, SentEvent]>];
    for (const [, payload] of envelope[1]) out.push(payload);
  }
  return out;
}

describe('FB-01: спаны трейсинга не уносят подпись ссылки загрузки', () => {
  it('исходящий PUT на presigned-ссылку: подписи нет ни в спанах, ни в транзакции', async () => {
    await Sentry.withIsolationScope(async () => {
      await Sentry.startSpan(
        { name: 'POST /api/v1/admin/rd/runs/:id/send', op: 'http.server' },
        async () => {
          const res = await fetch(
            `${origin}/upload/dex_x/0?${AMZ_SIGNATURE}=${SIG}&${AMZ_CREDENTIAL}=${CRED}#frag`,
            { method: 'PUT', body: Buffer.from('bytes') },
          );
          await res.arrayBuffer();
        },
      );
    });
    await Sentry.flush(2000);

    // Контроль: инструментация undici кладёт подпись в атрибуты спана (иначе тест пуст).
    const raw = rawSpans.join('\n');
    expect(raw, 'атрибуты спана до чистки').toContain(SIG);
    expect(raw).toContain('url.query');

    const out = sent.join('\n');
    expect(out, 'спаны ушли в Sentry').toContain('/upload/dex_x/0');
    for (const forbidden of [SIG, CRED, AMZ_SIGNATURE, AMZ_CREDENTIAL, 'url.query', 'http.query']) {
      expect(out, `«${forbidden}» в отправленных данных`).not.toContain(forbidden);
    }
    // Путь остаётся: диагностике он нужен.
    const spans = sentEvents().flatMap((e) => e.spans ?? []);
    expect(spans.some((s) => String(s.data?.['url.full'] ?? '').endsWith('/upload/dex_x/0'))).toBe(
      true,
    );
  });

  it('функция хука: url.full/http.url/url/http.target — без query, query и фрагмент удалены, описание чистится', () => {
    const span = sentryBeforeSendSpan({
      span_id: 'a',
      trace_id: 'b',
      start_timestamp: 1,
      description: `PUT ${origin}/k?${AMZ_SIGNATURE}=${SIG}`,
      data: {
        'url.full': `${origin}/k?${AMZ_SIGNATURE}=${SIG}#f`,
        'http.url': `${origin}/k?${AMZ_SIGNATURE}=${SIG}`,
        url: `${origin}/k?${AMZ_SIGNATURE}=${SIG}`,
        'http.target': `/k?${AMZ_SIGNATURE}=${SIG}`,
        'url.query': `?${AMZ_SIGNATURE}=${SIG}`,
        'http.query': `?${AMZ_SIGNATURE}=${SIG}`,
        'url.fragment': '#f',
        'http.fragment': '#f',
        'http.method': 'PUT',
      },
    });
    expect(span.data).toEqual({
      'url.full': `${origin}/k`,
      'http.url': `${origin}/k`,
      url: `${origin}/k`,
      'http.target': '/k',
      'http.method': 'PUT',
    });
    expect(span.description).toBe(`PUT ${origin}/k`);
    expect(JSON.stringify(span)).not.toContain(SIG);
  });
});

describe('FB-07: спан Fastify не уносит сырой адрес входящего запроса', () => {
  it('http.route и описание с share-токеном и query: уходит только путь с меткой токена', async () => {
    const raw = `/api/v1/share/${SHARE}?q=${QUERY}`;
    await Sentry.withIsolationScope(async () => {
      await Sentry.startSpan({ name: 'GET /api/v1/share/:token', op: 'http.server' }, async () => {
        await Sentry.startSpan(
          {
            name: `GET ${raw}`,
            op: 'request-handler.fastify',
            attributes: { 'http.route': raw, 'http.method': 'GET' },
          },
          async () => undefined,
        );
      });
    });
    await Sentry.flush(2000);

    // Контроль: до чистки адрес лежит и в http.route, и в описании.
    const before = rawSpans.join('\n');
    expect(before, 'http.route до чистки').toContain(SHARE);
    const out = sent.join('\n');
    expect(out, 'спан ушёл в Sentry').toContain('/api/v1/share/');
    for (const forbidden of [SHARE, QUERY]) {
      expect(out, `«${forbidden}» в отправленных данных`).not.toContain(forbidden);
    }
    const spans = sentEvents().flatMap((e) => e.spans ?? []);
    const handler = spans.find((s) => s.data?.['sentry.op'] === 'request-handler.fastify');
    expect(handler?.data?.['http.route']).toBe('/api/v1/share/[token]');
    expect(handler?.description).toBe('GET /api/v1/share/[token]');
  });

  it('функция хука: относительные пути в описании чистятся, обычный текст и SQL не страдают', () => {
    const cleaned = (description: string) =>
      sentryBeforeSendSpan({
        span_id: 'a',
        trace_id: 'b',
        start_timestamp: 1,
        description,
        data: {},
      }).description;
    expect(cleaned(`GET /api/v1/share/${SHARE}?q=${QUERY}#f`)).toBe('GET /api/v1/share/[token]');
    expect(cleaned(`/api/v1/share/${SHARE}`)).toBe('/api/v1/share/[token]');
    expect(cleaned('GET /api/v1/deliveries/:id')).toBe('GET /api/v1/deliveries/:id');
    expect(cleaned('select a / b from t where x = ?')).toBe('select a / b from t where x = ?');
    expect(cleaned('POST')).toBe('POST');
    const data = sentryBeforeSendSpan({
      span_id: 'a',
      trace_id: 'b',
      start_timestamp: 1,
      data: { 'http.route': `/api/v1/share/${SHARE}?q=${QUERY}` },
    }).data;
    expect(data).toEqual({ 'http.route': '/api/v1/share/[token]' });
  });
});

describe('FB-02: транзакции не уносят заголовки и тело входящего запроса', () => {
  it('Authorization и JSON-тело с маркерами: в транзакции заголовок вычеркнут, тела нет', async () => {
    await Sentry.withIsolationScope(async (scope) => {
      scope.setSDKProcessingMetadata({
        normalizedRequest: {
          method: 'POST',
          url: `http://api.example.test/api/v1/admin/sorting/run?token=${TOKEN}`,
          headers: {
            authorization: `Bearer ${JWT}`,
            cookie: `sid=${COOKIE}`,
            'content-type': 'application/json',
          },
          data: JSON.stringify({ rows: [{ name: `Иванов Иван ${BODY}` }], password: PASS }),
        },
      });
      await Sentry.startSpan(
        { name: 'POST /api/v1/admin/sorting/run', op: 'http.server' },
        async () => undefined,
      );
    });
    await Sentry.flush(2000);

    // Контроль: до чистки в транзакции были и заголовок, и тело.
    const raw = rawTransactions.join('\n');
    expect(raw, 'транзакция до чистки несёт заголовок').toContain(JWT);
    expect(raw, 'транзакция до чистки несёт тело').toContain(BODY);

    const out = sent.join('\n');
    for (const forbidden of [JWT, BODY, PASS, COOKIE, TOKEN]) {
      expect(out, `«${forbidden}» в отправленных данных`).not.toContain(forbidden);
    }
    const tx = sentEvents().find((e) => e.type === 'transaction');
    expect(tx?.request?.headers?.authorization).toBe('[REDACTED]');
    expect(tx?.request).not.toHaveProperty('data');
    expect(tx?.request?.url).toBe('http://api.example.test/api/v1/admin/sorting/run');
  });

  it('данные корневого спана в contexts.trace.data тоже чистятся (beforeSendSpan корень не видит)', () => {
    const event = sentryBeforeSendTransaction({
      type: 'transaction',
      contexts: {
        trace: {
          trace_id: 'a',
          span_id: 'b',
          data: {
            'url.full': `${origin}/k?${AMZ_SIGNATURE}=${SIG}`,
            'http.query': `?${AMZ_SIGNATURE}=${SIG}`,
          },
        },
      },
      spans: [
        {
          span_id: 'c',
          trace_id: 'a',
          start_timestamp: 1,
          description: `GET ${origin}/k?${AMZ_SIGNATURE}=${SIG}`,
          data: { 'http.url': `${origin}/k?${AMZ_SIGNATURE}=${SIG}`, 'url.query': `?x=${SIG}` },
        },
      ],
    });
    expect(JSON.stringify(event)).not.toContain(SIG);
    expect(event.contexts?.trace?.data).toEqual({ 'url.full': `${origin}/k` });
  });
});

describe('FB-02+: тело-строка в событии-ошибке', () => {
  async function captureWithBody(data: unknown): Promise<SentEvent> {
    await Sentry.withIsolationScope(async (scope) => {
      scope.setSDKProcessingMetadata({
        normalizedRequest: {
          method: 'POST',
          url: `http://api.example.test/api/v1/auth/login`,
          headers: { authorization: `Bearer ${JWT}` },
          data,
        },
      });
      Sentry.captureException(new Error('boom'));
    });
    await Sentry.flush(2000);
    const event = sentEvents().find((e) => e.type === undefined && e.request);
    expect(event, 'событие-ошибка отправлено').toBeDefined();
    return event!;
  }

  it('JSON-строка: разобрана, вычищена по ключам и собрана обратно в строку', async () => {
    const event = await captureWithBody(
      JSON.stringify({
        password: PASS,
        nested: { token: TOKEN, list: [{ authorization: JWT }] },
        note: 'ok',
      }),
    );
    expect(rawErrors.join('\n'), 'до чистки тело-строка несёт пароль').toContain(PASS);
    expect(typeof event.request?.data).toBe('string');
    expect(JSON.parse(event.request!.data as string)).toEqual({
      password: '[REDACTED]',
      nested: { token: '[REDACTED]', list: [{ authorization: '[REDACTED]' }] },
      note: 'ok',
    });
    const out = sent.join('\n');
    for (const forbidden of [PASS, TOKEN, JWT]) expect(out).not.toContain(forbidden);
  });

  it('строка не разобралась (форма, обрезок) — тело удалено целиком', async () => {
    const event = await captureWithBody(`password=${PASS}&x=1`);
    expect(event.request).not.toHaveProperty('data');
    expect(sent.join('\n')).not.toContain(PASS);
  });

  it('объект вместо строки чистится как раньше', async () => {
    const event = await captureWithBody({ password: PASS, ok: 1 });
    expect(event.request?.data).toEqual({ password: '[REDACTED]', ok: 1 });
  });
});

describe('данные документов и вложенные поля', () => {
  it('значения за пределом глубины очистки вырезаются', () => {
    let nested: unknown = { password: PASS };
    for (let i = 0; i < 8; i++) nested = [nested];
    const cleaned = sentryBeforeSend({ type: undefined, extra: { nested, requestId: 'abc' } });
    expect(cleaned.extra?.requestId).toBe('abc');
    expect(JSON.stringify(cleaned.extra)).toContain('[TRUNCATED]');
    expect(JSON.stringify(cleaned.extra)).not.toContain(PASS);
  });

  it('тело сортировки удаляется и из события ошибки', () => {
    const cleaned = sentryBeforeSend({
      type: undefined,
      request: { url: `${origin}/api/v1/admin/sorting/run?debug=1`, data: { rows: [BODY] } },
    });
    expect(cleaned.request?.data).toBeUndefined();
    expect(cleaned.request?.url).toBe(`${origin}/api/v1/admin/sorting/run`);
  });
});

describe('хлебные крошки', () => {
  it('url без query, http.query/http.fragment удалены', () => {
    const crumb = sentryBeforeBreadcrumb({
      category: 'fetch',
      data: {
        url: `${origin}/k?${AMZ_SIGNATURE}=${SIG}`,
        'http.query': `?${SIG}`,
        'http.fragment': '#f',
      },
    });
    expect(crumb.data).toEqual({ url: `${origin}/k` });
  });
});
