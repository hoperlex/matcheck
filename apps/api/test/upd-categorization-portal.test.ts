import type { FastifyBaseLogger } from 'fastify';
import { describe, expect, it } from 'vitest';
import type { Db } from '../src/db/client.js';
import {
  NOT_CATEGORIZED,
  attachPortalCategories,
  codesOf,
  documentKeyOf,
  itemRowKey,
  portalCategorization,
  portalLineFields,
  portalState,
  type CategorizationRow,
  type PortalCategorizationState,
  type StoredLine,
} from '../src/domain/upd-categorization/portal.js';
import { categorizationRowKey } from '../src/domain/upd-categorization/row-key.js';

/** Итог строки в базе: по умолчанию — уверенная категория без подкатегорий. */
const stored = (over: Partial<StoredLine> = {}): StoredLine => ({
  status: 'classified',
  reason: 'confident',
  categoryCode: 'armatura',
  categoryConfidence: '0.9100',
  subcategoryCode: null,
  subcategoryConfidence: null,
  subcategorySkipped: 'no_subcategories',
  ...over,
});

const NAMES = new Map([
  ['armatura', 'АРМАТУРА'],
  ['beton', 'БЕТОН'],
  ['rastvor', 'РАСТВОР'],
]);

describe('portalState', () => {
  it('running для портала — то же, что pending; остальные как есть', () => {
    expect(portalState('running')).toBe('pending');
    expect(portalState('pending')).toBe('pending');
    expect(portalState('done')).toBe('done');
    expect(portalState('failed')).toBe('failed');
    expect(portalState('skipped')).toBe('skipped');
  });
});

describe('portalCategorization', () => {
  const row = (over: Partial<CategorizationRow> = {}): CategorizationRow => ({
    id: 'c1',
    status: 'done',
    finishedAt: new Date('2090-06-02T10:00:00.000Z'),
    directoryVersion: 'v1',
    ...over,
  });

  it('строка очереди → состояние, время окончания в ISO и версия справочника', () => {
    expect(portalCategorization(row())).toEqual({
      state: 'done',
      finishedAt: '2090-06-02T10:00:00.000Z',
      directoryVersion: 'v1',
    });
  });

  it('running → pending; нет времени окончания и версии — null', () => {
    expect(
      portalCategorization(row({ status: 'running', finishedAt: null, directoryVersion: null })),
    ).toEqual({ state: 'pending', finishedAt: null, directoryVersion: null });
  });

  it.each(['pending', 'running'] as const)(
    '%s: время окончания прошлого прогона не отдаётся, хотя в базе оно есть',
    (status) => {
      expect(portalCategorization(row({ status }))).toEqual({
        state: 'pending',
        finishedAt: null,
        directoryVersion: 'v1',
      });
    },
  );

  it.each(['failed', 'skipped'] as const)('%s: время окончания отдаётся', (status) => {
    expect(portalCategorization(row({ status }))).toMatchObject({
      state: status,
      finishedAt: '2090-06-02T10:00:00.000Z',
    });
  });

  it.each(['done', 'failed', 'skipped'] as const)(
    '%s с устаревшей подписью строк (окно правки ручной УПД) — pending, время окончания не отдаётся',
    (status) => {
      expect(portalCategorization(row({ status, signatureStale: true }))).toEqual({
        state: 'pending',
        finishedAt: null,
        directoryVersion: 'v1',
      });
      // Подпись равна — закрытый документ как был.
      expect(portalCategorization(row({ status, signatureStale: false }))).toMatchObject({
        state: status,
        finishedAt: '2090-06-02T10:00:00.000Z',
      });
    },
  );

  it('документ в работе без строки очереди — pending без времени и версии', () => {
    expect(portalCategorization(null)).toEqual({
      state: 'pending',
      finishedAt: null,
      directoryVersion: null,
    });
  });
});

