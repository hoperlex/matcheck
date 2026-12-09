/**
 * Категории строк УПД в теле ② «Проверено» (автокатегоризация УПД, этап Э3): хеш снимка,
 * отпечаток, причина `categories_pending` и предупреждение `categories_failed`, выдача 1С с полями
 * категорий по умолчанию (этап Э4). Без базы; чтение из базы — test/integration/dispatcher-categories.int.test.ts.
 *
 * Главное обещание: у всего, что было до включения, хеш и отпечаток НЕ меняются. Для этого
 * ожидаемые значения ниже вычислены кодом `dc7e804` (этап Э2, до правки) и записаны литералами.
 * Хеши документов «в работе» (`GOLDEN_CATEGORIZED`) вычислены кодом `3e997df` (Э3, до Э4) — Э4 хеш
 * и отпечаток не меняет.
 */
import { describe, expect, it } from 'vitest';
import {
  forOnec,
  onecBody,
  snapshotHash,
  verificationFingerprint,
  type VerifiedBody,
  type VerifiedBodyResult,
  type VerifiedDocument,
} from '../src/domain/dispatcher/verified-body.js';
import {
  dispatcherBlockers,
  dispatcherWarnings,
  type DispatcherHeader,
} from '../src/domain/dispatcher/stages.js';
import { withCategoryDefaults } from '../src/domain/onec/v3.js';
import { OnecVerifiedBodySchema } from '@matcheck/contracts';
import {
  bodyDocumentState,
  bodyLineCategories,
  type DocumentCategories,
} from '../src/domain/upd-categorization/body-categories.js';
import {
  effectiveCategorizationState,
  itemRowKey,
  portalLineFields,
  type PortalCategorizationState,
  type StoredLine,
} from '../src/domain/upd-categorization/portal.js';
import { body, doc, edoDoc, line, ROW, ROW_2 } from './helpers/verified-body-fixture.js';
import { buildUpdLine } from '../src/domain/dispatcher/verified-body.js';

const categorized = (over: Parameters<typeof line>[0] = {}) =>
  line({
    category: { code: 'beton_rastvor', name: 'БЕТОН, РАСТВОР' },
    subcategory: { code: 'beton', name: 'БЕТОН' },
    categoryStatus: 'classified',
    ...over,
  });

const categorizedDoc = (
  categorization: VerifiedDocument['categorization'] = { state: 'done', revision: 1 },
  over: Partial<VerifiedDocument> = {},
) => doc({ categorization, lines: [categorized()], ...over });

describe('старые снимки и старые документы: хеш и отпечаток прежние (значения кода dc7e804)', () => {
  const GOLDEN = {
    manual: {
      hash: 'e3aa578eb0c640a2a5ed14397436fae1e5ba2a4fa7c12d9f901d139edc40f951',
      fingerprint: 'f1:9bdda93cc99ac8b7cf7708dea53087f7c9b03544811b7f6f9de968448e5d317b',
    },
    mixed: {
      hash: 'b2d0925e8cea04b7b69b59d910e0f278aace32d0362169f959594098d65922ab',
      fingerprint: 'f1:5930165a516e33d4c144f45a47c432347e1d4759cea053e0af883c99b063adef',
    },
    linesIn: {
      hash: '8f3c33a46736c1dadbf0aa3d385caa6b9e2956fc08d91a735cb86f7efe64ae7f',
      fingerprint: 'f1:79d5e73770b0a9fe032e3d7b52f3d4aadd71f0e1529338532bc235e656640c1c',
    },
  } as const;

  const bodies: Record<keyof typeof GOLDEN, VerifiedBody> = {
    manual: body(),
    mixed: body({ documents: [doc(), edoDoc()] }),
    linesIn: body({
      documents: [
        doc({ linesIn: { id: 'd0', displayId: 1 }, lines: [] }),
        edoDoc({ lines: [line()] }),
      ],
    }),
  };

  it.each(Object.keys(GOLDEN) as (keyof typeof GOLDEN)[])('тело без категорий: %s', (name) => {
    expect(snapshotHash(bodies[name])).toBe(GOLDEN[name].hash);
    expect(verificationFingerprint(bodies[name])).toBe(GOLDEN[name].fingerprint);
  });

  it('снимок после записи в jsonb и чтения (JSON-кругом): то же самое', () => {
    for (const name of Object.keys(GOLDEN) as (keyof typeof GOLDEN)[]) {
      const restored = JSON.parse(JSON.stringify(bodies[name])) as VerifiedBody;
      expect(snapshotHash(restored)).toBe(GOLDEN[name].hash);
      expect(verificationFingerprint(restored)).toBe(GOLDEN[name].fingerprint);
    }
  });

  it('новые поля у старого документа — `undefined`, а не `null`: ключей в строках и документе нет', () => {
    const fresh = buildUpdLine(ROW);
    expect(Object.keys(fresh)).not.toContain('category');
    expect(Object.keys(fresh)).not.toContain('categoryStatus');
    expect(Object.keys(doc())).not.toContain('categorization');
    // Явный undefined — то же, что отсутствие: canonicalJson его пропускает.
    const withUndefined = body({
      documents: [
        doc({
          categorization: undefined,
          lines: [line({ category: undefined, subcategory: undefined, categoryStatus: undefined })],
        }),
      ],
    });
    expect(snapshotHash(withUndefined)).toBe(GOLDEN.manual.hash);
    expect(verificationFingerprint(withUndefined)).toBe(GOLDEN.manual.fingerprint);
  });

  it('`null` вместо `undefined` хеш БЫ изменил — поэтому у старых документов поля именно undefined', () => {
    const withNull = body({
      documents: [doc({ lines: [line({ category: null, subcategory: null })] })],
    });
    expect(snapshotHash(withNull)).not.toBe(GOLDEN.manual.hash);
  });
});

