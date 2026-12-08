/**
 * Тождество боевого vision-пути: тело запроса к OpenRouter и текст промта
 * `parseUpdVision` — байт в байт.
 *
 * Зачем. Окно RD (domain/rd/or-extract.ts) переиспользует из
 * upd-vision.parser.ts сериализатор тела, подгонку под 8 МБ и хвост промта
 * «КРИТИЧНО: формат ответа». Эти куски общие с боевым конвейером, поэтому их
 * вынос в экспорт и новый необязательный параметр (`usage: {include: true}`)
 * не имеют права менять ни один байт боевого запроса. Ожидаемые строки
 * сняты на нетронутом коде (до выноса) и записаны буквально.
 */
import { createHash } from 'node:crypto';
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

const {
  parseUpdVision,
  callOpenRouter,
  serializeOpenRouterBody,
  fitOpenRouterBody,
  VISION_ANSWER_FORMAT_TAIL,
} = await import('../src/domain/edo/upd-vision.parser.js');

const fetchMock = vi.fn();

/** Начало JPEG — парсеру нужен поддерживаемый MIME, а не настоящая картинка. */
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const MODEL_ANSWER = JSON.stringify({ docNumber: '1241', items: [], confidence: 0.9 });

/** Хвост промта — дословно как в боевом коде на момент снимка. */
const TAIL =
  '\n\n# КРИТИЧНО: формат ответа\n' +
  'Верни ровно ОДИН JSON-объект на верхнем уровне ({"docNumber":..., "items":[...]}).\n' +
  'НЕ оборачивай его в массив. Ответ должен начинаться с символа `{`, а НЕ с `[`.';

/** Ожидаемое тело `parseUpdVision` для JPEG (6 байт) и промта «PROMPT». */
const EXPECTED_PARSE_BODY =
  '{"model":"google/gemini-3-flash-preview","messages":[{"role":"user","content":[' +
  '{"type":"image_url","image_url":{"url":"data:image/jpeg;base64,/9j/4AAQ"}},' +
  `{"type":"text","text":${JSON.stringify('PROMPT' + TAIL)}}]}],` +
  '"temperature":0.2,"max_tokens":16000,"response_format":{"type":"json_object"}}';

/** Ожидаемое тело `callOpenRouter` для двух страниц и своих параметров. */
const EXPECTED_CALL_BODY =
  '{"model":"m/x","messages":[{"role":"user","content":[' +
  '{"type":"image_url","image_url":{"url":"data:image/jpeg;base64,/9j/4AAQ"}},' +
  '{"type":"image_url","image_url":{"url":"data:image/png;base64,iVBORw0KGgo="}},' +
  '{"type":"text","text":"ТЕКСТ ПРОМТА"}]}],' +
  '"temperature":0.3,"max_tokens":4096,"response_format":{"type":"json_object"}}';

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

function sentBody(): string {
  const init = fetchMock.mock.calls.at(-1)?.[1] as { body: string };
  return init.body;
}

