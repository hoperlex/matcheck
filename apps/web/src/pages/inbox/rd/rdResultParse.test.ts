/**
 * Терпимый разбор результата и статуса RD: что не разобралось — предупреждение,
 * остальное показываем; колонки таблиц — по индексу; сверка sha256 по файлам.
 */
import { describe, expect, it } from 'vitest';
import {
  buildRdFileRows,
  buildRdTable,
  parseRdResult,
  parseRdStatus,
  rdServiceTransitionsSec,
} from './rdResultParse';
import { EXECUTION, RESULT_V2, SHA_A, SHA_B, SHA_C, detail, doneRun } from './rdTestFixtures';
import { fmtPages, fmtSec, rdErrorLabel, rdErrorName } from './rdLabels';

describe('parseRdResult', () => {
  it('v2 с незнакомым полем разбирается целиком, без предупреждений', () => {
    const r = parseRdResult(JSON.stringify(RESULT_V2));
    expect(r.isV2).toBe(true);
    expect(r.title).toBe('УПД № 123 от 01.11.2026');
    expect(r.fields).toHaveLength(2);
    expect(r.tables).toHaveLength(2);
    expect(r.execution?.total_sec).toBe(95);
    expect(r.pages?.items).toHaveLength(2);
    expect(r.pages?.failed).toEqual([1]);
    expect(r.files).toHaveLength(1);
    expect(r.warnings).toEqual({ service: [], document: [], tables: [] });
  });

  it('не v2 — разбор по частям не делается, JSON остаётся с отступами', () => {
    const r = parseRdResult(
      JSON.stringify({ schema_version: 'rdweb.document_extraction.v3', a: 1 }),
    );
    expect(r.isV2).toBe(false);
    expect(r.schemaVersion).toBe('rdweb.document_extraction.v3');
    expect(r.tables).toBeNull();
    expect(r.pretty).toContain('\n  "a": 1');
  });

  it('не JSON — текст как пришёл', () => {
    const r = parseRdResult('<html>502</html>');
    expect(r.jsonOk).toBe(false);
    expect(r.isV2).toBe(false);
    expect(r.pretty).toBe('<html>502</html>');
  });

  it('кривая таблица не прячет остальные, а у вкладки появляется предупреждение', () => {
    const r = parseRdResult(
      JSON.stringify({
        ...RESULT_V2,
        tables: [{ name: 'ok', page_index: 0, columns: ['a'], rows: [['1']] }, 'мусор'],
      }),
    );
    expect(r.tables).toHaveLength(1);
    expect(r.warnings.tables).toHaveLength(1);
    // остальные вкладки не пострадали
    expect(r.fields).toHaveLength(2);
    expect(r.warnings.document).toEqual([]);
  });

  it('execution неверной формы — предупреждение у «Служебного», документ и таблицы целы', () => {
    const r = parseRdResult(JSON.stringify({ ...RESULT_V2, execution: { total_sec: 'много' } }));
    expect(r.execution).toBeNull();
    expect(r.warnings.service.join(' ')).toContain('Выполнение');
    expect(r.tables).toHaveLength(2);
  });

  it('pages.items: ocr_text null отличается от отсутствующего ключа', () => {
    const r = parseRdResult(JSON.stringify(RESULT_V2));
    const [first, second] = r.pages!.items!;
    expect(first && 'ocr_text' in first).toBe(true);
    expect(second && 'ocr_text' in second).toBe(true);
    expect(second!.ocr_text).toBeNull();

    const noFlag = parseRdResult(
      JSON.stringify({
        ...RESULT_V2,
        pages: { total: 1, failed: [], items: [{ page_index: 0, status: 'ok' }] },
      }),
    );
    expect('ocr_text' in noFlag.pages!.items![0]!).toBe(false);
  });

  it('нет блока у RD — нет и в модели (null), а не нулевой блок', () => {
    const { execution: _e, pages: _p, files: _f, ...rest } = RESULT_V2;
    const r = parseRdResult(JSON.stringify(rest));
    expect(r.execution).toBeNull();
    expect(r.pages).toBeNull();
    expect(r.files).toBeNull();
  });
});

