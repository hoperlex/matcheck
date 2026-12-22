/**
 * Тип УПД в заголовке блока.
 *
 * Обещания: блок УПД из ЭДО — по самой УПД; блок скана — по его УПД, кроме «только доп. услуги»
 * (отдельная «Доставка» блок материалов не описывает); привязана только такая — прежнее «Материалы»
 * с пометкой; состав неизвестен или пуст — прежний текст.
 */
import { describe, expect, it, vi } from 'vitest';
import type { DocumentComposition } from '@matcheck/contracts';
import {
  MATERIALS_HEADING,
  ONLY_EXPENSES_NOTE,
  edoOnlyHeading,
  scanBlockHeading,
} from './edoComposition';
import type { EdoItemsEntry, EdoItemsResponse } from './useDeliveryEdoItems';

/** УПД блока с заданным составом; `undefined` — ответа сервера нет (грузится) или поле не прислано. */
const upd = (
  composition: DocumentComposition | undefined,
  status: EdoItemsEntry['status'] = 'done',
): EdoItemsEntry => ({
  match: {
    id: `m-${Math.random()}`,
    documentId: 'reg',
    source: 'export',
    docNumber: '1',
    docDate: null,
    supplierName: null,
    supplierInn: null,
    totalSum: null,
    linkedAt: '2026-12-01T10:00:00Z',
    sectionDocumentId: null,
    alsoIn: [],
    alsoInCount: 0,
    operator: 'sbis',
  },
  status,
  data:
    status === 'loading'
      ? null
      : ({
          state: 'ready',
          items: [],
          ...(composition ? { composition } : {}),
        } as unknown as EdoItemsResponse),
  refetch: vi.fn(),
});

describe('edoOnlyHeading — блок УПД из ЭДО без блока скана', () => {
  it.each([
    ['materials', 'УПД с материалами'],
    ['mixed', 'Материалы + доп. услуги'],
    ['expenses_only', 'УПД с доп. услугами'],
    ['unknown', MATERIALS_HEADING],
    ['empty', MATERIALS_HEADING],
    [undefined, MATERIALS_HEADING],
  ] as const)('%s → «%s»', (composition, heading) => {
    expect(edoOnlyHeading(upd(composition))).toBe(heading);
  });

  it('УПД ещё грузится — прежний текст', () => {
    expect(edoOnlyHeading(upd(undefined, 'loading'))).toBe(MATERIALS_HEADING);
  });
});

describe('scanBlockHeading — блок скана с УПД из ЭДО', () => {
  it('одна УПД — её тип, без пометки', () => {
    expect(scanBlockHeading([upd('materials')])).toEqual({
      heading: 'УПД с материалами',
      note: null,
    });
    expect(scanBlockHeading([upd('mixed')])).toEqual({
      heading: 'Материалы + доп. услуги',
      note: null,
    });
  });

  it('привязана только УПД доп. услуг — «Материалы» с пометкой', () => {
    expect(scanBlockHeading([upd('expenses_only')])).toEqual({
      heading: MATERIALS_HEADING,
      note: ONLY_EXPENSES_NOTE,
    });
    expect(ONLY_EXPENSES_NOTE).toBe('привязана только УПД доп. услуг');
    // обе УПД блока — только услуги
    expect(scanBlockHeading([upd('expenses_only'), upd('expenses_only')]).note).toBe(
      ONLY_EXPENSES_NOTE,
    );
  });

  it('материалы + отдельная «Доставка»: тип по УПД материалов, пометки нет', () => {
    expect(scanBlockHeading([upd('materials'), upd('expenses_only')])).toEqual({
      heading: 'УПД с материалами',
      note: null,
    });
    expect(scanBlockHeading([upd('expenses_only'), upd('mixed')]).heading).toBe(
      'Материалы + доп. услуги',
    );
  });

  it('две УПД материалов разного типа — «Материалы + доп. услуги»', () => {
    expect(scanBlockHeading([upd('materials'), upd('mixed')]).heading).toBe(
      'Материалы + доп. услуги',
    );
  });

  it('состав неизвестен, пуст, не прислан или УПД грузится — прежний текст и без пометки', () => {
    for (const entries of [
      [upd('unknown')],
      [upd('empty')],
      [upd(undefined)],
      [upd(undefined, 'loading')],
    ]) {
      expect(scanBlockHeading(entries)).toEqual({ heading: MATERIALS_HEADING, note: null });
    }
  });

  it('«Доставка» и УПД с неизвестным составом: пометки нет — вторая УПД может быть материалами', () => {
    expect(scanBlockHeading([upd('expenses_only'), upd('unknown')])).toEqual({
      heading: MATERIALS_HEADING,
      note: null,
    });
  });

  it('нет УПД — прежний текст', () => {
    expect(scanBlockHeading([])).toEqual({ heading: MATERIALS_HEADING, note: null });
  });
});
