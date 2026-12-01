import { useMemo, type CSSProperties, type ReactNode } from 'react';
import { Alert, Descriptions, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import type { RdRunDetail } from '@matcheck/contracts';
import {
  DASH,
  fmtDateTime,
  fmtSec,
  rdErrorLabel,
  rdFailureCodeLabel,
  rdOcrStatusLabel,
  rdPageStatusLabel,
  rdStageLabel,
  rdStateLabel,
} from './rdLabels';
import { RdHash } from './RdHash';
import {
  buildRdFileRows,
  rdServiceTransitionsSec,
  type RdExecution,
  type RdFileRow,
  type RdPageItem,
  type RdParsedResult,
  type RdParsedStatus,
} from './rdResultParse';

const MONO: CSSProperties = {
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
  fontSize: 12,
  wordBreak: 'break-all',
};

function orDash(v: string | number | null | undefined): string {
  return v === null || v === undefined || v === '' ? DASH : String(v);
}

function yesNo(v: boolean | null | undefined): string {
  if (typeof v !== 'boolean') return DASH;
  return v ? 'да' : 'нет';
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section style={{ marginBottom: 20 }}>
      <Typography.Title level={5} style={{ marginTop: 0 }}>
        {title}
      </Typography.Title>
      {children}
    </section>
  );
}

/**
 * «Выполнение» из `execution`: этапы, ожидания, модели. Пока заявка идёт,
 * `execution` приходит частично (этапы появляются по мере закрытия) — что не
 * пришло, показываем «—», а не нулём.
 */
export function RdExecutionBlock({ execution }: { execution: RdExecution }) {
  const stages = execution.stages ?? [];
  const models = execution.models ?? [];
  const transitions = rdServiceTransitionsSec(execution);
  return (
    <div>
      <Descriptions bordered size="small" column={{ xs: 1, md: 2 }}>
        <Descriptions.Item label="Принята">{fmtDateTime(execution.queued_at)}</Descriptions.Item>
        <Descriptions.Item label="Первый запуск">
          {fmtDateTime(execution.started_at)}
        </Descriptions.Item>
        <Descriptions.Item label="Готово">{fmtDateTime(execution.completed_at)}</Descriptions.Item>
        <Descriptions.Item label="Всего">{fmtSec(execution.total_sec)}</Descriptions.Item>
        <Descriptions.Item label="Ожидание квоты">
          {fmtSec(execution.pool_wait_sec)}
        </Descriptions.Item>
        <Descriptions.Item label="Ожидание очереди">
          {fmtSec(execution.queue_wait_sec)}
        </Descriptions.Item>
        <Descriptions.Item label="Служебные переходы RD" span="filled">
          {fmtSec(transitions)}
        </Descriptions.Item>
      </Descriptions>
      {stages.length > 0 && (
        <Table
          style={{ marginTop: 12 }}
          size="small"
          pagination={false}
          scroll={{ x: true }}
          rowKey="key"
          dataSource={stages.map((s, key) => ({ ...s, key }))}
          columns={[
            {
              title: 'Этап',
              key: 'name',
              render: (_, s) => (s.name ? rdStageLabel(s.name) : '(без названия)'),
            },
            { title: 'Время', key: 'sec', render: (_, s) => fmtSec(s.sec) },
            { title: 'Из них в очереди', key: 'q', render: (_, s) => fmtSec(s.queue_wait_sec) },
          ]}
        />
      )}
      {models.length > 0 && (
        <Table
          style={{ marginTop: 12 }}
          size="small"
          pagination={false}
          scroll={{ x: true }}
          rowKey="key"
          dataSource={models.map((m, key) => ({ ...m, key }))}
          columns={[
            {
              title: 'Этап',
              key: 'stage',
              render: (_, m) => (m.stage ? rdStageLabel(m.stage) : DASH),
            },
            { title: 'Модель', key: 'name', render: (_, m) => orDash(m.name) },
            { title: 'Версия промта', key: 'pv', render: (_, m) => orDash(m.prompt_version) },
          ]}
        />
      )}
    </div>
  );
}

function matchTag(row: RdFileRow) {
  if (row.match === 'match') return <Tag color="green">совпадает</Tag>;
  if (row.match === 'mismatch') return <Tag color="red">НЕ совпадает</Tag>;
  return <Tag>RD не сообщил</Tag>;
}

