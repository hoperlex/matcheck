/**
 * Ход по файлам и вывод по попыткам извлечения: подписи состояний (все 12), причины
 * ожидания (все 5), «ждёт места в очереди RD до HH:MM», «отправка отложена, повтор в HH:MM».
 */
import { describe, expect, it } from 'vitest';
import {
  fmtTime,
  rdErrorDetail,
  rdErrorLabel,
  rdErrorName,
  rdPricingLabel,
  rdStateLabel,
  rdWaitingReasonLabel,
} from './rdLabels';
import {
  attemptStateText,
  fileNotReadyText,
  fileProgress,
  hasLiveAttempt,
  isFileOcrReady,
  isLiveAttempt,
  isSuccessfulAttempt,
  lastAttempt,
  lastSuccessfulAttempt,
} from './rdProgress';
import {
  abandonedAttempt,
  attempt,
  doneOcrRequest,
  failedAttempt,
  ocrRequest,
  runningAttempt,
} from './rdTestFixtures';

const NOW = Date.parse('2026-12-07T10:00:00.000Z');
const FUTURE = '2026-12-07T10:20:00.000Z';
const PAST = '2026-12-07T09:50:00.000Z';

const STATES = [
  'uploading',
  'uploaded',
  'rendering',
  'ready',
  'launching',
  'queued',
  'running',
  'completed',
  'completed_with_issues',
  'failed',
  'canceled',
  'expired',
];
const WAITING = [
  'document_ocr_disabled',
  'inflight_limit',
  'intake_closed',
  'route_unavailable',
  'document_job_active',
];

describe('подписи', () => {
  it('все 12 состояний переведены и различаются', () => {
    const labels = STATES.map((s) => rdStateLabel(s));
    for (const [i, s] of STATES.entries()) expect(labels[i], s).not.toBe(s);
    expect(new Set(labels).size).toBe(12);
  });

  it('все 5 причин ожидания переведены; незнакомые — кодом', () => {
    for (const r of WAITING) expect(rdWaitingReasonLabel(r), r).not.toBe(r);
    expect(rdWaitingReasonLabel('brand_new_reason')).toBe('brand_new_reason');
    expect(rdStateLabel('brand_new_state')).toBe('brand_new_state');
  });
});

describe('подписи кодов и значений модели', () => {
  it('lease_expired: аренда истекла — сбой или перезапуск сервера, либо попытку закрыла другая', () => {
    const label = rdErrorName('lease_expired');
    expect(label).toContain('аренда истекла');
    expect(label).toContain('сбой или перезапуск сервера');
    expect(label).toContain('закрыла другая');
    expect(label).not.toContain('рестарт сервера)');
  });

  it('pricing: printed / absent / unclear — по-русски с исходным кодом; незнакомое — как пришло', () => {
    expect(rdPricingLabel('printed')).toBe('напечатаны (printed)');
    expect(rdPricingLabel('absent')).toContain('(absent)');
    expect(rdPricingLabel('unclear')).toContain('(unclear)');
    expect(rdPricingLabel('yes')).toBe('yes');
  });

  it('текст к коду показывается, только если добавляет новое: повтор подписи или кода (с точностью до регистра и знаков) — нет', () => {
    // слово в слово подпись кода, без кода в скобках и с другим регистром
    expect(rdErrorDetail('storage_unavailable', 'Хранилище RD временно недоступно')).toBeNull();
    expect(rdErrorDetail('storage_unavailable', 'хранилище RD временно недоступно.')).toBeNull();
    // сам код
    expect(rdErrorDetail('storage_unavailable', 'storage_unavailable')).toBeNull();
    // новое — остаётся как пришло
    expect(rdErrorDetail('storage_unavailable', 'таймаут 30 с, повтор через минуту')).toBe(
      'таймаут 30 с, повтор через минуту',
    );
    // неизвестный код и код не задан — текст единственное объяснение
    expect(rdErrorDetail('brand_new_code', 'что-то случилось')).toBe('что-то случилось');
    expect(rdErrorDetail(null, 'что-то случилось')).toBe('что-то случилось');
    // нет текста
    expect(rdErrorDetail('storage_unavailable', null)).toBeNull();
    expect(rdErrorDetail('storage_unavailable', '  ')).toBeNull();
  });
});

