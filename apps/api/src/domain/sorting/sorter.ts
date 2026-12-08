/**
 * Сортировщик строк документа по справочнику «Категории материалов» в два захода
 * (план `temp/material-groups/plan-two-pass.md`, ред. 3, разделы 3–6).
 *
 * Строки делятся на части по `rowsPerCall` (25). На часть — не больше двух вызовов
 * Decisions, друг за другом:
 *  1) категория: `state` — JSON строк `{n, name, unit}`, на каждую строку вопрос `choice`
 *     по всем действующим категориям плюс «нет подходящего»;
 *  2) подкатегория: только строки, чья категория назначена и имеет включённые
 *     подкатегории; `state` — эти строки (с теми же `n`), вопрос — по подкатегориям ЕЁ
 *     категории плюс «нет подходящего». Нет таких строк — второго вызова нет.
 *
 * Ответ проверяет сервер, не модель (`interpretCategory`, `interpretSubcategory`): каждая
 * строка ровно один раз; коды только из вопроса этой строки. На каждом заходе своя отсечка
 * (вероятность ниже — не назначается) и свой порог (ниже — «низкая уверенность»);
 * сравнение — до округления. Категория — лучшая по вероятности, даже если модель выбрала
 * «нет подходящего» (`none_preferred`); подкатегория — выбор модели.
 *
 * Сбой вызова не бросается наружу: заход 1 — строки части получают `error`/`call_failed`;
 * заход 2 — категория у строк остаётся, итог строки `error`. Документ — `partial` или
 * `error` (раздел 4). Бросается только ошибка вызывающего (повтор `rowKey`, недопустимая
 * настройка).
 */
import {
  CLASSIFICATION_NONE_KEY,
  SORTING_SETTINGS_DEFAULTS,
  type Classification,
  type ClassificationAlternative,
  type ClassificationDebugCall,
  type ClassificationItem,
  type ClassificationReason,
  type ClassificationStep,
  type ClassificationThresholds,
} from '@matcheck/contracts';
import {
  parseDecisionAnswer,
  type DecisionAnswer,
  type DecisionsCallResult,
  type DecisionsClient,
  type DecisionsRequest,
} from './decisions.client.js';
import type { SortCategoryNode, SortDirectory } from './directory.js';
import { OpenRouterCallError } from './openrouter-endpoint.js';

/**
 * Настройки по умолчанию — план, раздел 5; на бою их меняют в «Настройках»
 * (`SORTING_SETTINGS_DEFAULTS` — общий источник для API и веба). Модель — точная
 * версия, не `~…-latest`.
 */
export const SORTER_DEFAULTS = {
  decisionModel: SORTING_SETTINGS_DEFAULTS.sortingDecisionModel,
  thresholds: {
    category: {
      floor: SORTING_SETTINGS_DEFAULTS.sortingCategoryFloor,
      lowConfidence: SORTING_SETTINGS_DEFAULTS.sortingCategoryThreshold,
    },
    subcategory: {
      floor: SORTING_SETTINGS_DEFAULTS.sortingSubcategoryFloor,
      lowConfidence: SORTING_SETTINGS_DEFAULTS.sortingSubcategoryThreshold,
    },
  },
  concurrency: SORTING_SETTINGS_DEFAULTS.sortingConcurrency,
  /** При отказе Decisions API по размеру запроса — 10 (план, раздел 10). */
  rowsPerCall: 25,
} as const;

/** Описание варианта «нет подходящего» для модели. */
const NONE_OPTION_TEXT = 'Ни один из вариантов не подходит (none of the above)';

const UNIT_HINT =
  'Judge by its "name" (a Russian description of a construction material) and "unit". ' +
  `Choose "${CLASSIFICATION_NONE_KEY}" if no option fits.`;

/**
 * Вопрос захода 1. Вопросы друг друга не видят, `state` у них общий — поэтому вопрос
 * называет номер строки.
 */
function categoryInstructions(n: number): string {
  return `Which material category does row n=${n} of state.rows belong to? ${UNIT_HINT}`;
}

/** Вопрос захода 2: категория строки названа в тексте вопроса. */
function subcategoryInstructions(n: number, category: SortCategoryNode): string {
  return (
    `Row n=${n} of state.rows belongs to the material category ${JSON.stringify(category.name)}. ` +
    `Which subcategory of this category does it belong to? ${UNIT_HINT}`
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
  /** Отсечка и порог уверенности каждого захода, 0..1. Пару проверяет PUT настроек, не сортировщик. */
  thresholds: ClassificationThresholds;
  concurrency: number;
  rowsPerCall: number;
  /** Собирать поле `debug` (сырые вызовы). */
  debug: boolean;
}

export interface SorterDeps {
  decisions: DecisionsClient;
  now?: () => number;
}

const round4 = (x: number): number => Math.round(x * 10_000) / 10_000;
const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));

