/**
 * Сортировка строк по запросу маршрута (бета, план `temp/material-groups/plan.md`, ред. 7,
 * раздел 8; два захода — `plan-two-pass.md`, ред. 3): настройки → справочник → боевой ключ
 * OpenRouter → `classifyRows`.
 *
 * Ничего не сохраняется. В журнал — только учёт вызова: откуда строки, модель, пороги, число
 * строк, вызовы (всего и по заходам), токены, стоимость, время, код ошибки. Наименований,
 * ответов и `debug` в журнале нет.
 *
 * Вызовы OpenRouter идут в обработчике API; единственное исключение — фоновая
 * автокатегоризация УПД (`source: 'upd_auto'`, цикл воркера с одним документом за раз).
 */
import type { FastifyBaseLogger } from 'fastify';
import {
  SORTING_MAX_ROWS,
  type Classification,
  type ClassificationItem,
  type ClassificationThresholds,
  type SortingReadQuery,
} from '@matcheck/contracts';
import type { Db } from '../../db/client.js';
import { getSortingSettings, type SortingSettings } from '../settings/app-settings.js';
import { listSortCategories } from '../sort-categories/service.js';
import { loadOpenRouterEndpoint } from './credentials.js';
import { createDecisionsClient } from './decisions.client.js';
import { buildSortDirectory, type SortDirectory } from './directory.js';
import type { OpenRouterEndpoint } from './openrouter-endpoint.js';
import { classifyRows, SORTER_DEFAULTS, type SortRowInput } from './sorter.js';

/** Откуда строки — для учёта в журнале. `upd_auto` — фоновая автокатегоризация УПД приёмок (воркер). */
export type SortingSource = 'source_document' | 'rd_run' | 'rows' | 'upd_auto';

export async function isSortingEnabled(): Promise<boolean> {
  return (await getSortingSettings()).enabled;
}

/** Отсечки и пороги двух заходов из действующих настроек. */
export function sortingThresholds(settings: SortingSettings): ClassificationThresholds {
  return {
    category: { floor: settings.categoryFloor, lowConfidence: settings.categoryThreshold },
    subcategory: { floor: settings.subcategoryFloor, lowConfidence: settings.subcategoryThreshold },
  };
}

/**
 * Строки никуда не ушли (нет ключа, слишком много строк): блок `error` без вызовов —
 * пустые наименования `unclassified`/`empty_name`, остальные `error`/`call_failed`; шагов
 * заходов нет (план, раздел 6, таблица исходов).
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
    return {
      rowKey: r.rowKey,
      n: i + 1,
      text,
      unit,
      ...(text === ''
        ? { status: 'unclassified' as const, reason: 'empty_name' as const }
        : { status: 'error' as const, reason: 'call_failed' as const }),
      group: null,
      subgroup: null,
      category: null,
      subcategory: null,
      subcategorySkipped: null,
    };
  });
  const errors = items.filter((i) => i.status === 'error').length;
  return {
    status: errors > 0 ? 'error' : 'ok',
    classifier: {
      service: 'openrouter_decisions',
      decisionModel: settings.decisionModel,
      directoryVersion: directory.version,
      categories: directory.categories.length,
      subcategories: directory.subcategoryCount,
      thresholds: sortingThresholds(settings),
    },
    summary: {
      total: items.length,
      classified: 0,
      lowConfidence: 0,
      unclassified: items.length - errors,
      errors,
    },
    items,
    usage: {
      calls: 0,
      inputTokens: 0,
      costUsd: 0,
      callsByPass: { category: 0, subcategory: 0 },
    },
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
            thresholds: sortingThresholds(settings),
            concurrency: settings.concurrency,
            rowsPerCall: SORTER_DEFAULTS.rowsPerCall,
            debug: args.debug,
          },
          { decisions: createDecisionsClient(endpoint) },
        );

  args.log.info(
    {
      sorting: {
        source: args.source,
        decisionModel: classification.classifier.decisionModel,
        thresholds: classification.classifier.thresholds,
        rows: classification.summary.total,
        status: classification.status,
        summary: classification.summary,
        calls: classification.usage.calls,
        callsByPass: classification.usage.callsByPass,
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
 * роль не admin (решение владельца В4 от 08.12.2026: «Группы (бета)» — только admin) или
 * сортировка выключена — `undefined`, ответ не меняется ни на байт. Сбой самой сортировки
 * основной ответ не ломает: ошибка в журнал (без текста — в нём бывают значения запроса),
 * блока нет.
 */
export async function classificationForRead(args: {
  db: Db;
  query: SortingReadQuery;
  role: string | undefined;
  source: Exclude<SortingSource, 'rows' | 'upd_auto'>;
  log: FastifyBaseLogger;
  loadRows: () => Promise<SortRowInput[]>;
}): Promise<Classification | undefined> {
  if (args.query.classify !== '1') return undefined;
  if (args.role !== 'admin') return undefined;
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
