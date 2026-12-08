/**
 * Сортировщик строк документа по справочнику «Категории материалов»
 * (план `temp/material-groups/plan.md`, ред. 7, раздел 4).
 *
 * Строки делятся на части по `rowsPerCall` (25). На часть — два вызова:
 *  1) эмбеддинги наименований → для каждой строки K ближайших вариантов
 *     (векторы справочника — из кэша процесса, см. `shortlist.ts`);
 *  2) Decisions: `state` — JSON строк `{n, name, unit}`, на каждую строку вопрос
 *     `choice` по её шорт-листу плюс «нет подходящего».
 * Документ до 25 строк при тёплом кэше — ровно два вызова.
 *
 * Ответ проверяет сервер, не модель (`interpretAnswer`): каждая строка ровно
 * один раз; коды только из вопроса этой строки и из действующих вариантов;
 * категория — из подкатегории; порог уверенности; «нет подходящего» и отказ —
 * «не определено». Сбой вызова не бросается наружу: строки его части получают
 * `error`/`call_failed`, документ — `partial` или `error`. Бросается только
 * ошибка вызывающего (повтор `rowKey`, недопустимая настройка).
 *
 * `embeddingModel: null` — без шорт-листа, весь список вариантов в каждом
 * вопросе: базовая линия замера, в работу не идёт.
 */
import {
  CLASSIFICATION_NONE_KEY,
  SORTING_SETTINGS_DEFAULTS,
  type Classification,
  type ClassificationAlternative,
  type ClassificationDebugCall,
  type ClassificationDebugShortlist,
  type ClassificationItem,
  type ClassificationReason,
} from '@matcheck/contracts';
import {
  parseDecisionAnswer,
  type DecisionAnswer,
  type DecisionsCallResult,
  type DecisionsClient,
  type DecisionsRequest,
} from './decisions.client.js';
import type { SortDirectory } from './directory.js';
import {
  embeddingsRequestBody,
  type EmbeddingsCallResult,
  type EmbeddingsClient,
} from './embeddings.client.js';
import { OpenRouterCallError } from './openrouter-endpoint.js';
import {
  nearestOptions,
  normalize,
  type OptionVectorCache,
  type OptionVectors,
} from './shortlist.js';

/**
 * Настройки по умолчанию — план, раздел 5 (замер Э2 отменён владельцем 08.12.2026); на бою
 * их меняют в «Настройках» (`SORTING_SETTINGS_DEFAULTS` — общий источник для API и веба).
 * Модели — точные версии, не `~…-latest`.
 */
export const SORTER_DEFAULTS = {
  decisionModel: SORTING_SETTINGS_DEFAULTS.sortingDecisionModel,
  embeddingModel: SORTING_SETTINGS_DEFAULTS.sortingEmbeddingModel,
  shortlistK: SORTING_SETTINGS_DEFAULTS.sortingShortlistK,
  threshold: SORTING_SETTINGS_DEFAULTS.sortingThreshold,
  concurrency: SORTING_SETTINGS_DEFAULTS.sortingConcurrency,
  rowsPerCall: 25,
} as const;

/** Предел Decisions API: вариантов в одном вопросе. */
export const DECISIONS_MAX_OPTIONS = 255;

/** Описание варианта «нет подходящего» для модели. */
export const NONE_OPTION_TEXT = 'Ни один из вариантов не подходит (none of the above)';

/**
 * Вопрос к строке. Вопросы друг друга не видят, `state` у них общий — поэтому
 * вопрос называет номер строки.
 */
export function rowInstructions(n: number): string {
  return (
    `Which material category does row n=${n} of state.rows belong to? ` +
    `Judge by its "name" (a Russian description of a construction material) and "unit". ` +
    `Choose "${CLASSIFICATION_NONE_KEY}" if no option fits.`
  );
}

/** Ключ вопроса строки: ASCII, проходит правила ключей всех моделей решений. */
export function questionKey(n: number): string {
  return `r${n}`;
}

export interface SortRowInput {
  rowKey: string;
  name: string;
  unit: string | null;
}

