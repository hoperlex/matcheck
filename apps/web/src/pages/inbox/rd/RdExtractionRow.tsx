import { Alert, Button, Space, Spin, Tag, Typography } from 'antd';
import type { RdExtractionVerdict, RdOrExtraction, RdRunDetail } from '@matcheck/contracts';
import {
  fmtMs,
  fmtTime,
  fmtTokens,
  fmtUsd,
  rdDocKindLabel,
  rdErrorKnown,
  rdErrorLabel,
} from './rdLabels';
import { fileNotReadyText, hasLiveAttempt, isSuccessfulAttempt, lastAttempt } from './rdProgress';
import type { RdExtractControl } from './useRdExtract';

/**
 * Почему извлечение недоступно (вердикт сервера): «для вида X промта нет», «листов N, максимум
 * 5». Незнакомая причина — кодом. OCR при этом показывается и отправляется как обычно.
 */
export function extractionReasonText(v: RdExtractionVerdict): string {
  if (v.reason === 'no_prompt_for_kind') {
    return `для вида «${rdDocKindLabel(v.docKind)}» промта нет`;
  }
  if (v.reason === 'too_many_pages') {
    return `листов ${v.pageCount}, максимум ${v.maxPages}`;
  }
  return v.reason ? rdErrorLabel(v.reason) : 'причина не указана';
}

function attemptSummary(a: RdOrExtraction): string {
  const parts = [
    a.model ? `модель ${a.model}` : null,
    a.latencyMs !== null ? fmtMs(a.latencyMs) : null,
    a.promptTokens !== null || a.completionTokens !== null
      ? `токены ${fmtTokens(a.promptTokens)} / ${fmtTokens(a.completionTokens)}`
      : null,
    a.costUsd !== null ? fmtUsd(a.costUsd) : null,
  ];
  return parts.filter((p): p is string => p !== null).join(' · ');
}

/**
 * Строка «Извлечение OpenRouter» хода прогона: идёт / готово / ошибка, модель, время. После
 * неё — «Извлечь заново» (новая попытка, прежние сохраняются). `extract` — `null`, пока OCR ещё
 * идёт (прогон не завершён): запускать нечего.
 */
export function RdExtractionRow({
  run,
  extract,
  now,
}: {
  run: RdRunDetail;
  extract: RdExtractControl | null;
  now: number;
}) {
  const v = run.extraction;
  const attempts = run.extractions;
  const last = lastAttempt(attempts);
  const live = extract?.pending || hasLiveAttempt(attempts);
  const running = last && hasLiveAttempt([last]) ? last : null;

  let tag: { text: string; color?: string };
  const lines: string[] = [];
  let notReady: string[] = [];

  if (!v.available) {
    tag = { text: 'недоступно' };
    lines.push(extractionReasonText(v), 'Текст OCR при этом доступен.');
  } else if (live) {
    tag = { text: 'идёт', color: 'processing' };
    lines.push(
      running
        ? `модель ${running.model ?? v.model}, запущено в ${fmtTime(running.startedAt)}`
        : `модель ${v.model}`,
    );
  } else if (last) {
    if (last.phase === 'running') {
      tag = { text: 'оборвана', color: 'warning' };
      lines.push(
        'Попытка не завершилась: аренда истекла (сбой или перезапуск сервера). Повтор — кнопкой.',
      );
    } else if (isSuccessfulAttempt(last)) {
      tag = { text: 'готово', color: 'success' };
      lines.push(attemptSummary(last));
    } else {
      tag = { text: 'ошибка', color: 'error' };
      // Причина — одной строкой: подпись кода и код. Текст сервера повторил бы её другими
      // словами («обрезан (лимит вывода)» и «обрезан: finish_reason = length»), поэтому у кода с
      // подписью он лежит в раскрытии попытки («Служебное → попытки»); без кода или с
      // незнакомым кодом текст — единственное объяснение, и он остаётся на строке.
      const known = last.errorCode !== null && rdErrorKnown(last.errorCode);
      if (last.errorCode) lines.push(rdErrorLabel(last.errorCode));
      else if (!last.errorMessage) lines.push('Попытка закрыта без результата и без кода ошибки.');
      if (last.errorMessage && !known) lines.push(last.errorMessage);
      const head = attemptSummary(last);
      if (head) lines.push(head);
      if (attempts.some((a) => a.attemptNo !== last.attemptNo && isSuccessfulAttempt(a))) {
        lines.push('Есть удачная попытка — результат на вкладке «Документ».');
      }
    }
    if (attempts.length > 1) lines.push(`Попыток: ${attempts.length}`);
  } else if (run.ocrReady) {
    tag = { text: 'не запущено' };
    lines.push(`модель ${v.model}`);
  } else if (run.phase === 'finished') {
    tag = { text: 'недоступно' };
    lines.push('OCR готов не по всем файлам: извлекать нечего. Текст OCR доступен для просмотра.');
    notReady = run.ocrRequests
      .map((r) => {
        const text = fileNotReadyText(r.fileIndex, run.ocrRequests, now);
        return text ? `Файл ${r.fileIndex + 1}: ${text}` : null;
      })
      .filter((t): t is string => t !== null);
  } else {
    tag = { text: 'ждёт OCR' };
    lines.push(`запустится само, когда RD вернёт текст по всем файлам; модель ${v.model}`);
  }

  const buttonLabel = attempts.length > 0 ? 'Извлечь заново' : 'Извлечь';

  return (
    <div
      role="region"
      aria-label="Извлечение OpenRouter"
      style={{ border: '1px solid #f0f0f0', borderRadius: 6, padding: '8px 12px' }}
    >
      <Space wrap align="start" style={{ width: '100%', justifyContent: 'space-between' }}>
        <div>
          <Space wrap size={8}>
            <Typography.Text strong>Извлечение OpenRouter</Typography.Text>
            {extract?.pending && <Spin size="small" />}
            <Tag color={tag.color} style={{ marginInlineEnd: 0 }}>
              {tag.text}
            </Tag>
          </Space>
          {lines.map((l, i) => (
            <div key={`${i}:${l}`}>
              <Typography.Text type="secondary">{l}</Typography.Text>
            </div>
          ))}
          {notReady.length > 0 && (
            <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
              {notReady.map((t) => (
                <li key={t}>
                  <Typography.Text type="secondary">{t}</Typography.Text>
                </li>
              ))}
            </ul>
          )}
        </div>
        {extract && v.available && (
          <Button
            type={attempts.length > 0 ? 'default' : 'primary'}
            loading={extract.pending}
            disabled={!extract.canStart}
            onClick={extract.start}
          >
            {buttonLabel}
          </Button>
        )}
      </Space>
      {extract?.waitingForOther && (live || attempts.length === 0) && (
        <Alert
          style={{ marginTop: 8 }}
          type="info"
          showIcon
          message="Извлечение по этому прогону уже идёт — ждём результат"
          description="Запущено в другом окне или прошлым запросом. Состояние обновляется само."
        />
      )}
      {extract?.timedOut && (live || attempts.length === 0) && (
        <Alert
          style={{ marginTop: 8 }}
          type="info"
          showIcon
          message="Ответ на извлечение не дождались"
          description="Попытка могла завершиться на сервере — состояние обновится при следующем опросе."
        />
      )}
      {extract?.errorText && (
        <Alert
          style={{ marginTop: 8 }}
          type="error"
          showIcon
          message="Извлечение не запущено"
          description={extract.errorText}
        />
      )}
    </div>
  );
}
