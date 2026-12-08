/**
 * Терпимый разбор данных окна RD (OCR v1 + извлечение OpenRouter): результат OCR файла,
 * статус заявки, метка листов попытки, ответ модели, строки для сортировки.
 */
import { describe, expect, it } from 'vitest';
import { SortingRunRequestSchema, UpdPdfItemSchema } from '@matcheck/contracts';
import {
  RD_ITEM_SNAKE_KEYS,
  RD_SCHEMA_OCR_V1,
  itemsToSortingRows,
  parseAttemptPages,
  parseDocumentResult,
  parseOcrFile,
  parseRdStatus,
  parseRunResult,
  prettyJson,
  sequencePages,
} from './rdResultParse';
import {
  ATTEMPT_PAGES,
  DOC_RESULT,
  ocrResult,
  ocrResultPhoto,
  resultResponse,
} from './rdTestFixtures';

const raw = (v: unknown) => JSON.stringify(v);

describe('parseOcrFile — результат OCR файла (v1)', () => {
  it('листы, пустой лист, разметка не разбирается, исполнители, recognition', () => {
    const f = parseOcrFile(0, raw(ocrResult()), 'etag-0');
    expect(f.isV1).toBe(true);
    expect(f.schemaVersion).toBe(RD_SCHEMA_OCR_V1);
    expect(f.state).toBe('completed');
    expect(f.pageCount).toBe(2);
    expect(f.pages).toHaveLength(2);
    const [p0, p1] = f.pages!;
    expect(p0!.pageIndex).toBe(0);
    expect(p0!.status).toBe('recognized');
    expect(p0!.markdown).toContain('# УПД № 123');
    expect(p0!.blank).toBe(false);
    expect(p0!.hasLayout).toBe(true);
    expect(p0!.executors).toEqual([{ phase: 'ocr', endpointId: 'ep-1', kind: 'chandra' }]);
    // пустой лист: markdown пустой строкой — это не «нет текста», а blank
    expect(p1!.markdown).toBe('');
    expect(p1!.blank).toBe(true);
    expect(p1!.hasLayout).toBe(false);
    expect(f.recognition).toEqual({
      jobId: 'job_1',
      modelId: 'chandra-ocr-2',
      promptProfileId: 'text.document',
      refinement: false,
    });
    expect(f.etag).toBe('etag-0');
    expect(f.warnings).toEqual([]);
    // сам layout в модель листа не попадает: разметку не рисуем
    expect(JSON.stringify(f.pages)).not.toContain('LAYOUT_MARKER');
  });

  it('листы сортируются по page_index; page_index строкой принимается; нет page_index — по порядку, с предупреждением', () => {
    const f = parseOcrFile(
      0,
      raw(
        ocrResult({
          page_count: 3,
          pages: [
            { page_index: '2', status: 'recognized', markdown: 'три' },
            { status: 'failed', markdown: null, reason: 'output_truncated' },
            { page_index: 0, status: 'missing', reason: 'page_render_failed' },
          ],
        }),
      ),
    );
    expect(f.pages!.map((p) => p.pageIndex)).toEqual([0, 1, 2]);
    expect(f.pages!.map((p) => p.status)).toEqual(['missing', 'failed', 'recognized']);
    expect(f.pages![1]!.reason).toBe('output_truncated');
    expect(f.warnings).toEqual(['У листа №2 нет page_index — номер взят по порядку в списке.']);
  });

  it('значения не нормализуются: markdown как есть, статусы и причины — строки, как пришли', () => {
    const md = '  # Заголовок\r\n\r\n| а | б |  \n';
    const f = parseOcrFile(
      0,
      raw(
        ocrResult({ pages: [{ page_index: 0, status: 'brand_new', markdown: md, reason: 'x_y' }] }),
      ),
    );
    expect(f.pages![0]!.markdown).toBe(md);
    expect(f.pages![0]!.status).toBe('brand_new');
    expect(f.pages![0]!.reason).toBe('x_y');
  });

  it('кривой лист пропускается с предупреждением, остальные на месте', () => {
    const f = parseOcrFile(
      0,
      raw(
        ocrResult({
          pages: [
            { page_index: 0, status: 'recognized', markdown: 'ок' },
            'мусор',
            { page_index: 1, status: 'recognized', markdown: 'ещё', blank: 'не булево' },
          ],
        }),
      ),
    );
    expect(f.pages!.map((p) => p.markdown)).toEqual(['ок']);
    expect(f.warnings).toContain('Не разобрано листов: 2 — они есть на вкладке JSON.');
  });

  it('pages не списком — пустой список листов и предупреждение; recognition кривой — предупреждение', () => {
    const f = parseOcrFile(0, raw(ocrResult({ pages: { a: 1 }, recognition: 'chandra' })));
    expect(f.pages).toEqual([]);
    expect(f.warnings.join('|')).toContain('Блок recognition не разобран');
    expect(f.warnings.join('|')).toContain('Поле pages пришло не списком');
  });

  it('другая версия схемы — листы не разбираются, JSON доступен', () => {
    const f = parseOcrFile(1, raw({ schema_version: 'rdweb.document_ocr.result.v2', pages: [{}] }));
    expect(f.isV1).toBe(false);
    expect(f.schemaVersion).toBe('rdweb.document_ocr.result.v2');
    expect(f.pages).toBeNull();
    expect(f.jsonOk).toBe(true);
    expect(f.pretty).toContain('result.v2');
  });

  it('не JSON — как пришло; нет результата — raw null и пустой pretty', () => {
    const bad = parseOcrFile(0, 'не json {');
    expect(bad.jsonOk).toBe(false);
    expect(bad.pretty).toBe('не json {');
    expect(bad.pages).toBeNull();
    const none = parseOcrFile(0, null);
    expect(none.raw).toBeNull();
    expect(none.pretty).toBe('');
    expect(none.pages).toBeNull();
    // JSON, но не объект
    expect(parseOcrFile(0, '[1,2]').isV1).toBe(false);
  });
});

