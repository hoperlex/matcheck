import { useMemo } from 'react';
import { Alert, Button, Space, Tag, Typography, message } from 'antd';
import type { RdRunDetail } from '@matcheck/contracts';
import { rdPageReasonLabel, rdPageStatusLabel, rdStateLabel } from './rdLabels';
import { sequencePages, type RdParsedOcrFile, type RdParsedRunResult } from './rdResultParse';

const MONO_PRE = {
  margin: 0,
  padding: 8,
  background: '#fafafa',
  borderRadius: 4,
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
  fontSize: 12,
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word',
  maxHeight: 420,
  overflow: 'auto',
} as const;

async function copyText(text: string, what: string) {
  try {
    await navigator.clipboard.writeText(text);
    message.success(`${what} скопирован`);
  } catch {
    message.error('Не удалось скопировать');
  }
}

/** Текст листа для показа: markdown, а если его нет — простой текст (с пометкой). */
function pageText(p: { markdown: string | null; text: string | null }): {
  text: string | null;
  fromPlain: boolean;
} {
  if (p.markdown !== null) return { text: p.markdown, fromPlain: false };
  if (p.text !== null) return { text: p.text, fromPlain: true };
  return { text: null, fromPlain: false };
}

function FileHeader({
  file,
  name,
  run,
}: {
  file: RdParsedOcrFile;
  name: string;
  run: RdRunDetail;
}) {
  const req = run.ocrRequests.find((r) => r.fileIndex === file.fileIndex);
  const state = req?.rdState ?? file.state;
  const partial = (state === 'failed' || state === 'canceled') && file.raw !== null;
  return (
    <div style={{ marginBottom: 8 }}>
      <Space wrap size={8}>
        <Typography.Text strong>{`Файл ${file.fileIndex + 1}: ${name}`}</Typography.Text>
        {state && <Tag>{rdStateLabel(state)}</Tag>}
        {file.pages && (
          <Typography.Text type="secondary">{`листов: ${file.pages.length}`}</Typography.Text>
        )}
      </Space>
      {partial && (
        <Alert
          style={{ marginTop: 6 }}
          type="warning"
          showIcon
          message="Частичный результат: файл не дошёл до конца"
          description="RD отдал листы, которые успел распознать. Только просмотр: извлечение по такому файлу не запускается."
        />
      )}
    </div>
  );
}

/**
 * Вкладка «Текст OCR»: лист за листом (сквозная нумерация по файлам), markdown как текст
 * моноширинно, «Копировать». Разметку `layout` не рисуем. Пустой лист и лист без текста
 * показываются пометкой, а не пустотой; результат другой версии схемы — предупреждением.
 */
export function RdOcrTextTab({ run, parsed }: { run: RdRunDetail; parsed: RdParsedRunResult }) {
  const names = useMemo(() => new Map(run.files.map((f) => [f.fileIndex, f.name])), [run.files]);
  const fallback = useMemo(
    () => new Map(run.files.map((f) => [f.fileIndex, f.pages.length])),
    [run.files],
  );
  const seq = useMemo(() => sequencePages(parsed.files, fallback), [parsed.files, fallback]);

  const allText = useMemo(
    () =>
      seq.pages
        .map((s) => pageText(s.page).text)
        .filter((t): t is string => t !== null && t.trim() !== '')
        .join('\n\n'),
    [seq.pages],
  );

  return (
    <div>
      <Space style={{ marginBottom: 12 }}>
        <Button disabled={allText === ''} onClick={() => void copyText(allText, 'Текст')}>
          Копировать весь текст
        </Button>
        <Typography.Text type="secondary">
          Листы — по порядку файлов; номер сквозной. Разметка регионов (layout) не показывается.
        </Typography.Text>
      </Space>

      {parsed.files.map((file) => {
        const name = names.get(file.fileIndex) ?? `файл №${file.fileIndex + 1}`;
        const pages = seq.pages.filter((s) => s.fileIndex === file.fileIndex);
        return (
          <section key={file.fileIndex} style={{ marginBottom: 20 }}>
            <FileHeader file={file} name={name} run={run} />
            {file.raw === null ? (
              <Typography.Text type="secondary">Результата OCR у файла нет.</Typography.Text>
            ) : !file.isV1 ? (
              <Alert
                type="warning"
                showIcon
                message={
                  file.schemaVersion
                    ? `Версия схемы результата — ${file.schemaVersion}, а не rdweb.document_ocr.result.v1: текст не разбирается, смотрите вкладку JSON.`
                    : 'Результат файла не разобрался (не JSON или нет schema_version): смотрите вкладку JSON.'
                }
              />
            ) : (
              <>
                {file.warnings.length > 0 && (
                  <Alert
                    style={{ marginBottom: 8 }}
                    type="warning"
                    showIcon
                    message="Часть результата не разобралась"
                    description={
                      <ul style={{ margin: 0, paddingLeft: 18 }}>
                        {file.warnings.map((w, i) => (
                          <li key={`${i}:${w}`}>{w}</li>
                        ))}
                      </ul>
                    }
                  />
                )}
                {pages.length === 0 && (
                  <Typography.Text type="secondary">В результате нет листов.</Typography.Text>
                )}
                {pages.map(({ seqNo, page }) => {
                  const { text, fromPlain } = pageText(page);
                  const blank = page.blank === true;
                  return (
                    <div key={seqNo} style={{ marginBottom: 12 }}>
                      <Space wrap size={8} style={{ marginBottom: 4 }}>
                        <Typography.Text strong>{`Лист ${seqNo}`}</Typography.Text>
                        <Typography.Text type="secondary">
                          {`файл ${file.fileIndex + 1}, лист ${page.pageIndex + 1}`}
                        </Typography.Text>
                        <Tag color={page.status === 'recognized' ? 'success' : 'error'}>
                          {rdPageStatusLabel(page.status)}
                        </Tag>
                        {blank && <Tag>пустой лист</Tag>}
                        {page.reason && (
                          <Typography.Text type="secondary">
                            {rdPageReasonLabel(page.reason)}
                          </Typography.Text>
                        )}
                        {text !== null && text.trim() !== '' && (
                          <Button
                            size="small"
                            aria-label={`Копировать лист ${seqNo}`}
                            onClick={() => void copyText(text, `Лист ${seqNo}`)}
                          >
                            Копировать
                          </Button>
                        )}
                      </Space>
                      {text !== null && text.trim() !== '' ? (
                        <>
                          {fromPlain && (
                            <div>
                              <Typography.Text type="secondary">
                                markdown у листа нет — показан простой текст (text)
                              </Typography.Text>
                            </div>
                          )}
                          <pre aria-label={`Текст листа ${seqNo}`} style={MONO_PRE}>
                            {text}
                          </pre>
                        </>
                      ) : (
                        // Отдельной строкой под заголовком листа: иначе пояснение клеится к причине.
                        <div>
                          <Typography.Text type="secondary">
                            {blank
                              ? 'Лист пустой: RD не нашёл на нём текста.'
                              : 'Текста нет: такой лист модель извлечения читает по картинке.'}
                          </Typography.Text>
                        </div>
                      )}
                    </div>
                  );
                })}
              </>
            )}
          </section>
        );
      })}
    </div>
  );
}
