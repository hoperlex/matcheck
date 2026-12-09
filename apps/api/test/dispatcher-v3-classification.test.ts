/**
 * Классификация полей тела версии 3 (снимок ② «Проверено»): каждое поле стоит ровно в одном из трёх
 * списков — в ядре (V3_CORE_PATHS: его меняют хеш снимка и отпечаток), только в хеше снимка
 * (V3_HASH_ONLY_PATHS: блок счёта-фактуры `invoice`, 0171) или в V3_EXCLUDED_PATHS с причиной.
 * Новое поле без решения роняет тест — иначе 1С сопоставляла бы по полю, исправление которого не
 * возвращает приёмку в очередь (так же устроен test/onec-content-hash.test.ts у v2).
 *
 * Списки не просто сверяются с образцом: каждое поле образца меняется, и проверяется, что
 * `core()` ведёт себя так, как сказано в списке (ядро — хеш и отпечаток меняются, только хеш —
 * меняется хеш, а отпечаток нет, вне ядра — не меняется ни то ни другое). Названия категорий
 * («название из справочника») — вне ядра.
 *
 * Э4 (поля категорий в ответе 1С, черновик): ответ требует их всегда (`OnecLineV3`,
 * `OnecUpdDocument.categorization`), а хранимое тело — только у документа «в работе» (`VerifiedBody`).
 * Поэтому образец проверяется компилятором дважды — по хранимому типу и по типу ответа: новое
 * поле ответа без значения в образце не соберётся. Значения по умолчанию (`null`,
 * `not_categorized`) — не отдельные поля, а значения тех же путей: пути в ядре, а значения
 * подставляет только выдача (`withCategoryDefaults`), в снимок и хеш они не попадают.
 */
import { describe, expect, it } from 'vitest';
import {
  OnecDeliveryV3Schema,
  type OnecContract,
  type OnecDeliveryV3,
  type OnecInvoice,
  type OnecLineV3,
  type OnecUpdDocument,
  type OnecVerifiedBody,
} from '@matcheck/contracts';
import { withCategoryDefaults } from '../src/domain/onec/v3.js';
import {
  snapshotHash,
  verificationFingerprint,
  V3_CORE_PATHS,
  V3_EXCLUDED_PATHS,
  V3_HASH_ONLY_PATHS,
  type VerifiedBody,
  type VerifiedDocument,
  type VerifiedLine,
} from '../src/domain/dispatcher/verified-body.js';
import { body, doc, edoDoc, line } from './helpers/verified-body-fixture.js';

/**
 * Все поля обязательны, в том числе вложенные: образец обязан содержать КАЖДОЕ поле типа. Новое
 * необязательное поле в `VerifiedBody` / `VerifiedDocument` / `VerifiedLine` (или вложенном
 * объекте) или в ответе 1С версии 3 без значения в образце — ошибка компиляции (`satisfies`
 * ниже), а не тихий пропуск в классификации. Компилируется `tsconfig.classification.json`
 * (входит в `pnpm typecheck`): vitest типов не проверяет, а `tsc` по `src/` тестов не видит.
 */
type DeepRequired<T> = T extends readonly (infer U)[]
  ? DeepRequired<U>[]
  : T extends object
    ? { [K in keyof T]-?: DeepRequired<T[K]> }
    : T;

const CONTRACT = {
  onecId: 'c0000000-0000-4000-8000-000000000001',
  counterpartyOnecId: 'cp000000-0000-4000-8000-000000000001',
  number: 'Д-15',
  date: '2026-01-15',
  name: 'Договор поставки',
} satisfies DeepRequired<OnecContract>;

/** Блок счёта-фактуры (4ffa540, 0171): все поля заполнены, исправление — объектом. */
const INVOICE = {
  isInvoice: true,
  status: 1,
  function: 'СЧФДОП',
  number: '2894',
  date: '2026-12-02',
  correction: { number: '2894-1', date: '2026-12-05' },
  seller: { inn: '7716965027', kpp: '771601001' },
  totalSum: '90000.00',
  vatSum: '15000.00',
} satisfies DeepRequired<OnecInvoice>;