describe('buildRdTable: колонки по индексу', () => {
  it('число колонок = max(шапка, самая длинная строка); пустая шапка — «(без шапки) №k»', () => {
    const t = buildRdTable(
      {
        name: null,
        page_index: 0,
        columns: ['№', 'Наименование', 'Наименование', ''],
        rows: [['1', 'a', 'b', '', 'x'], ['2']],
      },
      3,
    );
    expect(t.tableIndex).toBe(3);
    expect(t.headers).toEqual([
      '№',
      'Наименование',
      'Наименование',
      '(без шапки) №4',
      '(без шапки) №5',
    ]);
    // шапка как пришла — для панели сортировки
    expect(t.columns).toEqual(['№', 'Наименование', 'Наименование', '']);
  });

  it('шапка длиннее строк и пустая таблица', () => {
    expect(buildRdTable({ columns: ['a', 'b', 'c'], rows: [['1']] }, 0).headers).toHaveLength(3);
    expect(buildRdTable({ columns: [], rows: [] }, 0).headers).toEqual([]);
    expect(buildRdTable({}, 0).headers).toEqual([]);
  });

  it('пробельный заголовок считается пустым', () => {
    expect(buildRdTable({ columns: ['  '], rows: [] }, 0).headers).toEqual(['(без шапки) №1']);
  });
});

describe('parseRdStatus', () => {
  it('терпим к незнакомым полям и частям неверной формы', () => {
    const s = parseRdStatus({
      state: 'running',
      progress: { run_kind: 'extract', new_field: 1 },
      waiting_reason: 'inflight_limit',
      deadline_at: '2026-11-30T12:00:00+00:00',
      execution: 'не объект',
      unknown_top: true,
    });
    expect(s.state).toBe('running');
    expect(s.runKind).toBe('extract');
    expect(s.waitingReason).toBe('inflight_limit');
    expect(s.execution).toBeNull();
    expect(s.warnings.join(' ')).toContain('Выполнение');
  });

  it('не объект — пустой статус', () => {
    expect(parseRdStatus(null).state).toBeNull();
    expect(parseRdStatus('x').files).toEqual([]);
  });
});

describe('buildRdFileRows: сверка sha256', () => {
  it('совпало / не совпало / RD не сообщил (null) — это три разных исхода', () => {
    const run = detail({
      files: [
        { ...detail().files[0]!, fileIndex: 0, sha256: SHA_A, name: 'a.jpg' },
        { ...detail().files[0]!, fileIndex: 1, sha256: SHA_B, name: 'b.jpg' },
        { ...detail().files[0]!, fileIndex: 2, sha256: SHA_C, name: 'c.jpg' },
      ],
    });
    const result = parseRdResult(
      JSON.stringify({
        ...RESULT_V2,
        content_sha256: null,
        files: [
          { file_index: 0, file_name: 'a.jpg', content_sha256: SHA_A, page_count: 1 },
          { file_index: 1, file_name: 'b.jpg', content_sha256: SHA_C, page_count: 1 },
          { file_index: 2, file_name: 'c.jpg', content_sha256: null, page_count: null },
        ],
      }),
    );
    const rows = buildRdFileRows(run, parseRdStatus(null), result);
    expect(rows.map((r) => r.match)).toEqual(['match', 'mismatch', 'unknown']);
    expect(rows[2]!.rdSha256).toBeNull();
    expect(rows[2]!.pageCount).toBeNull();
  });

  it('один файл: sha256 берётся из content_sha256 верхнего уровня результата и из file статуса', () => {
    const run = detail();
    const { files: _files, ...noFiles } = RESULT_V2;
    const fromTop = buildRdFileRows(
      run,
      parseRdStatus(null),
      parseRdResult(JSON.stringify(noFiles)),
    );
    expect(fromTop[0]!.match).toBe('match');
    expect(fromTop[0]!.pageCount).toBe(2);

    const fromStatus = buildRdFileRows(run, parseRdStatus(doneRun().lastStatus), null);
    expect(fromStatus[0]!.match).toBe('match');
    expect(fromStatus[0]!.rdMime).toBe('application/pdf');
  });

  it('регистр sha256 не важен', () => {
    const run = detail();
    const result = parseRdResult(
      JSON.stringify({ ...RESULT_V2, files: undefined, content_sha256: SHA_A.toUpperCase() }),
    );
    expect(buildRdFileRows(run, parseRdStatus(null), result)[0]!.match).toBe('match');
  });
});