describe('parseRunResult и сквозная нумерация листов', () => {
  it('файлы по fileIndex, сырые ответы OpenRouter по номеру попытки', () => {
    const res = parseRunResult({
      files: [
        { fileIndex: 1, resultRaw: raw(ocrResultPhoto()), resultEtag: 'e1' },
        { fileIndex: 0, resultRaw: raw(ocrResult()), resultEtag: 'e0' },
      ],
      extractionRaws: [
        { attemptNo: 1, responseRaw: '{"a":1}' },
        { attemptNo: 2, responseRaw: null },
      ],
    });
    expect(res.files.map((f) => f.fileIndex)).toEqual([0, 1]);
    expect(res.extractionRaws.get(1)).toBe('{"a":1}');
    expect(res.extractionRaws.get(2)).toBeNull();
    expect(res.extractionRaws.has(3)).toBe(false);
  });

  it('сквозной номер: смещение — число листов предыдущих файлов', () => {
    const res = parseRunResult(resultResponse([ocrResult(), ocrResultPhoto()]));
    const seq = sequencePages(res.files);
    expect(seq.pages.map((p) => [p.seqNo, p.fileIndex, p.page.pageIndex])).toEqual([
      [1, 0, 0],
      [2, 0, 1],
      [3, 1, 0],
    ]);
    expect(seq.offsets.get(1)).toBe(2);
  });

  it('у файла без результата смещение берётся из состава', () => {
    const res = parseRunResult(resultResponse([null, ocrResultPhoto()]));
    const seq = sequencePages(res.files, new Map([[0, 4]]));
    expect(seq.pages.map((p) => p.seqNo)).toEqual([5]);
  });
});

