import { useMemo, type CSSProperties, type ReactNode } from 'react';
import { Alert, Descriptions, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import type { RdOcrRequest, RdOrExtraction, RdRunDetail } from '@matcheck/contracts';
import {
  DASH,
  fmtBytes,
  fmtDateTime,
  fmtMs,
  fmtTokens,
  fmtUsd,
  rdAttemptPageOcrLabel,
  rdErrorDetail,
  rdErrorLabel,
  rdPageReasonLabel,
  rdPageStatusLabel,
  rdStateLabel,
} from './rdLabels';
import { RdHash } from './RdHash';
import { attemptStateText } from './rdProgress';
import {
  parseAttemptPages,
  parseRdStatus,
  sequencePages,
  type RdAttemptPages,
  type RdParsedOcrFile,
  type RdParsedRunResult,
  type RdSeqPage,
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

/** Сколько шёл прогон по нашим отметкам: от отправки до завершения. */
function durationText(run: RdRunDetail): string {
  if (run.submittedAt && run.finishedAt) {
    const ms = new Date(run.finishedAt).getTime() - new Date(run.submittedAt).getTime();
    if (Number.isFinite(ms) && ms >= 0) return fmtMs(ms);
  }
  return DASH;
}

// ───────────────────────────── заявки по файлам ─────────────────────────────

interface RequestRow {
  req: RdOcrRequest;
  name: string;
  ourSha: string | null;
  rdSha: string | null;
  file: RdParsedOcrFile | null;
}

function shaTag(row: RequestRow) {
  if (!row.ourSha || !row.rdSha) return <Tag>RD не сообщил</Tag>;
  return row.ourSha.toLowerCase() === row.rdSha.toLowerCase() ? (
    <Tag color="green">совпадает</Tag>
  ) : (
    <Tag color="red">НЕ совпадает</Tag>
  );
}

function RequestsTable({ run, files }: { run: RdRunDetail; files: Map<number, RdParsedOcrFile> }) {
  const rows = useMemo<RequestRow[]>(() => {
    const ours = new Map(run.files.map((f) => [f.fileIndex, f]));
    return run.ocrRequests.map((req) => {
      const our = ours.get(req.fileIndex);
      return {
        req,
        name: our?.name ?? `файл №${req.fileIndex + 1}`,
        ourSha: our?.sha256 ?? null,
        rdSha: parseRdStatus(req.lastStatus).file?.sha256 ?? null,
        file: files.get(req.fileIndex) ?? null,
      };
    });
  }, [run.files, run.ocrRequests, files]);

  const columns: ColumnsType<RequestRow> = [
    { title: '№', key: 'n', render: (_, r) => r.req.fileIndex + 1 },
    { title: 'Файл', key: 'name', render: (_, r) => r.name },
    {
      // Ключ, с которым заявка файла реально ушла в RD (`<префикс прогона>:f<N>`).
      title: 'external_request_id',
      key: 'ext',
      render: (_, r) => <span style={MONO}>{r.req.externalRequestId}</span>,
    },
    {
      title: 'request_id у RD',
      key: 'rid',
      render: (_, r) => <span style={MONO}>{orDash(r.req.rdRequestId)}</span>,
    },
    {
      title: 'X-Request-ID',
      key: 'xrid',
      render: (_, r) => <span style={MONO}>{orDash(r.req.lastXRequestId)}</span>,
    },
    {
      title: 'Состояние',
      key: 'state',
      render: (_, r) =>
        r.req.rdState
          ? rdStateLabel(r.req.rdState)
          : r.req.phase === 'pending'
            ? 'не отправлена'
            : DASH,
    },
    { title: 'sha256 у нас', key: 'ourSha', render: (_, r) => <RdHash value={r.ourSha} /> },
    { title: 'sha256 у RD', key: 'rdSha', render: (_, r) => <RdHash value={r.rdSha} /> },
    { title: 'Совпадает', key: 'match', render: (_, r) => shaTag(r) },
    {
      title: 'Модель RD (model_id)',
      key: 'model',
      render: (_, r) => <span style={MONO}>{orDash(r.file?.recognition?.modelId)}</span>,
    },
    {
      title: 'Профиль промта (prompt_profile_id)',
      key: 'profile',
      render: (_, r) => <span style={MONO}>{orDash(r.file?.recognition?.promptProfileId)}</span>,
    },
    {
      title: 'Ошибка',
      key: 'err',
      render: (_, r) => {
        // Текст сервера — только если он что-то добавляет к подписи кода (без повтора).
        const detail = rdErrorDetail(r.req.errorCode, r.req.errorMessage);
        return r.req.errorCode || detail ? (
          <div>
            {r.req.errorCode && <div>{rdErrorLabel(r.req.errorCode)}</div>}
            {detail && <div>{detail}</div>}
          </div>
        ) : (
          DASH
        );
      },
    },
  ];
  return (
    <Table
      size="small"
      pagination={false}
      scroll={{ x: 'max-content' }}
      rowKey={(r) => r.req.fileIndex}
      dataSource={rows}
      columns={columns}
    />
  );
}

// ───────────────────────────── листы RD ─────────────────────────────

function executorsText(p: RdSeqPage['page']): string {
  if (p.executors.length === 0) return DASH;
  return p.executors
    .map((e) => `${orDash(e.phase)}: ${orDash(e.kind)} @ ${orDash(e.endpointId)}`)
    .join('; ');
}

function PagesTable({ pages, names }: { pages: RdSeqPage[]; names: Map<number, string> }) {
  const columns: ColumnsType<RdSeqPage> = [
    { title: 'Лист', key: 'no', render: (_, r) => r.seqNo },
    {
      title: 'Файл',
      key: 'file',
      render: (_, r) =>
        `${r.fileIndex + 1}: ${names.get(r.fileIndex) ?? DASH}, лист ${r.page.pageIndex + 1}`,
    },
    { title: 'Статус', key: 'status', render: (_, r) => rdPageStatusLabel(r.page.status) },
    { title: 'Пустой', key: 'blank', render: (_, r) => yesNo(r.page.blank) },
    { title: 'Причина', key: 'reason', render: (_, r) => rdPageReasonLabel(r.page.reason) },
    { title: 'Исполнители', key: 'exec', render: (_, r) => executorsText(r.page) },
  ];
  return (
    <Table
      size="small"
      pagination={false}
      scroll={{ x: 'max-content' }}
      rowKey="seqNo"
      dataSource={pages}
      columns={columns}
    />
  );
}

// ───────────────────────────── попытки извлечения ─────────────────────────────

function AttemptDetails({ attempt }: { attempt: RdOrExtraction }) {
  const parsed = useMemo(() => parseAttemptPages(attempt.pages), [attempt.pages]);
  return (
    <div>
      {attempt.errorMessage && (
        <Alert
          style={{ marginBottom: 8 }}
          type="error"
          showIcon
          message={attempt.errorCode ? rdErrorLabel(attempt.errorCode) : 'Ошибка попытки'}
          description={attempt.errorMessage}
        />
      )}
      {parsed.kind === 'none' && (
        <Typography.Text type="secondary">Метки листов у попытки нет.</Typography.Text>
      )}
      {parsed.kind === 'unsupported' && (
        <div>
          <Alert
            style={{ marginBottom: 8 }}
            type="warning"
            showIcon
            message={`Метка листов другой версии${parsed.version ? ` (v=${parsed.version})` : ''}: разбор отключён, показан JSON.`}
          />
          <pre
            aria-label="JSON метки листов"
            style={{ ...MONO, margin: 0, whiteSpace: 'pre-wrap' }}
          >
            {JSON.stringify(attempt.pages, null, 2)}
          </pre>
        </div>
      )}
      {parsed.kind === 'ok' && <AttemptPagesView pages={parsed.value} />}
    </div>
  );
}

function fitText(fit: RdAttemptPages['payloadFit']): string {
  if (!fit) return 'без сжатия: тело влезло как есть';
  return `JPEG, качество ${orDash(fit.quality)}, масштаб ${orDash(fit.scale)}`;
}

function AttemptPagesView({ pages }: { pages: RdAttemptPages }) {
  return (
    <div>
      {pages.warnings.length > 0 && (
        <Alert
          style={{ marginBottom: 8 }}
          type="warning"
          showIcon
          message="Метка листов разобралась не целиком"
          description={
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {pages.warnings.map((w, i) => (
                <li key={`${i}:${w}`}>{w}</li>
              ))}
            </ul>
          }
        />
      )}
      {pages.ocrMismatch.length > 0 && (
        <Alert
          style={{ marginBottom: 8 }}
          type="warning"
          showIcon
          message="Число листов OCR не совпало с отрисованными"
          description={
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {pages.ocrMismatch.map((m, i) => (
                <li key={`${i}:${m.fileIndex}`}>
                  {`Файл ${m.fileIndex === null ? DASH : m.fileIndex + 1}: отрисовано листов ${orDash(m.rendered)}, в OCR ${orDash(m.ocr)}`}
                </li>
              ))}
            </ul>
          }
        />
      )}
      <Descriptions bordered size="small" column={{ xs: 1, md: 2 }} style={{ marginBottom: 8 }}>
        <Descriptions.Item label="Тело запроса к модели">
          {fmtBytes(pages.bodyBytes)}
        </Descriptions.Item>
        <Descriptions.Item label="Ступень сжатия картинок">
          {fitText(pages.payloadFit)}
        </Descriptions.Item>
      </Descriptions>

      <div style={{ marginBottom: 8 }}>
        <Typography.Text strong>Файлы</Typography.Text>
        <Table
          size="small"
          pagination={false}
          scroll={{ x: 'max-content' }}
          rowKey="key"
          dataSource={pages.files.map((f, key) => ({ ...f, key }))}
          columns={[
            {
              title: '№',
              key: 'n',
              render: (_, f) => (f.fileIndex === null ? DASH : f.fileIndex + 1),
            },
            { title: 'Имя', key: 'name', render: (_, f) => orDash(f.name) },
            { title: 'Листов по составу', key: 'c', render: (_, f) => orDash(f.composedPages) },
            { title: 'Отрисовано', key: 'r', render: (_, f) => orDash(f.renderedPages) },
            { title: 'Листов в OCR', key: 'o', render: (_, f) => orDash(f.ocrPages) },
          ]}
        />
      </div>

      <div style={{ marginBottom: 8 }}>
        <Typography.Text strong>Листы, ушедшие в модель</Typography.Text>
        <Table
          size="small"
          pagination={false}
          scroll={{ x: 'max-content' }}
          rowKey="key"
          dataSource={pages.pages.map((p, key) => ({ ...p, key }))}
          columns={[
            { title: 'Лист', key: 'no', render: (_, p) => orDash(p.no) },
            {
              title: 'Файл',
              key: 'file',
              render: (_, p) =>
                `${p.fileIndex === null ? DASH : p.fileIndex + 1}, лист ${orDash(p.pageInFile)}`,
            },
            {
              title: 'Размер',
              key: 'size',
              render: (_, p) =>
                p.width !== null && p.height !== null ? `${p.width}×${p.height}` : DASH,
            },
            { title: 'DPI', key: 'dpi', render: (_, p) => orDash(p.dpi) },
            { title: 'PNG', key: 'bytes', render: (_, p) => fmtBytes(p.bytes) },
            { title: 'Текст OCR', key: 'ocr', render: (_, p) => rdAttemptPageOcrLabel(p.ocr) },
            { title: 'Причина', key: 'why', render: (_, p) => rdPageReasonLabel(p.ocrReason) },
          ]}
        />
      </div>

      <div>
        <Typography.Text strong>Попытки модели</Typography.Text>
        <Table
          size="small"
          pagination={false}
          scroll={{ x: 'max-content' }}
          rowKey="key"
          dataSource={pages.attempts.map((a, key) => ({ ...a, key }))}
          columns={[
            { title: '№', key: 'n', render: (_, a) => orDash(a.attemptNo) },
            { title: 'HTTP', key: 'http', render: (_, a) => orDash(a.httpStatus) },
            {
              title: 'Завершение (finish_reason)',
              key: 'fr',
              render: (_, a) => orDash(a.finishReason),
            },
            { title: 'Время', key: 't', render: (_, a) => fmtMs(a.latencyMs) },
            {
              title: 'Токены (вход / выход / рассуждения)',
              key: 'tok',
              render: (_, a) =>
                `${fmtTokens(a.promptTokens)} / ${fmtTokens(a.completionTokens)} / ${fmtTokens(a.reasoningTokens)}`,
            },
            { title: 'Стоимость', key: 'cost', render: (_, a) => fmtUsd(a.costUsd) },
            {
              title: 'Ошибка',
              key: 'err',
              render: (_, a) => (a.errorCode ? rdErrorLabel(a.errorCode) : DASH),
            },
          ]}
        />
      </div>
    </div>
  );
}

function AttemptsTable({ attempts }: { attempts: readonly RdOrExtraction[] }) {
  const columns: ColumnsType<RdOrExtraction> = [
    { title: '№', key: 'n', render: (_, a) => a.attemptNo },
    {
      title: 'Итог',
      key: 'state',
      render: (_, a) => {
        const text = attemptStateText(a);
        const color =
          text === 'готово'
            ? 'green'
            : text === 'идёт'
              ? 'processing'
              : text === 'оборвана'
                ? 'orange'
                : 'red';
        return <Tag color={color}>{text}</Tag>;
      },
    },
    {
      title: 'Модель',
      key: 'model',
      render: (_, a) => <span style={MONO}>{orDash(a.model)}</span>,
    },
    { title: 'Промт', key: 'prompt', render: (_, a) => orDash(a.promptDocKind) },
    { title: 'Токены: вход', key: 'in', render: (_, a) => fmtTokens(a.promptTokens) },
    { title: 'Токены: выход', key: 'out', render: (_, a) => fmtTokens(a.completionTokens) },
    { title: 'Токены: рассуждения', key: 'rs', render: (_, a) => fmtTokens(a.reasoningTokens) },
    { title: 'Время', key: 't', render: (_, a) => fmtMs(a.latencyMs) },
    { title: 'Стоимость', key: 'cost', render: (_, a) => fmtUsd(a.costUsd) },
    { title: 'Завершение (finish_reason)', key: 'fr', render: (_, a) => orDash(a.finishReason) },
    {
      title: 'Ошибка',
      key: 'err',
      render: (_, a) => (a.errorCode ? rdErrorLabel(a.errorCode) : DASH),
    },
    { title: 'Запущена', key: 'started', render: (_, a) => fmtDateTime(a.startedAt) },
  ];
  return (
    <Table<RdOrExtraction>
      size="small"
      pagination={false}
      scroll={{ x: 'max-content' }}
      rowKey="attemptNo"
      dataSource={[...attempts]}
      columns={columns}
      expandable={{ expandedRowRender: (a) => <AttemptDetails attempt={a} /> }}
    />
  );
}

// ───────────────────────────── вкладка ─────────────────────────────

/**
 * Вкладка «Служебное»: всё, что нужно, чтобы понять, ЧТО именно прочитал RD и что потом
 * вернула модель: прогон; заявки по файлам (request_id, X-Request-ID, состояние, sha256 у нас
 * и у RD, модель и профиль промта из результата); листы (сквозной номер, файл, status, blank,
 * reason, исполнители); попытки извлечения (модель, промт, токены, время, стоимость,
 * finish_reason, ошибка; в раскрытии — листы, расхождения, ступень сжатия, попытки модели).
 * Нет блока — «—» или пометка, а не ноль.
 */
export function RdServiceTab({
  run,
  parsed,
}: {
  run: RdRunDetail;
  /** `null` — результата OCR нет ни у одного файла (ошибка, отмена): листов не показываем. */
  parsed: RdParsedRunResult | null;
}) {
  const files = useMemo(
    () => new Map((parsed?.files ?? []).map((f) => [f.fileIndex, f])),
    [parsed],
  );
  const names = useMemo(() => new Map(run.files.map((f) => [f.fileIndex, f.name])), [run.files]);
  const fallback = useMemo(
    () => new Map(run.files.map((f) => [f.fileIndex, f.pages.length])),
    [run.files],
  );
  const seq = useMemo(() => sequencePages(parsed?.files ?? [], fallback), [parsed, fallback]);

  // Предупреждения разбора результата по файлам и статусов.
  const warnings = useMemo(() => {
    const out: string[] = [];
    for (const f of parsed?.files ?? []) {
      for (const w of f.warnings) out.push(`Файл ${f.fileIndex + 1}: ${w}`);
      if (f.raw !== null && !f.isV1) {
        out.push(
          `Файл ${f.fileIndex + 1}: ${
            f.schemaVersion ? `версия схемы ${f.schemaVersion}, не v1` : 'результат не разобрался'
          } — смотрите вкладку JSON.`,
        );
      }
    }
    for (const r of run.ocrRequests) {
      for (const w of parseRdStatus(r.lastStatus).warnings) {
        out.push(`Файл ${r.fileIndex + 1}, статус RD: ${w}`);
      }
    }
    return out;
  }, [parsed, run.ocrRequests]);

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
          <Descriptions.Item label="Префикс ключей заявок" span="filled">
            <span style={MONO}>{run.externalRequestId}</span>
          </Descriptions.Item>
          <Descriptions.Item label="Состояние">{rdStateLabel(run.rdState)}</Descriptions.Item>
          <Descriptions.Item label="Файлов">{run.ocrRequests.length}</Descriptions.Item>
          <Descriptions.Item label="Отправлено">{fmtDateTime(run.submittedAt)}</Descriptions.Item>
          <Descriptions.Item label="Готово">{fmtDateTime(run.finishedAt)}</Descriptions.Item>
          <Descriptions.Item label="Сколько шло">{durationText(run)}</Descriptions.Item>
          <Descriptions.Item label="OCR готов к извлечению">
            {yesNo(run.ocrReady)}
          </Descriptions.Item>
          {(run.errorCode || run.errorMessage) && (
            <Descriptions.Item label="Ошибка" span="filled">
              {run.errorCode && <div>{rdErrorLabel(run.errorCode)}</div>}
              {run.errorMessage && <div>{run.errorMessage}</div>}
            </Descriptions.Item>
          )}
        </Descriptions>
      </Section>

      <Section title="Заявки по файлам">
        <RequestsTable run={run} files={files} />
      </Section>

      {parsed && seq.pages.length > 0 && (
        <Section title="Листы">
          <Typography.Paragraph>{`Листов всего: ${seq.pages.length}.`}</Typography.Paragraph>
          <PagesTable pages={seq.pages} names={names} />
        </Section>
      )}

      <Section title="Извлечение OpenRouter: попытки">
        {run.extractions.length === 0 ? (
          <Typography.Text type="secondary">Попыток извлечения не было.</Typography.Text>
        ) : (
          <AttemptsTable attempts={run.extractions} />
        )}
      </Section>
    </div>
  );
}