describe('документ в работе: хеш и отпечаток те же, что до Э4 (значения кода 3e997df)', () => {
  const GOLDEN_CATEGORIZED = {
    categorizedManual: {
      hash: 'c7a1d56847f13a947ba6d6d24cf8ee5f02f1ece9d2c4b7236194ee3205efc77f',
      fingerprint: 'f1:c7ac6db6c495d19f6ebf0c51a37255b49518835f396223c9a9a9bd308cf03cc3',
    },
    categorizedMixed: {
      hash: '4d1f51be79544180b4e7a41e792846e0417a8aa4916303907dc00e3bc322addf',
      fingerprint: 'f1:3f5c46a4bfa2a2f1104b2ffea5d4cb22fce4f9ccad96294a1d5fe6c16de7cb43',
    },
    failedService: {
      hash: 'cdf76144264b404c93d5e296806342bb062e997738cb306f68be6e35bd1a915c',
      fingerprint: 'f1:2645b4e7eae5e31ff0ec7a30401751aa656e66126ec74d2339390208728375f4',
    },
  } as const;

  const bodies: Record<keyof typeof GOLDEN_CATEGORIZED, VerifiedBody> = {
    categorizedManual: body({ documents: [categorizedDoc({ state: 'done', revision: 2 })] }),
    categorizedMixed: body({
      documents: [
        categorizedDoc({ state: 'done', revision: 1 }),
        edoDoc({
          categorization: { state: 'pending', revision: 0 },
          lines: [categorized({ category: null, subcategory: null, categoryStatus: 'pending' })],
        }),
      ],
    }),
    failedService: body({
      documents: [
        doc({
          categorization: { state: 'failed', revision: 3 },
          lines: [
            categorized({ category: null, subcategory: null, categoryStatus: 'failed' }),
            line({
              lineNo: 2,
              name: 'Доставка',
              category: null,
              subcategory: null,
              categoryStatus: 'service',
            }),
          ],
        }),
      ],
    }),
  };

  it.each(Object.keys(GOLDEN_CATEGORIZED) as (keyof typeof GOLDEN_CATEGORIZED)[])(
    'хранимое тело: %s',
    (name) => {
      expect(snapshotHash(bodies[name])).toBe(GOLDEN_CATEGORIZED[name].hash);
      expect(verificationFingerprint(bodies[name])).toBe(GOLDEN_CATEGORIZED[name].fingerprint);
    },
  );

  it.each(Object.keys(GOLDEN_CATEGORIZED) as (keyof typeof GOLDEN_CATEGORIZED)[])(
    'выдача 1С хеша не меняет: %s (хранимое тело не мутируется, хеш считается от него)',
    (name) => {
      const before = JSON.stringify(bodies[name]);
      withCategoryDefaults(forOnec(bodies[name]));
      expect(JSON.stringify(bodies[name])).toBe(before);
      expect(snapshotHash(bodies[name])).toBe(GOLDEN_CATEGORIZED[name].hash);
      // JSON-круг (запись снимка в jsonb и чтение) — то же самое.
      const restored = JSON.parse(before) as VerifiedBody;
      expect(snapshotHash(restored)).toBe(GOLDEN_CATEGORIZED[name].hash);
    },
  );
});

