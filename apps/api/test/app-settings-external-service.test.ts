/**
 * Внешний сервис и модель OpenRouter окна RD: геттеры настроек и точка выбора
 * `resolveExternalService()`.
 *
 * Без БД: драйвер подменён. Ловим то, что ломается молча:
 *  - точка выбора пока всегда «openrouter» и НЕ читает настройку — даже если в
 *    БД лежит 'rd' (ветку RD добавят вместе с RD в конвейере);
 *  - мусор в `external_service` читается как значение по умолчанию, иначе схема
 *    ответа GET /admin/settings уронила бы страницу настроек (500);
 *  - пустая / мусорная модель `rd.or_model` — это «не задана», работает модель по умолчанию;
 *  - запись пустой модели удаляет строку настройки, а не пишет пустое значение.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  rows: new Map<string, unknown>(),
  reads: [] as string[],
  writes: [] as Array<{ op: 'set' | 'delete'; key: string; value?: unknown }>,
}));

vi.mock('../src/db/client.js', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: (cond: { key: string }) => ({
          limit: async () => {
            state.reads.push(cond.key);
            return state.rows.has(cond.key) ? [{ value: state.rows.get(cond.key) }] : [];
          },
        }),
      }),
    }),
    insert: () => ({
      values: (v: { key: string; value: unknown }) => ({
        onConflictDoUpdate: async () => {
          state.rows.set(v.key, v.value);
          state.writes.push({ op: 'set', key: v.key, value: v.value });
        },
      }),
    }),
    delete: () => ({
      where: async (cond: { key: string }) => {
        state.rows.delete(cond.key);
        state.writes.push({ op: 'delete', key: cond.key });
      },
    }),
  },
}));
vi.mock('../src/db/schema.js', () => ({ settings: { key: {}, value: {} } }));
// eq(колонка, ключ) → { key }: так фальшивая БД узнаёт, какую настройку читают.
vi.mock('drizzle-orm', () => ({ eq: (_col: unknown, key: string) => ({ key }) }));

const {
  EXTERNAL_SERVICE_KEY,
  RD_OR_DEFAULT_MODEL,
  RD_OR_MODEL_KEY,
  getExternalService,
  getRdOrModel,
  getRdOrModelStored,
  resolveExternalService,
  setRdOrModel,
} = await import('../src/domain/settings/app-settings.js');

beforeEach(() => {
  state.rows.clear();
  state.reads.length = 0;
  state.writes.length = 0;
});

describe('resolveExternalService — точка выбора сервиса', () => {
  it('по умолчанию — openrouter', async () => {
    expect(await resolveExternalService()).toBe('openrouter');
  });

  it("с 'rd' в БД всё равно openrouter и настройку не читает: ветки RD в конвейере ещё нет", async () => {
    state.rows.set(EXTERNAL_SERVICE_KEY, 'rd');
    expect(await resolveExternalService()).toBe('openrouter');
    expect(state.reads).toEqual([]);
  });
});

describe('getExternalService', () => {
  it('нет строки — openrouter', async () => {
    expect(await getExternalService()).toBe('openrouter');
  });

  it('знакомое значение читается как есть', async () => {
    state.rows.set(EXTERNAL_SERVICE_KEY, 'rd');
    expect(await getExternalService()).toBe('rd');
  });

  it.each([['bogus'], [''], [42], [null], [{ a: 1 }]])(
    'незнакомое значение %j — openrouter, а не ошибка',
    async (raw) => {
      state.rows.set(EXTERNAL_SERVICE_KEY, raw);
      expect(await getExternalService()).toBe('openrouter');
    },
  );
});

describe('модель OpenRouter окна RD (rd.or_model)', () => {
  it('ключ и модель по умолчанию — как договорено с остальными блоками', () => {
    expect(RD_OR_MODEL_KEY).toBe('rd.or_model');
    expect(RD_OR_DEFAULT_MODEL).toBe('google/gemini-3-flash-preview');
  });

  it('нет строки — сохранённой нет, getRdOrModel отдаёт модель по умолчанию', async () => {
    expect(await getRdOrModelStored()).toBeNull();
    expect(await getRdOrModel()).toBe(RD_OR_DEFAULT_MODEL);
  });

  it('сохранённая модель отдаётся обоими геттерами; пробелы по краям срезаются', async () => {
    state.rows.set(RD_OR_MODEL_KEY, ' qwen/qwen3.8-flash\n');
    expect(await getRdOrModelStored()).toBe('qwen/qwen3.8-flash');
    expect(await getRdOrModel()).toBe('qwen/qwen3.8-flash');
  });

  it.each([[''], ['   \n\t'], [null], [7], [['x']], [{ a: 1 }]])(
    'значение %j — не задана: сохранённой нет, модель по умолчанию',
    async (raw) => {
      state.rows.set(RD_OR_MODEL_KEY, raw);
      expect(await getRdOrModelStored()).toBeNull();
      expect(await getRdOrModel()).toBe(RD_OR_DEFAULT_MODEL);
    },
  );

  it('setRdOrModel пишет значение как есть', async () => {
    await setRdOrModel('anthropic/claude-haiku-5.5');
    expect(state.writes).toEqual([
      { op: 'set', key: RD_OR_MODEL_KEY, value: 'anthropic/claude-haiku-5.5' },
    ]);
    expect(await getRdOrModel()).toBe('anthropic/claude-haiku-5.5');
  });

  it.each([[null], [''], ['  \n']])(
    'setRdOrModel(%j) удаляет строку, а не пишет пустое',
    async (v) => {
      state.rows.set(RD_OR_MODEL_KEY, 'old/model');
      await setRdOrModel(v);
      expect(state.writes).toEqual([{ op: 'delete', key: RD_OR_MODEL_KEY }]);
      expect(state.rows.has(RD_OR_MODEL_KEY)).toBe(false);
      expect(await getRdOrModel()).toBe(RD_OR_DEFAULT_MODEL);
    },
  );
});