describe('portalLineFields', () => {
  it('итог строки — как есть: статус, причина, коды, уверенности числами, название из справочника', () => {
    expect(portalLineFields(stored(), 'done', NAMES)).toEqual({
      categoryStatus: 'classified',
      categoryReason: 'confident',
      category: { code: 'armatura', name: 'АРМАТУРА', confidence: 0.91 },
      subcategory: null,
      subcategorySkipped: 'no_subcategories',
    });
  });

  it('категория и подкатегория: у каждой своя уверенность и своё название', () => {
    const line = stored({
      status: 'low_confidence',
      reason: 'below_threshold',
      categoryCode: 'beton',
      categoryConfidence: '0.8800',
      subcategoryCode: 'rastvor',
      subcategoryConfidence: '0.4200',
      subcategorySkipped: null,
    });
    expect(portalLineFields(line, 'done', NAMES)).toEqual({
      categoryStatus: 'low_confidence',
      categoryReason: 'below_threshold',
      category: { code: 'beton', name: 'БЕТОН', confidence: 0.88 },
      subcategory: { code: 'rastvor', name: 'РАСТВОР', confidence: 0.42 },
      subcategorySkipped: null,
    });
  });

  it('кода нет в справочнике — название равно коду; уверенности нет — null', () => {
    const line = stored({ categoryCode: 'old_code', categoryConfidence: null });
    expect(portalLineFields(line, 'done', NAMES).category).toEqual({
      code: 'old_code',
      name: 'old_code',
      confidence: null,
    });
  });

  it('не определена: категории нет, причина сохраняется', () => {
    const line = stored({
      status: 'unclassified',
      reason: 'none_preferred',
      categoryCode: null,
      categoryConfidence: null,
      subcategorySkipped: 'category_not_assigned',
    });
    expect(portalLineFields(line, 'done', NAMES)).toEqual({
      categoryStatus: 'unclassified',
      categoryReason: 'none_preferred',
      category: null,
      subcategory: null,
      subcategorySkipped: 'category_not_assigned',
    });
  });

  it('услуга: статус service, причина service, без категорий', () => {
    const line = stored({
      status: 'service',
      reason: 'service',
      categoryCode: null,
      categoryConfidence: null,
      subcategorySkipped: null,
    });
    expect(portalLineFields(line, 'done', NAMES)).toEqual({
      categoryStatus: 'service',
      categoryReason: 'service',
      category: null,
      subcategory: null,
      subcategorySkipped: null,
    });
  });

  it.each<[PortalCategorizationState, string]>([
    ['pending', 'pending'],
    ['done', 'pending'],
    ['skipped', 'pending'],
    ['failed', 'failed'],
  ])('строки без итога при документе %s — %s', (docState, expected) => {
    expect(portalLineFields(undefined, docState, NAMES)).toEqual({
      categoryStatus: expected,
      categoryReason: null,
      category: null,
      subcategory: null,
      subcategorySkipped: null,
    });
  });

  it('итог failed у закрытого документа виден как есть, с сохранённой категорией первого захода', () => {
    const line = stored({
      status: 'failed',
      reason: 'call_failed',
      categoryCode: 'beton',
      categoryConfidence: '0.9000',
      subcategorySkipped: null,
    });
    const fields = portalLineFields(line, 'failed', NAMES);
    expect(fields.categoryStatus).toBe('failed');
    expect(fields.categoryReason).toBe('call_failed');
    expect(fields.category).toEqual({ code: 'beton', name: 'БЕТОН', confidence: 0.9 });
  });

  it('итог failed, но документ снова в работе («Повторить») — pending, прежний сбой не показывается', () => {
    const line = stored({ status: 'failed', reason: 'call_failed' });
    expect(portalLineFields(line, 'pending', NAMES)).toEqual({
      categoryStatus: 'pending',
      categoryReason: null,
      category: null,
      subcategory: null,
      subcategorySkipped: null,
    });
  });

  it('готовый итог при документе в работе остаётся готовым', () => {
    expect(portalLineFields(stored(), 'pending', NAMES).categoryStatus).toBe('classified');
  });
});

describe('NOT_CATEGORIZED', () => {
  it('старый документ: статус not_categorized, остальные поля null', () => {
    expect(NOT_CATEGORIZED).toEqual({
      categoryStatus: 'not_categorized',
      categoryReason: null,
      category: null,
      subcategory: null,
      subcategorySkipped: null,
    });
  });
});