describe('форматы', () => {
  it('служебные переходы RD = total − pool − Σ этапов', () => {
    expect(rdServiceTransitionsSec(EXECUTION)).toBe(19);
    expect(fmtSec(19)).toBe('19,0 с');
  });

  it('нет слагаемого — не считаем, а не подставляем ноль', () => {
    expect(rdServiceTransitionsSec({ ...EXECUTION, total_sec: null })).toBeNull();
    expect(rdServiceTransitionsSec({ ...EXECUTION, stages: [] })).toBeNull();
    expect(
      rdServiceTransitionsSec({ ...EXECUTION, stages: [{ name: 'ocr', sec: null }] }),
    ).toBeNull();
    expect(fmtSec(null)).toBe('—');
    expect(fmtSec(undefined)).toBe('—');
  });

  it('секунды — с одним знаком, ноль остаётся нулём', () => {
    expect(fmtSec(0)).toBe('0,0 с');
    expect(fmtSec(9)).toBe('9,0 с');
    expect(fmtSec(2.25)).toMatch(/^2,[23] с$/);
  });

  it('листы сворачиваются в диапазоны', () => {
    expect(fmtPages([1, 2, 3, 5])).toBe('1–3, 5');
    expect(fmtPages([4])).toBe('4');
    expect(fmtPages([])).toBe('—');
  });
});