describe('parseRdStatus — статус заявки RD v1', () => {
  it('листы, ожидание, отмена, ошибка, файл у RD', () => {
    const s = parseRdStatus({
      state: 'running',
      terminal: false,
      result_available: false,
      pages: { total: 3, recognized: 1, failed: 0, extra: 1 },
      waiting_reason: 'inflight_limit',
      poll_after_sec: '20',
      cancel_requested: true,
      error: { code: 'recognition_failed', message: 'нет' },
      file: { file_name: 'a.pdf', sha256: 'abc', size_bytes: 10 },
      x_future: 1,
    });
    expect(s.state).toBe('running');
    expect(s.terminal).toBe(false);
    expect(s.pages).toEqual({ total: 3, recognized: 1, failed: 0 });
    expect(s.waitingReason).toBe('inflight_limit');
    expect(s.pollAfterSec).toBe(20);
    expect(s.cancelRequested).toBe(true);
    expect(s.error).toEqual({ code: 'recognition_failed', message: 'нет' });
    expect(s.file?.sha256).toBe('abc');
    expect(s.warnings).toEqual([]);
  });

  it('не объект и пусто — пустой разбор; кривые блоки — предупреждения, остальное на месте', () => {
    expect(parseRdStatus(null).state).toBeNull();
    expect(parseRdStatus('x').pages).toBeNull();
    const s = parseRdStatus({ state: 'queued', pages: 'много', error: 5, file: [] });
    expect(s.state).toBe('queued');
    expect(s.pages).toBeNull();
    expect(s.warnings).toEqual([
      'Блок pages не разобран.',
      'Блок error не разобран.',
      'Блок file не разобран.',
    ]);
  });
});

describe('parseAttemptPages — метка листов попытки', () => {
  it('v1: файлы, листы, сжатие, расхождения, попытки модели', () => {
    const r = parseAttemptPages(ATTEMPT_PAGES);
    expect(r.kind).toBe('ok');
    if (r.kind !== 'ok') return;
    const v = r.value;
    expect(v.files[0]).toMatchObject({
      fileIndex: 0,
      name: 'upd.pdf',
      composedPages: 2,
      ocrPages: 1,
    });
    expect(v.pages.map((p) => [p.no, p.ocr, p.ocrReason])).toEqual([
      [1, 'recognized', null],
      [2, 'missing', 'not_in_result'],
    ]);
    expect(v.payloadFit).toEqual({ quality: 80, scale: 0.8 });
    expect(v.bodyBytes).toBe(900_000);
    expect(v.ocrMismatch).toEqual([{ fileIndex: 0, rendered: 2, ocr: 1 }]);
    expect(v.attempts[0]).toMatchObject({ attemptNo: 1, finishReason: 'stop', costUsd: 0.0041 });
    expect(v.warnings).toEqual([]);
  });

  it('нет метки — none; другая версия или не объект — unsupported (показать JSON)', () => {
    expect(parseAttemptPages(null)).toEqual({ kind: 'none' });
    expect(parseAttemptPages(undefined)).toEqual({ kind: 'none' });
    expect(parseAttemptPages({ ...ATTEMPT_PAGES, v: 2 })).toEqual({
      kind: 'unsupported',
      version: '2',
    });
    expect(parseAttemptPages({ pages: [] })).toEqual({ kind: 'unsupported', version: null });
    expect(parseAttemptPages('x')).toEqual({ kind: 'unsupported', version: null });
  });

  it('кривые части — предупреждения, остальное разобрано; payloadFit null — без сжатия', () => {
    const r = parseAttemptPages({
      v: 1,
      files: 'нет',
      pages: [{ no: 1, ocr: 'recognized' }, 7],
      payloadFit: null,
      ocrMismatch: [],
      attempts: [],
    });
    expect(r.kind).toBe('ok');
    if (r.kind !== 'ok') return;
    expect(r.value.files).toEqual([]);
    expect(r.value.pages).toHaveLength(1);
    expect(r.value.payloadFit).toBeNull();
    expect(r.value.warnings).toEqual([
      'Файлы попытки пришли не списком.',
      'Листы попытки: не разобрано элементов: 1.',
    ]);
  });
});