describe('документ в работе: категории в хеше снимка, состояние и ревизия — в отпечатке', () => {
  const base = body({ documents: [categorizedDoc()] });
  const hash0 = snapshotHash(base);
  const fp0 = verificationFingerprint(base);

  it('категории и состояние документа делают хеш и отпечаток другими, чем у документа без них', () => {
    const old = body({ documents: [doc()] });
    expect(snapshotHash(base)).not.toBe(snapshotHash(old));
    expect(verificationFingerprint(base)).not.toBe(verificationFingerprint(old));
  });

  it.each<[string, VerifiedBody]>([
    [
      'код категории строки',
      body({
        documents: [
          categorizedDoc(undefined, {
            lines: [categorized({ category: { code: 'metall', name: 'МЕТАЛЛ' } })],
          }),
        ],
      }),
    ],
    [
      'код подкатегории строки',
      body({
        documents: [
          categorizedDoc(undefined, {
            lines: [categorized({ subcategory: { code: 'arm', name: 'АРМ' } })],
          }),
        ],
      }),
    ],
    [
      'подкатегории нет',
      body({
        documents: [categorizedDoc(undefined, { lines: [categorized({ subcategory: null })] })],
      }),
    ],
    [
      'статус строки',
      body({
        documents: [
          categorizedDoc(undefined, { lines: [categorized({ categoryStatus: 'low_confidence' })] }),
        ],
      }),
    ],
    [
      'строка ещё не определена',
      body({
        documents: [
          categorizedDoc(undefined, {
            lines: [categorized({ category: null, subcategory: null, categoryStatus: 'pending' })],
          }),
        ],
      }),
    ],
    ['ревизия документа', body({ documents: [categorizedDoc({ state: 'done', revision: 2 })] })],
    [
      'состояние документа',
      body({ documents: [categorizedDoc({ state: 'failed', revision: 1 })] }),
    ],
  ])('меняется: %s', (_name, changed) => {
    expect(snapshotHash(changed)).not.toBe(hash0);
    expect(verificationFingerprint(changed)).not.toBe(fp0);
  });

  it('названия категорий хеш и отпечаток не меняют («название из справочника»)', () => {
    const renamed = body({
      documents: [
        categorizedDoc(undefined, {
          lines: [
            categorized({
              category: { code: 'beton_rastvor', name: 'БЕТОН И РАСТВОР (переименовано)' },
              subcategory: { code: 'beton', name: 'Бетон' },
            }),
          ],
        }),
      ],
    });
    expect(snapshotHash(renamed)).toBe(hash0);
    expect(verificationFingerprint(renamed)).toBe(fp0);
  });

  it('«Повторить» после сбоя: failed → pending — другой отпечаток, ② устареет', () => {
    const failed = body({ documents: [doc({ categorization: { state: 'failed', revision: 3 } })] });
    const retried = body({
      documents: [doc({ categorization: { state: 'pending', revision: 3 } })],
    });
    expect(verificationFingerprint(retried)).not.toBe(verificationFingerprint(failed));
    // И когда исполнитель закрыл документ — снова другой (ревизия растёт).
    const done = body({ documents: [doc({ categorization: { state: 'done', revision: 4 } })] });
    expect(verificationFingerprint(done)).not.toBe(verificationFingerprint(retried));
  });

  describe('УПД реестра: строк XML в отпечатке нет — категории EDO-документа видны через ревизию', () => {
    const registry = (
      categorization: VerifiedDocument['categorization'],
      categoryCode = 'beton_rastvor',
    ) =>
      body({
        documents: [
          edoDoc({
            categorization,
            lines: [
              categorized({ category: { code: categoryCode, name: 'x' } }),
              buildUpdLine(ROW_2),
            ],
          }),
        ],
      });

    it('категории строки реестра — в хеше снимка, но не в отпечатке', () => {
      const a = registry({ state: 'done', revision: 1 });
      const b = registry({ state: 'done', revision: 1 }, 'metall');
      expect(snapshotHash(b)).not.toBe(snapshotHash(a));
      expect(verificationFingerprint(b)).toBe(verificationFingerprint(a));
    });

    it('ревизия и состояние документа — в отпечатке', () => {
      const a = registry({ state: 'done', revision: 1 });
      expect(verificationFingerprint(registry({ state: 'done', revision: 2 }))).not.toBe(
        verificationFingerprint(a),
      );
      expect(verificationFingerprint(registry({ state: 'pending', revision: 0 }))).not.toBe(
        verificationFingerprint(a),
      );
    });
  });
});

