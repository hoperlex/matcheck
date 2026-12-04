/**
 * Подмена модели чтения в parseUpdVision — только для офлайн-замера.
 *
 * Зачем тест. Поле `modelOverride` передаёт один скрипт
 * (scripts/qty-model-probe.ts), боевой код — никогда. Значит, проверить нужно
 * две вещи: без поля модель прежняя (провайдер по умолчанию), а с полем
 * подменяется ровно модель — и в запросе, и в журнале llm_calls, иначе
 * результаты замера нельзя было бы отличить от боевых вызовов.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const tables = {
    llmCalls: { table: 'llm_calls' },
    llmProviders: { table: 'llm_providers', isDefault: 'is_default' },
    llmProviderCredentials: { table: 'llm_provider_credentials', kind: 'kind' },
  };
  const providerRow = {
    id: 'prov-1',
    kind: 'openrouter',
    model: 'google/gemini-3-flash-preview',
    temperature: '0.20',
    maxTokens: 16000,
  };
  const credRow = {
    kind: 'openrouter',
    apiBaseUrl: 'https://openrouter.test/api/v1',
    apiKeyEncrypted: 'encrypted',
  };
  const inserted: Array<Record<string, unknown>> = [];
  return { tables, providerRow, credRow, inserted };
});

vi.mock('../src/db/schema.js', () => h.tables);
vi.mock('../src/db/client.js', () => ({
  db: {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          limit: async () =>
            table === h.tables.llmProviders
              ? [h.providerRow]
              : table === h.tables.llmProviderCredentials
                ? [h.credRow]
                : [],
        }),
      }),
    }),
    insert: () => ({
      values: async (row: Record<string, unknown>) => {
        h.inserted.push(row);
      },
    }),
  },
}));
vi.mock('drizzle-orm', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  eq: () => ({}),
}));
vi.mock('../src/domain/auth/crypto.js', () => ({
  buildAad: () => 'aad',
  decryptField: () => 'api-key',
}));
vi.mock('../src/domain/prompts/registry.js', () => ({
  resolvePrompt: async () => ({ id: 'prompt-1', content: 'PROMPT' }),
}));

const { parseUpdVision } = await import('../src/domain/edo/upd-vision.parser.js');

const fetchMock = vi.fn();

/** Минимальный ответ модели, который проходит схему контракта. */
const MODEL_ANSWER = JSON.stringify({ docNumber: '1241', items: [], confidence: 0.9 });

/** Начало JPEG — парсеру нужен поддерживаемый MIME, а не настоящая картинка. */
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

beforeEach(() => {
  h.inserted.length = 0;
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{ message: { content: MODEL_ANSWER } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }),
    text: async () => '',
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function requestedModel(): string {
  const init = fetchMock.mock.calls[0]?.[1] as { body: string };
  return (JSON.parse(init.body) as { model: string }).model;
}

describe('parseUpdVision — modelOverride', () => {
  it('без подмены читает модель провайдера по умолчанию', async () => {
    const r = await parseUpdVision(
      { buffer: JPEG, mimeType: 'image/jpeg', filename: 'photo:1' },
      { sourceDocumentId: null },
    );

    expect(r.parsed.docNumber).toBe('1241');
    expect(requestedModel()).toBe('google/gemini-3-flash-preview');
    expect(h.inserted).toHaveLength(1);
    expect(h.inserted[0]).toMatchObject({
      model: 'google/gemini-3-flash-preview',
      providerId: 'prov-1',
    });
  });

  it('с подменой меняет модель и в запросе, и в журнале — провайдер прежний', async () => {
    await parseUpdVision(
      { buffer: JPEG, mimeType: 'image/jpeg', filename: 'probe:1:claude' },
      { sourceDocumentId: null, modelOverride: 'anthropic/claude-sonnet-5.5' },
    );

    expect(requestedModel()).toBe('anthropic/claude-sonnet-5.5');
    expect(h.inserted[0]).toMatchObject({
      model: 'anthropic/claude-sonnet-5.5',
      providerId: 'prov-1',
      sourceDocumentId: null,
    });
  });

  it('пустая подмена равна её отсутствию', async () => {
    await parseUpdVision(
      { buffer: JPEG, mimeType: 'image/jpeg', filename: 'photo:1' },
      { sourceDocumentId: null, modelOverride: '   ' },
    );

    expect(requestedModel()).toBe('google/gemini-3-flash-preview');
  });
});