export interface SorterConfig {
  decisionModel: string;
  /** null — без шорт-листа (базовая линия замера). */
  embeddingModel: string | null;
  shortlistK: number;
  threshold: number;
  concurrency: number;
  rowsPerCall: number;
  /** Собирать поле `debug` (сырые вызовы и шорт-листы). */
  debug: boolean;
  /** Сколько ближайших вариантов писать в `debug.shortlists` (замер попаданий при других K); по умолчанию K. */
  debugShortlistDepth?: number;
}

export interface SorterDeps {
  decisions: DecisionsClient;
  embeddings: EmbeddingsClient;
  cache: OptionVectorCache;
  now?: () => number;
}

const round4 = (x: number): number => Math.round(x * 10_000) / 10_000;
const prob = (x: number): number => round4(Math.min(1, Math.max(0, x)));

type Verdict = Pick<
  ClassificationItem,
  'status' | 'group' | 'subgroup' | 'confidence' | 'alternatives' | 'reason'
>;

function failed(reason: ClassificationReason): Verdict {
  return {
    status: 'error',
    group: null,
    subgroup: null,
    confidence: null,
    alternatives: [],
    reason,
  };
}

function alternativesOf(
  probabilities: Record<string, number> | null,
  allowed: ReadonlySet<string>,
  exclude: string | null,
): ClassificationAlternative[] {
  if (!probabilities) return [];
  return Object.entries(probabilities)
    .filter(([code, p]) => code !== exclude && allowed.has(code) && p > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([subgroupCode, p]) => ({ subgroupCode, confidence: prob(p) }));
}

/**
 * Проверка ответа на вопрос строки. `allowed` — коды вариантов ЭТОГО вопроса
 * (шорт-лист), все они — действующие варианты справочника.
 */
export function interpretAnswer(
  answer: DecisionAnswer,
  allowed: ReadonlySet<string>,
  directory: SortDirectory,
  threshold: number,
): Verdict {
  switch (answer.kind) {
    case 'missing':
      return failed('missing_answer');
    case 'unexpected':
      return failed('unexpected_answer');
    case 'refusal':
      return {
        status: 'unclassified',
        group: null,
        subgroup: null,
        confidence: null,
        alternatives: [],
        reason: 'refusal',
      };
    case 'choice': {
      const { choice, probabilities } = answer;
      const rawConfidence = probabilities?.[choice] ?? answer.confidence;
      const confidence = rawConfidence == null ? null : prob(rawConfidence);
      if (choice === CLASSIFICATION_NONE_KEY) {
        return {
          status: 'unclassified',
          group: null,
          subgroup: null,
          confidence,
          alternatives: alternativesOf(probabilities, allowed, null),
          reason: 'none',
        };
      }
      const option = allowed.has(choice) ? directory.byCode.get(choice) : undefined;
      if (!option) return failed('invalid_choice');
      const alternatives = alternativesOf(probabilities, allowed, choice);
      const base = { group: option.group, subgroup: option.subgroup, confidence, alternatives };
      if (confidence === null)
        return { ...base, status: 'low_confidence', reason: 'no_confidence' };
      if (confidence < threshold) {
        return { ...base, status: 'low_confidence', reason: 'below_threshold' };
      }
      return { ...base, status: 'classified', reason: null };
    }
  }
}

/** Выполняет `fn` над элементами, не больше `limit` одновременно; порядок результатов — как у входа. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return results;
}

interface PreparedRow {
  rowKey: string;
  n: number;
  text: string;
  unit: string | null;
}

interface CallLedger {
  calls: number;
  inputTokens: number;
  costUsd: number;
  debugCalls: ClassificationDebugCall[];
  firstError: { code: string; message: string } | null;
}

function embeddingsDebug(
  call: EmbeddingsCallResult,
  purpose: 'options' | 'rows',
  chunk: number | null,
  input: readonly string[],
  /** Запрошенная длина вектора (`dimensions` тела запроса). */
  dimensions: number | null | undefined,
): ClassificationDebugCall {
  return {
    kind: 'embeddings',
    purpose,
    chunk,
    url: call.url,
    model: call.model,
    request: embeddingsRequestBody(call.model, input, dimensions),
    // Векторы — тысячи чисел на строку; вместо них — модель, размерность и число строк.
    response: {
      model: call.servedModel,
      count: call.vectors.length,
      dimensions: call.dimensions,
      usage: { inputTokens: call.inputTokens, costUsd: call.costUsd },
    },
    httpStatus: call.httpStatus,
    attempts: call.attempts,
    durationMs: call.durationMs,
    inputTokens: call.inputTokens,
    costUsd: call.costUsd,
    servedModel: call.servedModel,
    error: null,
  };
}