describe('вид для 1С: forOnec и onecBody категории не трогают, withCategoryDefaults дополняет значениями по умолчанию', () => {
  const full = body({
    documents: [
      categorizedDoc({ state: 'done', revision: 2 }),
      edoDoc({ categorization: { state: 'pending', revision: 0 }, lines: [categorized()] }),
    ],
  });

  it('forOnec и onecBody сохраняют категории, хеш и отпечаток те же', () => {
    expect(forOnec(full).documents[0]!.lines[0]).toMatchObject({
      category: { code: 'beton_rastvor' },
    });
    expect(onecBody(full).documents[1]!.categorization).toEqual({ state: 'pending', revision: 0 });
    expect(snapshotHash(forOnec(full))).toBe(snapshotHash(full));
    expect(verificationFingerprint(forOnec(full))).toBe(verificationFingerprint(full));
  });

  it('документ «в работе»: `categorization` и строки — как в снимке (код, название, статус)', () => {
    const out = withCategoryDefaults(forOnec(full));
    expect(out.documents[0]!.categorization).toEqual({ state: 'done', revision: 2 });
    expect(out.documents[0]!.lines[0]).toMatchObject({
      category: { code: 'beton_rastvor', name: 'БЕТОН, РАСТВОР' },
      subcategory: { code: 'beton', name: 'БЕТОН' },
      categoryStatus: 'classified',
    });
    expect(out.documents[1]!.categorization).toEqual({ state: 'pending', revision: 0 });
    // Остальное тело — как было: без категорий оба вида совпадают.
    const { documents: outDocs, ...restOut } = out;
    const { documents: fullDocs, ...restFull } = forOnec(full);
    expect(restOut).toEqual(restFull);
    expect(outDocs.map((d) => d.key)).toEqual(fullDocs.map((d) => d.key));
    expect(outDocs[0]!.totals).toEqual(fullDocs[0]!.totals);
    expect(outDocs[0]!.invoice).toEqual(fullDocs[0]!.invoice);
  });

  it('статусы строк документа «в работе» доходят без изменений: услуга, не определена, сбой, ещё определяется', () => {
    const statuses = [
      'classified',
      'low_confidence',
      'unclassified',
      'service',
      'failed',
      'pending',
    ] as const;
    const withAll = body({
      documents: [
        doc({
          categorization: { state: 'done', revision: 1 },
          lines: statuses.map((categoryStatus, i) =>
            line({
              lineNo: i + 1,
              name: `Строка ${i + 1}`,
              category: categoryStatus === 'classified' ? { code: 'c', name: 'К' } : null,
              subcategory: null,
              categoryStatus,
            }),
          ),
        }),
      ],
    });
    const out = withCategoryDefaults(withAll);
    expect(out.documents[0]!.lines.map((l) => l.categoryStatus)).toEqual([...statuses]);
    expect(out.documents[0]!.lines[1]).toMatchObject({ category: null, subcategory: null });
  });

  it('старый документ: `categorization: null`, у строк `null` / `not_categorized`', () => {
    const old = forOnec(body({ documents: [doc(), edoDoc()] }));
    const out = withCategoryDefaults(old);
    for (const d of out.documents) {
      expect(d.categorization).toBeNull();
      for (const l of d.lines) {
        expect(l).toMatchObject({
          category: null,
          subcategory: null,
          categoryStatus: 'not_categorized',
        });
      }
    }
    // Всё остальное — как было.
    expect(out.documents[1]!.lines).toHaveLength(2);
    expect(out.documents[0]!.lines[0]).toMatchObject({ name: old.documents[0]!.lines[0]!.name });
  });

  it('документ вне охвата с полями категорий у строки (не бывает): поля всё равно по умолчанию', () => {
    const odd = body({ documents: [doc({ lines: [categorized()] })] });
    const out = withCategoryDefaults(odd);
    expect(out.documents[0]!.categorization).toBeNull();
    expect(out.documents[0]!.lines[0]).toMatchObject({
      category: null,
      subcategory: null,
      categoryStatus: 'not_categorized',
    });
  });

  it('строка без полей категорий внутри документа «в работе» (защита от неполного снимка): pending без категорий', () => {
    const partial = body({
      documents: [
        doc({
          categorization: { state: 'done', revision: 1 },
          lines: [categorized(), line({ lineNo: 2, name: 'Без полей' })],
        }),
      ],
    });
    const out = withCategoryDefaults(partial);
    expect(out.documents[0]!.lines[0]!.categoryStatus).toBe('classified');
    expect(out.documents[0]!.lines[1]).toMatchObject({
      category: null,
      subcategory: null,
      categoryStatus: 'pending',
    });
  });

  it('ключи: новые поля идут после полей строки версии 2, поля строки версии 2 не меняются', () => {
    const old = forOnec(body({ documents: [doc()] }));
    const out = withCategoryDefaults(old);
    const keys = Object.keys(out.documents[0]!.lines[0]!);
    expect(keys.slice(-3)).toEqual(['category', 'subcategory', 'categoryStatus']);
    const {
      category: _c,
      subcategory: _s,
      categoryStatus: _t,
      ...v2Line
    } = out.documents[0]!.lines[0]!;
    expect(v2Line).toEqual(old.documents[0]!.lines[0]);
  });

  it('результат проходит схему ответа (поля есть всегда, имена не обрезаются)', () => {
    for (const b of [full, body({ documents: [doc(), edoDoc()] })]) {
      const out = withCategoryDefaults(forOnec(b));
      expect(OnecVerifiedBodySchema.parse(out)).toEqual(out);
    }
  });

  it('повторный вызов ничего не меняет', () => {
    const once = withCategoryDefaults(forOnec(full));
    expect(withCategoryDefaults(once as unknown as VerifiedBody)).toEqual(once);
    const oldOnce = withCategoryDefaults(forOnec(body({ documents: [doc()] })));
    expect(withCategoryDefaults(oldOnce as unknown as VerifiedBody)).toEqual(oldOnce);
  });
});