describe('терпимость по элементам: кривой элемент пропускается, остальное показывается', () => {
  const v2 = (patch: Record<string, unknown>) =>
    parseRdResult(JSON.stringify({ ...RESULT_V2, ...patch }));

  it('поле с числом в content не выпадает, мусорный элемент пропускается с предупреждением', () => {
    const r = v2({
      fields: [
        { name: 'Сумма', content: 12500, page_index: 0 },
        { name: 'Пусто', content: null, page_index: '1' },
        'мусор',
      ],
    });
    expect(r.fields).toEqual([
      { name: 'Сумма', content: '12500', pageIndex: 0 },
      { name: 'Пусто', content: null, pageIndex: 1 },
    ]);
    expect(r.warnings.document).toHaveLength(1);
  });

  it('таблица со строкой-не-списком: строка пропущена, остальные остаются на своих номерах', () => {
    const r = v2({
      tables: [{ name: 't', page_index: '2', columns: ['a'], rows: [['1'], null, ['3']] }],
    });
    const t = r.tables![0]!;
    expect(t.rows).toEqual([['1'], ['3']]);
    expect(t.rowIndexes).toEqual([0, 2]);
    expect(t.pageIndex).toBe(2);
    expect(r.warnings.tables.join(' ')).toContain('пропущено строк');
  });

  it('этап без имени остаётся (с секундами), «служебные переходы» считаются по всем этапам', () => {
    const r = v2({
      execution: { total_sec: 10, pool_wait_sec: 0, stages: [{ sec: 1 }, { name: 'ocr', sec: 2 }] },
    });
    expect(r.execution?.stages).toHaveLength(2);
    expect(r.warnings.service).toEqual([]);
    expect(rdServiceTransitionsSec(r.execution!)).toBe(7);
  });

  it('этап, отброшенный разбором, не превращается в «служебные переходы»: считаем не знаем — «—»', () => {
    const r = v2({
      execution: {
        total_sec: 10,
        pool_wait_sec: 0,
        stages: ['мусор', { name: 'ocr', sec: 2 }],
      },
    });
    // остальные этапы и сам блок «Выполнение» на месте
    expect(r.execution?.total_sec).toBe(10);
    expect(r.execution?.stages).toEqual([{ name: 'ocr', sec: 2 }]);
    expect(r.execution?.stagesSkipped).toBe(1);
    expect(r.warnings.service.join(' ')).toContain('execution.stages');
    // 10 − 0 − 2 = 8 было бы неверно: секунды выброшенного этапа неизвестны
    expect(rdServiceTransitionsSec(r.execution!)).toBeNull();
  });

  it('у этапа нет числа sec — переходы не считаются', () => {
    const r = v2({
      execution: {
        total_sec: 10,
        pool_wait_sec: 0,
        stages: [{ name: 'render' }, { name: 'ocr', sec: 2 }],
      },
    });
    expect(rdServiceTransitionsSec(r.execution!)).toBeNull();
  });

  it('строка в pages.failed не роняет «Листы»: items целы, числа остаются', () => {
    const r = v2({ pages: { ...RESULT_V2.pages, failed: [1, 'x', '0'] } });
    expect(r.pages?.items).toHaveLength(2);
    expect(r.pages?.failed).toEqual([1, 0]);
    expect(r.warnings.service.join(' ')).toContain('pages.failed');
  });

  it('page_index и file_index строкой принимаются как числа', () => {
    const r = v2({
      pages: {
        total: '2',
        failed: [],
        items: [{ page_index: '0', file_index: '0', status: 'ok' }],
      },
    });
    expect(r.pages?.total).toBe(2);
    expect(r.pages?.items?.[0]?.page_index).toBe(0);
    expect(r.warnings.service).toEqual([]);
  });

  it('шапка не списком — таблица остаётся, предупреждение у вкладки', () => {
    const r = v2({ tables: [{ name: 't', columns: 'a,b', rows: [['1', '2']] }] });
    expect(r.tables![0]!.headers).toEqual(['(без шапки) №1', '(без шапки) №2']);
    expect(r.warnings.tables.join(' ')).toContain('шапка пришла не списком');
  });
});

describe('подписи кодов ошибок', () => {
  it('известные коды — по-русски с кодом в скобках, незнакомый — голым кодом', () => {
    // коды, которые сервер (Б3) кладёт в error_code прогона и в `error` ответов окна
    for (const code of [
      'rd_access_denied',
      'send_timeout',
      'result_fetch_failed',
      'rd_failed',
      'rd_rejected',
      'rd_send_failed',
      'rd_busy',
      'draft_race',
      'file_changed',
      'storage_failed',
      'draft_bytes_missing',
      'send_internal_error',
      'poll_internal_error',
      'rd_internal_error',
      'abandoned_local',
      'result_unavailable',
      'request_not_found',
      // прочие коды `runs-errors.ts` и клиента RD
      'draft_timeout',
      'draft_expired',
      'send_in_progress',
      'send_blocked',
      'already_sent',
      'run_finished',
      'open_run_exists',
      'rd_not_configured',
      'rd_unavailable',
      'rd_cancel_failed',
      'network_error',
      'timeout',
      'etag_mismatch',
      'redirect_not_followed',
      'request_invalid',
      'upload_failed',
      'config_invalid',
      'upload_empty',
      'size_mismatch',
      'bad_response',
      'response_too_large',
      'aborted',
    ]) {
      const label = rdErrorLabel(code);
      expect(label).not.toBe(code);
      expect(label).toContain(`(${code})`);
    }
    expect(rdErrorLabel('brand_new_error')).toBe('brand_new_error');
  });

  it('короткая подпись без кода — для выбора прогона', () => {
    expect(rdErrorName('result_fetch_failed')).toBe('не удалось забрать результат у RD');
    expect(rdErrorName('brand_new_error')).toBe('brand_new_error');
  });
});
