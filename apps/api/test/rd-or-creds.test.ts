/**
 * Окно RD, Э3а: ключ и адрес OpenRouter (`loadRdOpenRouterCreds`).
 *
 * БД и шифрование подменены. Проверяется: читается только
 * `llm_provider_credentials` (таблица `llm_providers` не трогается ни одним
 * запросом), расшифровка идёт тем же способом, что в боевом пути
 * (`decryptField` + `buildAad('llm_provider_credentials', 'openrouter')`),
 * нет записи — `null`, а сбой расшифровки не утекает шифртекстом в ошибку.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const tables = {
    llmProviderCredentials: { table: 'llm_provider_credentials', kind: 'kind' },
    llmProviders: { table: 'llm_providers' },
  };
  const state = {
    rows: [] as Array<Record<string, unknown>>,
    fromTables: [] as unknown[],
    decrypt: vi.fn(),
    buildAad: vi.fn((table: string, id: string) => `aad:${table}:${id}`),
  };
  return { tables, state };
});

vi.mock('../src/db/schema.js', () => h.tables);
vi.mock('../src/db/client.js', () => ({
  db: {
    select: () => ({
      from: (table: unknown) => {
        h.state.fromTables.push(table);
        return { where: () => ({ limit: async () => h.state.rows }) };
      },
    }),
  },
}));
vi.mock('drizzle-orm', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  eq: () => ({}),
}));
vi.mock('../src/domain/auth/crypto.js', () => ({
  buildAad: h.state.buildAad,
  decryptField: h.state.decrypt,
}));

const { loadRdOpenRouterCreds } = await import('../src/domain/rd/or-creds.js');

const row = (over: Record<string, unknown> = {}) => ({
  kind: 'openrouter',
  apiBaseUrl: 'https://proxy.example/api/v1',
  apiKeyEncrypted: '{"v":1,"iv":"x","tag":"y","ct":"z"}',
  ...over,
});

beforeEach(() => {
  h.state.rows = [];
  h.state.fromTables.length = 0;
  h.state.decrypt.mockReset();
  h.state.buildAad.mockClear();
});

describe('loadRdOpenRouterCreds', () => {
  it('нет записи → null', async () => {
    expect(await loadRdOpenRouterCreds()).toBeNull();
    expect(h.state.decrypt).not.toHaveBeenCalled();
  });

  it('запись есть → ключ расшифрован как в боевом пути, адрес — из api_base_url', async () => {
    h.state.rows = [row()];
    h.state.decrypt.mockReturnValue('sk-or-расшифрованный');
    const creds = await loadRdOpenRouterCreds();
    expect(creds).toEqual({ apiKey: 'sk-or-расшифрованный', baseUrl: 'https://proxy.example/api/v1' });
    expect(h.state.buildAad).toHaveBeenCalledWith('llm_provider_credentials', 'openrouter');
    expect(h.state.decrypt).toHaveBeenCalledWith(
      '{"v":1,"iv":"x","tag":"y","ct":"z"}',
      'aad:llm_provider_credentials:openrouter',
    );
  });

  it('таблица llm_providers не читается', async () => {
    h.state.rows = [row()];
    h.state.decrypt.mockReturnValue('k');
    await loadRdOpenRouterCreds();
    expect(h.state.fromTables).toEqual([h.tables.llmProviderCredentials]);
    expect(h.state.fromTables).not.toContain(h.tables.llmProviders);
  });

  it('пустой адрес или пустой ключ → null (creds_missing у вызывающего)', async () => {
    h.state.rows = [row({ apiBaseUrl: '  ' })];
    expect(await loadRdOpenRouterCreds()).toBeNull();
    h.state.rows = [row({ apiKeyEncrypted: '' })];
    expect(await loadRdOpenRouterCreds()).toBeNull();
    h.state.rows = [row()];
    h.state.decrypt.mockReturnValue('');
    expect(await loadRdOpenRouterCreds()).toBeNull();
  });

  it('сбой расшифровки → общая ошибка без шифртекста и причины', async () => {
    h.state.rows = [row()];
    h.state.decrypt.mockImplementation(() => {
      throw new Error('Unsupported state or unable to authenticate data {"ct":"z"}');
    });
    const err = await loadRdOpenRouterCreds().then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toBe('Не удалось расшифровать ключ OpenRouter');
    expect(err?.cause).toBeUndefined();
  });
});
