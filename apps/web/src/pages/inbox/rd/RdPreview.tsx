import { useMemo } from 'react';
import { Alert, Button, Descriptions, Popconfirm, Space, Spin, Table, Typography } from 'antd';
import { CheckCircleFilled, CloseCircleFilled, ExclamationCircleFilled } from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import type { RdCheck, RdFile, RdRunDetail } from '@matcheck/contracts';
import { DASH, fmtBytes, fmtPages, rdDocKindLabel, rdFileMethodLabel } from './rdLabels';
import { extractionReasonText } from './RdExtractionRow';
import { RdHash } from './RdHash';

const MONO = {
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
  fontSize: 12,
  wordBreak: 'break-all',
} as const;

/** Тело запроса с отступами для чтения; содержимое не меняется (байты уйдут из исходной строки). */
export function prettyRequestBody(body: string): string {
  try {
    return JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    return body;
  }
}

function CheckIcon({ check }: { check: RdCheck }) {
  if (check.ok) return <CheckCircleFilled style={{ color: '#52c41a' }} aria-label="пройдена" />;
  if (check.severity === 'warn') {
    return <ExclamationCircleFilled style={{ color: '#faad14' }} aria-label="предупреждение" />;
  }
  return <CloseCircleFilled style={{ color: '#ff4d4f' }} aria-label="не пройдена" />;
}

const FILE_COLUMNS: ColumnsType<RdFile> = [
  { title: '№', key: 'n', render: (_, f) => f.fileIndex + 1 },
  { title: 'Имя', key: 'name', render: (_, f) => f.name },
  {
    title: 'Вложение',
    key: 'att',
    render: (_, f) => <span style={MONO}>{f.attachmentId.slice(0, 8)}</span>,
  },
  { title: 'Листы', key: 'pages', render: (_, f) => fmtPages(f.pages) },
  { title: 'Как собран', key: 'method', render: (_, f) => rdFileMethodLabel(f.method) },
  { title: 'Тип', key: 'mime', render: (_, f) => f.mime },
  { title: 'Размер', key: 'size', render: (_, f) => fmtBytes(f.size) },
  {
    title: 'sha256',
    key: 'sha',
    render: (_, f) => <RdHash value={f.sha256} />,
  },
];

/**
 * Блок «Извлечение» превью: вид документа → промт (`upd` / `m15`), модель из настройки, листов
 * не больше предела. Не проходит — причина; отправить OCR при этом можно, извлечения не будет.
 */
function ExtractionBlock({ run }: { run: RdRunDetail }) {
  const v = run.extraction;
  return (
    <div>
      <Typography.Title level={5} style={{ marginTop: 0 }}>
        Извлечение (OpenRouter)
      </Typography.Title>
      <Descriptions bordered size="small" column={{ xs: 1, md: 2 }}>
        <Descriptions.Item label="Вид документа">{rdDocKindLabel(v.docKind)}</Descriptions.Item>
        <Descriptions.Item label="Промт">
          {v.promptDocKind ? <span style={MONO}>{v.promptDocKind}</span> : 'нет'}
        </Descriptions.Item>
        <Descriptions.Item label="Модель">
          <span style={MONO}>{v.model}</span>
        </Descriptions.Item>
        <Descriptions.Item label="Листов">
          {`${v.pageCount}, максимум ${v.maxPages}`}
        </Descriptions.Item>
      </Descriptions>
      {v.available ? (
        <Alert
          style={{ marginTop: 8 }}
          type="success"
          showIcon
          message="Когда RD вернёт текст по всем файлам, окно само запустит извлечение"
        />
      ) : (
        <Alert
          style={{ marginTop: 8 }}
          type="warning"
          showIcon
          message={`Извлечение недоступно: ${extractionReasonText(v)}`}
          description="Отправить файлы в RD при этом можно: текст OCR будет доступен для просмотра."
        />
      )}
    </div>
  );
}

/** Одно тело `POST /requests` готовой строкой; отступы добавлены только для чтения. */
function RequestBody({ index, name, body }: { index: number; name: string; body: string }) {
  const pretty = useMemo(() => prettyRequestBody(body), [body]);
  return (
    <div style={{ marginBottom: 12 }}>
      <Typography.Text strong>{`Файл ${index + 1}: ${name}`}</Typography.Text>
      <pre
        aria-label={`Тело запроса, файл ${index + 1}`}
        style={{
          margin: '4px 0 0',
          padding: 8,
          background: '#fafafa',
          borderRadius: 4,
          fontSize: 12,
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
          maxHeight: 360,
          overflow: 'auto',
        }}
      >
        {pretty}
      </pre>
    </div>
  );
}

/**
 * Превью запроса (только чтение): куда уйдёт, из каких файлов собрано, что показали проверки
 * по `capabilities` (по каждому файлу), тело `POST` каждого файла готовой строкой (RD OCR v1:
 * заявка на файл) и блок «Извлечение». Токена и ссылки загрузки здесь нет и быть не может —
 * сервер их не отдаёт.
 */
