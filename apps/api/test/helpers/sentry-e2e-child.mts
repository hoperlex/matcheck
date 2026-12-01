/**
 * Дочерний процесс сквозного теста Sentry (sentry-instrument-e2e.test.ts): ловушка
 * вместо Sentry — локальный HTTP-приёмник конвертов, Fastify с двумя маршрутами,
 * «хранилище RD» принимает PUT. Режим `real` подключает НАСТОЯЩИЙ src/instrument.ts
 * через SENTRY_DSN; режим `bare` — Sentry без чистящих хуков (контроль: маркеры в
 * этом сценарии действительно уходят). Результат — последняя строка stdout
 * `E2E_RESULT:<json>`. Маркеры приходят в E2E_MARKERS.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import zlib from 'node:zlib';

const markers = JSON.parse(process.env.E2E_MARKERS ?? '{}') as Record<string, string>;
const mode = process.env.E2E_MODE ?? 'real';
const envelopes: string[] = [];

const sink = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    let buf = Buffer.concat(chunks);
    if (req.headers['content-encoding'] === 'gzip') buf = zlib.gunzipSync(buf);
    envelopes.push(buf.toString('utf8'));
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
});
await new Promise<void>((resolve) => sink.listen(0, '127.0.0.1', () => resolve()));
const sinkPort = (sink.address() as AddressInfo).port;

const storage = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => res.writeHead(200).end());
});
await new Promise<void>((resolve) => storage.listen(0, '127.0.0.1', () => resolve()));
const storagePort = (storage.address() as AddressInfo).port;

process.env.SENTRY_DSN = `http://public@127.0.0.1:${sinkPort}/1`;
process.env.SENTRY_TRACES_SAMPLE_RATE = '1';
if (mode === 'real') {
  await import('../../src/instrument.ts');
} else {
  const SentryInit = await import('@sentry/node');
  SentryInit.init({ dsn: process.env.SENTRY_DSN, tracesSampleRate: 1, sendDefaultPii: false });
}
const Sentry = await import('@sentry/node');
const { default: Fastify } = await import('fastify');

const app = Fastify();
app.post('/api/send', async () => {
  const res = await fetch(
    `http://127.0.0.1:${storagePort}/bucket/key?X-Amz-Credential=${markers.cred}&X-Amz-Signature=${markers.sig}`,
    {
      method: 'PUT',
      body: Buffer.from('document bytes'),
      headers: { 'content-type': 'application/pdf' },
    },
  );
  await res.arrayBuffer();
  return { ok: true };
});
app.get('/api/share/:token', async () => ({ ok: true }));
app.post('/api/login', async () => {
  throw new Error('boom');
});
Sentry.setupFastifyErrorHandler(app);
await app.listen({ port: 0, host: '127.0.0.1' });
const port = (app.server.address() as AddressInfo).port;

const headers = {
  'content-type': 'application/json',
  authorization: `Bearer ${markers.jwt}`,
};
await fetch(`http://127.0.0.1:${port}/api/send`, {
  method: 'POST',
  headers,
  body: JSON.stringify({ rows: [{ name: `Иванов Иван ${markers.body}` }] }),
});
await fetch(`http://127.0.0.1:${port}/api/login`, {
  method: 'POST',
  headers,
  body: JSON.stringify({ login: 'user', password: markers.pass }),
});
// Входящий запрос с share-токеном в пути и query-строкой: Fastify кладёт сырой адрес в http.route.
await fetch(`http://127.0.0.1:${port}/api/share/${markers.share}?q=${markers.query}`, { headers });
await new Promise((resolve) => setTimeout(resolve, 400));
await Sentry.flush(3000);

await app.close();
sink.close();
storage.close();
// Вывод в канал может быть большим: выходим только после записи, иначе хвост обрежется.
process.stdout.write(`E2E_RESULT:${JSON.stringify({ envelopes })}\n`, () => process.exit(0));