function decisionsDebug(call: DecisionsCallResult, chunk: number): ClassificationDebugCall {
  return {
    kind: 'decisions',
    purpose: 'rows',
    chunk,
    url: call.url,
    model: call.request.model,
    request: call.request,
    response: call.raw,
    httpStatus: call.httpStatus,
    attempts: call.attempts,
    durationMs: call.durationMs,
    inputTokens: call.response.usage.input_tokens,
    costUsd: call.response.usage.cost ?? null,
    servedModel: call.response.model,
    error: null,
  };
}

function failedCallDebug(
  err: unknown,
  meta: {
    kind: 'embeddings' | 'decisions';
    purpose: 'options' | 'rows';
    chunk: number | null;
    url: string;
    model: string;
    request: unknown;
  },
): ClassificationDebugCall {
  const e = err instanceof OpenRouterCallError ? err : null;
  return {
    ...meta,
    response: e?.responseBody ?? null,
    httpStatus: e?.httpStatus ?? null,
    attempts: e?.attempts ?? 0,
    durationMs: e?.durationMs ?? 0,
    inputTokens: null,
    costUsd: null,
    servedModel: null,
    error: err instanceof Error ? err.message : String(err),
  };
}

function recordError(ledger: CallLedger, err: unknown): void {
  if (ledger.firstError) return;
  ledger.firstError = {
    code: err instanceof OpenRouterCallError ? err.code : 'internal_error',
    message: err instanceof Error ? err.message : String(err),
  };
}

function validate(
  rows: readonly SortRowInput[],
  directory: SortDirectory,
  config: SorterConfig,
): void {
  const seen = new Set<string>();
  for (const r of rows) {
    if (seen.has(r.rowKey)) throw new Error(`rowKey повторяется: ${r.rowKey}`);
    seen.add(r.rowKey);
  }
  if (!Number.isInteger(config.rowsPerCall) || config.rowsPerCall < 1) {
    throw new Error('rowsPerCall — целое ≥ 1');
  }
  if (!Number.isInteger(config.concurrency) || config.concurrency < 1) {
    throw new Error('concurrency — целое ≥ 1');
  }
  if (!(config.threshold >= 0 && config.threshold <= 1)) throw new Error('threshold — от 0 до 1');
  if (config.embeddingModel !== null) {
    if (!Number.isInteger(config.shortlistK) || config.shortlistK < 1) {
      throw new Error('shortlistK — целое ≥ 1');
    }
    if (config.shortlistK + 1 > DECISIONS_MAX_OPTIONS) {
      throw new Error(`shortlistK + «нет подходящего» > ${DECISIONS_MAX_OPTIONS}`);
    }
  } else if (directory.options.length + 1 > DECISIONS_MAX_OPTIONS) {
    throw new Error(
      `Весь список (${directory.options.length}) + «нет подходящего» > ${DECISIONS_MAX_OPTIONS}: нужен шорт-лист`,
    );
  }
}

