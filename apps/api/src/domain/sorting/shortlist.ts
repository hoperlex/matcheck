/**
 * Шорт-лист: для каждой строки — K ближайших вариантов справочника по косинусу
 * эмбеддингов. Модель решений выбирает только из них (плюс «нет подходящего»),
 * поэтому справочник целиком в каждый вопрос не уходит.
 *
 * Векторы вариантов считаются один раз на «модель эмбеддингов + длина вектора + версия
 * справочника» и держатся в памяти процесса (`OptionVectorCache`). Новая версия
 * вытесняет старую; одновременные запросы ждут один и тот же расчёт; неудачный
 * расчёт из кэша убирается — следующий запрос попробует снова.
 */
import type { SortDirectory } from './directory.js';
import type { EmbeddingsCallResult, EmbeddingsClient } from './embeddings.client.js';

/**
 * Сколько текстов в одном вызове эмбеддингов при векторизации справочника. 91 вариант — один
 * вызов: при длине 768 это ≈1,47 МБ из ≈2 МБ лимита прокси боя (см. `embeddings.client.ts`).
 * Справочник больше ≈120 вариантов при этой длине в лимит не влезет — размер части и длину
 * вектора решать замером (решение владельца 08.12.2026: пока так, для тестов).
 */
export const OPTION_EMBEDDING_BATCH = 100;

export interface OptionVectors {
  model: string;
  version: string;
  /** Коды вариантов в порядке справочника. */
  codes: string[];
  /** Нормированные векторы, по одному на код. */
  vectors: Float64Array[];
  dimensions: number;
}

export interface OptionVectorsResult {
  vectors: OptionVectors;
  /** Вызовы, сделанные ЭТИМ запросом (пусто, если векторы взяты из кэша или посчитаны соседним запросом). */
  calls: EmbeddingsCallResult[];
}

/** Нормирует вектор; нулевой вектор остаётся нулевым (косинус с ним — 0). */
export function normalize(v: readonly number[]): Float64Array {
  let sum = 0;
  for (const x of v) sum += x * x;
  const norm = Math.sqrt(sum);
  const out = new Float64Array(v.length);
  if (norm === 0) return out;
  for (let i = 0; i < v.length; i++) out[i] = v[i]! / norm;
  return out;
}

function dot(a: Float64Array, b: Float64Array): number {
  const len = Math.min(a.length, b.length);
  let s = 0;
  for (let i = 0; i < len; i++) s += a[i]! * b[i]!;
  return s;
}

export interface ShortlistEntry {
  code: string;
  similarity: number;
  /** 1 − косинус: 0 — совпадение по смыслу. */
  distance: number;
}

/**
 * Ближайшие `k` вариантов к нормированному вектору строки. Равные по косинусу —
 * в порядке справочника (сортировка устойчивая).
 */
export function nearestOptions(
  row: Float64Array,
  options: OptionVectors,
  k: number,
): ShortlistEntry[] {
  if (row.length !== options.dimensions) {
    throw new Error(
      `Размерность вектора строки ${row.length}, а справочника ${options.dimensions}: разные модели эмбеддингов`,
    );
  }
  return options.codes
    .map((code, i) => {
      const similarity = dot(row, options.vectors[i]!);
      return { code, similarity, distance: 1 - similarity };
    })
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, Math.max(0, k));
}

export class OptionVectorCache {
  private readonly byModel = new Map<
    string,
    { version: string; promise: Promise<OptionVectorsResult> }
  >();

  /** Векторы вариантов справочника для модели; считает их, если версии в кэше нет. */
  async get(
    directory: SortDirectory,
    model: string,
    embeddings: EmbeddingsClient,
  ): Promise<OptionVectorsResult> {
    const key = cacheKey(model, embeddings.dimensions);
    const cached = this.byModel.get(key);
    if (cached && cached.version === directory.version) {
      const { vectors } = await cached.promise;
      return { vectors, calls: [] };
    }
    const promise = computeOptionVectors(directory, model, embeddings);
    const entry = { version: directory.version, promise };
    this.byModel.set(key, entry);
    try {
      return await promise;
    } catch (err) {
      // Убираем только свою запись: её мог уже вытеснить расчёт новой версии.
      if (this.byModel.get(key) === entry) this.byModel.delete(key);
      throw err;
    }
  }

  /** Версия в кэше для модели (и длины вектора, если клиент её задаёт) — для тестов и «Отладки». */
  versionOf(model: string, dimensions?: number | null): string | null {
    return this.byModel.get(cacheKey(model, dimensions))?.version ?? null;
  }

  clear(): void {
    this.byModel.clear();
  }
}

/** Разная длина вектора — разные векторы: косинус между ними не считается. */
function cacheKey(model: string, dimensions: number | null | undefined): string {
  return dimensions == null ? model : `${model}#${dimensions}`;
}

async function computeOptionVectors(
  directory: SortDirectory,
  model: string,
  embeddings: EmbeddingsClient,
): Promise<OptionVectorsResult> {
  const texts = directory.options.map((o) => o.text);
  const calls: EmbeddingsCallResult[] = [];
  const vectors: Float64Array[] = [];
  for (let start = 0; start < texts.length; start += OPTION_EMBEDDING_BATCH) {
    const call = await embeddings.embed({
      model,
      input: texts.slice(start, start + OPTION_EMBEDDING_BATCH),
    });
    calls.push(call);
    for (const v of call.vectors) vectors.push(normalize(v));
  }
  const dimensions = vectors[0]?.length ?? 0;
  if (vectors.some((v) => v.length !== dimensions)) {
    throw new Error('Векторы справочника разной размерности');
  }
  return {
    vectors: {
      model,
      version: directory.version,
      codes: directory.options.map((o) => o.code),
      vectors,
      dimensions,
    },
    calls,
  };
}

/** Кэш процесса API: живёт, пока жив процесс. */
export const optionVectorCache = new OptionVectorCache();
