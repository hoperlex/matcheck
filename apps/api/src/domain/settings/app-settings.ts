import { eq, sql } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { settings } from '../../db/schema.js';
import {
  ExternalServiceSchema,
  RD_OR_MODEL_MAX_CHARS,
  RD_OR_MODEL_PATTERN,
  SORTING_MAX_CONCURRENCY,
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

/**
 * Читает настройку. `exec` — чем читать: по умолчанию боевое подключение; маршрут, у которого
 * уже есть своё (`app.db`), передаёт его (так же работают тесты со своей базой).
 */
export async function getSetting<T>(
  key: string,
  fallback: T,
  exec: Pick<typeof db, 'select'> = db,
): Promise<T> {
  const [row] = await exec
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, key))
    .limit(1);
  if (!row) return fallback;
  return row.value as T;
}

export async function setSetting<T>(
  key: string,
  value: T,
  exec: Pick<typeof db, 'insert'> = db,
): Promise<void> {
  await exec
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

/**
 * Настройки сортировки строк (бета) — действующие значения. На каждом заходе пара: отсечка
 * (`…Floor`) и порог уверенности (`…Threshold`), 0 ≤ отсечка ≤ порог ≤ 1 (план
 * `temp/material-groups/plan-two-pass.md`, ред. 3, раздел 5).
 */
export interface SortingSettings {
  enabled: boolean;
  decisionModel: string;
  categoryFloor: number;
  categoryThreshold: number;
  subcategoryFloor: number;
  subcategoryThreshold: number;
  concurrency: number;
}

/**
 * Ключи таблицы `settings`. Нет строки — значение по умолчанию (`SORTING_SETTINGS_DEFAULTS`).
 * Прежние ключи `sorting.embedding_model`, `sorting.shortlist_k`, `sorting.threshold` никто
 * не читает (на бою они не записывались).
 */
export const SORTING_SETTING_KEYS = {
  enabled: 'sorting.enabled',
  decisionModel: 'sorting.decision_model',
  categoryFloor: 'sorting.category_floor',
  categoryThreshold: 'sorting.category_threshold',
  subcategoryFloor: 'sorting.subcategory_floor',
  subcategoryThreshold: 'sorting.subcategory_threshold',
  concurrency: 'sorting.concurrency',
} as const satisfies Record<keyof SortingSettings, string>;

/** Пары «отсечка + порог» двух заходов: поле настроек → поле тела PUT. */
export const SORTING_THRESHOLD_PAIRS = [
  {
    floor: 'categoryFloor',
    threshold: 'categoryThreshold',
    floorField: 'sortingCategoryFloor',
    thresholdField: 'sortingCategoryThreshold',
  },
  {
    floor: 'subcategoryFloor',
    threshold: 'subcategoryThreshold',
    floorField: 'sortingSubcategoryFloor',
    thresholdField: 'sortingSubcategoryThreshold',
  },
] as const;

const D = SORTING_SETTINGS_DEFAULTS;

/** Id модели OpenRouter: `vendor/model`, как у `rd.or_model`. */
export function isSortingModelId(v: unknown): v is string {
  return typeof v === 'string' && v.length <= RD_OR_MODEL_MAX_CHARS && RD_OR_MODEL_PATTERN.test(v);
}

const intIn = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

const unit01 = (v: unknown, fallback: number): number =>
  typeof v === 'number' && v >= 0 && v <= 1 ? v : fallback;

/**
 * Действующие настройки сортировки. Чтение не бросает: сохранённое значение не того вида
 * (ручная правка БД) заменяется значением по умолчанию, а пара «отсечка выше порога»
 * (испорченная строка, два одновременных PUT) нормализуется: `floor = min(floor, threshold)`.
 */
export async function getSortingSettings(): Promise<SortingSettings> {
  const K = SORTING_SETTING_KEYS;
  const [
    enabled,
    decisionModel,
    categoryFloor,
    categoryThreshold,
    subcategoryFloor,
    subcategoryThreshold,
    concurrency,
  ] = await Promise.all([
    getSetting<unknown>(K.enabled, null),
    getSetting<unknown>(K.decisionModel, null),
    getSetting<unknown>(K.categoryFloor, null),
    getSetting<unknown>(K.categoryThreshold, null),
    getSetting<unknown>(K.subcategoryFloor, null),
    getSetting<unknown>(K.subcategoryThreshold, null),
    getSetting<unknown>(K.concurrency, null),
  ]);
  const catThreshold = unit01(categoryThreshold, D.sortingCategoryThreshold);
  const subThreshold = unit01(subcategoryThreshold, D.sortingSubcategoryThreshold);
  return {
    enabled: typeof enabled === 'boolean' ? enabled : D.sortingEnabled,
    decisionModel: isSortingModelId(decisionModel) ? decisionModel : D.sortingDecisionModel,
    categoryFloor: Math.min(unit01(categoryFloor, D.sortingCategoryFloor), catThreshold),
    categoryThreshold: catThreshold,
    subcategoryFloor: Math.min(unit01(subcategoryFloor, D.sortingSubcategoryFloor), subThreshold),
    subcategoryThreshold: subThreshold,
    concurrency: intIn(concurrency, 1, SORTING_MAX_CONCURRENCY)
      ? concurrency
      : D.sortingConcurrency,
  };
}

/** Записывает только переданные поля; проверка значений и пар — на вызывающем (маршрут PUT). */
export async function setSortingSettings(patch: Partial<SortingSettings>): Promise<void> {
  for (const key of Object.keys(SORTING_SETTING_KEYS) as (keyof SortingSettings)[]) {
    const value = patch[key];
    if (value !== undefined) await setSetting(SORTING_SETTING_KEYS[key], value);
  }
}

// ─────────────────────── автокатегоризация УПД приёмок ───────────────────────

/** Ключи таблицы `settings` автокатегоризации УПД (план «Автокатегоризация УПД», раздел 3.4). */
export const AUTO_UPD_ENABLED_KEY = 'sorting.auto_upd_enabled';
export const AUTO_UPD_SINCE_KEY = 'sorting.auto_upd_since';

export interface AutoUpdSettings {
  /** Включена ли автокатегоризация; по умолчанию выключена. */
  enabled: boolean;
  /**
   * Момент первого включения (ISO-время по часам БД, UTC). Документ категоризируется, если
   * его привязали к приёмке не раньше (`categorizationScopeSql`, хотфикс 11.12.2026). Ставится
   * один раз и больше не сдвигается: ни выключение, ни повторное включение его не трогают.
   * null — функцию ещё не включали (либо в БД испорченное значение): документов в работе нет.
   */
  since: string | null;
}

/** Полное время ISO-8601: дата, время и пояс (`Z` или смещение); одна дата не подходит. */
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * Значение `since` из БД: полное время ISO-8601 с поясом, приведённое к UTC
 * (`toISOString()`); всё остальное (только дата, `Date#toString()`, мусор, несуществующая
 * дата) — null.
 */
function parseAutoUpdSince(raw: unknown): string | null {
  if (typeof raw !== 'string' || !ISO_TIMESTAMP_RE.test(raw)) return null;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/**
 * Действующие настройки автокатегоризации УПД (`exec` — как у `getSetting`). Чтение не бросает:
 * не boolean в `enabled` — выключено; `since`, который не полное время ISO-8601 с поясом, —
 * null (ручная правка БД).
 */
export async function getAutoUpdSettings(
  exec: Pick<typeof db, 'select'> = db,
): Promise<AutoUpdSettings> {
  const [enabled, since] = await Promise.all([
    getSetting<unknown>(AUTO_UPD_ENABLED_KEY, null, exec),
    getSetting<unknown>(AUTO_UPD_SINCE_KEY, null, exec),
  ]);
  return { enabled: enabled === true, since: parseAutoUpdSince(since) };
}

/**
 * Включает / выключает автокатегоризацию. При включении `since` ставится временем БД
 * `now()` только если его ещё нет: вставка `ON CONFLICT DO NOTHING` атомарна, два
 * одновременных первых включения момент не сдвинут, повторное включение тоже. `since`
 * пишется раньше `enabled`: исполнитель, увидевший «включено», всегда видит и момент.
 * Выключение `since` не трогает. `exec` — чем писать и читать: по умолчанию боевое подключение;
 * маршрут PUT настроек передаёт своё (`app.db`), как и тесты со своей базой.
 */
export async function setAutoUpdEnabled(
  enabled: boolean,
  exec: Pick<typeof db, 'insert' | 'select'> = db,
): Promise<AutoUpdSettings> {
  if (enabled) {
    await exec
      .insert(settings)
      .values({
        key: AUTO_UPD_SINCE_KEY,
        value: sql`to_jsonb(to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))`,
      })
      .onConflictDoNothing({ target: settings.key });
  }
  await setSetting<boolean>(AUTO_UPD_ENABLED_KEY, enabled, exec);
  return getAutoUpdSettings(exec);
}