/** Шаг без назначения, кандидата и вероятностей; статус и причину добавляет вызывающий. */
function emptyStep(): Omit<ClassificationStep, 'status' | 'reason'> {
  return {
    choice: null,
    confidence: null,
    candidate: null,
    alternatives: [],
    noneConfidence: null,
  };
}

function errorStep(reason: ClassificationReason): ClassificationStep {
  return { ...emptyStep(), status: 'error', reason };
}

/**
 * Вероятность варианта `code` в ответе (раздел 3): из `probabilities`; у выбранного
 * варианта, которого там нет (или `probabilities` нет вовсе), — `confidence` ответа;
 * иначе неизвестна (null). Обрезается до 0..1, не округляется: сравнение с отсечкой и
 * порогом — до округления. Ключи вне вопроса вызывающий сюда не передаёт.
 */
function probOf(answer: Extract<DecisionAnswer, { kind: 'choice' }>, code: string): number | null {
  const fromProbabilities = answer.probabilities?.[code];
  if (fromProbabilities !== undefined) return clamp01(fromProbabilities);
  if (code === answer.choice && answer.confidence !== null) return clamp01(answer.confidence);
  return null;
}

/**
 * До трёх следующих вариантов по вероятности (только из `probabilities`, `p > 0`), без
 * назначенного (или кандидата) и «нет подходящего». При равенстве — порядок справочника.
 */
function alternativesOf(
  answer: Extract<DecisionAnswer, { kind: 'choice' }>,
  codes: readonly string[],
  exclude: string | null,
): ClassificationAlternative[] {
  const probabilities = answer.probabilities;
  if (!probabilities) return [];
  return codes
    .filter((code) => code !== exclude)
    .map((code) => ({ code, p: probabilities[code] }))
    .filter((e): e is { code: string; p: number } => e.p !== undefined && e.p > 0)
    .map((e) => ({ code: e.code, p: clamp01(e.p) }))
    .sort((a, b) => b.p - a.p)
    .slice(0, 3)
    .map((e) => ({ code: e.code, confidence: round4(e.p) }));
}

function noneConfidenceOf(answer: Extract<DecisionAnswer, { kind: 'choice' }>): number | null {
  const p = probOf(answer, CLASSIFICATION_NONE_KEY);
  return p === null ? null : round4(p);
}

const refusalStep = (): ClassificationStep => ({
  ...emptyStep(),
  status: 'unclassified',
  reason: 'refusal',
});

/** Метка уверенности назначенного варианта: порог — только метка, не отказ. */
function assignedStatus(
  p: number | null,
  lowConfidence: number,
): Pick<ClassificationStep, 'status' | 'reason'> {
  if (p === null) return { status: 'low_confidence', reason: 'no_confidence' };
  if (p < lowConfidence) return { status: 'low_confidence', reason: 'below_threshold' };
  return { status: 'classified', reason: null };
}

/**
 * Заход 1 — категория (раздел 3, «Назначение категории»). Кандидат — категория с
 * наибольшей известной `p > 0` (при равенстве — первая в порядке справочника); «нет
 * подходящего» кандидатом не бывает. Кандидат не ниже отсечки — назначается, даже если
 * модель выбрала «нет подходящего» (тогда всегда «низкая уверенность», `none_preferred`).
 */
