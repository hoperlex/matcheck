/**
 * Сортировка строк по запросу маршрута (бета, план `temp/material-groups/plan.md`, ред. 7,
 * раздел 8): настройки → справочник → боевой ключ OpenRouter → `classifyRows`.
 *
 * Ничего не сохраняется. В журнал — только учёт вызова: откуда строки, модели, число строк,
 * вызовы, токены, стоимость, время, код ошибки. Наименований, ответов и `debug` в журнале нет.
 *
 * Вызовы OpenRouter идут в обработчике API (не в цикле воркера). Векторы справочника — в
 * кэше процесса по версии справочника и модели (`OptionVectorCache`).
 */
import type { FastifyBaseLogger } from 'fastify';
import {
  SORTING_MAX_ROWS,
  type Classification,
  type ClassificationItem,
  type SortingReadQuery,
} from '@matcheck/contracts';
import type { Db } from '../../db/client.js';
import { getSortingSettings, type SortingSettings } from '../settings/app-settings.js';
import { listSortCategories } from '../sort-categories/service.js';
import { loadOpenRouterEndpoint } from './credentials.js';
import { createDecisionsClient } from './decisions.client.js';
import { buildSortDirectory, type SortDirectory } from './directory.js';
import { createEmbeddingsClient } from './embeddings.client.js';
import type { OpenRouterEndpoint } from './openrouter-endpoint.js';
import { OptionVectorCache } from './shortlist.js';
import { classifyRows, SORTER_DEFAULTS, type SortRowInput } from './sorter.js';

/** Откуда строки — для учёта в журнале. */
export type SortingSource = 'source_document' | 'rd_run' | 'rows';

/** Векторы справочника на процесс: пересчитываются при смене версии справочника или модели. */
let vectorCache = new OptionVectorCache();

/** Только для тестов: пустой кэш векторов (иначе число вызовов зависит от порядка тестов). */
export function resetSortingVectorCacheForTests(): void {
  vectorCache = new OptionVectorCache();
}

export async function isSortingEnabled(): Promise<boolean> {
  return (await getSortingSettings()).enabled;
}

/**
 * Строки никуда не ушли (нет ключа, слишком много строк): блок `error` без вызовов —
 * пустые наименования `unclassified`, остальные `error`/`call_failed`.
 */
function notSent(
  rows: readonly SortRowInput[],
  directory: SortDirectory,
  settings: SortingSettings,
  startedAt: number,
  error: { code: string; message: string },
): Classification {
  const items: ClassificationItem[] = rows.map((r, i) => {
    const text = r.name.trim();
    const unit = r.unit?.trim() ? r.unit.trim() : null;
    return text === ''
      ? {
          rowKey: r.rowKey,
          n: i + 1,
          text,
          unit,
          status: 'unclassified',
          group: null,
          subgroup: null,
          confidence: null,
          alternatives: [],
          reason: 'empty_name',
        }
      : {
          rowKey: r.rowKey,
          n: i + 1,
          text,
          unit,
          status: 'error',
          group: null,
          subgroup: null,
          confidence: null,
          alternatives: [],
          reason: 'call_failed',
        };
  });
  const errors = items.filter((i) => i.status === 'error').length;
  return {
    status: errors > 0 ? 'error' : 'ok',
    classifier: {
      service: 'openrouter_decisions',
      decisionModel: settings.decisionModel,
      embeddingModel: settings.embeddingModel,
      shortlistK: Math.min(settings.shortlistK, directory.options.length),
      directoryVersion: directory.version,
      activeOptions: directory.options.length,
      thresholdLowConfidence: settings.threshold,
    },
    summary: {
      total: items.length,
      classified: 0,
      lowConfidence: 0,
      unclassified: items.length - errors,
      errors,
    },
    items,
    usage: { calls: 0, inputTokens: 0, costUsd: 0 },
    durationMs: Math.max(0, Date.now() - startedAt),
    error: errors > 0 ? error : null,
  };
}

