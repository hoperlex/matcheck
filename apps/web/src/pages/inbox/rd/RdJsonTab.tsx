import { useMemo } from 'react';
import { Alert, Button, Collapse, Space, Typography, message } from 'antd';
import type { RdOrExtraction, RdRunDetail } from '@matcheck/contracts';
import { fmtBytes } from './rdLabels';
import { prettyJson, type RdParsedRunResult } from './rdResultParse';

const PRE_STYLE = {
  margin: 0,
  padding: 8,
  background: '#fafafa',
  borderRadius: 4,
  fontSize: 12,
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word',
  maxHeight: 520,
  overflow: 'auto',
} as const;

/** Сырое тело с отступами (если это JSON) и «Копировать»; разбор — только при раскрытии панели. */
function RawBody({ raw, label }: { raw: string; label: string }) {
  const pretty = useMemo(() => prettyJson(raw), [raw]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(pretty);
      message.success('JSON скопирован');
    } catch {
      message.error('Не удалось скопировать');
    }
  };
  return (
    <div>
      <Space style={{ marginBottom: 8 }}>
        <Button size="small" aria-label={`Копировать ${label}`} onClick={() => void copy()}>
          Копировать
        </Button>
        <Typography.Text type="secondary">{fmtBytes(raw.length)}</Typography.Text>
      </Space>
      <pre aria-label={label} style={PRE_STYLE}>
        {pretty}
      </pre>
    </div>
  );
}

/**
 * Вкладка «JSON»: сырые ответы RD по файлам (результат OCR как пришёл) и сырой ответ
 * OpenRouter выбранной попытки. Панели раскрываются по клику: тела большие, с данными
 * документа — разбираем и рисуем их только по запросу.
 */
export function RdJsonTab({
  run,
  parsed,
  attempt,
}: {
  run: RdRunDetail;
  parsed: RdParsedRunResult;
  attempt: RdOrExtraction | null;
}) {
  const names = new Map(run.files.map((f) => [f.fileIndex, f.name]));
  const orRaw = attempt ? (parsed.extractionRaws.get(attempt.attemptNo) ?? null) : null;

  const items = [
    ...parsed.files.map((f) => {
      const name = names.get(f.fileIndex) ?? `файл №${f.fileIndex + 1}`;
      return {
        key: `rd-${f.fileIndex}`,
        label: `Ответ RD: файл ${f.fileIndex + 1} (${name})`,
        children:
          f.raw === null ? (
            <Typography.Text type="secondary">Результата OCR у файла нет.</Typography.Text>
          ) : (
            <>
              {!f.jsonOk && (
                <Alert
                  type="warning"
                  showIcon
                  style={{ marginBottom: 8 }}
                  message="Ответ RD не разобрался как JSON — показан текст как пришёл."
                />
              )}
              {f.jsonOk && f.schemaVersion !== null && !f.isV1 && (
                <Alert
                  type="warning"
                  showIcon
                  style={{ marginBottom: 8 }}
                  message={`Версия схемы результата — ${f.schemaVersion}, а не v1: разбор отключён, показан только JSON.`}
                />
              )}
              <RawBody raw={f.raw} label={`JSON ответа RD, файл ${f.fileIndex + 1}`} />
            </>
          ),
      };
    }),
    {
      key: 'or',
      label: attempt
        ? `Ответ OpenRouter: попытка ${attempt.attemptNo}${attempt.model ? ` (${attempt.model})` : ''}`
        : 'Ответ OpenRouter',
      children: !attempt ? (
        <Typography.Text type="secondary">Извлечение ещё не выполнялось.</Typography.Text>
      ) : orRaw === null ? (
        <Typography.Text type="secondary">
          Сырого ответа нет: вызов не дошёл до модели или запись журнала удалена.
        </Typography.Text>
      ) : (
        <RawBody raw={orRaw} label={`JSON ответа OpenRouter, попытка ${attempt.attemptNo}`} />
      ),
    },
  ];

  return (
    <Collapse
      items={items}
      // Сначала то, что чаще нужно: ответ модели выбранной попытки (или пояснение, почему его нет).
      defaultActiveKey={attempt ? ['or'] : []}
    />
  );
}