describe('fileProgress', () => {
  it('код и текст не повторяются: подпись с кодом, а текст — только если он новый', () => {
    const dup = fileProgress(
      ocrRequest(0, {
        nextSendAt: FUTURE,
        errorCode: 'storage_unavailable',
        errorMessage: 'Хранилище RD временно недоступно',
      }),
      NOW,
    );
    expect(dup.notes).toEqual([rdErrorLabel('storage_unavailable')]);
    // терминальный файл: тот же повтор
    const failed = fileProgress(
      doneOcrRequest(0, {
        rdState: 'failed',
        hasResult: false,
        errorCode: 'recognition_failed',
        errorMessage: 'Ни один лист не распознан.',
      }),
      NOW,
    );
    expect(failed.notes).toEqual([rdErrorLabel('recognition_failed')]);
  });

  it('результат получен, но не разобран (completed + результат + errorCode) — «результат не разобран: …», тон warn, не «Готово»', () => {
    for (const code of ['result_schema_unsupported', 'bad_response']) {
      const p = fileProgress(doneOcrRequest(0, { errorCode: code }), NOW);
      expect(p.state, code).toBe(`результат не разобран: ${rdErrorName(code)}`);
      expect(p.tone, code).toBe('warn');
      expect(p.state, code).not.toBe(rdStateLabel('completed'));
      expect(p.notes, code).toContain(`состояние у RD: ${rdStateLabel('completed')}`);
    }
    // completed_with_issues — то же правило
    expect(
      fileProgress(
        doneOcrRequest(0, { rdState: 'completed_with_issues', errorCode: 'bad_response' }),
        NOW,
      ).state,
    ).toBe(`результат не разобран: ${rdErrorName('bad_response')}`);
    // не путать: completed без результата и с кодом забора — это не «не разобран»
    expect(
      fileProgress(doneOcrRequest(0, { hasResult: false, errorCode: 'result_fetch_failed' }), NOW)
        .state,
    ).toBe(rdStateLabel('completed'));
  });

  it('отправленный файл: состояние по-русски, листов готово из всего, причина ожидания', () => {
    const p = fileProgress(
      ocrRequest(0, {
        phase: 'submitted',
        rdState: 'running',
        lastStatus: {
          state: 'running',
          pages: { total: 5, recognized: 2, failed: 1 },
          waiting_reason: 'inflight_limit',
        },
      }),
      NOW,
    );
    expect(p.state).toBe('Идёт распознавание');
    expect(p.pages).toBe('2 из 5, не распознано: 1');
    expect(p.notes).toEqual([`ожидание: ${rdWaitingReasonLabel('inflight_limit')}`]);
    expect(p.tone).toBe('run');
  });

  it('нет блока pages — «—»; нет rdState — «ждём первый ответ»', () => {
    const p = fileProgress(ocrRequest(0, { phase: 'submitted' }), NOW);
    expect(p.pages).toBe('—');
    expect(p.state).toBe('отправлена, ждём первый ответ RD');
  });

  it('pending, срок в будущем, client_backlog_full / rate_limited / без кода — «ждёт места в очереди RD до HH:MM»', () => {
    const want = `ждёт места в очереди RD до ${fmtTime(FUTURE)}`;
    for (const errorCode of ['client_backlog_full', 'rate_limited', null]) {
      const p = fileProgress(ocrRequest(0, { nextSendAt: FUTURE, errorCode }), NOW);
      expect(p.state, String(errorCode)).toBe(want);
      expect(p.notes).toEqual([]);
    }
  });

  it('pending с другим кодом — «отправка отложена, повтор в HH:MM» + код и текст ошибки', () => {
    for (const code of [
      'network_error',
      'rd_access_denied',
      'storage_unavailable',
      'ExpiredToken',
    ]) {
      const p = fileProgress(
        ocrRequest(0, { nextSendAt: FUTURE, errorCode: code, errorMessage: 'пояснение' }),
        NOW,
      );
      expect(p.state, code).toBe(`отправка отложена, повтор в ${fmtTime(FUTURE)}`);
      expect(p.notes[p.notes.length - 1]).toBe('пояснение');
      expect(p.notes[0]).toContain(code);
    }
  });

  it('pending, срок прошёл или не назначен — повтор при ближайшем опросе / ждёт отправки', () => {
    expect(
      fileProgress(ocrRequest(0, { nextSendAt: PAST, errorCode: 'client_backlog_full' }), NOW)
        .state,
    ).toBe('ждёт места в очереди RD');
    expect(fileProgress(ocrRequest(0, { nextSendAt: PAST, errorCode: 'timeout' }), NOW).state).toBe(
      'отправка отложена, повтор при ближайшем опросе',
    );
    expect(fileProgress(ocrRequest(0), NOW).state).toBe('ждёт отправки');
  });

  it('терминальные: completed — ok, with_issues — warn, failed — код и текст, частичный результат помечен', () => {
    expect(fileProgress(doneOcrRequest(0), NOW).tone).toBe('ok');
    expect(fileProgress(doneOcrRequest(0, { rdState: 'completed_with_issues' }), NOW).tone).toBe(
      'warn',
    );
    const failed = fileProgress(
      doneOcrRequest(0, {
        rdState: 'failed',
        errorCode: 'recognition_failed',
        errorMessage: 'ни один лист',
      }),
      NOW,
    );
    expect(failed.tone).toBe('error');
    expect(failed.notes).toContain('ни один лист');
    expect(failed.notes.some((n) => n.includes('recognition_failed'))).toBe(true);
    expect(failed.notes).toContain('частичный результат, только просмотр');
    const noResult = fileProgress(
      doneOcrRequest(0, { rdState: 'canceled', hasResult: false }),
      NOW,
    );
    expect(noResult.notes).not.toContain('частичный результат, только просмотр');
  });

  it('файл закрыт без терминального состояния RD — «закрыт: <подпись кода>», не «идёт» и не «ждём ответ»', () => {
    // отказ RD при создании заявки: состояния RD нет вовсе
    const refused = fileProgress(
      ocrRequest(0, {
        phase: 'finished',
        rdState: null,
        errorCode: 'unsupported_media_type',
        errorMessage: 'RD не принимает этот тип',
      }),
      NOW,
    );
    expect(refused.state).toBe('закрыт: тип файла RD не принимает');
    expect(refused.tone).toBe('error');
    expect(refused.notes).toContain('RD не принимает этот тип');

    // `request_not_found` на опросе: код записан, а прежнее состояние осталось `running`
    const lost = fileProgress(
      ocrRequest(0, {
        phase: 'finished',
        rdState: 'running',
        errorCode: 'request_not_found',
        lastStatus: { state: 'running', waiting_reason: 'inflight_limit' },
      }),
      NOW,
    );
    expect(lost.state).toBe('закрыт: заявка у RD не найдена');
    expect(lost.state).not.toBe(rdStateLabel('running'));
    expect(lost.tone).toBe('error');
    // прежнее состояние — в пояснении; причина ожидания закрытому файлу не нужна
    expect(lost.notes).toContain(`последнее состояние у RD: ${rdStateLabel('running')}`);
    expect(lost.notes.some((n) => n.startsWith('ожидание:'))).toBe(false);

    // файл изменился после превью; незнакомый код — кодом
    expect(
      fileProgress(ocrRequest(0, { phase: 'finished', errorCode: 'file_changed' }), NOW).state,
    ).toBe(`закрыт: ${rdErrorName('file_changed')}`);
    expect(
      fileProgress(ocrRequest(0, { phase: 'finished', errorCode: 'brand_new_code' }), NOW).state,
    ).toBe('закрыт: brand_new_code');
    // кода нет вовсе
    expect(fileProgress(ocrRequest(0, { phase: 'finished' }), NOW).state).toBe(
      'закрыт без результата',
    );
  });

  it('закрыт нами (canceled_local, abandoned_local, canceled_by_user) — «закрыт у нас», тон warn, подпись кода в пояснении', () => {
    for (const code of ['canceled_local', 'abandoned_local', 'canceled_by_user']) {
      const p = fileProgress(ocrRequest(0, { phase: 'finished', errorCode: code }), NOW);
      expect(p.state, code).toBe('закрыт у нас');
      expect(p.tone, code).toBe('warn');
      expect(p.notes, code).toContain(rdErrorLabel(code));
    }
  });

  it('терминальное состояние у закрытого файла по-прежнему главное: failed — «Ошибка», а не «закрыт»', () => {
    expect(
      fileProgress(doneOcrRequest(0, { rdState: 'failed', errorCode: 'recognition_failed' }), NOW)
        .state,
    ).toBe('Ошибка');
    // статус RD терминальный, а колонки `rd_state` нет: берём состояние из статуса
    const fromStatus = fileProgress(
      ocrRequest(0, { phase: 'finished', rdState: null, lastStatus: { state: 'completed' } }),
      NOW,
    );
    expect(fromStatus.state).toBe('Готово');
  });

  it('незнакомые состояние и код показываются как есть', () => {
    const p = fileProgress(
      ocrRequest(0, {
        phase: 'submitted',
        rdState: 'brand_new_state',
        errorCode: 'brand_new_code',
        lastStatus: { waiting_reason: 'brand_new_reason' },
      }),
      NOW,
    );
    expect(p.state).toBe('brand_new_state');
    expect(p.notes).toContain('ожидание: brand_new_reason');
    expect(p.notes).toContain('brand_new_code');
  });
});