export function interpretCategory(
  answer: DecisionAnswer,
  directory: SortDirectory,
  thresholds: ClassificationThresholds['category'],
): ClassificationStep {
  switch (answer.kind) {
    case 'missing':
      return errorStep('missing_answer');
    case 'unexpected':
      return errorStep('unexpected_answer');
    case 'refusal':
      return refusalStep();
    case 'choice': {
      const { choice } = answer;
      if (choice !== CLASSIFICATION_NONE_KEY && !directory.categoryByCode.has(choice)) {
        return errorStep('invalid_choice');
      }
      const codes = directory.categories.map((c) => c.code);
      const noneConfidence = noneConfidenceOf(answer);

      let best: { node: SortCategoryNode; p: number } | null = null;
      for (const node of directory.categories) {
        const p = probOf(answer, node.code);
        if (p !== null && p > 0 && (best === null || p > best.p)) best = { node, p };
      }

      if (best !== null) {
        const alternatives = alternativesOf(answer, codes, best.node.code);
        if (best.p < thresholds.floor) {
          return {
            status: 'unclassified',
            reason: 'below_floor',
            choice: null,
            confidence: null,
            candidate: { code: best.node.code, name: best.node.name, confidence: round4(best.p) },
            alternatives,
            noneConfidence,
          };
        }
        const label =
          choice === CLASSIFICATION_NONE_KEY
            ? { status: 'low_confidence' as const, reason: 'none_preferred' as const }
            : assignedStatus(best.p, thresholds.lowConfidence);
        return {
          ...label,
          choice: { code: best.node.code, name: best.node.name },
          confidence: round4(best.p),
          candidate: null,
          alternatives,
          noneConfidence,
        };
      }

      // Ни у одной категории нет известной p > 0.
      if (choice === CLASSIFICATION_NONE_KEY) {
        return {
          ...emptyStep(),
          status: 'unclassified',
          reason: 'none',
          noneConfidence,
        };
      }
      const node = directory.categoryByCode.get(choice)!;
      const p = probOf(answer, choice);
      if (p !== null) {
        // Известная p = 0 не назначается ни при какой отсечке, в том числе при 0.
        return {
          ...emptyStep(),
          status: 'unclassified',
          reason: 'below_floor',
          candidate: { code: node.code, name: node.name, confidence: round4(p) },
          noneConfidence,
        };
      }
      return {
        ...emptyStep(),
        status: 'low_confidence',
        reason: 'no_confidence',
        choice: { code: node.code, name: node.name },
        noneConfidence,
      };
    }
  }
}

/**
 * Заход 2 — подкатегория (раздел 3, «Назначение подкатегории»): по выбору модели.
 * «Нет подходящего», отказ, известная `p` = 0 или ниже отсечки — подкатегория не
 * определена (у строки остаётся только категория).
 */
export function interpretSubcategory(
  answer: DecisionAnswer,
  category: SortCategoryNode,
  thresholds: ClassificationThresholds['subcategory'],
): ClassificationStep {
  switch (answer.kind) {
    case 'missing':
      return errorStep('missing_answer');
    case 'unexpected':
      return errorStep('unexpected_answer');
    case 'refusal':
      return refusalStep();
    case 'choice': {
      const { choice } = answer;
      const codes = category.subcategories.map((s) => s.code);
      const noneConfidence = noneConfidenceOf(answer);
      if (choice === CLASSIFICATION_NONE_KEY) {
        return {
          ...emptyStep(),
          status: 'unclassified',
          reason: 'none',
          alternatives: alternativesOf(answer, codes, null),
          noneConfidence,
        };
      }
      const sub = category.subcategories.find((s) => s.code === choice);
      if (!sub) return errorStep('invalid_choice');
      const alternatives = alternativesOf(answer, codes, sub.code);
      const p = probOf(answer, choice);
      if (p !== null && (p === 0 || p < thresholds.floor)) {
        return {
          status: 'unclassified',
          reason: 'below_floor',
          choice: null,
          confidence: null,
          candidate: { code: sub.code, name: sub.name, confidence: round4(p) },
          alternatives,
          noneConfidence,
        };
      }
      return {
        ...assignedStatus(p, thresholds.lowConfidence),
        choice: { code: sub.code, name: sub.name },
        confidence: p === null ? null : round4(p),
        candidate: null,
        alternatives,
        noneConfidence,
      };
    }
  }
}

