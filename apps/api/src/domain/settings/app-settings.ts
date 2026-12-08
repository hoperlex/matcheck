import { eq } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { settings } from '../../db/schema.js';
import {
  ExternalServiceSchema,
  RD_OR_MODEL_MAX_CHARS,
  RD_OR_MODEL_PATTERN,
  SORTING_MAX_CONCURRENCY,
  SORTING_MAX_SHORTLIST_K,
  SORTING_SETTINGS_DEFAULTS,
} from '@matcheck/contracts';
import type { ExternalService, UpdParseMode } from '@matcheck/contracts';

export const UPD_PARSE_MODE_KEY = 'upd.parse_mode';
export const EXTERNAL_SERVICE_KEY = 'external_service';
export const RD_OR_MODEL_KEY = 'rd.or_model';
/**
 * Модель OpenRouter для извлечения в окне RD, пока настройка `rd.or_model` пуста.
 * Сейчас — боевая модель vision-пути; после замера (план RD OCR v1, этап Э1) её меняют
 * либо этой константой, либо настройкой в «Настройках».
 */
export const RD_OR_DEFAULT_MODEL = 'google/gemini-3-flash-preview';

export async function getSetting<T>(key: string, fallback: T): Promise<T> {
  const [row] = await db
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, key))
    .limit(1);
  if (!row) return fallback;
  return row.value as T;
}

export async function setSetting<T>(key: string, value: T): Promise<void> {
  await db
    .insert(settings)
    .values({ key, value: value as unknown })
    .onConflictDoUpdate({
      target: settings.key,
      set: { value: value as unknown, updatedAt: new Date() },
    });
}

export async function deleteSetting(key: string): Promise<void> {
  await db.delete(settings).where(eq(settings.key, key));
}

export async function getUpdParseMode(): Promise<UpdParseMode> {
  return getSetting<UpdParseMode>(UPD_PARSE_MODE_KEY, 'llm');
}

export async function setUpdParseMode(mode: UpdParseMode): Promise<void> {
  await setSetting<UpdParseMode>(UPD_PARSE_MODE_KEY, mode);
}

/**
 * Выбранный внешний сервис (ключ `external_service`, по умолчанию `openrouter`).
 * Незнакомое значение в БД (ручная правка, откат версии) читается как значение по
 * умолчанию: ответом `GET /admin/settings` с невалидным enum схема ответа
 * уронила бы страницу настроек.
 */
export async function getExternalService(): Promise<ExternalService> {
  const raw = await getSetting<unknown>(EXTERNAL_SERVICE_KEY, 'openrouter');
  const parsed = ExternalServiceSchema.safeParse(raw);
  return parsed.success ? parsed.data : 'openrouter';
}

export async function setExternalService(service: ExternalService): Promise<void> {
  await setSetting<ExternalService>(EXTERNAL_SERVICE_KEY, service);
}

/**
 * Модель OpenRouter, сохранённая в настройках (ключ `rd.or_model`). Не задана / пустая /
 * из одних пробелов / не строка → null. Пробелы по краям срезаются (id модели с пробелом
 * OpenRouter не примет), остальное не правится.
 */
export async function getRdOrModelStored(): Promise<string | null> {
  const raw = await getSetting<unknown>(RD_OR_MODEL_KEY, null);
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  return raw.trim();
}

/** Модель для извлечения в окне RD: сохранённая или `RD_OR_DEFAULT_MODEL`. */
export async function getRdOrModel(): Promise<string> {
  return (await getRdOrModelStored()) ?? RD_OR_DEFAULT_MODEL;
}

/** null, пустая строка или одни пробелы — настройка снята (строка ключа удаляется). */
export async function setRdOrModel(model: string | null): Promise<void> {
  if (model === null || model.trim() === '') {
    await deleteSetting(RD_OR_MODEL_KEY);
    return;
  }
  await setSetting<string>(RD_OR_MODEL_KEY, model);
}

/**
 * Единая точка выбора внешнего сервиса для конвейера распознавания.
 *
 * ЗАГОТОВКА: сейчас всегда 'openrouter', настройка `external_service` не читается.
 * Её никто не вызывает — воркер и боевой конвейер не тронуты. Ветку RD (чтение
 * `getExternalService()`, вызов RD вместо OpenRouter) и снятие запрета `rd` в
 * `PUT /admin/settings` (422 external_service_unavailable) добавят вместе с RD в
 * конвейере, одним изменением.
 */
export async function resolveExternalService(): Promise<ExternalService> {
  return 'openrouter';
}

// ───────────────────────────── сортировка строк ─────────────────────────────

/** Настройки сортировки строк (бета) — действующие значения. */
export interface SortingSettings {
  enabled: boolean;
  decisionModel: string;
  embeddingModel: string;
  shortlistK: number;
  threshold: number;
  concurrency: number;
}

/** Ключи таблицы `settings`. Нет строки — значение по умолчанию (`SORTING_SETTINGS_DEFAULTS`). */
export const SORTING_SETTING_KEYS = {
  enabled: 'sorting.enabled',
  decisionModel: 'sorting.decision_model',
  embeddingModel: 'sorting.embedding_model',
  shortlistK: 'sorting.shortlist_k',
  threshold: 'sorting.threshold',
  concurrency: 'sorting.concurrency',
} as const satisfies Record<keyof SortingSettings, string>;

const D = SORTING_SETTINGS_DEFAULTS;

/** Id модели OpenRouter: `vendor/model`, как у `rd.or_model`. */
export function isSortingModelId(v: unknown): v is string {
  return typeof v === 'string' && v.length <= RD_OR_MODEL_MAX_CHARS && RD_OR_MODEL_PATTERN.test(v);
}

const intIn = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

/**
 * Действующие настройки сортировки. Сохранённое значение не того вида (ручная правка
 * БД) не роняет сортировку — берётся значение по умолчанию.
 */
export async function getSortingSettings(): Promise<SortingSettings> {
  const K = SORTING_SETTING_KEYS;
  const [enabled, decisionModel, embeddingModel, shortlistK, threshold, concurrency] =
    await Promise.all([
      getSetting<unknown>(K.enabled, null),
      getSetting<unknown>(K.decisionModel, null),
      getSetting<unknown>(K.embeddingModel, null),
      getSetting<unknown>(K.shortlistK, null),
      getSetting<unknown>(K.threshold, null),
      getSetting<unknown>(K.concurrency, null),
    ]);
  return {
    enabled: typeof enabled === 'boolean' ? enabled : D.sortingEnabled,
    decisionModel: isSortingModelId(decisionModel) ? decisionModel : D.sortingDecisionModel,
    embeddingModel: isSortingModelId(embeddingModel) ? embeddingModel : D.sortingEmbeddingModel,
    shortlistK: intIn(shortlistK, 1, SORTING_MAX_SHORTLIST_K) ? shortlistK : D.sortingShortlistK,
    threshold:
      typeof threshold === 'number' && threshold >= 0 && threshold <= 1
        ? threshold
        : D.sortingThreshold,
    concurrency: intIn(concurrency, 1, SORTING_MAX_CONCURRENCY)
      ? concurrency
      : D.sortingConcurrency,
  };
}

/** Записывает только переданные поля; проверка значений — на вызывающем (маршрут PUT). */
export async function setSortingSettings(patch: Partial<SortingSettings>): Promise<void> {
  for (const key of Object.keys(SORTING_SETTING_KEYS) as (keyof SortingSettings)[]) {
    const value = patch[key];
    if (value !== undefined) await setSetting(SORTING_SETTING_KEYS[key], value);
  }
}
