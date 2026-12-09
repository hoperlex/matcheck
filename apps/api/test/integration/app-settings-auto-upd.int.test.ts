/**
 * Переключатель автокатегоризации УПД в GET/PUT /api/v1/admin/settings (этап Э3) на настоящем
 * PostgreSQL.
 *
 * Обещания:
 *   - GET отдаёт `autoUpdEnabled` и `autoUpdSince` (по умолчанию выключено, момента нет), manager
 *     читает тоже, а писать не может;
 *   - первое включение ставит `since` по часам сервера БД и пишет его раньше `enabled`; повторное
 *     включение и выключение его не двигают (строка `since` не переписывается вовсе);
 *   - `autoUpdSince` в теле PUT схема отбрасывает: клиент момент поставить не может;
 *   - поля независимы: PUT других настроек автокатегоризации не трогает.
 *
 * Запуск: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5444/<своя база>
 */
import { vi, afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// Модульный db (domain/settings/app-settings.ts) создаётся на импорте — до любого beforeAll,
// поэтому подменяем DATABASE_URL заранее. Настройки автокатегоризации маршрут читает и пишет
// подключением приложения (`app.db`) — оно ниже смотрит в ту же базу.
vi.hoisted(() => {
  if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
});

import Fastify, { type FastifyInstance } from 'fastify';
import { drizzle } from 'drizzle-orm/postgres-js';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import postgres from 'postgres';
import * as schema from '../../src/db/schema.js';
import type { Db } from '../../src/db/client.js';
import { appSettingsRoutes } from '../../src/routes/admin/settings.js';
import type { AuthUser } from '../../src/plugins/auth.js';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

const ENABLED_KEY = 'sorting.auto_upd_enabled';
const SINCE_KEY = 'sorting.auto_upd_since';
const KEYS = [ENABLED_KEY, SINCE_KEY, 'upd.parse_mode'] as const;
const URL = '/api/v1/admin/settings';

suite('/admin/settings — переключатель автокатегоризации УПД (реальный PostgreSQL)', () => {
  let app: FastifyInstance;
  let sql: ReturnType<typeof postgres>;
  /** Своё соединение приложения: drizzle переопределяет разбор времени у клиента, которым он создан. */
  let appSql: ReturnType<typeof postgres>;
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

  type Settings = { autoUpdEnabled: boolean; autoUpdSince: string | null };
  const get = () => app.inject({ method: 'GET', url: URL });
  const put = (payload: unknown) =>
    app.inject({ method: 'PUT', url: URL, payload: payload as never });
  /** Поля автокатегоризации из ответа (в ответе целиком вся страница настроек). */
  const settingsOf = (res: { json: () => unknown }): Settings => {
    const { autoUpdEnabled, autoUpdSince } = res.json() as Settings;
    return { autoUpdEnabled, autoUpdSince };
  };

  /** Строка settings как есть: значение и updated_at — или null, если строки нет. */
  const row = async (key: string) => {
    const [r] = await sql<{ value: unknown; updated_at: Date }[]>`
      SELECT value, updated_at FROM settings WHERE key = ${key}`;
    return r ?? null;
  };
  const putRow = async (key: string, value: unknown) => {
    await sql`INSERT INTO settings (key, value) VALUES (${key}, ${JSON.stringify(value)}::jsonb)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  };
  const dbNow = async () => (await sql<{ t: Date }[]>`SELECT now() AS t`)[0]!.t.getTime();
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  beforeAll(async () => {
    sql = postgres(TEST_DATABASE_URL!, { max: 4 });
    appSql = postgres(TEST_DATABASE_URL!, { max: 4 });
    saved = await sql<{ key: string; value: unknown }[]>`
      SELECT key, value FROM settings WHERE key IN ${sql(KEYS)}`;

    app = Fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.decorate('db', drizzle(appSql, { schema, casing: 'snake_case' }) as unknown as Db as never);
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
    if (!sql) return;
    await sql`DELETE FROM settings WHERE key IN ${sql(KEYS)}`;
    for (const r of saved) await putRow(r.key, r.value);
    await app?.close();
    await appSql?.end();
    await sql.end();
  });

  it('GET: по умолчанию выключено, момента нет; manager читает так же', async () => {
    const res = await get();
    expect(res.statusCode).toBe(200);
    expect(settingsOf(res)).toMatchObject({ autoUpdEnabled: false, autoUpdSince: null });
    currentUser = as('manager');
    const asManager = await get();
    expect(asManager.statusCode).toBe(200);
    expect(settingsOf(asManager)).toMatchObject({ autoUpdEnabled: false, autoUpdSince: null });
  });

  it('первое включение ставит since по времени сервера БД (ISO, UTC) и пишет его раньше enabled', async () => {
    const before = await dbNow();
    const res = await put({ autoUpdEnabled: true });
    const after = await dbNow();
    expect(res.statusCode, res.body).toBe(200);
    const body = settingsOf(res);
    expect(body.autoUpdEnabled).toBe(true);
    expect(body.autoUpdSince).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    const sinceMs = Date.parse(body.autoUpdSince!);
    // Время БД усечено до миллисекунд: допуск в одну миллисекунду вниз.
    expect(sinceMs).toBeGreaterThanOrEqual(before - 1);
    expect(sinceMs).toBeLessThanOrEqual(after);
    // В базе то же самое, обе строки на месте; since создан не позже enabled.
    expect((await row(SINCE_KEY))?.value).toBe(body.autoUpdSince);
    expect((await row(ENABLED_KEY))?.value).toBe(true);
    expect((await row(SINCE_KEY))!.updated_at.getTime()).toBeLessThanOrEqual(
      (await row(ENABLED_KEY))!.updated_at.getTime(),
    );
    expect(settingsOf(await get())).toEqual(body);
  });

  it('повторное включение since не меняет, строку since не переписывает', async () => {
    const first = settingsOf(await put({ autoUpdEnabled: true }));
    const stored = await row(SINCE_KEY);
    await pause(40);
    const again = await put({ autoUpdEnabled: true });
    expect(again.statusCode).toBe(200);
    expect(settingsOf(again)).toEqual({ ...first });
    expect((await row(SINCE_KEY))!.updated_at.getTime()).toBe(stored!.updated_at.getTime());
    expect((await row(SINCE_KEY))!.value).toBe(first.autoUpdSince);
  });

  it('выключение и повторное включение since не двигают; выключение пишет только enabled', async () => {
    const first = settingsOf(await put({ autoUpdEnabled: true }));
    const stored = await row(SINCE_KEY);
    await pause(40);

    const off = await put({ autoUpdEnabled: false });
    expect(off.statusCode).toBe(200);
    expect(settingsOf(off)).toEqual({ autoUpdEnabled: false, autoUpdSince: first.autoUpdSince });
    expect((await row(ENABLED_KEY))?.value).toBe(false);
    expect((await row(SINCE_KEY))!.updated_at.getTime()).toBe(stored!.updated_at.getTime());

    await pause(40);
    const on = await put({ autoUpdEnabled: true });
    expect(settingsOf(on)).toEqual({ autoUpdEnabled: true, autoUpdSince: first.autoUpdSince });
    expect((await row(SINCE_KEY))!.updated_at.getTime()).toBe(stored!.updated_at.getTime());
  });

  it('выключение до первого включения: since не появляется', async () => {
    const res = await put({ autoUpdEnabled: false });
    expect(res.statusCode).toBe(200);
    expect(settingsOf(res)).toEqual({ autoUpdEnabled: false, autoUpdSince: null });
    expect(await row(SINCE_KEY)).toBeNull();
  });

  it('autoUpdSince в теле PUT схема отбрасывает: клиент момент не ставит', async () => {
    // Одно только поле — тело пустое для схемы: ничего не записано.
    const alone = await put({ autoUpdSince: '2000-01-01T00:00:00.000Z' });
    expect(alone.statusCode, alone.body).toBe(200);
    expect(settingsOf(alone)).toMatchObject({ autoUpdEnabled: false, autoUpdSince: null });
    expect(await row(SINCE_KEY)).toBeNull();
    expect(await row(ENABLED_KEY)).toBeNull();

    // Вместе с включением — момент серверный, а не присланный.
    const res = await put({ autoUpdEnabled: true, autoUpdSince: '2000-01-01T00:00:00.000Z' });
    expect(res.statusCode, res.body).toBe(200);
    expect(settingsOf(res).autoUpdSince).not.toBe('2000-01-01T00:00:00.000Z');
    expect(Date.parse(settingsOf(res).autoUpdSince!)).toBeGreaterThan(
      Date.parse('2020-01-01T00:00:00.000Z'),
    );

    // Первый момент остаётся и после попытки подменить его.
    const stored = settingsOf(res).autoUpdSince;
    const again = await put({ autoUpdEnabled: true, autoUpdSince: '2001-01-01T00:00:00.000Z' });
    expect(settingsOf(again).autoUpdSince).toBe(stored);
  });

  it('manager не может писать: 403, ничего не записано', async () => {
    currentUser = as('manager');
    const res = await put({ autoUpdEnabled: true });
    expect(res.statusCode).toBe(403);
    expect(await row(ENABLED_KEY)).toBeNull();
    expect(await row(SINCE_KEY)).toBeNull();
  });

  it('autoUpdEnabled не булево — 400, ничего не записано', async () => {
    const res = await put({ autoUpdEnabled: 'yes' });
    expect(res.statusCode).toBe(400);
    expect(await row(ENABLED_KEY)).toBeNull();
  });

  it('поля независимы: PUT другой настройки автокатегоризацию не трогает', async () => {
    const res = await put({ updParseMode: 'local' });
    expect(res.statusCode).toBe(200);
    expect(settingsOf(res)).toMatchObject({ autoUpdEnabled: false, autoUpdSince: null });
    expect(await row(ENABLED_KEY)).toBeNull();
    expect(await row(SINCE_KEY)).toBeNull();

    const first = settingsOf(await put({ autoUpdEnabled: true }));
    const other = await put({ updParseMode: 'llm' });
    expect(settingsOf(other)).toEqual({ autoUpdEnabled: true, autoUpdSince: first.autoUpdSince });
  });

  it('испорченный since в базе (ручная правка) GET не роняет: момент null', async () => {
    await putRow(SINCE_KEY, 'вчера');
    await putRow(ENABLED_KEY, true);
    const res = await get();
    expect(res.statusCode).toBe(200);
    expect(settingsOf(res)).toEqual({ autoUpdEnabled: true, autoUpdSince: null });
  });
});