describe('попытки извлечения', () => {
  it('живая — running и leaseLive с сервера; брошенная (leaseLive = false) — оборвана', () => {
    expect(isLiveAttempt(runningAttempt(1))).toBe(true);
    const dead = abandonedAttempt(1);
    expect(isLiveAttempt(dead)).toBe(false);
    expect(attemptStateText(dead)).toBe('оборвана');
    expect(hasLiveAttempt([attempt(1), dead])).toBe(false);
    expect(hasLiveAttempt([attempt(1), runningAttempt(2)])).toBe(true);
    // закрытая попытка не живая, что бы ни стояло в leaseLive
    expect(isLiveAttempt(attempt(1, { leaseLive: true }))).toBe(false);
  });

  it('живость — только по leaseLive сервера, часы браузера и leaseUntil не участвуют', () => {
    // срок аренды давно в прошлом, но сервер её продлевает (часы браузера убежали вперёд)
    const lagging = runningAttempt(1, {
      leaseUntil: new Date(Date.now() - 3_600_000).toISOString(),
      leaseLive: true,
    });
    expect(isLiveAttempt(lagging)).toBe(true);
    expect(attemptStateText(lagging)).toBe('идёт');
    // срок «в будущем» по часам браузера, но сервер аренду потерял
    const lost = runningAttempt(1, {
      leaseUntil: new Date(Date.now() + 3_600_000).toISOString(),
      leaseLive: false,
    });
    expect(isLiveAttempt(lost)).toBe(false);
    expect(attemptStateText(lost)).toBe('оборвана');
  });

  it('удачная — закрыта, без ошибки и с результатом; последняя удачная и последняя вообще', () => {
    const list = [attempt(1), failedAttempt(2), attempt(3, { result: null })];
    expect(list.map(isSuccessfulAttempt)).toEqual([true, false, false]);
    expect(lastSuccessfulAttempt(list)?.attemptNo).toBe(1);
    expect(lastAttempt(list)?.attemptNo).toBe(3);
    expect(lastSuccessfulAttempt([failedAttempt(1)])).toBeNull();
    expect(lastAttempt([])).toBeNull();
  });

  it('подпись итога: готово / ошибка с кодом / без результата / идёт', () => {
    expect(attemptStateText(attempt(1))).toBe('готово');
    expect(attemptStateText(failedAttempt(1))).toBe('ошибка: output_truncated');
    expect(attemptStateText(attempt(1, { result: null }))).toBe('без результата');
    expect(attemptStateText(runningAttempt(1))).toBe('идёт');
  });
});