/** Строка документа «в работе»: поля категорий заполнены. */
const CATEGORIZED_LINE = {
  ...line(),
  category: { code: 'beton_rastvor', name: 'БЕТОН, РАСТВОР' },
  subcategory: { code: 'beton', name: 'БЕТОН' },
  categoryStatus: 'classified',
} satisfies DeepRequired<VerifiedLine>;

const FILE = {
  kind: 'original',
  sha256: 'aaa',
  sizeBytes: 100,
  path: '/api/v1/integration/1c/x/file',
} satisfies DeepRequired<VerifiedDocument['file']>;

/** Строки есть, категоризация закрыта. */
const OWN_LINES_DOCUMENT = {
  ...doc(),
  contract: CONTRACT,
  file: FILE,
  categorization: { state: 'done', revision: 2 },
  invoice: INVOICE,
  lines: [CATEGORIZED_LINE],
} satisfies DeepRequired<VerifiedDocument>;

/** Общая УПД: строки у другой приёмки. */
const SHARED_DOCUMENT = {
  ...edoDoc(),
  contract: CONTRACT,
  file: { ...FILE, kind: 'xml' },
  categorization: { state: 'pending', revision: 0 },
  invoice: INVOICE,
  linesIn: { id: 'd0', displayId: 28900 },
  lines: [],
} satisfies DeepRequired<VerifiedDocument>;

/**
 * Тип ответа 1С: образец документа и строки обязан содержать каждое поле `OnecUpdDocument` /
 * `OnecLineV3` — в том числе будущие поля строки, которых нет в хранимом `VerifiedLine`
 * (он наследует строку версии 2). Ошибка компиляции, а не тихий пропуск.
 */
const RESPONSE_DOCUMENTS: DeepRequired<OnecUpdDocument>[] = [OWN_LINES_DOCUMENT, SHARED_DOCUMENT];
const RESPONSE_LINE: DeepRequired<OnecLineV3> = CATEGORIZED_LINE;

/** Поля ответа 1С версии 3 сверх тела (`readDeliveriesV3`). */
const RESPONSE_EXTRAS = {
  snapshotAt: '2026-12-09T10:00:00.000000Z',
  deletion: { pendingSince: '2026-12-09T11:00:00.000000Z' },
  operation: 'supply',
  dispatcher: { updPresentAt: 'a', verifiedAt: 'b', verifiedBy: 'c@d', stale: false },
  contentHash: 'h'.repeat(64),
  hashVersion: 3,
  export: {
    state: 'exported',
    exportedAt: 'a',
    exportedHash: 'h',
    queueReason: 'changed',
    lastError: 'e',
    lastErrorAt: 'a',
  },
} satisfies DeepRequired<Omit<OnecDeliveryV3, keyof OnecVerifiedBody>>;

/** Образец ответа 1С версии 3: все поля заполнены, у каждого вида документа — свои. */
function sample(): VerifiedBody & Record<string, unknown> {
  const full = {
    ...body(),
    contract: CONTRACT,
    documents: [OWN_LINES_DOCUMENT, SHARED_DOCUMENT],
  } satisfies DeepRequired<VerifiedBody>;
  return { ...full, ...RESPONSE_EXTRAS };
}

const CORE = new Set(V3_CORE_PATHS);
const EXCLUDED = new Set(Object.keys(V3_EXCLUDED_PATHS));
const HASH_ONLY = new Set(Object.keys(V3_HASH_ONLY_PATHS));
const CLASSIFIED = new Set([...CORE, ...HASH_ONLY, ...EXCLUDED]);

/** Листовые пути образца; классифицированный контейнер — тоже лист. */
function leafPaths(value: unknown, prefix: string, out: Set<string>): void {
  if (prefix && CLASSIFIED.has(prefix)) {
    out.add(prefix);
    return;
  }
  // null на месте контейнера и пустой массив — не поля: потомков покрывает заполненная часть образца.
  const isContainer = [...CLASSIFIED].some(
    (p) => p.startsWith(`${prefix}.`) || p.startsWith(`${prefix}[]`),
  );
  if (value === null && isContainer) return;
  if (Array.isArray(value) && value.length === 0 && isContainer) return;
  if (value === null || typeof value !== 'object') {
    out.add(prefix);
    return;
  }
  if (Array.isArray(value)) {
    if (value.every((v) => v === null || typeof v !== 'object')) {
      out.add(prefix);
      return;
    }
    for (const v of value) leafPaths(v, `${prefix}[]`, out);
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    leafPaths(v, prefix ? `${prefix}.${k}` : k, out);
  }
}