function FilesTable({ rows }: { rows: RdFileRow[] }) {
  const columns: ColumnsType<RdFileRow> = [
    { title: '№', key: 'n', render: (_, r) => r.fileIndex + 1 },
    { title: 'Имя', key: 'name', render: (_, r) => orDash(r.name) },
    { title: 'Тип у нас', key: 'ourMime', render: (_, r) => orDash(r.ourMime) },
    { title: 'Тип по RD', key: 'rdMime', render: (_, r) => orDash(r.rdMime) },
    { title: 'Листов', key: 'pages', render: (_, r) => orDash(r.pageCount) },
    {
      title: 'sha256 у нас',
      key: 'ourSha',
      render: (_, r) => <RdHash value={r.ourSha256} />,
    },
    {
      title: 'sha256 по RD',
      key: 'rdSha',
      render: (_, r) => <RdHash value={r.rdSha256} />,
    },
    { title: 'Совпадает', key: 'match', render: (_, r) => matchTag(r) },
  ];
  return (
    <Table
      size="small"
      pagination={false}
      scroll={{ x: true }}
      rowKey="fileIndex"
      dataSource={rows}
      columns={columns}
    />
  );
}

interface PageRow {
  key: number;
  item: RdPageItem;
}

const NO_OCR_TEXT = 'OCR не дал текста, модель читала только картинку';

function PagesTable({ items, fileNames }: { items: RdPageItem[]; fileNames: Map<number, string> }) {
  const data = useMemo<PageRow[]>(() => items.map((item, i) => ({ key: i, item })), [items]);
  // Раскрытие нужно, только если RD вообще присылал `ocr_text` (флаг include_ocr_text).
  const hasOcrText = items.some((i) => 'ocr_text' in i);
  const columns: ColumnsType<PageRow> = [
    {
      title: 'Лист',
      key: 'page',
      render: (_, r) => (typeof r.item.page_index === 'number' ? r.item.page_index + 1 : DASH),
    },
    {
      title: 'Файл',
      key: 'file',
      render: (_, r) => {
        const idx = r.item.file_index;
        if (typeof idx !== 'number') return DASH;
        return fileNames.get(idx) ?? `файл №${idx + 1}`;
      },
    },
    { title: 'Итог', key: 'status', render: (_, r) => rdPageStatusLabel(r.item.status) },
    {
      title: 'Причина',
      key: 'failure',
      render: (_, r) => (r.item.failure_code ? rdFailureCodeLabel(r.item.failure_code) : DASH),
    },
    { title: 'OCR', key: 'ocr', render: (_, r) => rdOcrStatusLabel(r.item.ocr_status) },
    {
      title: 'Картинка уменьшена',
      key: 'down',
      render: (_, r) => yesNo(r.item.image_downscaled),
    },
    {
      title: 'Текст OCR обрезан',
      key: 'trunc',
      render: (_, r) => yesNo(r.item.ocr_text_truncated),
    },
    { title: 'Токены OCR', key: 'ocrTok', render: (_, r) => orDash(r.item.ocr_tokens) },
    {
      title: 'Токены извлечения: вход',
      key: 'inTok',
      render: (_, r) => orDash(r.item.extract_prompt_tokens),
    },
    {
      title: 'Токены извлечения: выход',
      key: 'outTok',
      render: (_, r) => orDash(r.item.extract_completion_tokens),
    },
    { title: 'Попыток', key: 'attempts', render: (_, r) => orDash(r.item.attempts) },
  ];
  return (
    <Table
      size="small"
      pagination={false}
      scroll={{ x: true }}
      dataSource={data}
      columns={columns}
      expandable={
        hasOcrText
          ? {
              rowExpandable: (r) => 'ocr_text' in r.item,
              expandedRowRender: (r) =>
                typeof r.item.ocr_text === 'string' ? (
                  <pre
                    style={{
                      margin: 0,
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                      fontSize: 12,
                    }}
                  >
                    {r.item.ocr_text}
                  </pre>
                ) : (
                  <Typography.Text type="secondary">{NO_OCR_TEXT}</Typography.Text>
                ),
            }
          : undefined
      }
    />
  );
}

/**
 * Листы без ответа модели — номера листов (с 1), а не количество: «Не распознаны листы: 2, 3».
 * RD список не прислал — «—», а не «нет».
 */
function failedPagesText(failed: number[] | null): string {
  if (failed === null) return `Не распознаны листы: ${DASH}`;
  if (failed.length === 0) return 'Не распознанных листов нет';
  return `Не распознаны листы: ${failed.map((p) => p + 1).join(', ')}`;
}