describe('причина categories_pending и предупреждение categories_failed', () => {
  const header: DispatcherHeader = {
    id: 'd1',
    displayId: 28903,
    siteId: 's1',
    statusCode: 'confirmed_mol',
    pendingDeletion: false,
    transfer: false,
    stage1At: '2026-12-04T08:00:00.000Z',
    stage1By: null,
    stage2At: null,
    stage2By: null,
    verificationId: null,
    verificationFingerprint: null,
    verificationSnapshotHash: null,
    verificationSnapshotExcluded: false,
  };

  const resultOf = (
    documents: VerifiedDocument[],
    autoUpdEnabled: boolean | undefined,
  ): VerifiedBodyResult => ({
    body: body({ documents }),
    upds: documents.map((d) => ({
      key: d.key,
      matchId: d.matchId,
      operator: d.operator,
      label: `УПД № ${d.number}`,
      state: 'ready' as const,
      number: d.number,
      sectionDocumentId: d.sectionDocumentId,
    })),
    autoUpdEnabled,
  });
  const pendingDoc = (over: Partial<VerifiedDocument> = {}) =>
    doc({ categorization: { state: 'pending', revision: 0 }, ...over });

  it('функция включена, документ pending — причина с номером УПД и обещанием «до минуты»', () => {
    expect(dispatcherBlockers(header, resultOf([pendingDoc()], true))).toEqual([
      {
        code: 'categories_pending',
        message: 'Категории строк УПД № 153 ещё определяются — обычно до минуты',
      },
    ]);
  });

  it('функция выключена (или флага нет) — причины нет', () => {
    expect(dispatcherBlockers(header, resultOf([pendingDoc()], false))).toEqual([]);
    expect(dispatcherBlockers(header, resultOf([pendingDoc()], undefined))).toEqual([]);
  });

  it.each<VerifiedDocument['categorization']>([
    { state: 'done', revision: 1 },
    { state: 'skipped', revision: 1 },
    { state: 'failed', revision: 1 },
    undefined,
  ])('документ %j — причины нет', (categorization) => {
    expect(dispatcherBlockers(header, resultOf([doc({ categorization })], true))).toEqual([]);
  });

  it('УПД с признаком «Материалы подрядчика» в 1С не уходит — причины нет, в смешанной — только по другой', () => {
    const cm = pendingDoc({ key: 'manual:5', number: '154', purpose: 'contractor_materials' });
    expect(dispatcherBlockers(header, resultOf([cm], true))).toEqual([]);
    expect(
      dispatcherBlockers(header, resultOf([pendingDoc(), cm], true)).map((b) => b.message),
    ).toEqual(['Категории строк УПД № 153 ещё определяются — обычно до минуты']);
  });

  it('несколько УПД — по причине на каждую; идёт после остальных причин', () => {
    const second = pendingDoc({ key: 'manual:6', number: '155' });
    const none = { kind: 'none' as const, inn: null, kpp: null, name: null, molId: null };
    const codes = dispatcherBlockers(
      header,
      resultOf([pendingDoc({ recipient: none }), second], true),
    ).map((b) => b.code);
    expect(codes).toEqual(['no_recipient', 'categories_pending', 'categories_pending']);
  });

  it('сбой категоризации — предупреждение, а не причина: ② доступна', () => {
    const failed = resultOf([doc({ categorization: { state: 'failed', revision: 5 } })], true);
    expect(dispatcherBlockers(header, failed)).toEqual([]);
    expect(dispatcherWarnings(failed, [])).toEqual([
      {
        code: 'categories_failed',
        message: 'УПД № 153: категории не получены — строки уйдут в 1С без категорий',
      },
    ]);
  });

  it('предупреждения нет у pending, done, skipped, старого документа и УПД «Материалы подрядчика»', () => {
    for (const categorization of [
      { state: 'pending', revision: 0 },
      { state: 'done', revision: 1 },
      { state: 'skipped', revision: 1 },
      undefined,
    ] as VerifiedDocument['categorization'][]) {
      expect(dispatcherWarnings(resultOf([doc({ categorization })], true), [])).toEqual([]);
    }
    const cm = doc({
      purpose: 'contractor_materials',
      categorization: { state: 'failed', revision: 1 },
    });
    expect(dispatcherWarnings(resultOf([cm], true), [])).toEqual([]);
  });

  it('предупреждение не зависит от переключателя: сбой уже случился', () => {
    const failed = resultOf([doc({ categorization: { state: 'failed', revision: 1 } })], false);
    expect(dispatcherWarnings(failed, []).map((w) => w.code)).toEqual(['categories_failed']);
  });
});