/** Другое значение того же места. */
function changed(value: unknown): unknown {
  if (typeof value === 'string') return `${value}·иное`;
  if (typeof value === 'number') return value + 1;
  if (typeof value === 'boolean') return !value;
  if (Array.isArray(value)) return [...value, 'иное'];
  if (value && typeof value === 'object') return { ...value, иное: 1 };
  return 'иное';
}

/** Меняет поле по пути во всех элементах массивов; false — поля в образце нет. */
function mutate(root: unknown, path: string): boolean {
  const parts = path.split('.');
  let touched = false;
  const walk = (node: unknown, i: number): void => {
    if (node === null || typeof node !== 'object') return;
    const seg = parts[i]!;
    const key = seg.endsWith('[]') ? seg.slice(0, -2) : seg;
    const record = node as Record<string, unknown>;
    const child = record[key];
    if (i === parts.length - 1) {
      record[key] = changed(child);
      touched = true;
      return;
    }
    if (seg.endsWith('[]')) {
      if (Array.isArray(child)) for (const element of child) walk(element, i + 1);
    } else {
      walk(child, i + 1);
    }
  };
  walk(root, 0);
  return touched;
}

describe('классификация полей тела версии 3', () => {
  const leaves = new Set<string>();
  leafPaths(sample(), '', leaves);

  it('каждое поле тела и ответа — в ядре, только в хеше или исключено с причиной', () => {
    expect([...leaves].filter((p) => !CLASSIFIED.has(p))).toEqual([]);
  });

  it('ни одно поле не стоит в двух списках сразу', () => {
    expect(V3_CORE_PATHS.filter((p) => p in V3_EXCLUDED_PATHS)).toEqual([]);
    expect(V3_CORE_PATHS.filter((p) => p in V3_HASH_ONLY_PATHS)).toEqual([]);
    expect([...HASH_ONLY].filter((p) => EXCLUDED.has(p))).toEqual([]);
  });

  it('в списках нет путей, которых в образце уже нет', () => {
    expect([...CLASSIFIED].filter((p) => !leaves.has(p))).toEqual([]);
  });

  it('у каждого исключённого и «только хеш» поля есть причина', () => {
    for (const [path, reason] of [
      ...Object.entries(V3_EXCLUDED_PATHS),
      ...Object.entries(V3_HASH_ONLY_PATHS),
    ]) {
      expect(reason.trim().length, path).toBeGreaterThan(10);
    }
  });

  it('счёт-фактура: поля блока — в хеше снимка (как в core() 4ffa540), isInvoice — производное', () => {
    const invoicePaths = [...leaves].filter((p) => p.startsWith('documents[].invoice.')).sort();
    expect(invoicePaths).toEqual(
      [...Object.keys(V3_HASH_ONLY_PATHS), 'documents[].invoice.isInvoice'].sort(),
    );
    expect(EXCLUDED).toContain('documents[].invoice.isInvoice');
    for (const path of invoicePaths) expect(CORE.has(path), path).toBe(false);
  });

  it('названия категорий исключены («название из справочника»), коды — в ядре', () => {
    expect(V3_EXCLUDED_PATHS['documents[].lines[].category.name']).toMatch(/справочника/);
    expect(V3_EXCLUDED_PATHS['documents[].lines[].subcategory.name']).toMatch(/справочника/);
    expect(CORE).toContain('documents[].lines[].category.code');
    expect(CORE).toContain('documents[].lines[].subcategory.code');
    expect(CORE).toContain('documents[].lines[].categoryStatus');
    expect(CORE).toContain('documents[].categorization.state');
    expect(CORE).toContain('documents[].categorization.revision');
  });

  it('поля категорий в ответе 1С (Э4): коды и статус — ядро, названия — вне ядра; образец проходит схему ответа', () => {
    // Те же пути, что и в теле: ответ добавил значения по умолчанию, но не новые пути.
    for (const path of [
      'documents[].categorization.state',
      'documents[].categorization.revision',
      'documents[].lines[].category.code',
      'documents[].lines[].subcategory.code',
      'documents[].lines[].categoryStatus',
    ]) {
      expect(CORE, path).toContain(path);
      expect(leaves, path).toContain(path);
    }
    for (const path of [
      'documents[].lines[].category.name',
      'documents[].lines[].subcategory.name',
    ]) {
      expect(EXCLUDED, path).toContain(path);
      expect(leaves, path).toContain(path);
    }
    expect(RESPONSE_DOCUMENTS).toHaveLength(2);
    expect(Object.keys(RESPONSE_LINE)).toEqual(
      expect.arrayContaining(['category', 'subcategory', 'categoryStatus']),
    );
    // Образец — ответ 1С по контракту: схема не обрежет и не отвергнет ни одно поле.
    expect(OnecDeliveryV3Schema.parse(sample())).toEqual(sample());
  });

  it('значения по умолчанию ответа — те же пути: ответ по старому телу не вводит ни одного нового поля', () => {
    const old = body({ documents: [doc({ lines: [line()] }), edoDoc()] });
    const response = withCategoryDefaults(old);
    const responseLeaves = new Set<string>();
    leafPaths({ ...response, ...RESPONSE_EXTRAS }, '', responseLeaves);
    expect([...responseLeaves].filter((p) => !CLASSIFIED.has(p))).toEqual([]);
    expect(response.documents[0]!.categorization).toBeNull();
    expect(response.documents[0]!.lines[0]).toMatchObject({
      category: null,
      subcategory: null,
      categoryStatus: 'not_categorized',
    });
  });

  it('значения по умолчанию не пишутся в снимок: хеш от них другой, поэтому их подставляет только выдача', () => {
    const old = body({ documents: [doc({ lines: [line()] }), edoDoc()] });
    const hash = snapshotHash(old);
    const fingerprint = verificationFingerprint(old);
    const response = withCategoryDefaults(old);
    // Выдача не трогает хранимое тело: ни хеш, ни отпечаток, ни ключи полей.
    expect(snapshotHash(old)).toBe(hash);
    expect(verificationFingerprint(old)).toBe(fingerprint);
    expect(Object.keys(old.documents[0]!)).not.toContain('categorization');
    expect(Object.keys(old.documents[0]!.lines[0]!)).not.toContain('categoryStatus');
    // Хеш тела с подставленными значениями — другой: запиши их в снимок, повторная ② старой приёмки
    // дала бы другой хеш и вернула бы её в очередь.
    expect(snapshotHash(response as unknown as VerifiedBody)).not.toBe(hash);
  });

  describe('списки соответствуют core(): поле меняют — хеш и отпечаток ведут себя как заявлено', () => {
    const base = sample();
    const baseHash = snapshotHash(base);
    const baseFingerprint = verificationFingerprint(base);

    it.each([...CORE])('в ядре: %s — меняет хеш снимка и отпечаток', (path) => {
      const copy = structuredClone(base);
      expect(mutate(copy, path), `поля ${path} нет в образце`).toBe(true);
      expect(snapshotHash(copy), 'хеш снимка').not.toBe(baseHash);
      expect(verificationFingerprint(copy), 'отпечаток').not.toBe(baseFingerprint);
    });

    it.each([...HASH_ONLY])('только в хеше: %s — хеш снимка меняется, отпечаток нет', (path) => {
      const copy = structuredClone(base);
      expect(mutate(copy, path), `поля ${path} нет в образце`).toBe(true);
      expect(snapshotHash(copy), 'хеш снимка').not.toBe(baseHash);
      expect(verificationFingerprint(copy), 'отпечаток').toBe(baseFingerprint);
    });

    it.each([...EXCLUDED])('вне ядра: %s — хеш снимка и отпечаток те же', (path) => {
      const copy = structuredClone(base);
      expect(mutate(copy, path), `поля ${path} нет в образце`).toBe(true);
      expect(snapshotHash(copy), 'хеш снимка').toBe(baseHash);
      expect(verificationFingerprint(copy), 'отпечаток').toBe(baseFingerprint);
    });
  });
});