describe('itemRowKey', () => {
  it('ключ строки портала — тот же, что строит исполнитель: наименование, единица, услуга', () => {
    expect(itemRowKey({ nameRaw: ' Арматура А500С d12 ', unit: 'т', itemKind: 1 })).toBe(
      categorizationRowKey({ name: 'Арматура А500С d12', unit: 'т', service: false }),
    );
  });

  it('ПрТовРаб 2 и 3 — услуга (другой ключ), 1 и null — нет', () => {
    const base = { nameRaw: 'Доставка', unit: 'усл' };
    const service = categorizationRowKey({ name: 'Доставка', unit: 'усл', service: true });
    expect(itemRowKey({ ...base, itemKind: 2 })).toBe(service);
    expect(itemRowKey({ ...base, itemKind: 3 })).toBe(service);
    expect(itemRowKey({ ...base, itemKind: 1 })).not.toBe(service);
    expect(itemRowKey({ ...base, itemKind: null })).not.toBe(service);
  });

  it('единицы нет — как пустая единица', () => {
    expect(itemRowKey({ nameRaw: 'Труба', unit: null, itemKind: null })).toBe(
      categorizationRowKey({ name: 'Труба', unit: '', service: false }),
    );
  });
});

describe('codesOf и documentKeyOf', () => {
  it('коды категорий и подкатегорий собираются без повторов и пустых', () => {
    const lines = [
      stored({ categoryCode: 'beton', subcategoryCode: 'rastvor' }),
      stored({ categoryCode: 'beton', subcategoryCode: null }),
      stored({ status: 'service', categoryCode: null, subcategoryCode: null }),
    ];
    expect(codesOf(lines).sort()).toEqual(['beton', 'rastvor']);
    expect(codesOf([])).toEqual([]);
  });

  it('ключ документа: edo:<id> для реестра, src:<id> для ручной УПД и карточки', () => {
    expect(documentKeyOf({ exportDocumentId: 'e1', sourceDocumentId: null })).toBe('edo:e1');
    expect(documentKeyOf({ exportDocumentId: null, sourceDocumentId: 's1' })).toBe('src:s1');
    expect(documentKeyOf({ exportDocumentId: null, sourceDocumentId: null })).toBeNull();
  });
});

describe('attachPortalCategories: сбой чтения категорий', () => {
  const items = [
    { nameRaw: 'Арматура', unit: 'т', itemKind: 1, qty: 2 },
    { nameRaw: 'Доставка', unit: 'усл', itemKind: 3, qty: 1 },
  ];

  it('список строк цел, документ показан как не категоризируемый, в журнале — документ и ошибка', async () => {
    const errors: { fields: Record<string, unknown>; message: string }[] = [];
    const log = {
      error: (fields: Record<string, unknown>, message: string) => errors.push({ fields, message }),
    } as unknown as FastifyBaseLogger;
    const boom = new Error('БД недоступна');
    const db = {
      select: () => {
        throw boom;
      },
    } as unknown as Db;

    const out = await attachPortalCategories(
      db,
      { exportDocumentId: 'e1', sourceDocumentId: null },
      items,
      log,
    );

    expect(out.categorization).toBeNull();
    expect(out.items).toEqual(items.map((item) => ({ ...item, ...NOT_CATEGORIZED })));
    expect(errors).toHaveLength(1);
    expect(errors[0]!.fields).toMatchObject({
      err: boom,
      docKey: 'edo:e1',
      exportDocumentId: 'e1',
      sourceDocumentId: null,
      items: 2,
    });
    expect(errors[0]!.message).toContain('не удалось прочитать категории');
  });

  it('ручная УПД: в журнале ключ src:<id>', async () => {
    const errors: Record<string, unknown>[] = [];
    const log = {
      error: (fields: Record<string, unknown>) => errors.push(fields),
    } as unknown as FastifyBaseLogger;
    const db = {
      select: () => {
        throw new Error('сбой');
      },
    } as unknown as Db;
    await attachPortalCategories(db, { exportDocumentId: null, sourceDocumentId: 's9' }, [], log);
    expect(errors[0]).toMatchObject({ docKey: 'src:s9', sourceDocumentId: 's9', items: 0 });
  });
});