export function RdPreview({
  run,
  rdAvailable,
  sending,
  rebuilding,
  deleting,
  onSend,
  onRebuild,
  onDelete,
}: {
  run: RdRunDetail;
  /** RD настроен: можно отправлять и пересобирать. Нет — превью только читается, черновик можно удалить. */
  rdAvailable: boolean;
  sending: boolean;
  rebuilding: boolean;
  deleting: boolean;
  onSend: () => void;
  onRebuild: () => void;
  onDelete: () => void;
}) {
  const names = useMemo(() => new Map(run.files.map((f) => [f.fileIndex, f.name])), [run.files]);
  // Отправка из другой вкладки (`sendInProgress`) тоже занимает черновик: пересборка и удаление
  // получили бы заведомый 409.
  const busy = sending || rebuilding || deleting || run.sendInProgress;
  const needsRebuild = run.draftExpired;

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      {run.draftExpired && (
        <Alert
          type="warning"
          showIcon
          message="Черновику больше 24 часов"
          description="Файлы и проверки могли устареть. Пересоберите превью."
        />
      )}
      {run.errorMessage && (
        <Alert
          type="error"
          showIcon
          message="Прошлая отправка не удалась"
          description={run.errorMessage}
        />
      )}

      <Descriptions bordered size="small" column={1}>
        <Descriptions.Item label="Куда">{run.rdHost ?? DASH}</Descriptions.Item>
      </Descriptions>

      <div>
        <Typography.Title level={5} style={{ marginTop: 0 }}>
          Состав файлов
        </Typography.Title>
        {run.files.length === 0 ? (
          <Typography.Text type="secondary">
            Состав не собран{run.sendBlockedReason ? `: ${run.sendBlockedReason}` : ''}
          </Typography.Text>
        ) : (
          <Table
            size="small"
            pagination={false}
            scroll={{ x: true }}
            rowKey="fileIndex"
            dataSource={run.files}
            columns={FILE_COLUMNS}
          />
        )}
      </div>

      <div>
        <Typography.Title level={5} style={{ marginTop: 0 }}>
          Проверки
        </Typography.Title>
        {run.checks.length === 0 ? (
          <Typography.Text type="secondary">Проверок нет.</Typography.Text>
        ) : (
          <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
            {run.checks.map((c, i) => (
              // Блокировки состава идут по одной на файл с одним кодом — код ключом быть не может.
              <li key={`${i}:${c.code}`} style={{ display: 'flex', gap: 8, marginBottom: 4 }}>
                <CheckIcon check={c} />
                <span>{c.message}</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <ExtractionBlock run={run} />

      <div>
        <Typography.Title level={5} style={{ marginTop: 0 }}>
          Тела запросов POST /requests
        </Typography.Title>
        <Typography.Paragraph type="secondary" style={{ marginBottom: 4 }}>
          Каждый файл уходит в RD отдельной заявкой, тело — без изменений; отступы добавлены только
          для чтения.
        </Typography.Paragraph>
        {run.ocrRequests.length === 0 ? (
          <Typography.Text type="secondary">Заявок по файлам нет.</Typography.Text>
        ) : (
          run.ocrRequests.map((r) => (
            <RequestBody
              key={r.fileIndex}
              index={r.fileIndex}
              name={names.get(r.fileIndex) ?? DASH}
              body={r.requestBody}
            />
          ))
        )}
      </div>

      <div>
        <Space wrap>
          {rdAvailable && (
            <Button
              type="primary"
              disabled={!run.canSend || busy}
              loading={sending}
              onClick={onSend}
            >
              Отправить
            </Button>
          )}
          {rdAvailable && (
            <Button
              type={needsRebuild ? 'primary' : 'default'}
              ghost={needsRebuild}
              disabled={busy}
              loading={rebuilding}
              onClick={onRebuild}
            >
              Пересобрать превью
            </Button>
          )}
          <Popconfirm
            title="Удалить черновик?"
            okText="Удалить"
            cancelText="Нет"
            onConfirm={onDelete}
            disabled={busy}
          >
            <Button danger disabled={busy} loading={deleting}>
              Удалить черновик
            </Button>
          </Popconfirm>
        </Space>
        {sending && (
          <div style={{ marginTop: 8 }}>
            <Spin size="small" />{' '}
            <Typography.Text type="secondary">
              Отправляем в RD: загрузка файлов может занять несколько минут. Окно не закрывайте.
            </Typography.Text>
          </div>
        )}
        {rebuilding && (
          <div style={{ marginTop: 8 }}>
            <Spin size="small" />{' '}
            <Typography.Text type="secondary">Собираем превью…</Typography.Text>
          </div>
        )}
        {rdAvailable && !run.canSend && !sending && (
          <Typography.Paragraph type="danger" style={{ marginTop: 8, marginBottom: 0 }}>
            {run.sendInProgress
              ? 'Уже отправляется — дождитесь результата.'
              : `«Отправить» недоступна: ${run.sendBlockedReason ?? 'причина не указана'}`}
          </Typography.Paragraph>
        )}
      </div>
    </Space>
  );
}