describe('parseDocumentResult — ответ модели как есть', () => {
  it('шапка и позиции: значения строками без форматирования, порядок ответа', () => {
    const d = parseDocumentResult(DOC_RESULT)!;
    expect(d.docNumber).toBe('123');
    expect(d.docDate).toBe('2026-11-01');
    // числа не форматируются и не округляются
    expect(d.totalSum).toBe('12000.5');
    expect(d.vatSum).toBe('2000.08');
    expect(d.confidence).toBe('0.93');
    expect(d.itemsCount).toBe('2');
    expect(d.supplier).toEqual({ name: 'ООО «Акме»', inn: '7701234567', kpp: '770101001' });
    expect(d.recipient).toEqual({ name: 'ООО «СУ-10»', inn: '7702345678', kpp: null });
    expect(d.consignee).toBeNull();
    expect(d.consigneeRaw).toBe('он же');
    expect(d.items!.map((i) => i.name)).toEqual(['Цемент М500', 'Песок']);
    // ноль — «0», а не пусто; null — null
    expect(d.items![1]).toMatchObject({ rowNo: '2', qty: null, price: null, sum: '0', unit: 'шт' });
    expect(d.warnings).toEqual([]);
  });

  it('не объект — null (у неудачной попытки результата нет)', () => {
    expect(parseDocumentResult(null)).toBeNull();
    expect(parseDocumentResult('текст')).toBeNull();
    expect(parseDocumentResult([1])).toBeNull();
  });

  it('items не список и не объекты в items — предупреждения, остальное показывается', () => {
    const notList = parseDocumentResult({ docNumber: '1', items: 'много' })!;
    expect(notList.items).toBeNull();
    expect(notList.warnings).toEqual(['Поле items пришло не списком — смотрите вкладку JSON.']);
    const bad = parseDocumentResult({
      supplier: 'ООО',
      items: [{ nameRaw: 'А' }, 5, { nameRaw: 'Б' }],
    })!;
    expect(bad.supplier).toBeNull();
    expect(bad.items!.map((i) => [i.index, i.name])).toEqual([
      [0, 'А'],
      [2, 'Б'],
    ]);
    expect(bad.warnings).toEqual([
      'Пропущено позиций, пришедших не объектом: 1.',
      'Поставщик (supplier) пришёл не объектом — смотрите вкладку JSON.',
    ]);
  });

  it('значение не скаляр — его JSON, без потери', () => {
    const d = parseDocumentResult({ docNumber: { a: 1 }, totalSum: '1 000,50' })!;
    expect(d.docNumber).toBe('{"a":1}');
    expect(d.totalSum).toBe('1 000,50');
  });
});

describe('parseDocumentResult — ответ модели ДО схемы УПД (сервер хранит его без преобразований)', () => {
  /** Ответ, который схема УПД переписала бы: `unit: null`, мусор в `pricing`/`itemsCount`, snake-ключи. */
  const RAW = {
    docNumber: '5',
    pricing: 'yes',
    itemsCount: '12 наименований',
    consigneeRaw: '  ООО   Б,  г. Москва  ',
    extraNote: 'лишний ключ',
    confidence: 0.8,
    items: [
      { nameRaw: 'Кабель', rowNo: '1а', unit: null, qty: 3, price: 10, sum: 30 },
      { name_raw: 'Труба', row_no: 2, unit: '', vat_rate: 20, vat_sum: 5, qty: 1 },
    ],
  };

  it('значения как вернула модель: пустая единица, «12 наименований», «yes», пробелы не схлопываются', () => {
    const d = parseDocumentResult(RAW)!;
    expect(d.pricing).toBe('yes');
    expect(d.itemsCount).toBe('12 наименований');
    expect(d.consigneeRaw).toBe('  ООО   Б,  г. Москва  ');
    expect(d.items![0]).toMatchObject({ name: 'Кабель', rowNo: '1а', unit: null });
    expect(d.warnings).toEqual([]);
  });

  it('позиция в snake_case: name_raw, vat_rate, vat_sum читаются запасными ключами; пустая единица остаётся пустой', () => {
    const second = parseDocumentResult(RAW)!.items![1]!;
    expect(second.name).toBe('Труба');
    expect(second.vatRate).toBe('20');
    expect(second.vatSum).toBe('5');
    // «шт» подставляет схема, а не окно
    expect(second.unit).toBe('');
    // row_no схема УПД не подхватывает — окно тоже не гадает
    expect(second.rowNo).toBeNull();
  });

  it('camelCase главнее snake_case; null в camelCase уступает snake_case — как в схеме', () => {
    const d = parseDocumentResult({
      items: [
        { nameRaw: 'Основное', name_raw: 'Запасное' },
        { nameRaw: null, name_raw: 'Запасное' },
      ],
    })!;
    expect(d.items!.map((i) => i.name)).toEqual(['Основное', 'Запасное']);
  });

  it('список запасных ключей окна совпадает со схемой УПД: схема подхватывает ровно эти snake-ключи полей позиции', () => {
    // Поля, которые показывает окно; схема переносит snake→camel по своему `SNAKE_TO_CAMEL_ITEM`
    // (в контрактах он не экспортируется — дрейф ловим пробой схемы).
    const SHOWN = ['rowNo', 'nameRaw', 'qty', 'unit', 'price', 'sum', 'vatRate', 'vatSum'];
    const snake = (k: string) => k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
    const probe = (k: string): unknown => (k === 'nameRaw' || k === 'unit' ? 'проба' : 7);
    const mapped = SHOWN.filter((k) => {
      const parsed = UpdPdfItemSchema.safeParse({
        ...(k === 'nameRaw' ? {} : { nameRaw: 'Позиция' }),
        [snake(k)]: probe(k),
      });
      return (
        parsed.success && (parsed.data as Record<string, unknown>)[k] === probe(k) && snake(k) !== k
      );
    });
    expect(mapped.sort()).toEqual(Object.keys(RD_ITEM_SNAKE_KEYS).sort());
    for (const [camel, snakeKey] of Object.entries(RD_ITEM_SNAKE_KEYS)) {
      expect(snakeKey).toBe(snake(camel));
    }
  });
});