describe('состояние документа и строк в теле — то же решение, что у портала', () => {
  const doc0 = (over: Partial<DocumentCategories> = {}): DocumentCategories => ({
    status: 'done',
    revision: 1,
    signatureStale: false,
    stored: new Map(),
    ...over,
  });
  const item = { nameRaw: 'Арматура А500С d12', unit: 'т', itemKind: 1 as number | null };
  const storedLine = (over: Partial<StoredLine> = {}): StoredLine => ({
    status: 'classified',
    reason: null,
    categoryCode: 'armatura',
    categoryConfidence: '0.9100',
    subcategoryCode: null,
    subcategoryConfidence: null,
    subcategorySkipped: 'no_subcategories',
    ...over,
  });
  const names = new Map([
    ['armatura', 'АРМАТУРА'],
    ['beton', 'БЕТОН'],
  ]);

  describe('bodyDocumentState', () => {
    it.each<[DocumentCategories['status'], PortalCategorizationState]>([
      [null, 'pending'],
      ['pending', 'pending'],
      ['running', 'pending'],
      ['done', 'done'],
      ['failed', 'failed'],
      ['skipped', 'skipped'],
    ])('очередь %s → %s; ревизия — из строки очереди', (status, expected) => {
      expect(bodyDocumentState(doc0({ status, revision: status === null ? 0 : 4 }))).toEqual({
        state: expected,
        revision: status === null ? 0 : 4,
      });
    });

    it.each(['done', 'failed', 'skipped'] as const)(
      'закрытая (%s) ручная УПД с устаревшей подписью строк — pending (предикат обхода подписей), ревизия прежняя',
      (status) => {
        expect(bodyDocumentState(doc0({ status, signatureStale: true }))).toEqual({
          state: 'pending',
          revision: 1,
        });
        // Подпись равна — состояние как в очереди; failed остаётся failed (строка без итога — failed).
        expect(bodyDocumentState(doc0({ status, signatureStale: false }))).toEqual({
          state: status,
          revision: 1,
        });
      },
    );

    it.each(['pending', 'running'] as const)(
      'очередь %s и без того pending: устаревшая подпись ничего не меняет',
      (status) => {
        expect(bodyDocumentState(doc0({ status, signatureStale: true })).state).toBe('pending');
      },
    );

    it('то же решение, что у портала: effectiveCategorizationState', () => {
      for (const status of ['pending', 'running', 'done', 'failed', 'skipped'] as const) {
        for (const signatureStale of [false, true]) {
          expect(bodyDocumentState(doc0({ status, signatureStale })).state).toBe(
            effectiveCategorizationState(status, signatureStale),
          );
        }
      }
    });
  });

  describe('bodyLineCategories: тот же ответ, что portalLineFields (без уверенности и причины)', () => {
    const states: PortalCategorizationState[] = ['pending', 'done', 'failed', 'skipped'];
    const results: (StoredLine | undefined)[] = [
      undefined,
      storedLine(),
      storedLine({ subcategoryCode: 'beton', subcategorySkipped: null }),
      storedLine({ status: 'low_confidence', reason: 'below_threshold' }),
      storedLine({ status: 'unclassified', categoryCode: null }),
      storedLine({ status: 'service', reason: 'service', categoryCode: null }),
      storedLine({ status: 'failed', reason: 'call_failed' }),
      storedLine({ categoryCode: 'нет_в_справочнике' }),
    ];

    it.each(states.flatMap((state) => results.map((r, i) => [state, i, r] as const)))(
      'документ %s, итог №%i',
      (state, _i, result) => {
        const doc1 = doc0({ stored: new Map(result ? [[itemRowKey(item), result]] : []) });
        const fromBody = bodyLineCategories(doc1, state, item, names);
        const fromPortal = portalLineFields(result, state, names);
        expect(fromBody.categoryStatus).toBe(fromPortal.categoryStatus);
        expect(fromBody.category).toEqual(
          fromPortal.category && { code: fromPortal.category.code, name: fromPortal.category.name },
        );
        expect(fromBody.subcategory).toEqual(
          fromPortal.subcategory && {
            code: fromPortal.subcategory.code,
            name: fromPortal.subcategory.name,
          },
        );
        // В тело не попадают ни уверенность, ни причина.
        expect(Object.keys(fromBody).sort()).toEqual(['category', 'categoryStatus', 'subcategory']);
      },
    );

    it('строка без итога: pending; у failed-документа — failed; итог failed при pending-документе — pending', () => {
      expect(bodyLineCategories(doc0(), 'done', item, names).categoryStatus).toBe('pending');
      expect(bodyLineCategories(doc0(), 'failed', item, names).categoryStatus).toBe('failed');
      const failedLine = doc0({
        stored: new Map([[itemRowKey(item), storedLine({ status: 'failed' })]]),
      });
      expect(bodyLineCategories(failedLine, 'pending', item, names).categoryStatus).toBe('pending');
      expect(bodyLineCategories(failedLine, 'failed', item, names).categoryStatus).toBe('failed');
    });

    it('названия — из переданного справочника; кода в справочнике нет — название равно коду', () => {
      const d = doc0({
        stored: new Map([[itemRowKey(item), storedLine({ subcategoryCode: 'beton' })]]),
      });
      expect(bodyLineCategories(d, 'done', item, names)).toMatchObject({
        category: { code: 'armatura', name: 'АРМАТУРА' },
        subcategory: { code: 'beton', name: 'БЕТОН' },
      });
      expect(bodyLineCategories(d, 'done', item, new Map()).category).toEqual({
        code: 'armatura',
        name: 'armatura',
      });
    });

    it('ключ строки считается по наименованию, единице и признаку «услуга» (ПрТовРаб 2/3)', () => {
      const service = { ...item, itemKind: 3 };
      const d = doc0({
        stored: new Map([
          [itemRowKey(service), storedLine({ status: 'service', categoryCode: null })],
        ]),
      });
      expect(bodyLineCategories(d, 'done', service, names).categoryStatus).toBe('service');
      // Та же строка как товар — другой ключ, итога нет.
      expect(bodyLineCategories(d, 'done', item, names).categoryStatus).toBe('pending');
    });
  });
});