/** Сколько шла заявка: из `execution.total_sec`, иначе по нашим отметкам. */
function durationText(run: RdRunDetail, execution: RdExecution | null): string {
  if (typeof execution?.total_sec === 'number') return fmtSec(execution.total_sec);
  if (run.submittedAt && run.finishedAt) {
    const ms = new Date(run.finishedAt).getTime() - new Date(run.submittedAt).getTime();
    if (Number.isFinite(ms) && ms >= 0) return fmtSec(Math.round(ms / 100) / 10);
  }
  return DASH;
}

/**
 * Вкладка «Служебное»: всё, что нужно, чтобы понять, ЧТО именно прочитал RD
 * и сколько на это ушло: прогон, файлы (сверка sha256), листы, выполнение.
 * Нет блока у RD — блок не показываем; нет значения — «—».
 */
export function RdServiceTab({
  run,
  status,
  result,
}: {
  run: RdRunDetail;
  status: RdParsedStatus;
  /** `null` — прогон без результата (ошибка, отмена): показываем то, что есть в статусе. */
  result: RdParsedResult | null;
}) {
  const execution = result?.execution ?? status.execution;
  const fileRows = useMemo(() => buildRdFileRows(run, status, result), [run, status, result]);
  const fileNames = useMemo(() => {
    const m = new Map<number, string>();
    for (const r of fileRows) if (r.name) m.set(r.fileIndex, r.name);
    return m;
  }, [fileRows]);

  const errorCode = run.errorCode ?? status.error?.code ?? null;
  const errorMessage = run.errorMessage ?? status.error?.message ?? null;
  // Одно и то же предупреждение бывает и у результата, и у статуса — статусные помечаем.
  const warnings = [
    ...(result?.warnings.service ?? []),
    ...status.warnings.map((w) => `В статусе RD: ${w}`),
  ];
  const pages = result?.pages ?? null;

  return (
    <div>
      {warnings.length > 0 && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 16 }}
          message="Часть служебных данных не разобралась"
          description={
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {warnings.map((w, i) => (
                <li key={`${i}:${w}`}>{w}</li>
              ))}
            </ul>
          }
        />
      )}

      <Section title="Прогон">
        <Descriptions bordered size="small" column={{ xs: 1, md: 2 }}>
          <Descriptions.Item label="Наш external_request_id">
            <span style={MONO}>{run.externalRequestId}</span>
          </Descriptions.Item>
          <Descriptions.Item label="request_id у RD">
            <span style={MONO}>{orDash(run.rdRequestId ?? result?.requestId)}</span>
          </Descriptions.Item>
          <Descriptions.Item label="Состояние">
            {rdStateLabel(run.rdState ?? status.state)}
          </Descriptions.Item>
          <Descriptions.Item label="Тип документа">
            {orDash(result?.documentType ?? status.documentType)}
          </Descriptions.Item>
          <Descriptions.Item label="Версия схемы">
            {orDash(result?.schemaVersion)}
          </Descriptions.Item>
          <Descriptions.Item label="Отправлено">{fmtDateTime(run.submittedAt)}</Descriptions.Item>
          <Descriptions.Item label="Готово">{fmtDateTime(run.finishedAt)}</Descriptions.Item>
          <Descriptions.Item label="Сколько шло">{durationText(run, execution)}</Descriptions.Item>
          <Descriptions.Item label="X-Request-ID" span="filled">
            <span style={MONO}>{orDash(run.lastXRequestId)}</span>
          </Descriptions.Item>
          {(errorCode || errorMessage) && (
            <Descriptions.Item label="Ошибка" span="filled">
              {errorCode && <div>{rdErrorLabel(errorCode)}</div>}
              {errorMessage && <div>{errorMessage}</div>}
            </Descriptions.Item>
          )}
        </Descriptions>
      </Section>

      {fileRows.length > 0 && (
        <Section title="Файлы">
          <FilesTable rows={fileRows} />
        </Section>
      )}

      {pages && (
        <Section title="Листы">
          <Typography.Paragraph>
            Листов всего: {orDash(pages.total)}. {failedPagesText(pages.failed)}
          </Typography.Paragraph>
          {pages.items && pages.items.length > 0 && (
            <PagesTable items={pages.items} fileNames={fileNames} />
          )}
        </Section>
      )}

      {execution && (
        <Section title="Выполнение">
          <RdExecutionBlock execution={execution} />
        </Section>
      )}
    </div>
  );
}
