/**
 * GET/PUT /api/v1/admin/settings на настоящем PostgreSQL: внешний сервис и
 * модель OpenRouter окна RD рядом со «Способом распознавания».
 *
 * Держим: 'rd' — осмысленный 422 (не 400/500); модель — только id вида vendor/model
 * (иначе 400 с кодом), ≤ 200 знаков, пустое снимает настройку; «Подсказки для RD»
 * в DTO больше нет; поля независимы в обе стороны (проверяем по строкам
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

const SORTING_KEYS = [
  'sorting.enabled',
  'sorting.decision_model',
  'sorting.category_floor',
  'sorting.category_threshold',
  'sorting.subcategory_floor',
  'sorting.subcategory_threshold',
  'sorting.concurrency',
] as const;
/** Автокатегоризация УПД: ключи в KEYS — перед каждым тестом чистые (по умолчанию выключена, `since` нет). */
const AUTO_UPD_KEYS = ['sorting.auto_upd_enabled', 'sorting.auto_upd_since'] as const;
const KEYS = [
  'upd.parse_mode',
  'external_service',
  'rd.or_model',
  ...SORTING_KEYS,
  ...AUTO_UPD_KEYS,
] as const;
const AUTO_UPD_DEFAULTS = { autoUpdEnabled: false, autoUpdSince: null };
/** Сортировка строк по умолчанию (`SORTING_SETTINGS_DEFAULTS`). */
const SORTING_DEFAULTS = {
  sortingEnabled: true,
  sortingDecisionModel: 'perplexity/pplx-decider-v1.2',
  sortingCategoryFloor: 0.02,
  sortingCategoryThreshold: 0.6,
  sortingSubcategoryFloor: 0.02,
  sortingSubcategoryThreshold: 0.6,
  sortingConcurrency: 2,
};
const DEFAULT_MODEL = 'google/gemini-3-flash-preview';
const URL = '/api/v1/admin/settings';

