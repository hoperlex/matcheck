/**
 * GET/PUT /api/v1/admin/settings на настоящем PostgreSQL: внешний сервис и
 * подсказка RD (заготовка) рядом со «Способом распознавания».
 *
 * Держим: 'rd' — осмысленный 422 (не 400/500); подсказка длиннее 2000 — 422,
 * ровно 2000 — можно; поля независимы в обе стороны (проверяем по строкам
 * таблицы settings, а не только по ответу: «не создал лишнюю строку» и «не
 * сдвинул updated_at» ответом не видны); отказ по одному полю не применяет
 * соседнее из того же тела.
 *
 * Настройки — общая таблица: три затронутых ключа до набора запоминаются и
 * после него возвращаются как были.
 *
 * Запуск: см. шапку auth-login.int.test.ts (TEST_DATABASE_URL).
 */
import { vi, afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// Модульный db (domain/settings/app-settings.ts) создаётся на импорте — до любого
// beforeAll, поэтому подменяем DATABASE_URL заранее.
vi.hoisted(() => {
  if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
});

import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import postgres from 'postgres';
import { appSettingsRoutes } from '../../src/routes/admin/settings.js';
import type { AuthUser } from '../../src/plugins/auth.js';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

const KEYS = ['upd.parse_mode', 'external_service', 'rd.prompt_hint'] as const;
const URL = '/api/v1/admin/settings';

suite('/admin/settings — внешний сервис и подсказка RD (реальный PostgreSQL)', () => {
  let app: FastifyInstance;
  let sql: ReturnType<typeof postgres>;
  let currentUser: AuthUser;
  let saved: { key: string; value: unknown }[] = [];

  const as = (role: AuthUser['role']): AuthUser =>
    ({
      id: '00000000-0000-4000-8000-000000000001',
      role,
      siteId: null,
      contractorCustomerId: null,
      sessionId: 'sess',
    }) as AuthUser;

  const get = () => app.inject({ method: 'GET', url: URL });
  const put = (payload: unknown) =>
    app.inject({ method: 'PUT', url: URL, payload: payload as never });

  /** Строка settings как есть: значение и updated_at — или null, если строки нет. */
  const row = async (key: string) => {
    const [r] = await sql<{ value: unknown; updated_at: Date }[]>`
      SELECT value, updated_at FROM settings WHERE key = ${key}`;
    return r ?? null;
  };
  const putRow = async (key: string, value: unknown) => {
    await sql`INSERT INTO settings (key, value) VALUES (${key}, ${sql.json(value as never)})
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  };

  beforeAll(async () => {
    sql = postgres(TEST_DATABASE_URL!, { max: 4 });
    saved = await sql<{ key: string; value: unknown }[]>`
      SELECT key, value FROM settings WHERE key IN ${sql(KEYS)}`;

    app = Fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.decorate('authenticate', async (req: { user?: AuthUser }) => {
      req.user = currentUser;
    });
    app.decorate(
      'authorize',
      (...roles: AuthUser['role'][]) =>
        async (
          req: { user?: AuthUser },
          reply: { code: (c: number) => { send: (b: unknown) => void } },
        ) => {
          if (!req.user || !roles.includes(req.user.role)) {
            reply.code(403).send({ error: 'forbidden' });
          }
        },
    );
    await app.register(appSettingsRoutes);
    await app.ready();
  });

  beforeEach(async () => {
    currentUser = as('admin');
    await sql`DELETE FROM settings WHERE key IN ${sql(KEYS)}`;
  });

  afterAll(async () => {
    await sql`DELETE FROM settings WHERE key IN ${sql(KEYS)}`;
    for (const r of saved) await putRow(r.key, r.value);
    await app?.close();
    await sql?.end();
  });

  it('GET: по умолчанию openrouter, подсказки нет, способ — llm', async () => {
    const res = await get();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      updParseMode: 'llm',
      externalService: 'openrouter',
      rdPromptHint: null,
    });
  });

  it('GET читает и manager — подсказка не секрет', async () => {
    currentUser = as('manager');
    await putRow('rd.prompt_hint', 'Номер договора ищи в шапке');
    const res = await get();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ rdPromptHint: 'Номер договора ищи в шапке' });
  });

  it('PUT: manager — 403, ничего не записано', async () => {
    currentUser = as('manager');
    const res = await put({ rdPromptHint: 'х' });
    expect(res.statusCode).toBe(403);
    expect(await row('rd.prompt_hint')).toBeNull();
  });

  describe('externalService', () => {
    it("PUT {externalService:'rd'} — 422 external_service_unavailable, строки нет", async () => {
      const res = await put({ externalService: 'rd' });
      expect(res.statusCode).toBe(422);
      expect(res.json()).toMatchObject({ error: 'external_service_unavailable' });
      expect(await row('external_service')).toBeNull();
      expect((await get()).json().externalService).toBe('openrouter');
    });

    it("PUT {externalService:'openrouter'} — 200 и записано", async () => {
      const res = await put({ externalService: 'openrouter' });
      expect(res.statusCode).toBe(200);
      expect(res.json().externalService).toBe('openrouter');
      expect((await row('external_service'))?.value).toBe('openrouter');
    });

    it('незнакомое значение — 400 схемы, не 500', async () => {
      const res = await put({ externalService: 'gpt' });
      expect(res.statusCode).toBe(400);
    });

    it('мусор в БД читается как openrouter: страница настроек не падает', async () => {
      await putRow('external_service', 'bogus');
      const res = await get();
      expect(res.statusCode).toBe(200);
      expect(res.json().externalService).toBe('openrouter');
    });
  });

  describe('rdPromptHint', () => {
    it('ровно 2000 знаков — сохраняется и отдаётся', async () => {
      const hint = 'я'.repeat(2000);
      const res = await put({ rdPromptHint: hint });
      expect(res.statusCode).toBe(200);
      expect(res.json().rdPromptHint).toBe(hint);
      expect((await get()).json().rdPromptHint).toBe(hint);
    });

    it('2001 знак — 422 prompt_hint_too_long, прежнее значение цело', async () => {
      await put({ rdPromptHint: 'старая подсказка' });
      const res = await put({ rdPromptHint: 'я'.repeat(2001) });
      expect(res.statusCode).toBe(422);
      expect(res.json()).toMatchObject({ error: 'prompt_hint_too_long' });
      expect((await get()).json().rdPromptHint).toBe('старая подсказка');
    });

    it.each([[''], ['   \n'], [null]])('%j — подсказка снята, строка удалена', async (value) => {
      await put({ rdPromptHint: 'что-то' });
      expect((await row('rd.prompt_hint'))?.value).toBe('что-то');
      const res = await put({ rdPromptHint: value });
      expect(res.statusCode).toBe(200);
      expect(res.json().rdPromptHint).toBeNull();
      expect(await row('rd.prompt_hint')).toBeNull();
    });

    it('не строка — 400 схемы', async () => {
      expect((await put({ rdPromptHint: 5 })).statusCode).toBe(400);
    });
  });

  describe('независимость полей', () => {
    it('PUT подсказки не трогает способ распознавания и сервис', async () => {
      await put({ updParseMode: 'local' });
      const before = await row('upd.parse_mode');
      expect(before?.value).toBe('local');

      const res = await put({ rdPromptHint: 'подсказка' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ updParseMode: 'local', rdPromptHint: 'подсказка' });

      const after = await row('upd.parse_mode');
      expect(after?.value).toBe('local');
      expect(after?.updated_at.getTime()).toBe(before?.updated_at.getTime());
      expect(await row('external_service')).toBeNull();
    });

    it('PUT {externalService} не трогает способ распознавания и подсказку', async () => {
      await put({ updParseMode: 'local', rdPromptHint: 'подсказка' });
      const mode = await row('upd.parse_mode');
      const hint = await row('rd.prompt_hint');

      const res = await put({ externalService: 'openrouter' });
      expect(res.statusCode).toBe(200);

      expect((await row('upd.parse_mode'))?.updated_at.getTime()).toBe(mode?.updated_at.getTime());
      expect((await row('rd.prompt_hint'))?.updated_at.getTime()).toBe(hint?.updated_at.getTime());
      expect(res.json()).toMatchObject({ updParseMode: 'local', rdPromptHint: 'подсказка' });
    });

    it('PUT {updParseMode} не трогает подсказку и сервис', async () => {
      await put({ rdPromptHint: 'подсказка', externalService: 'openrouter' });
      const hint = await row('rd.prompt_hint');
      const service = await row('external_service');

      const res = await put({ updParseMode: 'local' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        updParseMode: 'local',
        externalService: 'openrouter',
        rdPromptHint: 'подсказка',
      });

      expect((await row('rd.prompt_hint'))?.updated_at.getTime()).toBe(hint?.updated_at.getTime());
      expect((await row('external_service'))?.updated_at.getTime()).toBe(
        service?.updated_at.getTime(),
      );
    });

    it('PUT {updParseMode} без подсказки не создаёт строку подсказки и сервиса', async () => {
      expect((await put({ updParseMode: 'local' })).statusCode).toBe(200);
      expect(await row('rd.prompt_hint')).toBeNull();
      expect(await row('external_service')).toBeNull();
    });

    it("отказ по 'rd' не применяет соседнее поле из того же тела", async () => {
      const res = await put({ updParseMode: 'local', externalService: 'rd', rdPromptHint: 'х' });
      expect(res.statusCode).toBe(422);
      expect(await row('upd.parse_mode')).toBeNull();
      expect(await row('rd.prompt_hint')).toBeNull();
    });

    it('отказ по длине подсказки не применяет соседнее поле из того же тела', async () => {
      const res = await put({ updParseMode: 'local', rdPromptHint: 'я'.repeat(2001) });
      expect(res.statusCode).toBe(422);
      expect(await row('upd.parse_mode')).toBeNull();
    });

    it('пустое тело — 200, ничего не записано', async () => {
      const res = await put({});
      expect(res.statusCode).toBe(200);
      for (const key of KEYS) expect(await row(key)).toBeNull();
    });
  });
});