/** Итог строки по двум заходам (раздел 4). */
export function rowOutcome(
  category: ClassificationStep,
  subcategory: ClassificationStep | null,
): Pick<ClassificationItem, 'status' | 'reason'> {
  if (category.choice === null) return { status: category.status, reason: category.reason };
  if (subcategory === null) return { status: category.status, reason: category.reason };
  if (subcategory.status === 'error') return { status: 'error', reason: subcategory.reason };
  if (category.status === 'low_confidence') {
    return { status: 'low_confidence', reason: category.reason };
  }
  if (subcategory.status === 'low_confidence') {
    return { status: 'low_confidence', reason: subcategory.reason };
  }
  // Категория уверенная; подкатегория уверенная или не определена — это видно в её ячейке.
  return { status: 'classified', reason: null };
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

type Pass = 'category' | 'subcategory';

interface CallLedger {
  calls: number;
  callsByPass: Record<Pass, number>;
  inputTokens: number;
  costUsd: number;
  debugCalls: ClassificationDebugCall[];
  firstError: { code: string; message: string } | null;
}

/** Результат строки по ходу работы. `category: null` — строка в модель не уходила (`rowOnly`). */
interface RowState {
  category: ClassificationStep | null;
  subcategory: ClassificationStep | null;
  subcategorySkipped: ClassificationItem['subcategorySkipped'];
  /** Только у строк без шага категории: пустое имя или пустой справочник. */
  rowOnly?: Pick<ClassificationItem, 'status' | 'reason'>;
}

function decisionsDebug(
  call: DecisionsCallResult,
  purpose: Pass,
  chunk: number,
): ClassificationDebugCall {
  return {
    purpose,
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
  meta: { purpose: Pass; chunk: number; url: string; model: string; request: unknown },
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

const inRange01 = (x: number): boolean => x >= 0 && x <= 1;

function validate(rows: readonly SortRowInput[], config: SorterConfig): void {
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
  // Только диапазон: пару «отсечка ≤ порог» проверяет PUT, а чтение её нормализует — из-за
  // пары сортировка не бросает (иначе `POST /sorting/run` отвечал бы 500).
  for (const pass of ['category', 'subcategory'] as const) {
    const t = config.thresholds[pass];
    if (!inRange01(t.floor) || !inRange01(t.lowConfidence)) {
      throw new Error(`thresholds.${pass} — от 0 до 1`);
    }
  }
}

const stateRow = (r: PreparedRow) =>
  r.unit === null ? { n: r.n, name: r.text } : { n: r.n, name: r.text, unit: r.unit };

/**
 * Статус документа (раздел 4): `error` — у каждой отправленной строки сбой вызова на
 * заходе 1; `partial` — сбой вызова хоть у одной строки на любом заходе; иначе `ok`.
 * Неверный ответ модели — не сбой вызова.
 */
function documentStatus(
  pending: readonly PreparedRow[],
  states: ReadonlyMap<string, RowState>,
): Classification['status'] {
  if (pending.length === 0) return 'ok';
  const isCallFailure = (r: ClassificationReason | null | undefined) =>
    r === 'call_failed' || r === 'directory_empty';
  let pass1Failed = 0;
  let anyFailed = false;
  for (const row of pending) {
    const s = states.get(row.rowKey)!;
    const pass1 = isCallFailure(s.rowOnly?.reason) || isCallFailure(s.category?.reason);
    if (pass1) pass1Failed += 1;
    if (pass1 || isCallFailure(s.subcategory?.reason)) anyFailed = true;
  }
  if (pass1Failed === pending.length) return 'error';
  return anyFailed ? 'partial' : 'ok';
}

export async function classifyRows(
  rows: readonly SortRowInput[],
  directory: SortDirectory,
  config: SorterConfig,
  deps: SorterDeps,
): Promise<Classification> {
  validate(rows, config);
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const ledger: CallLedger = {
    calls: 0,
    callsByPass: { category: 0, subcategory: 0 },
    inputTokens: 0,
    costUsd: 0,
    debugCalls: [],
    firstError: null,
  };

  const prepared: PreparedRow[] = rows.map((r, i) => ({
    rowKey: r.rowKey,
    n: i + 1,
    text: r.name.trim(),
    unit: r.unit?.trim() ? r.unit.trim() : null,
  }));
  const states = new Map<string, RowState>();
  const notAsked = (reason: ClassificationReason): RowState => ({
    category: null,
    subcategory: null,
    subcategorySkipped: null,
    rowOnly: { status: reason === 'empty_name' ? 'unclassified' : 'error', reason },
  });
  for (const row of prepared) {
    if (row.text === '') states.set(row.rowKey, notAsked('empty_name'));
  }
  const pending = prepared.filter((r) => !states.has(r.rowKey));

  if (pending.length > 0 && directory.categories.length === 0) {
    for (const r of pending) states.set(r.rowKey, notAsked('directory_empty'));
    ledger.firstError = {
      code: 'directory_empty',
      message: 'В справочнике «Категории материалов» нет действующих категорий',
    };
  }

  const ready = pending.filter((r) => !states.has(r.rowKey));
  const chunks: PreparedRow[][] = [];
  for (let i = 0; i < ready.length; i += config.rowsPerCall) {
    chunks.push(ready.slice(i, i + config.rowsPerCall));
  }

  /** Один вызов Decisions с учётом; сбой — null (учтён и записан в «Отладку»). */
  const call = async (
    purpose: Pass,
    chunk: number,
    request: DecisionsRequest,
  ): Promise<DecisionsCallResult | null> => {
    ledger.calls += 1;
    ledger.callsByPass[purpose] += 1;
    let result: DecisionsCallResult;
    try {
      result = await deps.decisions.decide(request);
    } catch (err) {
      recordError(ledger, err);
      if (config.debug) {
        ledger.debugCalls.push(
          failedCallDebug(err, {
            purpose,
            chunk,
            url: deps.decisions.url,
            model: config.decisionModel,
            request,
          }),
        );
      }
      return null;
    }
    ledger.inputTokens += result.response.usage.input_tokens;
    ledger.costUsd += result.response.usage.cost ?? 0;
    if (config.debug) ledger.debugCalls.push(decisionsDebug(result, purpose, chunk));
    return result;
  };

  const noneCriterion = { [CLASSIFICATION_NONE_KEY]: NONE_OPTION_TEXT };
  const categoryCriteria: Record<string, string> = {
    ...Object.fromEntries(directory.categories.map((c) => [c.code, c.text])),
    ...noneCriterion,
  };

  await mapWithConcurrency(chunks, config.concurrency, async (chunk, chunkIndex) => {
    // Заход 1 — категория.
    const pass1 = await call('category', chunkIndex, {
      model: config.decisionModel,
      state: { rows: chunk.map(stateRow) },
      questions: Object.fromEntries(
        chunk.map((r) => [
          questionKey(r.n),
          {
            type: 'choice' as const,
            instructions: categoryInstructions(r.n),
            criteria: categoryCriteria,
          },
        ]),
      ),
    });
    const second: { row: PreparedRow; category: SortCategoryNode }[] = [];
    for (const row of chunk) {
      const step = pass1
        ? interpretCategory(
            parseDecisionAnswer(pass1.response.answers[questionKey(row.n)]),
            directory,
            config.thresholds.category,
          )
        : errorStep('call_failed');
      const node = step.choice ? directory.categoryByCode.get(step.choice.code)! : null;
      const skipped =
        node === null
          ? ('category_not_assigned' as const)
          : node.subcategories.length === 0
            ? ('no_subcategories' as const)
            : null;
      states.set(row.rowKey, { category: step, subcategory: null, subcategorySkipped: skipped });
      if (node !== null && skipped === null) second.push({ row, category: node });
    }
    if (second.length === 0) return;

    // Заход 2 — подкатегория, только строки с назначенной категорией, у которой есть подкатегории.
    const pass2 = await call('subcategory', chunkIndex, {
      model: config.decisionModel,
      state: { rows: second.map((e) => stateRow(e.row)) },
      questions: Object.fromEntries(
        second.map(({ row, category }) => {
          const criteria: Record<string, string> = {};
          for (const s of category.subcategories) criteria[s.code] = s.text;
          Object.assign(criteria, noneCriterion);
          return [
            questionKey(row.n),
            {
              type: 'choice' as const,
              instructions: subcategoryInstructions(row.n, category),
              criteria,
            },
          ];
        }),
      ),
    });
    for (const { row, category } of second) {
      states.get(row.rowKey)!.subcategory = pass2
        ? interpretSubcategory(
            parseDecisionAnswer(pass2.response.answers[questionKey(row.n)]),
            category,
            config.thresholds.subcategory,
          )
        : errorStep('call_failed');
    }
  });

  // Каждая строка входа — ровно один элемент, в порядке входа.
  const items: ClassificationItem[] = prepared.map((row) => {
    const s = states.get(row.rowKey);
    if (!s) throw new Error(`Строка ${row.rowKey} осталась без ответа — ошибка сортировщика`);
    const outcome = s.category ? rowOutcome(s.category, s.subcategory) : s.rowOnly!;
    return {
      rowKey: row.rowKey,
      n: row.n,
      text: row.text,
      unit: row.unit,
      ...outcome,
      group: s.category?.choice ?? null,
      subgroup: s.subcategory?.choice ?? null,
      category: s.category,
      subcategory: s.subcategory,
      subcategorySkipped: s.subcategorySkipped,
    };
  });

  const count = (st: ClassificationItem['status']) => items.filter((i) => i.status === st).length;
  const status = documentStatus(pending, states);

  const classification: Classification = {
    status,
    classifier: {
      service: 'openrouter_decisions',
      decisionModel: config.decisionModel,
      directoryVersion: directory.version,
      categories: directory.categories.length,
      subcategories: directory.subcategoryCount,
      thresholds: {
        category: { ...config.thresholds.category },
        subcategory: { ...config.thresholds.subcategory },
      },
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
      callsByPass: { ...ledger.callsByPass },
    },
    durationMs: Math.max(0, Math.round(now() - startedAt)),
    error: status === 'ok' ? null : ledger.firstError,
  };
  if (config.debug) {
    classification.debug = {
      calls: ledger.debugCalls.sort(
        (a, b) =>
          a.chunk - b.chunk || (a.purpose === b.purpose ? 0 : a.purpose === 'category' ? -1 : 1),
      ),
    };
  }
  return classification;
}