const NOT_CONFIGURED = {
  code: 'sorting_not_configured',
  message:
    'Нет ключа OpenRouter или он не читается: проверьте «Ключи провайдеров» (вид openrouter).',
};

/**
 * Сортирует строки по действующим настройкам. Выключенность проверяет вызывающий
 * (маршрут отвечает 409, флаг `classify` молча не действует). Сбой вызова OpenRouter не
 * бросается — он в блоке (`partial`/`error`); бросается только ошибка БД или вызывающего.
 */
export async function runSorting(args: {
  db: Db;
  rows: readonly SortRowInput[];
  debug: boolean;
  source: SortingSource;
  log: FastifyBaseLogger;
}): Promise<Classification> {
  const startedAt = Date.now();
  const settings = await getSortingSettings();
  const directory = buildSortDirectory(await listSortCategories(args.db));
  const tooMany = args.rows.length > SORTING_MAX_ROWS;

  let endpoint: OpenRouterEndpoint | null = null;
  if (!tooMany) {
    try {
      endpoint = await loadOpenRouterEndpoint(args.db);
    } catch {
      // Текст исключения в журнал не идёт: у ошибки расшифровки он бывает непредсказуемым.
      args.log.warn({ sorting: { source: args.source } }, 'sorting: нет ключа OpenRouter');
    }
  }

  const classification = tooMany
    ? notSent(args.rows, directory, settings, startedAt, {
        code: 'sorting_too_many_rows',
        message: `Позиций ${args.rows.length} — больше ${SORTING_MAX_ROWS} за один запрос`,
      })
    : endpoint === null
      ? notSent(args.rows, directory, settings, startedAt, NOT_CONFIGURED)
      : await classifyRows(
          args.rows,
          directory,
          {
            decisionModel: settings.decisionModel,
            embeddingModel: settings.embeddingModel,
            shortlistK: settings.shortlistK,
            threshold: settings.threshold,
            concurrency: settings.concurrency,
            rowsPerCall: SORTER_DEFAULTS.rowsPerCall,
            debug: args.debug,
          },
          {
            decisions: createDecisionsClient(endpoint),
            embeddings: createEmbeddingsClient(endpoint),
            cache: vectorCache,
          },
        );

  args.log.info(
    {
      sorting: {
        source: args.source,
        decisionModel: classification.classifier.decisionModel,
        embeddingModel: classification.classifier.embeddingModel,
        shortlistK: classification.classifier.shortlistK,
        rows: classification.summary.total,
        status: classification.status,
        summary: classification.summary,
        calls: classification.usage.calls,
        inputTokens: classification.usage.inputTokens,
        costUsd: classification.usage.costUsd,
        durationMs: classification.durationMs,
        errorCode: classification.error?.code ?? null,
      },
    },
    'sorting: прогон',
  );
  return classification;
}

/**
 * Флаг `?classify=1` маршрутов чтения: блок `classification` к основному ответу. Нет флага,
 * роль не admin/manager или сортировка выключена — `undefined`, ответ не меняется ни на
 * байт. Сбой самой сортировки основной ответ не ломает: ошибка в журнал (без текста — в нём
 * бывают значения запроса), блока нет.
 */
export async function classificationForRead(args: {
  db: Db;
  query: SortingReadQuery;
  role: string | undefined;
  source: Exclude<SortingSource, 'rows'>;
  log: FastifyBaseLogger;
  loadRows: () => Promise<SortRowInput[]>;
}): Promise<Classification | undefined> {
  if (args.query.classify !== '1') return undefined;
  if (args.role !== 'admin' && args.role !== 'manager') return undefined;
  try {
    if (!(await isSortingEnabled())) return undefined;
    return await runSorting({
      db: args.db,
      rows: await args.loadRows(),
      debug: args.query.debug === '1' && args.role === 'admin',
      source: args.source,
      log: args.log,
    });
  } catch (err) {
    args.log.error(
      { sorting: { source: args.source, error: err instanceof Error ? err.name : typeof err } },
      'sorting: сбой сортировки по флагу classify',
    );
    return undefined;
  }
}