suite('/admin/settings — внешний сервис и модель окна RD (реальный PostgreSQL)', () => {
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

  it('GET: по умолчанию openrouter, модель не задана (есть значение по умолчанию), способ — llm', async () => {
    const res = await get();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      updParseMode: 'llm',
      externalService: 'openrouter',
      rdOrModel: null,
      rdOrModelDefault: DEFAULT_MODEL,
      ...SORTING_DEFAULTS,
      ...AUTO_UPD_DEFAULTS,
    });
  });

  it('GET: «Подсказки для RD» в ответе больше нет, даже если строка rd.prompt_hint осталась в БД', async () => {
    await putRow('rd.prompt_hint', 'Номер договора ищи в шапке');
    try {
      const res = await get();
      expect(res.statusCode).toBe(200);
      expect(res.json()).not.toHaveProperty('rdPromptHint');
    } finally {
      await sql`DELETE FROM settings WHERE key = 'rd.prompt_hint'`;
    }
  });

  it('GET читает и manager — модель не секрет', async () => {
    currentUser = as('manager');
    await putRow('rd.or_model', 'qwen/qwen3.8-flash');
    const res = await get();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ rdOrModel: 'qwen/qwen3.8-flash' });
  });

  it('PUT: manager — 403, ничего не записано', async () => {
    currentUser = as('manager');
    const res = await put({ rdOrModel: 'vendor/model' });
    expect(res.statusCode).toBe(403);
    expect(await row('rd.or_model')).toBeNull();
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

  describe('rdOrModel', () => {
    it.each([
      'anthropic/claude-haiku-5.5',
      'google/gemini-3-flash-preview',
      'meta-llama/llama-3.3-70b-instruct:free',
      'qwen/qwen3-vl-30b-a3b-instruct',
      'openai/gpt_6-luna',
    ])('%s — сохраняется и отдаётся', async (model) => {
      const res = await put({ rdOrModel: model });
      expect(res.statusCode).toBe(200);
      expect(res.json().rdOrModel).toBe(model);
      expect(res.json().rdOrModelDefault).toBe(DEFAULT_MODEL);
      expect((await get()).json().rdOrModel).toBe(model);
      expect((await row('rd.or_model'))?.value).toBe(model);
    });

    it('пробелы по краям срезаются перед записью', async () => {
      const res = await put({ rdOrModel: '  qwen/qwen3.8-flash \n' });
      expect(res.statusCode).toBe(200);
      expect(res.json().rdOrModel).toBe('qwen/qwen3.8-flash');
      expect((await row('rd.or_model'))?.value).toBe('qwen/qwen3.8-flash');
    });

    it.each([
      ['без слэша', 'gemini-3-flash'],
      ['пустой вендор', '/model'],
      ['пустая модель', 'vendor/'],
      ['два слэша', 'a/b/c'],
      ['пробел внутри', 'vendor/mo del'],
      ['кириллица', 'вендор/модель'],
      ['спецсимвол', 'vendor/model;drop'],
      ['начинается с точки', 'vendor/.model'],
    ])('%s — 400 rd_or_model_invalid, прежнее значение цело', async (_name, bad) => {
      await put({ rdOrModel: 'old/model' });
      const res = await put({ rdOrModel: bad });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: 'rd_or_model_invalid' });
      expect((await get()).json().rdOrModel).toBe('old/model');
    });

    it('ровно 200 знаков — можно; 201 — 400 rd_or_model_too_long, прежнее значение цело', async () => {
      const ok = `v/${'m'.repeat(198)}`;
      expect(ok.length).toBe(200);
      expect((await put({ rdOrModel: ok })).statusCode).toBe(200);
      const res = await put({ rdOrModel: `${ok}m` });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: 'rd_or_model_too_long' });
      expect((await get()).json().rdOrModel).toBe(ok);
    });

    it.each([[''], ['   \n'], [null]])('%j — настройка снята, строка удалена', async (value) => {
      await put({ rdOrModel: 'old/model' });
      expect((await row('rd.or_model'))?.value).toBe('old/model');
      const res = await put({ rdOrModel: value });
      expect(res.statusCode).toBe(200);
      expect(res.json().rdOrModel).toBeNull();
      expect(res.json().rdOrModelDefault).toBe(DEFAULT_MODEL);
      expect(await row('rd.or_model')).toBeNull();
    });

    it('не строка — 400 схемы', async () => {
      expect((await put({ rdOrModel: 5 })).statusCode).toBe(400);
    });

    it('rdOrModelDefault в теле PUT — только для чтения, молча отбрасывается', async () => {
      const res = await put({ rdOrModelDefault: 'x/y' });
      expect(res.statusCode).toBe(200);
      expect(res.json().rdOrModelDefault).toBe(DEFAULT_MODEL);
      expect(await row('rd.or_model')).toBeNull();
    });

    it('rdPromptHint в теле PUT больше не пишется: поле отбрасывается, строка не создаётся', async () => {
      const res = await put({ rdPromptHint: 'подсказка' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).not.toHaveProperty('rdPromptHint');
      expect(await row('rd.prompt_hint')).toBeNull();
    });

    it('мусор в БД читается как «не задана»: страница настроек не падает', async () => {
      await putRow('rd.or_model', 42);
      const res = await get();
      expect(res.statusCode).toBe(200);
      expect(res.json().rdOrModel).toBeNull();
    });
  });

  describe('независимость полей', () => {
    it('PUT модели не трогает способ распознавания и сервис', async () => {
      await put({ updParseMode: 'local' });
      const before = await row('upd.parse_mode');
      expect(before?.value).toBe('local');

      const res = await put({ rdOrModel: 'vendor/model' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ updParseMode: 'local', rdOrModel: 'vendor/model' });

      const after = await row('upd.parse_mode');
      expect(after?.value).toBe('local');
      expect(after?.updated_at.getTime()).toBe(before?.updated_at.getTime());
      expect(await row('external_service')).toBeNull();
    });

    it('PUT {externalService} не трогает способ распознавания и модель', async () => {
      await put({ updParseMode: 'local', rdOrModel: 'vendor/model' });
      const mode = await row('upd.parse_mode');
      const model = await row('rd.or_model');

      const res = await put({ externalService: 'openrouter' });
      expect(res.statusCode).toBe(200);

      expect((await row('upd.parse_mode'))?.updated_at.getTime()).toBe(mode?.updated_at.getTime());
      expect((await row('rd.or_model'))?.updated_at.getTime()).toBe(model?.updated_at.getTime());
      expect(res.json()).toMatchObject({ updParseMode: 'local', rdOrModel: 'vendor/model' });
    });

    it('PUT {updParseMode} не трогает модель и сервис', async () => {
      await put({ rdOrModel: 'vendor/model', externalService: 'openrouter' });
      const model = await row('rd.or_model');
      const service = await row('external_service');

      const res = await put({ updParseMode: 'local' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        updParseMode: 'local',
        externalService: 'openrouter',
        rdOrModel: 'vendor/model',
        rdOrModelDefault: DEFAULT_MODEL,
        ...SORTING_DEFAULTS,
        ...AUTO_UPD_DEFAULTS,
      });

      expect((await row('rd.or_model'))?.updated_at.getTime()).toBe(model?.updated_at.getTime());
      expect((await row('external_service'))?.updated_at.getTime()).toBe(
        service?.updated_at.getTime(),
      );
    });

    it('PUT {updParseMode} без модели не создаёт строку модели и сервиса', async () => {
      expect((await put({ updParseMode: 'local' })).statusCode).toBe(200);
      expect(await row('rd.or_model')).toBeNull();
      expect(await row('external_service')).toBeNull();
    });

    it("отказ по 'rd' не применяет соседнее поле из того же тела", async () => {
      const res = await put({
        updParseMode: 'local',
        externalService: 'rd',
        rdOrModel: 'vendor/model',
      });
      expect(res.statusCode).toBe(422);
      expect(await row('upd.parse_mode')).toBeNull();
      expect(await row('rd.or_model')).toBeNull();
    });

    it('отказ по id модели не применяет соседнее поле из того же тела', async () => {
      const res = await put({ updParseMode: 'local', rdOrModel: 'без слэша' });
      expect(res.statusCode).toBe(400);
      expect(await row('upd.parse_mode')).toBeNull();
    });

    it('пустое тело — 200, ничего не записано', async () => {
      const res = await put({});
      expect(res.statusCode).toBe(200);
      for (const key of KEYS) expect(await row(key)).toBeNull();
    });
  });

  describe('сортировка строк (бета)', () => {
    it('по умолчанию — четыре порога двух заходов, полей эмбеддингов и K нет', async () => {
      const body = (await get()).json();
      expect(body).toMatchObject(SORTING_DEFAULTS);
      for (const gone of ['sortingEmbeddingModel', 'sortingShortlistK', 'sortingThreshold']) {
        expect(body).not.toHaveProperty(gone);
      }
    });

    it('PUT пишет поля сортировки, GET отдаёт их; лишних строк нет', async () => {
      const res = await put({
        sortingEnabled: false,
        sortingDecisionModel: '  typesafe/jev-1.14 ',
        sortingCategoryFloor: 0.05,
        sortingCategoryThreshold: 0.7,
        sortingSubcategoryFloor: 0.1,
        sortingSubcategoryThreshold: 0.8,
        sortingConcurrency: 3,
      });
      expect(res.statusCode).toBe(200);
      const expected = {
        sortingEnabled: false,
        sortingDecisionModel: 'typesafe/jev-1.14',
        sortingCategoryFloor: 0.05,
        sortingCategoryThreshold: 0.7,
        sortingSubcategoryFloor: 0.1,
        sortingSubcategoryThreshold: 0.8,
        sortingConcurrency: 3,
      };
      expect(res.json()).toMatchObject(expected);
      expect((await row('sorting.enabled'))?.value).toBe(false);
      expect((await row('sorting.decision_model'))?.value).toBe('typesafe/jev-1.14');
      expect((await row('sorting.category_floor'))?.value).toBe(0.05);
      expect((await row('sorting.subcategory_threshold'))?.value).toBe(0.8);
      expect(await row('upd.parse_mode')).toBeNull();
      expect((await get()).json()).toMatchObject(expected);
    });

    it('частичное тело без полей пар: пишется только пришедшее поле', async () => {
      const res = await put({ sortingConcurrency: 1 });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ ...SORTING_DEFAULTS, sortingConcurrency: 1 });
      for (const key of SORTING_KEYS.filter((k) => k !== 'sorting.concurrency')) {
        expect(await row(key)).toBeNull();
      }
    });

    it('поле пары в теле — записываются оба значения пары (второе — действующее), другая пара не трогается', async () => {
      const res = await put({ sortingCategoryThreshold: 0.7 });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        ...SORTING_DEFAULTS,
        sortingCategoryFloor: 0.02,
        sortingCategoryThreshold: 0.7,
      });
      expect((await row('sorting.category_floor'))?.value).toBe(0.02);
      expect((await row('sorting.category_threshold'))?.value).toBe(0.7);
      expect(await row('sorting.subcategory_floor')).toBeNull();
      expect(await row('sorting.subcategory_threshold')).toBeNull();
    });

    it('отсечка выше порога в одном теле — 400 sorting_threshold_invalid, ничего не записано', async () => {
      const res = await put({
        sortingEnabled: false,
        sortingSubcategoryFloor: 0.5,
        sortingSubcategoryThreshold: 0.4,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('sorting_threshold_invalid');
      for (const key of SORTING_KEYS) expect(await row(key)).toBeNull();
    });

    it('частичный PUT проверяется по действующим значениям; при отказе соседние поля тела не записаны', async () => {
      await putRow('sorting.category_threshold', 0.3);
      const floorUp = await put({ sortingCategoryFloor: 0.4, sortingEnabled: false });
      expect(floorUp.statusCode).toBe(400);
      expect(floorUp.json().error).toBe('sorting_threshold_invalid');
      expect(await row('sorting.category_floor')).toBeNull();
      expect(await row('sorting.enabled')).toBeNull();

      await putRow('sorting.subcategory_floor', 0.02);
      const thresholdDown = await put({ sortingSubcategoryThreshold: 0.01, sortingConcurrency: 1 });
      expect(thresholdDown.statusCode).toBe(400);
      expect(thresholdDown.json().error).toBe('sorting_threshold_invalid');
      expect(await row('sorting.subcategory_threshold')).toBeNull();
      expect(await row('sorting.concurrency')).toBeNull();
    });

    it('несогласованная пара в БД не блокирует остальные настройки; правка пары её согласует', async () => {
      await putRow('sorting.category_floor', 0.7);
      await putRow('sorting.category_threshold', 0.3);
      expect((await put({ updParseMode: 'local' })).statusCode).toBe(200);
      expect((await put({ sortingEnabled: false })).statusCode).toBe(200);
      // GET нормализует: отсечка не выше порога.
      expect((await get()).json()).toMatchObject({
        sortingCategoryFloor: 0.3,
        sortingCategoryThreshold: 0.3,
      });
      const res = await put({ sortingCategoryThreshold: 0.4 });
      expect(res.statusCode).toBe(200);
      expect((await row('sorting.category_floor'))?.value).toBe(0.3);
      expect((await row('sorting.category_threshold'))?.value).toBe(0.4);
      // Отсечка не «прыгнула» обратно к 0,7.
      expect((await get()).json()).toMatchObject({
        sortingCategoryFloor: 0.3,
        sortingCategoryThreshold: 0.4,
      });
    });

    it('испорченный порог при сохранённой отсечке 0,7 — GET отдаёт нормализованную пару', async () => {
      await putRow('sorting.subcategory_floor', 0.7);
      await putRow('sorting.subcategory_threshold', 'шестьдесят');
      const res = await get();
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        sortingSubcategoryFloor: 0.6,
        sortingSubcategoryThreshold: 0.6,
      });
    });

    it('id модели не вида vendor/model — 400 sorting_model_invalid, соседние поля не записаны', async () => {
      const res = await put({ sortingEnabled: false, sortingDecisionModel: 'без слэша' });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('sorting_model_invalid');
      expect(await row('sorting.enabled')).toBeNull();
      expect(await row('sorting.decision_model')).toBeNull();
    });

    it.each([
      { sortingCategoryFloor: -0.1 },
      { sortingCategoryThreshold: 1.1 },
      { sortingSubcategoryFloor: 'много' },
      { sortingSubcategoryThreshold: -1 },
      { sortingConcurrency: 5 },
      { sortingEnabled: 'да' },
    ])('вне допустимого %o — 400, ничего не записано', async (body) => {
      const res = await put(body);
      expect(res.statusCode).toBe(400);
      for (const key of SORTING_KEYS) expect(await row(key)).toBeNull();
    });

    it('PUT: manager — 403', async () => {
      currentUser = as('manager');
      const res = await put({ sortingEnabled: false });
      expect(res.statusCode).toBe(403);
      expect(await row('sorting.enabled')).toBeNull();
    });

    it('кривое значение в БД (ручная правка) — GET отдаёт значение по умолчанию', async () => {
      await putRow('sorting.category_floor', 'две сотых');
      await putRow('sorting.decision_model', 'без слэша');
      await putRow('sorting.enabled', 'yes');
      const res = await get();
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject(SORTING_DEFAULTS);
    });
  });
});
