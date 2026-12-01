/**
 * Внешний сервис и подсказка RD (заготовка): геттеры настроек и точка выбора
 * `resolveExternalService()`.
 *
 * Без БД: драйвер подменён. Ловим то, что ломается молча:
 *  - точка выбора пока всегда «openrouter» и НЕ читает настройку — даже если в
 *    БД лежит 'rd' (ветку RD добавят вместе с RD в конвейере);
 *  - мусор в `external_service` читается как значение по умолчанию, иначе схема
 *    ответа GET /admin/settings уронила бы страницу настроек (500);
 *  - пустая подсказка и подсказка из одних пробелов — это «не задана».
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  rows: new Map<string, unknown>(),
  reads: [] as string[],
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
  },
}));
vi.mock('../src/db/schema.js', () => ({ settings: { key: {}, value: {} } }));
// eq(колонка, ключ) → { key }: так фальшивая БД узнаёт, какую настройку читают.
vi.mock('drizzle-orm', () => ({ eq: (_col: unknown, key: string) => ({ key }) }));

const {
  EXTERNAL_SERVICE_KEY,
  RD_PROMPT_HINT_KEY,
  getExternalService,
  getRdPromptHint,
  resolveExternalService,
} = await import('../src/domain/settings/app-settings.js');

beforeEach(() => {
  state.rows.clear();
  state.reads.length = 0;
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

describe('getRdPromptHint', () => {
  it('нет строки — null', async () => {
    expect(await getRdPromptHint()).toBeNull();
  });

  it('текст отдаётся без изменений', async () => {
    state.rows.set(RD_PROMPT_HINT_KEY, 'Номер договора ищи в шапке\n');
    expect(await getRdPromptHint()).toBe('Номер договора ищи в шапке\n');
  });

  it.each([[''], ['   \n\t'], [null], [7], [['x']]])('значение %j — null', async (raw) => {
    state.rows.set(RD_PROMPT_HINT_KEY, raw);
    expect(await getRdPromptHint()).toBeNull();
  });
});
