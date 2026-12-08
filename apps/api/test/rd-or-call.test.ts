/**
 * Окно RD, Э3а: вызов OpenRouter для извлечения (`runRdOrExtraction`).
 *
 * OpenRouter подменён глобальным `fetch`. Проверяется то, что обещает ядро:
 * тело запроса (картинки, промт, `usage: {include: true}`, без `reasoning`),
 * `finish_reason` и стоимость, повторы (один — на невалидный JSON, ошибку
 * схемы и временный сбой; ноль — на обрезку, таймаут и 4xx), повтор при
 * перегрузке 429/503, бюджет времени, подгонка тела под 8 МБ, и что в журнал
 * попытки не попадают ни картинки, ни ключ, ни текст ответа модели.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Jimp } from 'jimp';
import type { RdOrAttemptLog, RdVisionPage } from '../src/domain/rd/or-call.js';

// Модули тянут клиент БД ради провайдеров LLM; ядру он не нужен.
vi.mock('../src/db/client.js', () => ({ db: {} }));

const { runRdOrExtraction, RD_OR_MAX_TOKENS, RD_OR_TEMPERATURE } =
  await import('../src/domain/rd/or-call.js');
const { buildRdExtractionPrompt, buildRdOcrBlock } = await import('../src/domain/rd/or-extract.js');
const { VISION_REQUEST_MAX_BYTES } = await import('../src/domain/edo/upd-vision.parser.js');

const KEY = 'sk-or-v1-TESTKEY-0123456789';
const CREDS = { apiKey: KEY, baseUrl: 'https://openrouter.test/api/v1/' };
const MODEL = 'google/gemini-3-flash-preview';

const ANSWER = { docNumber: '1241', items: [], confidence: 0.9 };
const ANSWER_JSON = JSON.stringify(ANSWER);

const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();

function envelope(content: string | null, over: Record<string, unknown> = {}): Response {
  return new Response(
    JSON.stringify({
      provider: 'Google',
      choices: [{ finish_reason: 'stop', message: { content } }],
      usage: {
        prompt_tokens: 1500,
        completion_tokens: 300,
        cost: 0.00123,
        completion_tokens_details: { reasoning_tokens: 40 },
      },
      ...over,
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

const httpError = (status: number, body: unknown = { error: { message: 'x' } }, retryAfter = '0') =>
  new Response(JSON.stringify(body), { status, headers: { 'retry-after': retryAfter } });

let lightPng: Buffer;
let heavyPng: Buffer;

async function makeLightPage(): Promise<Buffer> {
  return (await new Jimp({ width: 400, height: 300, color: 0x3366ffff }).getBuffer(
    'image/png',
  )) as Buffer;
}

/** Страница, которая в PNG тяжёлая, а в JPEG — в разы легче (как скан). */
async function makeHeavyPage(side: number): Promise<Buffer> {
  const img = new Jimp({ width: side, height: side, color: 0xffffffff });
  for (let y = 0; y < side; y += 1) {
    for (let x = 0; x < side; x += 1) {
      const i = (y * side + x) * 4;
      const g = Math.sin(x / 37) * 40 + Math.cos(y / 53) * 40 + 128;
      const grain = ((Math.imul(x * 2654435761 + y * 40503, 2246822519) >>> 24) % 7) - 3;
      const clamp = (v: number) => Math.max(0, Math.min(255, v));
      img.bitmap.data[i] = clamp(g + grain);
      img.bitmap.data[i + 1] = clamp(g * 0.8 + grain);
      img.bitmap.data[i + 2] = clamp(g * 0.6 + grain);
      img.bitmap.data[i + 3] = 255;
    }
  }
  return (await img.getBuffer('image/png')) as Buffer;
}

const pageOf = (
  buffer: Buffer,
  fileNo = 1,
  pageInFile = 1,
  dpi: number | null = null,
): RdVisionPage => ({
  buffer,
  mimeType: 'image/png',
  fileNo,
  pageInFile,
  width: 400,
  height: 300,
  dpi,
});

