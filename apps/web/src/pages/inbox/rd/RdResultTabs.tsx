import { useMemo, useState, type ReactNode } from 'react';
import { Tabs, Tooltip } from 'antd';
import { WarningOutlined } from '@ant-design/icons';
import type { RdRunDetail, RdRunResultResponse } from '@matcheck/contracts';
import { lastAttempt, lastSuccessfulAttempt } from './rdProgress';
import { parseDocumentResult, parseRunResult } from './rdResultParse';
import { RdAttemptSelect } from './RdAttemptSelect';
import { RdDocumentTab } from './RdDocumentTab';
import { RdJsonTab } from './RdJsonTab';
import { RdOcrTextTab } from './RdOcrTextTab';
import { RdServiceTab } from './RdServiceTab';

function tabLabel(title: string, hasWarning: boolean): ReactNode {
  if (!hasWarning) return title;
  return (
    <span>
      {title}{' '}
      <Tooltip title="Часть данных не разобралась — подробности во вкладке">
        <WarningOutlined style={{ color: '#faad14' }} />
      </Tooltip>
    </span>
  );
}

/**
 * Результат завершённого прогона: «Служебное» / «Текст OCR» / «Документ» / «JSON».
 *
 * Попытка извлечения для «Документа» и «JSON» — одна на обе вкладки: по умолчанию последняя
 * удачная (нет удачных — последняя), переключатель — над содержимым. Разбор терпимый:
 * результат файла другой версии схемы не прячется, а показывается во вкладке «JSON».
 */
export function RdResultTabs({ run, result }: { run: RdRunDetail; result: RdRunResultResponse }) {
  const parsed = useMemo(() => parseRunResult(result), [result]);

  const [picked, setPicked] = useState<number | null>(null);
  const attempts = run.extractions;
  const selected =
    attempts.find((a) => a.attemptNo === picked) ??
    lastSuccessfulAttempt(attempts) ??
    lastAttempt(attempts);

  const serviceWarn = parsed.files.some(
    (f) => f.warnings.length > 0 || (f.raw !== null && !f.isV1),
  );
  const textWarn = parsed.files.some((f) => f.warnings.length > 0 || (f.raw !== null && !f.isV1));
  const docWarn = selected
    ? (parseDocumentResult(selected.result)?.warnings.length ?? 0) > 0
    : false;

  const selector =
    attempts.length > 0 ? (
      <RdAttemptSelect
        attempts={attempts}
        value={selected?.attemptNo ?? null}
        onChange={setPicked}
      />
    ) : null;

  return (
    <Tabs
      items={[
        {
          key: 'service',
          label: tabLabel('Служебное', serviceWarn),
          children: <RdServiceTab run={run} parsed={parsed} />,
        },
        {
          key: 'text',
          label: tabLabel('Текст OCR', textWarn),
          children: <RdOcrTextTab run={run} parsed={parsed} />,
        },
        {
          key: 'document',
          label: tabLabel('Документ', docWarn),
          children: (
            <>
              {selector}
              <RdDocumentTab key={selected?.attemptNo ?? 'none'} attempt={selected} />
            </>
          ),
        },
        {
          key: 'json',
          label: 'JSON',
          children: (
            <>
              {selector}
              <RdJsonTab run={run} parsed={parsed} attempt={selected} />
            </>
          ),
        },
      ]}
    />
  );
}