describe('isFileOcrReady — то же правило, что у сервера (ocrFileNotReadyReason)', () => {
  it('закрыт, completed / completed_with_issues, результат сохранён и разобран (errorCode пуст)', () => {
    expect(isFileOcrReady(doneOcrRequest(0))).toBe(true);
    expect(isFileOcrReady(doneOcrRequest(0, { rdState: 'completed_with_issues' }))).toBe(true);
    // не разобран
    expect(isFileOcrReady(doneOcrRequest(0, { errorCode: 'result_schema_unsupported' }))).toBe(
      false,
    );
    // нет результата, не закрыт, терминальный отказ, незнакомое состояние
    expect(isFileOcrReady(doneOcrRequest(0, { hasResult: false }))).toBe(false);
    expect(isFileOcrReady(doneOcrRequest(0, { phase: 'submitted' }))).toBe(false);
    expect(isFileOcrReady(doneOcrRequest(0, { rdState: 'failed' }))).toBe(false);
    expect(isFileOcrReady(doneOcrRequest(0, { rdState: 'brand_new_state' }))).toBe(false);
    expect(isFileOcrReady(doneOcrRequest(0, { rdState: null }))).toBe(false);
  });
});

describe('fileNotReadyText', () => {
  it('файл completed с результатом, но не разобран (errorCode) — не «готов»: причина «результат не разобран: …»', () => {
    const reqs = [doneOcrRequest(0, { errorCode: 'result_schema_unsupported' })];
    const text = fileNotReadyText(0, reqs, NOW);
    expect(text).not.toBeNull();
    expect(text).toContain(`результат не разобран: ${rdErrorName('result_schema_unsupported')}`);
    // результат есть — «результата нет» не пишем
    expect(text).not.toContain('результата нет');
    // годный файл по-прежнему null
    expect(fileNotReadyText(0, [doneOcrRequest(0)], NOW)).toBeNull();
  });

  it('готовый файл — null; без результата — состояние, код и «результата нет»; нет заявки — своя причина', () => {
    const reqs = [
      doneOcrRequest(0),
      doneOcrRequest(1, { rdState: 'failed', errorCode: 'pdf_encrypted', hasResult: false }),
    ];
    expect(fileNotReadyText(0, reqs, NOW)).toBeNull();
    const text = fileNotReadyText(1, reqs, NOW)!;
    expect(text).toContain('Ошибка');
    expect(text).toContain('pdf_encrypted');
    expect(text).toContain('результата нет');
    expect(fileNotReadyText(5, reqs, NOW)).toBe('заявка в RD не создана');
  });

  it('файл закрыт без терминального состояния — «закрыт: …», а не «ждём первый ответ RD»', () => {
    const reqs = [
      ocrRequest(0, { phase: 'finished', rdState: null, errorCode: 'unsupported_media_type' }),
      ocrRequest(1, { phase: 'finished', rdState: 'running', errorCode: 'request_not_found' }),
    ];
    for (const i of [0, 1]) {
      const text = fileNotReadyText(i, reqs, NOW)!;
      expect(text, String(i)).toContain('закрыт: ');
      expect(text, String(i)).not.toContain('ждём первый ответ');
      expect(text, String(i)).toContain('результата нет');
    }
  });
});