describe('itemsToSortingRows — позиции OpenRouter на сортировку', () => {
  it('наименование и единица, в порядке ответа; выбор не по порядку не путает строки', () => {
    const items = parseDocumentResult(DOC_RESULT)!.items!;
    const rows = itemsToSortingRows(items, [1, 0], 3);
    expect(rows).toEqual([
      { rowKey: 'rd:3:0', name: 'Цемент М500', unit: 'меш' },
      { rowKey: 'rd:3:1', name: 'Песок', unit: 'шт' },
    ]);
    // строки проходят схему тела `POST /sorting/run`
    expect(SortingRunRequestSchema.safeParse({ rows }).success).toBe(true);
  });

  it('null вместо выбора — все позиции; ключ — номер позиции в ответе, а не в выборке', () => {
    const items = parseDocumentResult({
      items: [{ nameRaw: 'А' }, 'не объект', { nameRaw: 'Б', unit: 'кг' }],
    })!.items!;
    expect(itemsToSortingRows(items, null, 1)).toEqual([
      { rowKey: 'rd:1:0', name: 'А', unit: null },
      { rowKey: 'rd:1:2', name: 'Б', unit: 'кг' },
    ]);
    expect(itemsToSortingRows(items, [2], 1).map((r) => r.rowKey)).toEqual(['rd:1:2']);
  });

  it('единица null, пустая или из пробелов (ответ модели без схемы) — null', () => {
    const items = parseDocumentResult({
      items: [
        { nameRaw: 'Кабель', unit: null },
        { name_raw: 'Труба', unit: '' },
        { nameRaw: 'Лента', unit: '  ' },
      ],
    })!.items!;
    expect(itemsToSortingRows(items, null, 2).map((r) => [r.name, r.unit])).toEqual([
      ['Кабель', null],
      ['Труба', null],
      ['Лента', null],
    ]);
  });

  it('нет наименования — пустая строка, не «null» (сервер отметит «не определено»)', () => {
    const items = parseDocumentResult({ items: [{ qty: 1 }] })!.items!;
    expect(itemsToSortingRows(items, [0], 1)[0]).toEqual({
      rowKey: 'rd:1:0',
      name: '',
      unit: null,
    });
  });

  it('длиннее пределов схемы — обрезается, чтобы одна строка не уронила весь запрос (400)', () => {
    const items = parseDocumentResult({
      items: [{ nameRaw: 'я'.repeat(2500), unit: 'е'.repeat(100) }],
    })!.items!;
    const [row] = itemsToSortingRows(items, null, 1);
    expect(row!.name).toHaveLength(2000);
    expect(row!.unit).toHaveLength(64);
    expect(SortingRunRequestSchema.safeParse({ rows: [row] }).success).toBe(true);
  });
});

describe('prettyJson', () => {
  it('JSON — с отступами, не JSON — как есть', () => {
    expect(prettyJson('{"a":1}')).toBe('{\n  "a": 1\n}');
    expect(prettyJson('не json')).toBe('не json');
  });
});