beforeEach(async () => {
  lightPng ??= await makeLightPage();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Тело n-го запроса к OpenRouter. */
function sentBody(n = 0): {
  model: string;
  messages: { content: Array<{ type: string; text?: string; image_url?: { url: string } }> }[];
  [k: string]: unknown;
} {
  const init = fetchMock.mock.calls[n]![1];
  return JSON.parse(init.body as string);
}

function collect() {
  const logs: RdOrAttemptLog[] = [];
  return { logs, onAttempt: async (a: RdOrAttemptLog) => void logs.push(a) };
}

const base = (extra: Partial<Parameters<typeof runRdOrExtraction>[0]> = {}) => ({
  creds: CREDS,
  model: MODEL,
  pages: [pageOf(lightPng)],
  promptText: 'ПРОМТ',
  ...extra,
});

describe('runRdOrExtraction — успех', () => {
  it('тело запроса: модель, картинки, промт, usage.include, без reasoning', async () => {
    fetchMock.mockImplementation(async () => envelope(ANSWER_JSON));
    const r = await runRdOrExtraction(
      base({ pages: [pageOf(lightPng, 1, 1), pageOf(lightPng, 1, 2)], promptText: 'ПРОМТ-ТЕКСТ' }),
    );

    expect(r.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    // Слэш в конце базового адреса не удваивается.
    expect(url).toBe('https://openrouter.test/api/v1/chat/completions');
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${KEY}`);

    const body = sentBody();
    expect(body.model).toBe(MODEL);
    expect(body.temperature).toBe(RD_OR_TEMPERATURE);
    expect(body.max_tokens).toBe(RD_OR_MAX_TOKENS);
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect(body.usage).toEqual({ include: true });
    expect(body).not.toHaveProperty('reasoning');
    const content = body.messages[0]!.content;
    // Картинки — первыми, по порядку листов; текст промта — последним.
    expect(content.map((c) => c.type)).toEqual(['image_url', 'image_url', 'text']);
    expect(content[0]!.image_url!.url).toBe(`data:image/png;base64,${lightPng.toString('base64')}`);
    expect(content[2]!.text).toBe('ПРОМТ-ТЕКСТ');
  });

  it('reasoningEffort попадает в тело только когда задан', async () => {
    fetchMock.mockImplementation(async () => envelope(ANSWER_JSON));
    await runRdOrExtraction(base({ reasoningEffort: 'low' }));
    expect(sentBody().reasoning).toEqual({ effort: 'low' });
  });

  it('итог: разобранный ответ, finish_reason, токены и стоимость', async () => {
    fetchMock.mockImplementation(async () => envelope(ANSWER_JSON));
    const { logs, onAttempt } = collect();
    const r = await runRdOrExtraction(base({ onAttempt }));

    expect(r).toMatchObject({
      ok: true,
      raw: ANSWER_JSON,
      finishReason: 'stop',
      payloadFit: null,
      attempts: 1,
      usage: { promptTokens: 1500, completionTokens: 300, reasoningTokens: 40, costUsd: 0.00123 },
    });
    if (!r.ok) throw new Error('unreachable');
    expect(r.parsed.docNumber).toBe('1241');
    expect(r.latencyMs).toBeGreaterThanOrEqual(0);

    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      attemptNo: 1,
      model: MODEL,
      finishReason: 'stop',
      promptTokens: 1500,
      completionTokens: 300,
      reasoningTokens: 40,
      costUsd: 0.00123,
      httpStatus: 200,
      responseRaw: ANSWER_JSON,
      errorCode: null,
      errorMessage: null,
    });
    expect(logs[0]!.parsed?.docNumber).toBe('1241');
  });

  it('прокси не вернул стоимость и токены рассуждений — null, а не 0', async () => {
    fetchMock.mockImplementation(async () =>
      envelope(ANSWER_JSON, { usage: { prompt_tokens: 10, completion_tokens: 5 } }),
    );
    const r = await runRdOrExtraction(base());
    expect(r.ok && r.usage).toEqual({
      promptTokens: 10,
      completionTokens: 5,
      reasoningTokens: null,
      costUsd: null,
    });
  });

  it('ответ в ограждении ``` и в массиве из одного элемента разбирается как в бою', async () => {
    fetchMock.mockImplementation(async () => envelope('```json\n[' + ANSWER_JSON + ']\n```'));
    const r = await runRdOrExtraction(base());
    expect(r.ok && r.parsed.docNumber).toBe('1241');
  });

  it('значения ответа не правятся: что вернула модель, то и в parsed', async () => {
    const odd = { docNumber: ' 00-1241 ', totalSum: 1200.5, items: [], confidence: 0.5 };
    fetchMock.mockImplementation(async () => envelope(JSON.stringify(odd)));
    const r = await runRdOrExtraction(base());
    expect(r.ok && r.parsed).toMatchObject({ docNumber: ' 00-1241 ', totalSum: 1200.5 });
  });
});

describe('runRdOrExtraction — схема УПД как ворота, ответ модели хранится как есть', () => {
  /** Ответ, который схема принимает, но ПРЕОБРАЗУЕТ: единица, мусор в полях-довесках, лишний ключ, snake-ключи. */
  const answer = {
    docNumber: '1241',
    pricing: 'yes',
    itemsCount: '12 наименований',
    consigneeRaw: '  ООО   Б,  г. Москва  ',
    extraNote: 'ключ не из схемы',
    confidence: 0.8,
    items: [
      { name_raw: 'Труба', unit: null, row_no: 2, qty: 3 },
      { nameRaw: 'Кабель', unit: '', rowNo: '1а', color: 'red' },
    ],
  };

  it('answer — сам ответ модели после ограждения и разворота массива; parsed — после схемы (для llm_calls.response_parsed)', async () => {
    fetchMock.mockImplementation(async () =>
      envelope('```json\n[' + JSON.stringify(answer) + ']\n```'),
    );
    const { logs, onAttempt } = collect();
    const r = await runRdOrExtraction(base({ onAttempt }));
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('unreachable');

    // Ответ модели — без единой правки: единица осталась null/пустой, лишний ключ и snake-ключи на месте.
    expect(r.answer).toEqual(answer);
    // Схема ворот не мутирует вход, а parsed — это то, что увидел бы боевой путь.
    expect(r.parsed).not.toEqual(answer);
    expect(r.parsed.pricing).toBeNull();
    expect(r.parsed.itemsCount).toBeNull();
    expect(r.parsed.consigneeRaw).toBe('ООО Б, г. Москва');
    expect(r.parsed.items.map((i) => i.unit)).toEqual(['шт', 'шт']);
    expect(r.parsed).not.toHaveProperty('extraNote');
    // Журнал попытки (llm_calls.response_parsed) — после схемы, как в бою; сырой ответ — как пришёл.
    expect(logs[0]!.parsed).toEqual(r.parsed);
    expect(logs[0]!.responseRaw).toBe('```json\n[' + JSON.stringify(answer) + ']\n```');
  });
});

describe('runRdOrExtraction — журнал попытки', () => {
  it('без картинок: ни base64, ни data URL, ни ключа', async () => {
    fetchMock.mockImplementation(async () => envelope(ANSWER_JSON));
    const { logs, onAttempt } = collect();
    await runRdOrExtraction(
      base({ pages: [pageOf(lightPng, 1, 1, 150), pageOf(lightPng, 2, 1)], onAttempt }),
    );
    const dump = JSON.stringify(logs);
    expect(dump).not.toContain('base64');
    expect(dump).not.toContain('data:image');
    expect(dump).not.toContain(lightPng.toString('base64').slice(0, 80));
    expect(dump).not.toContain(KEY);
    // Метка листов: размеры, DPI, ступень сжатия, размер тела.
    expect(logs[0]!.pages.pages).toEqual([
      { fileNo: 1, pageInFile: 1, width: 400, height: 300, bytes: lightPng.length, dpi: 150 },
      { fileNo: 2, pageInFile: 1, width: 400, height: 300, bytes: lightPng.length, dpi: null },
    ]);
    expect(logs[0]!.pages.payloadFit).toBeNull();
    expect(logs[0]!.pages.bodyBytes).toBeGreaterThan(lightPng.length * 2);
    expect(logs[0]!.requestLabel).toContain('листов 2');
    expect(logs[0]!.requestLabel).toContain('150dpi');
  });

  it('текст промта ≤ 4000 символов и без блока OCR и хвоста', async () => {
    fetchMock.mockImplementation(async () => envelope(ANSWER_JSON));
    const { logs, onAttempt } = collect();
    const prompt = buildRdExtractionPrompt(
      'П'.repeat(6000),
      buildRdOcrBlock([{ pageNo: 1, status: 'recognized', markdown: 'СЕКРЕТНЫЙ ТЕКСТ OCR' }]),
    );
    await runRdOrExtraction(base({ promptText: prompt, onAttempt }));
    expect(logs[0]!.promptText).toBe('П'.repeat(4000));

    logs.length = 0;
    const short = buildRdExtractionPrompt(
      'КОРОТКИЙ ПРОМТ',
      buildRdOcrBlock([{ pageNo: 1, status: 'recognized', markdown: 'СЕКРЕТНЫЙ ТЕКСТ OCR' }]),
    );
    await runRdOrExtraction(base({ promptText: short, onAttempt }));
    // Текст листов в журнал не уходит — только промт из базы, как у боевой записи.
    expect(logs[0]!.promptText).toBe('КОРОТКИЙ ПРОМТ');
    // А в запрос к модели — уходит целиком.
    const sent = sentBody(1).messages[0]!.content.at(-1)!.text!;
    expect(sent).toBe(short);
    expect(sent).toContain('СЕКРЕТНЫЙ ТЕКСТ OCR');
  });

  it('сбой записи журнала не роняет извлечение', async () => {
    fetchMock.mockImplementation(async () => envelope(ANSWER_JSON));
    const r = await runRdOrExtraction(
      base({
        onAttempt: async () => {
          throw new Error('БД недоступна');
        },
      }),
    );
    expect(r.ok).toBe(true);
  });

  it('onAttempt вызывается на каждую попытку, нумерация с 1', async () => {
    fetchMock
      .mockImplementationOnce(async () => envelope('не json'))
      .mockImplementationOnce(async () => envelope(ANSWER_JSON));
    const { logs, onAttempt } = collect();
    const r = await runRdOrExtraction(base({ onAttempt }));
    expect(r.ok && r.attempts).toBe(2);
    expect(logs.map((l) => [l.attemptNo, l.errorCode])).toEqual([
      [1, 'invalid_json'],
      [2, null],
    ]);
  });
});

describe('runRdOrExtraction — finish_reason и повторы', () => {
  it('finish_reason=length → output_truncated, без повтора', async () => {
    fetchMock.mockImplementation(async () =>
      envelope('{"docNumber":"1', {
        choices: [{ finish_reason: 'length', message: { content: '{"docNumber":"1' } }],
      }),
    );
    const { logs, onAttempt } = collect();
    const r = await runRdOrExtraction(base({ onAttempt }));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({
      ok: false,
      code: 'output_truncated',
      attempts: 1,
      finishReason: 'length',
      raw: '{"docNumber":"1',
    });
    // Стоимость оборванной попытки не теряется.
    expect(!r.ok && r.usage?.costUsd).toBe(0.00123);
    expect(logs).toHaveLength(1);
    expect(logs[0]!.errorCode).toBe('output_truncated');
  });

  it('невалидный JSON → повтор → успех', async () => {
    fetchMock
      .mockImplementationOnce(async () => envelope('{"docNumber": "12'))
      .mockImplementationOnce(async () => envelope(ANSWER_JSON));
    const r = await runRdOrExtraction(base());
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(r.ok && r.attempts).toBe(2);
  });

  it('два невалидных ответа → invalid_json, ровно две попытки; текста ответа в сообщении нет', async () => {
    fetchMock.mockImplementation(async () => envelope('Секретная фраза модели {'));
    const { logs, onAttempt } = collect();
    const r = await runRdOrExtraction(base({ onAttempt }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(r).toMatchObject({ ok: false, code: 'invalid_json', attempts: 2 });
    expect(!r.ok && r.message).not.toContain('Секретная фраза');
    // Сырой ответ при этом сохраняется — для журнала.
    expect(!r.ok && r.raw).toBe('Секретная фраза модели {');
    expect(logs.map((l) => l.responseRaw)).toEqual([
      'Секретная фраза модели {',
      'Секретная фраза модели {',
    ]);
  });

  it('пустой ответ модели — тоже invalid_json с повтором', async () => {
    fetchMock.mockImplementation(async () => envelope(''));
    const r = await runRdOrExtraction(base());
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(r).toMatchObject({ ok: false, code: 'invalid_json' });
  });

  it('ошибка схемы → schema_mismatch после одного повтора; в сообщении путь, не значения', async () => {
    // confidence обязателен; items — не массив.
    const bad = JSON.stringify({ docNumber: 'ЗНАЧЕНИЕ-ИЗ-ОТВЕТА', items: 'нет' });
    fetchMock.mockImplementation(async () => envelope(bad));
    const r = await runRdOrExtraction(base());
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(r).toMatchObject({ ok: false, code: 'schema_mismatch', attempts: 2 });
    if (r.ok) throw new Error('unreachable');
    expect(r.message).toContain('items');
    expect(r.message).toContain('confidence');
    expect(r.message).not.toContain('ЗНАЧЕНИЕ-ИЗ-ОТВЕТА');
    expect(r.raw).toBe(bad);
  });

  it('ошибка схемы → повтор → успех', async () => {
    fetchMock
      .mockImplementationOnce(async () => envelope('{"items":[]}'))
      .mockImplementationOnce(async () => envelope(ANSWER_JSON));
    const r = await runRdOrExtraction(base());
    expect(r.ok && r.attempts).toBe(2);
  });
});

describe('runRdOrExtraction — HTTP и перегрузка', () => {
  it.each([429, 503])('%s → повтор при перегрузке → успех в одной попытке', async (status) => {
    fetchMock
      .mockImplementationOnce(async () => httpError(status))
      .mockImplementationOnce(async () => envelope(ANSWER_JSON));
    const { logs, onAttempt } = collect();
    const r = await runRdOrExtraction(base({ onAttempt }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Повтор перегрузки — внутри попытки: журнал и счётчик видят одну.
    expect(r.ok && r.attempts).toBe(1);
    expect(logs).toHaveLength(1);
  });

  it('перегрузка не проходит → openrouter_http; повтор на уровне попыток один', async () => {
    fetchMock.mockImplementation(async () => httpError(503));
    const r = await runRdOrExtraction(base());
    // 3 запроса внутри попытки × 2 попытки.
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(r).toMatchObject({ ok: false, code: 'openrouter_http', attempts: 2 });
    expect(!r.ok && r.message).toContain('503');
  });

  it('500 — временная ошибка: ровно один повтор', async () => {
    fetchMock
      .mockImplementationOnce(async () => httpError(500))
      .mockImplementationOnce(async () => envelope(ANSWER_JSON));
    const r = await runRdOrExtraction(base());
    expect(r.ok && r.attempts).toBe(2);
  });

  it('401 — без повтора; ключ из сообщения вычищен, тело ответа не цитируется целиком', async () => {
    fetchMock.mockImplementation(async () =>
      httpError(401, {
        error: { message: `Invalid key ${KEY} for https://openrouter.test/x?sig=abc` },
      }),
    );
    const { logs, onAttempt } = collect();
    const r = await runRdOrExtraction(base({ onAttempt }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ ok: false, code: 'openrouter_http', attempts: 1 });
    if (r.ok) throw new Error('unreachable');
    expect(r.message).toContain('401');
    expect(r.message).not.toContain(KEY);
    expect(r.message).not.toContain('openrouter.test/x');
    expect(JSON.stringify(logs)).not.toContain(KEY);
    // Тела ответа с ошибкой в «сыром ответе» нет.
    expect(r.raw).toBeUndefined();
    expect(logs[0]!.responseRaw).toBeNull();
    expect(logs[0]!.httpStatus).toBe(401);
  });

  it('413 от провайдера → payload_too_large без повтора', async () => {
    fetchMock.mockImplementation(async () => httpError(413));
    const r = await runRdOrExtraction(base());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ ok: false, code: 'payload_too_large', attempts: 1 });
  });

  it('200 с объектом ошибки вместо choices → openrouter_http', async () => {
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify({ error: { code: 402, message: 'Insufficient credits' } }), {
          status: 200,
        }),
    );
    const r = await runRdOrExtraction(base());
    // 402 — не временная ошибка.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ ok: false, code: 'openrouter_http', attempts: 1 });
    expect(!r.ok && r.message).toContain('Insufficient credits');
  });

  it('сетевой обрыв проходит через повтор перегрузки', async () => {
    const reset = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    fetchMock
      .mockImplementationOnce(async () => {
        throw reset;
      })
      .mockImplementationOnce(async () => envelope(ANSWER_JSON));
    const r = await runRdOrExtraction(base());
    expect(r.ok).toBe(true);
  });
});

describe('runRdOrExtraction — время', () => {
  /** fetch, который не отвечает, пока его не оборвёт сигнал. */
  const hang = (_url: string, init: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
    });

  it('таймаут попытки → openrouter_timeout, без повтора', async () => {
    fetchMock.mockImplementation(hang);
    const { logs, onAttempt } = collect();
    const r = await runRdOrExtraction(base({ onAttempt, limits: { attemptTimeoutMs: 60 } }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ ok: false, code: 'openrouter_timeout', attempts: 1 });
    expect(logs[0]!.errorCode).toBe('openrouter_timeout');
  });

  it('внешний сигнал прерывает вызов', async () => {
    fetchMock.mockImplementation(hang);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    const r = await runRdOrExtraction(base({ signal: ac.signal }));
    expect(r).toMatchObject({ ok: false, code: 'openrouter_timeout', attempts: 1 });
    expect(!r.ok && r.message).toContain('прерван');
  });

  it('уже оборванный сигнал не уходит в сеть повторно', async () => {
    fetchMock.mockImplementation(async () => envelope('не json'));
    const ac = new AbortController();
    const { onAttempt } = collect();
    const r = await runRdOrExtraction(
      base({
        signal: ac.signal,
        onAttempt: async (a) => {
          await onAttempt(a);
          ac.abort();
        },
      }),
    );
    // Первая попытка дала временную ошибку, но вызывающий уже отменил — второй нет.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ ok: false, code: 'openrouter_timeout', attempts: 1 });
  });

  it('бюджет исчерпан до повтора → budget_exceeded', async () => {
    fetchMock.mockImplementation(async () => envelope('не json'));
    const r = await runRdOrExtraction(
      base({ limits: { totalBudgetMs: 2_000, minRetryBudgetMs: 5_000 } }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ ok: false, code: 'budget_exceeded', attempts: 1 });
    // Причина первой попытки видна в сообщении.
    expect(!r.ok && r.message).toContain('invalid_json');
  });
});

describe('runRdOrExtraction — размер тела', () => {
  it('тело больше 8 МБ даже после сжатия → payload_too_large, запрос не уходит', async () => {
    const { logs, onAttempt } = collect();
    const r = await runRdOrExtraction(
      base({ promptText: 'x'.repeat(VISION_REQUEST_MAX_BYTES + 1024), onAttempt }),
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(r).toMatchObject({ ok: false, code: 'payload_too_large', attempts: 1, latencyMs: 0 });
    // Отказ виден в журнале, как у боевого пути; картинок и текста промта целиком там нет.
    expect(logs).toHaveLength(1);
    expect(logs[0]!.errorCode).toBe('payload_too_large');
    expect(logs[0]!.promptText.length).toBe(4000);
    expect(JSON.stringify(logs)).not.toContain('base64');
  });

  it('тяжёлые листы ужимаются в JPEG; ступень — в итоге и в журнале', async () => {
    heavyPng ??= await makeHeavyPage(2000);
    // Предпосылка: две такие страницы в PNG в потолок не влезают.
    expect(heavyPng.length * 2).toBeGreaterThan(VISION_REQUEST_MAX_BYTES);

    fetchMock.mockImplementation(async () => envelope(ANSWER_JSON));
    const { logs, onAttempt } = collect();
    const r = await runRdOrExtraction(
      base({ pages: [pageOf(heavyPng, 1, 1), pageOf(heavyPng, 1, 2)], onAttempt }),
    );

    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('unreachable');
    expect(r.payloadFit).not.toBeNull();
    expect(r.payloadFit).toEqual({ quality: expect.any(Number), scale: expect.any(Number) });
    const init = fetchMock.mock.calls[0]![1];
    expect(Buffer.byteLength(init.body as string, 'utf8')).toBeLessThanOrEqual(
      VISION_REQUEST_MAX_BYTES,
    );
    expect(r.bodyBytes).toBe(Buffer.byteLength(init.body as string, 'utf8'));
    const urls = sentBody().messages[0]!.content.filter((c) => c.type === 'image_url');
    expect(urls).toHaveLength(2);
    for (const u of urls) expect(u.image_url!.url.startsWith('data:image/jpeg;base64,')).toBe(true);
    expect(logs[0]!.pages.payloadFit).toEqual(r.payloadFit);
    expect(logs[0]!.requestLabel).toContain('JPEG q');
    expect(JSON.stringify(logs)).not.toContain('base64');
  }, 60_000);
});
