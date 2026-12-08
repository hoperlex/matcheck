/**
 * Вердикт извлечения окна RD (`domain/rd/or-verdict.ts`): все ветки чистой функции и
 * отображение вида документа из `source_documents` в промт.
 *
 * Держим: предел листов берётся из боевой константы (не копия); у вида без промта причина
 * `no_prompt_for_kind` важнее числа листов; `available` ⇔ причины нет; вид из БД
 * (kind + parse_mode) — М-15 это `transport_waybill` + `m15_vision`, а не отдельный kind.
 */
import { describe, expect, it } from 'vitest';
import { RdExtractionVerdictSchema } from '@matcheck/contracts';
import { MAX_PAGES_FOR_OPENROUTER } from '../src/domain/edo/upd-vision.parser.js';
import {
  RD_M15_PARSE_MODE,
  rdDocKindOf,
  rdExtractionVerdict,
  rdPromptDocKindOf,
} from '../src/domain/rd/or-verdict.js';

const MODEL = 'google/gemini-3-flash-preview';

describe('rdExtractionVerdict', () => {
  it('УПД до предела листов — доступно, промт upd', () => {
    const v = rdExtractionVerdict({ docKind: 'upd', pageCount: 2, model: MODEL });
    expect(v).toEqual({
      docKind: 'upd',
      promptDocKind: 'upd',
      available: true,
      reason: null,
      model: MODEL,
      pageCount: 2,
      maxPages: MAX_PAGES_FOR_OPENROUTER,
    });
  });

  it('М-15 — доступно, промт m15', () => {
    const v = rdExtractionVerdict({ docKind: 'm15', pageCount: 1, model: 'vendor/model' });
    expect(v.promptDocKind).toBe('m15');
    expect(v.available).toBe(true);
    expect(v.reason).toBeNull();
    expect(v.model).toBe('vendor/model');
  });

  it('ровно предел листов — ещё можно; на один больше — too_many_pages', () => {
    expect(MAX_PAGES_FOR_OPENROUTER).toBe(5);
    const at = rdExtractionVerdict({ docKind: 'upd', pageCount: 5, model: MODEL });
    expect(at.available).toBe(true);
    expect(at.reason).toBeNull();

    const over = rdExtractionVerdict({ docKind: 'upd', pageCount: 6, model: MODEL });
    expect(over.available).toBe(false);
    expect(over.reason).toBe('too_many_pages');
    // Промт при этом известен: превью покажет «upd, но листов много».
    expect(over.promptDocKind).toBe('upd');
    expect(over.pageCount).toBe(6);
    expect(over.maxPages).toBe(5);
  });

  it.each([['transport_waybill'], ['request'], ['os2_transfer'], ['']])(
    'вид %j без промта — no_prompt_for_kind, промт null',
    (docKind) => {
      const v = rdExtractionVerdict({ docKind, pageCount: 1, model: MODEL });
      expect(v.available).toBe(false);
      expect(v.reason).toBe('no_prompt_for_kind');
      expect(v.promptDocKind).toBeNull();
    },
  );

  it('вид неизвестен (null) — no_prompt_for_kind', () => {
    const v = rdExtractionVerdict({ docKind: null, pageCount: 1, model: MODEL });
    expect(v.available).toBe(false);
    expect(v.reason).toBe('no_prompt_for_kind');
    expect(v.promptDocKind).toBeNull();
  });

  it('вид без промта и листов много — причина «нет промта» (листы уже не важны)', () => {
    const v = rdExtractionVerdict({ docKind: 'transport_waybill', pageCount: 9, model: MODEL });
    expect(v.reason).toBe('no_prompt_for_kind');
    expect(v.pageCount).toBe(9);
  });

  it.each([['UPD'], [' upd'], ['Upd'], ['m-15']])(
    'регистр и пробелы не правим: %j — вида нет',
    (docKind) => {
      expect(rdExtractionVerdict({ docKind, pageCount: 1, model: MODEL }).promptDocKind).toBeNull();
    },
  );

  it('available ⇔ reason === null на всех сочетаниях', () => {
    for (const docKind of ['upd', 'm15', 'request', null]) {
      for (const pageCount of [0, 1, 5, 6, 40]) {
        const v = rdExtractionVerdict({ docKind, pageCount, model: MODEL });
        expect(v.available, `${docKind}/${pageCount}`).toBe(v.reason === null);
      }
    }
  });

  it('результат проходит схему контракта', () => {
    for (const docKind of ['upd', 'request']) {
      const v = rdExtractionVerdict({ docKind, pageCount: 7, model: MODEL });
      expect(RdExtractionVerdictSchema.parse(v)).toEqual(v);
    }
  });
});

describe('rdPromptDocKindOf', () => {
  it('upd и m15 — как есть, остальное — null', () => {
    expect(rdPromptDocKindOf('upd')).toBe('upd');
    expect(rdPromptDocKindOf('m15')).toBe('m15');
    expect(rdPromptDocKindOf('transport_waybill')).toBeNull();
    expect(rdPromptDocKindOf(null)).toBeNull();
  });
});

describe('rdDocKindOf — вид из колонок source_documents', () => {
  it('УПД — upd, независимо от parse_mode', () => {
    expect(rdDocKindOf({ kind: 'upd', parseMode: null })).toBe('upd');
    expect(rdDocKindOf({ kind: 'upd', parseMode: 'vision_pdf' })).toBe('upd');
    // parse_mode m15_vision у kind=upd не бывает; если бы был — kind остаётся решающим.
    expect(rdDocKindOf({ kind: 'upd', parseMode: RD_M15_PARSE_MODE })).toBe('upd');
  });

  it('накладная с parse_mode m15_vision — m15', () => {
    expect(rdDocKindOf({ kind: 'transport_waybill', parseMode: RD_M15_PARSE_MODE })).toBe('m15');
  });

  it('накладная с другим parse_mode — остаётся transport_waybill (ТН / 1-Т), реестр не смотрим', () => {
    expect(rdDocKindOf({ kind: 'transport_waybill', parseMode: 'waybill_batch' })).toBe(
      'transport_waybill',
    );
    expect(
      rdDocKindOf({ kind: 'transport_waybill', parseMode: 'waybill_batch', detectedM15: true }),
    ).toBe('transport_waybill');
  });

  it('накладная без parse_mode: решает реестр импорта (detected_kind = m15)', () => {
    expect(rdDocKindOf({ kind: 'transport_waybill', parseMode: null, detectedM15: true })).toBe(
      'm15',
    );
    expect(rdDocKindOf({ kind: 'transport_waybill', parseMode: null })).toBe('transport_waybill');
    expect(rdDocKindOf({ kind: 'transport_waybill', parseMode: null, detectedM15: false })).toBe(
      'transport_waybill',
    );
  });

  it('заявка и ОС-2 — как есть и без промта', () => {
    for (const kind of ['request', 'os2_transfer']) {
      const docKind = rdDocKindOf({ kind, parseMode: null });
      expect(docKind).toBe(kind);
      expect(rdPromptDocKindOf(docKind)).toBeNull();
    }
  });
});