export async function classifyRows(
  rows: readonly SortRowInput[],
  directory: SortDirectory,
  config: SorterConfig,
  deps: SorterDeps,
): Promise<Classification> {
  validate(rows, directory, config);
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const ledger: CallLedger = {
    calls: 0,
    inputTokens: 0,
    costUsd: 0,
    debugCalls: [],
    firstError: null,
  };
  const shortlists: ClassificationDebugShortlist[] = [];

  const prepared: PreparedRow[] = rows.map((r, i) => ({
    rowKey: r.rowKey,
    n: i + 1,
    text: r.name.trim(),
    unit: r.unit?.trim() ? r.unit.trim() : null,
  }));
  const verdicts = new Map<string, Verdict>();
  for (const row of prepared) {
    if (row.text === '') {
      verdicts.set(row.rowKey, {
        status: 'unclassified',
        group: null,
        subgroup: null,
        confidence: null,
        alternatives: [],
        reason: 'empty_name',
      });
    }
  }
  const pending = prepared.filter((r) => !verdicts.has(r.rowKey));
  const failAll = (list: readonly PreparedRow[], reason: ClassificationReason): void => {
    for (const r of list) verdicts.set(r.rowKey, failed(reason));
  };

  const useShortlist = config.embeddingModel !== null;
  const k = useShortlist
    ? Math.min(config.shortlistK, directory.options.length)
    : directory.options.length;
  const depth = Math.max(k, config.debugShortlistDepth ?? k);

  let optionVectors: OptionVectors | null = null;
  if (pending.length > 0 && directory.options.length === 0) {
    failAll(pending, 'directory_empty');
    ledger.firstError = {
      code: 'directory_empty',
      message: 'В справочнике «Категории материалов» нет действующих вариантов',
    };
  } else if (pending.length > 0 && config.embeddingModel !== null) {
    try {
      const got = await deps.cache.get(directory, config.embeddingModel, deps.embeddings);
      optionVectors = got.vectors;
      for (const call of got.calls) {
        ledger.calls += 1;
        ledger.inputTokens += call.inputTokens ?? 0;
        ledger.costUsd += call.costUsd ?? 0;
        if (config.debug) {
          ledger.debugCalls.push(
            embeddingsDebug(
              call,
              'options',
              null,
              directory.options.map((o) => o.text),
              deps.embeddings.dimensions,
            ),
          );
        }
      }
    } catch (err) {
      ledger.calls += 1;
      recordError(ledger, err);
      if (config.debug) {
        ledger.debugCalls.push(
          failedCallDebug(err, {
            kind: 'embeddings',
            purpose: 'options',
            chunk: null,
            url: deps.embeddings.url,
            model: config.embeddingModel,
            request: embeddingsRequestBody(
              config.embeddingModel,
              directory.options.map((o) => o.text),
              deps.embeddings.dimensions,
            ),
          }),
        );
      }
      failAll(pending, 'call_failed');
    }
  }

  const ready = pending.filter((r) => !verdicts.has(r.rowKey));
  const chunks: PreparedRow[][] = [];
  for (let i = 0; i < ready.length; i += config.rowsPerCall) {
    chunks.push(ready.slice(i, i + config.rowsPerCall));
  }

  const allCodes = directory.options.map((o) => o.code);
  await mapWithConcurrency(chunks, config.concurrency, async (chunk, chunkIndex) => {
    // 1) Шорт-листы строк части.
    const allowedByRow = new Map<string, string[]>();
    if (optionVectors && config.embeddingModel !== null) {
      const input = chunk.map((r) => r.text);
      let call: EmbeddingsCallResult;
      try {
        ledger.calls += 1;
        call = await deps.embeddings.embed({ model: config.embeddingModel, input });
      } catch (err) {
        recordError(ledger, err);
        if (config.debug) {
          ledger.debugCalls.push(
            failedCallDebug(err, {
              kind: 'embeddings',
              purpose: 'rows',
              chunk: chunkIndex,
              url: deps.embeddings.url,
              model: config.embeddingModel,
              request: embeddingsRequestBody(
                config.embeddingModel,
                input,
                deps.embeddings.dimensions,
              ),
            }),
          );
        }
        failAll(chunk, 'call_failed');
        return;
      }
      ledger.inputTokens += call.inputTokens ?? 0;
      ledger.costUsd += call.costUsd ?? 0;
      if (config.debug) {
        ledger.debugCalls.push(
          embeddingsDebug(call, 'rows', chunkIndex, input, deps.embeddings.dimensions),
        );
      }
      try {
        chunk.forEach((row, i) => {
          const near = nearestOptions(normalize(call.vectors[i]!), optionVectors!, depth);
          allowedByRow.set(
            row.rowKey,
            near.slice(0, k).map((e) => e.code),
          );
          if (config.debug) {
            shortlists.push({
              rowKey: row.rowKey,
              n: row.n,
              options: near.map((e) => ({ code: e.code, distance: round4(e.distance) })),
            });
          }
        });
      } catch (err) {
        // Разная размерность: модель эмбеддингов ответила не той моделью — ответ не годится.
        recordError(ledger, err);
        failAll(chunk, 'call_failed');
        return;
      }
    } else {
      for (const row of chunk) allowedByRow.set(row.rowKey, allCodes);
    }

    // 2) Один вызов Decisions на часть.
    const request: DecisionsRequest = {
      model: config.decisionModel,
      state: {
        rows: chunk.map((r) =>
          r.unit === null ? { n: r.n, name: r.text } : { n: r.n, name: r.text, unit: r.unit },
        ),
      },
      questions: Object.fromEntries(
        chunk.map((r) => {
          const criteria: Record<string, string> = {};
          for (const code of allowedByRow.get(r.rowKey)!) {
            criteria[code] = directory.byCode.get(code)!.text;
          }
          criteria[CLASSIFICATION_NONE_KEY] = NONE_OPTION_TEXT;
          return [
            questionKey(r.n),
            { type: 'choice' as const, instructions: rowInstructions(r.n), criteria },
          ];
        }),
      ),
    };
    let result: DecisionsCallResult;
    try {
      ledger.calls += 1;
      result = await deps.decisions.decide(request);
    } catch (err) {
      recordError(ledger, err);
      if (config.debug) {
        ledger.debugCalls.push(
          failedCallDebug(err, {
            kind: 'decisions',
            purpose: 'rows',
            chunk: chunkIndex,
            url: deps.decisions.url,
            model: config.decisionModel,
            request,
          }),
        );
      }
      failAll(chunk, 'call_failed');
      return;
    }
    ledger.inputTokens += result.response.usage.input_tokens;
    ledger.costUsd += result.response.usage.cost ?? 0;
    if (config.debug) ledger.debugCalls.push(decisionsDebug(result, chunkIndex));

    for (const row of chunk) {
      const answer = parseDecisionAnswer(result.response.answers[questionKey(row.n)]);
      verdicts.set(
        row.rowKey,
        interpretAnswer(answer, new Set(allowedByRow.get(row.rowKey)), directory, config.threshold),
      );
    }
  });

  // Каждая строка входа — ровно один элемент, в порядке входа.
  const items: ClassificationItem[] = prepared.map((row) => {
    const verdict = verdicts.get(row.rowKey);
    if (!verdict) throw new Error(`Строка ${row.rowKey} осталась без ответа — ошибка сортировщика`);
    return { rowKey: row.rowKey, n: row.n, text: row.text, unit: row.unit, ...verdict };
  });

  const count = (s: ClassificationItem['status']) => items.filter((i) => i.status === s).length;
  const failedRows = items.filter(
    (i) => i.reason === 'call_failed' || i.reason === 'directory_empty',
  ).length;
  const status: Classification['status'] =
    failedRows === 0 ? 'ok' : failedRows === pending.length ? 'error' : 'partial';

  const classification: Classification = {
    status,
    classifier: {
      service: 'openrouter_decisions',
      decisionModel: config.decisionModel,
      embeddingModel: config.embeddingModel,
      shortlistK: k,
      directoryVersion: directory.version,
      activeOptions: directory.options.length,
      thresholdLowConfidence: config.threshold,
    },
    summary: {
      total: items.length,
      classified: count('classified'),
      lowConfidence: count('low_confidence'),
      unclassified: count('unclassified'),
      errors: count('error'),
    },
    items,
    usage: {
      calls: ledger.calls,
      inputTokens: ledger.inputTokens,
      costUsd: Math.round(ledger.costUsd * 1e8) / 1e8,
    },
    durationMs: Math.max(0, Math.round(now() - startedAt)),
    error: status === 'ok' ? null : ledger.firstError,
  };
  if (config.debug) {
    classification.debug = {
      calls: ledger.debugCalls,
      shortlists: shortlists.sort((a, b) => a.n - b.n),
    };
  }
  return classification;
}