beforeEach(() => {
  h.inserted.length = 0;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{ message: { content: MODEL_ANSWER } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }),
    text: async () => '',
  }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('боевой vision-путь — тождество тела запроса и промта', () => {
  it('parseUpdVision: тело запроса к OpenRouter — буквально прежнее', async () => {
    await parseUpdVision(
      { buffer: JPEG, mimeType: 'image/jpeg', filename: 'photo:1' },
      { sourceDocumentId: null },
    );

    expect(sentBody()).toBe(EXPECTED_PARSE_BODY);
    // Ни `usage`, ни `reasoning` в боевом теле нет.
    const parsed = JSON.parse(sentBody()) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual([
      'model',
      'messages',
      'temperature',
      'max_tokens',
      'response_format',
    ]);
    expect(sha(sentBody())).toBe(sha(EXPECTED_PARSE_BODY));
  });

  it('parseUpdVision: текст промта в теле и в llm_calls', async () => {
    await parseUpdVision(
      { buffer: JPEG, mimeType: 'image/jpeg', filename: 'photo:1' },
      { sourceDocumentId: null },
    );

    const body = JSON.parse(sentBody()) as {
      messages: { content: { type: string; text?: string }[] }[];
    };
    const text = body.messages[0]!.content.find((c) => c.type === 'text')!.text;
    expect(text).toBe('PROMPT' + TAIL);

    expect(h.inserted).toHaveLength(1);
    expect(h.inserted[0]!.requestMessages).toEqual([
      { role: 'user', content: '[vision upd attempt=1: photo:1 (image/jpeg, 6 bytes)]\nPROMPT' },
    ]);
  });

  it('callOpenRouter: тело запроса для нескольких страниц — буквально прежнее', async () => {
    await callOpenRouter({
      apiBaseUrl: 'https://openrouter.test/api/v1',
      apiKey: 'k',
      model: 'm/x',
      temperature: 0.3,
      maxTokens: 4096,
      promptText: 'ТЕКСТ ПРОМТА',
      files: [
        { buffer: JPEG, mimeType: 'image/jpeg' },
        { buffer: PNG, mimeType: 'image/png' },
      ],
    });

    expect(sentBody()).toBe(EXPECTED_CALL_BODY);
    const init = fetchMock.mock.calls.at(-1)?.[1] as { headers: Record<string, string> };
    expect(init.headers['X-Title']).toBe('matcheck');
  });
});

describe('экспорты для окна RD — то же тело, что у боевого вызова', () => {
  const callArgs = {
    apiBaseUrl: 'https://openrouter.test/api/v1',
    apiKey: 'k',
    model: 'm/x',
    temperature: 0.3,
    maxTokens: 4096,
    promptText: 'ТЕКСТ ПРОМТА',
    files: [
      { buffer: JPEG, mimeType: 'image/jpeg' },
      { buffer: PNG, mimeType: 'image/png' },
    ],
  };

  it('хвост промта — тот же текст, что был внутри parseUpdVision', () => {
    expect(VISION_ANSWER_FORMAT_TAIL).toBe(TAIL);
  });

  it('serializeOpenRouterBody без новых полей — тело callOpenRouter буквально', () => {
    const { raw, bytes } = serializeOpenRouterBody(callArgs, callArgs.files);
    expect(raw).toBe(EXPECTED_CALL_BODY);
    expect(bytes).toBe(Buffer.byteLength(EXPECTED_CALL_BODY, 'utf8'));
  });

  it('fitOpenRouterBody на небольшом наборе — то же тело, без ступени сжатия', async () => {
    const fitted = await fitOpenRouterBody(callArgs);
    expect(fitted.raw).toBe(EXPECTED_CALL_BODY);
    expect(fitted.fit).toBeNull();
  });

  it('includeUsage только дописывает usage в конец; остальное тело то же', () => {
    const { raw } = serializeOpenRouterBody({ ...callArgs, includeUsage: true }, callArgs.files);
    expect(raw).toBe(EXPECTED_CALL_BODY.slice(0, -1) + ',"usage":{"include":true}}');
    expect(JSON.parse(raw)).toMatchObject({ usage: { include: true } });
  });

  it('includeUsage: false и пустой reasoningEffort не меняют тело', () => {
    const { raw } = serializeOpenRouterBody(
      { ...callArgs, includeUsage: false, reasoningEffort: '' },
      callArgs.files,
    );
    expect(raw).toBe(EXPECTED_CALL_BODY);
  });

  it('reasoningEffort добавляет reasoning после usage', () => {
    const { raw } = serializeOpenRouterBody(
      { ...callArgs, includeUsage: true, reasoningEffort: 'low' },
      callArgs.files,
    );
    expect(raw).toBe(
      EXPECTED_CALL_BODY.slice(0, -1) + ',"usage":{"include":true},"reasoning":{"effort":"low"}}',
    );
  });
});
