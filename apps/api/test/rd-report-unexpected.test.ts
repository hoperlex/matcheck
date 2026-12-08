/**
 * Неожиданные ошибки маршрутов RD (Б3): безопасное описание для журнала и очищенное
 * событие в Sentry сервера.
 *
 * Sentry здесь НАСТОЯЩИЙ (`Sentry.init` с транспортом-ловушкой): хлебные крошки к
 * событию добавляются при его сборке, подменой `captureException` их не увидеть.
 * Интеграция fetch пишет на каждый исходящий запрос крошку с `http.query` — у PUT
 * на ссылку загрузки RD там подпись `X-Amz-Signature`. Подписанная ссылка в Sentry
 * не должна попадать ни при каких условиях.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as Sentry from '@sentry/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  describeUnexpected,
  isReported,
  markReported,
  reportUnexpected,
} from '../src/domain/rd/runs-util.js';

const MARKER = 'MARKERSIG_B3_14';
// Искомые строки собираются из частей: Sentry прикладывает к кадрам стека строки исходника вокруг
// вызова (`pre_context`/`post_context`), и литерал в самом тесте нашёлся бы там сам.
const SIGNATURE_PARAM = ['X-Amz', 'Signature'].join('-');
const QUERY_KEY = ['http', 'query'].join('.');
const SECRET = ['SECRET', 'VALUE'].join('-');
const sent: string[] = [];
let server: http.Server;
let origin = '';

beforeAll(async () => {
  server = http.createServer((_req, res) => res.writeHead(200).end('ok'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  Sentry.init({
    dsn: 'https://public@example.invalid/1',
    sendDefaultPii: false,
    tracesSampleRate: 0,
    transport: () => ({
      send: async (envelope) => {
        sent.push(JSON.stringify(envelope));
        return {};
      },
      flush: async () => true,
    }),
    // Как в instrument.ts ДО поправки: обрезается только `data.url`, а `http.query` остаётся.
    // Тест не должен зависеть от того, почистил ли крошки общий файл, — защита в `reportUnexpected` своя.
    beforeBreadcrumb(breadcrumb) {
      if (breadcrumb.data && typeof breadcrumb.data.url === 'string') {
        breadcrumb.data.url = breadcrumb.data.url.split('?')[0];
      }
      return breadcrumb;
    },
  });
});

afterAll(async () => {
  await Sentry.close(2000);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('reportUnexpected: событие без хлебных крошек', () => {
  it('подпись ссылки загрузки из крошки исходящего fetch в событие не попадает', async () => {
    await Sentry.withIsolationScope(async () => {
      const res = await fetch(
        `${origin}/upload/dex_x/0?${SIGNATURE_PARAM}=${MARKER}&${['X-Amz', 'Expires'].join('-')}=900`,
        {
          method: 'PUT',
          body: Buffer.from('bytes'),
        },
      );
      await res.arrayBuffer();

      // Базовая линия: обычный captureException в той же области несёт подпись — иначе тест пуст.
      Sentry.captureException(new Error('baseline'));
      await Sentry.flush(2000);
      expect(sent.splice(0).join('\n'), 'проба Sentry не видит крошку fetch').toContain(MARKER);

      const err = Object.assign(new Error(`Failed query: insert\nparams: ${SECRET}`), {
        cause: { code: '08006' },
      });
      reportUnexpected('route', describeUnexpected(err));
      await Sentry.flush(2000);

      const event = sent.splice(0).join('\n');
      expect(event).toContain('RdUnexpectedError');
      expect(event).toContain('rd route: Error 08006');
      expect(event).not.toContain(MARKER);
      expect(event).not.toContain(SIGNATURE_PARAM);
      expect(event).not.toContain(QUERY_KEY);
      expect(event).not.toContain(SECRET);
    });
  });
});

describe('describeUnexpected: кадры стека без шапки с сообщением', () => {
  it('строки «    at …» внутри текста сообщения не считаются кадрами', () => {
    const err = new Error(`boom\n    at evil (/etc/secret.js:1:1)\nparams: ${SECRET}`);
    const info = describeUnexpected(err);
    expect(info.stack_frames.length).toBeGreaterThan(0); // настоящие кадры на месте
    expect(info.stack_frames.join('\n')).not.toContain('evil');
    expect(info.stack_frames.join('\n')).not.toContain(SECRET);
  });

  it('имя сменили после создания (шапка стека не совпадает) — всё равно без текста сообщения', () => {
    const err = new Error('boom\n    at evil (/etc/secret.js:1:1)');
    err.name = 'Renamed';
    const info = describeUnexpected(err);
    expect(info.error_name).toBe('Renamed');
    expect(info.stack_frames.length).toBeGreaterThan(0);
    expect(info.stack_frames.join('\n')).not.toContain('evil');
  });

  it('ошибка без сообщения и без стека не ломает описатель', () => {
    const noMessage = new Error('');
    expect(describeUnexpected(noMessage).stack_frames.length).toBeGreaterThan(0);
    expect(describeUnexpected('строка')).toEqual({
      error_name: 'unknown',
      sqlstate: null,
      stack_frames: [],
    });
    expect(describeUnexpected(null).stack_frames).toEqual([]);
  });
});

describe('markReported / isReported: одно событие в Sentry на попытку', () => {
  it('помеченная ошибка опознаётся; пометка невидима для ключей, JSON и журнала', () => {
    const err = new Error('сбой');
    expect(isReported(err)).toBe(false);
    expect(markReported(err)).toBe(err);
    expect(isReported(err)).toBe(true);
    expect(Object.keys(err)).toEqual([]);
    expect(JSON.stringify(err)).toBe('{}');
  });

  it('не-объекты пометить нельзя и ошибки не бросает: isReported — false', () => {
    expect(markReported('строка')).toBe('строка');
    expect(isReported('строка')).toBe(false);
    expect(isReported(null)).toBe(false);
    expect(isReported(undefined)).toBe(false);
  });
});
