import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Alert,
  Button,
  Card,
  Segmented,
  Space,
  Statistic,
  Table,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import type {
  UpdCategorizationLineCounts,
  UpdCategorizationStats,
  UpdCategorizationStatsDocument,
  UpdCategorizationStatsFilter,
} from '@matcheck/contracts';
import { api } from '../../services/api';
import { operationCardUrl } from '../../shared/listMemory';
import { formatDateTimeRu, formatIsoDayRu } from '../../shared/utils/formatRu';

/** Как часто перечитывать сводку, пока блок открыт: тестовый запуск смотрят «вживую». */
export const AUTO_UPD_STATS_REFRESH_MS = 30_000;
export const AUTO_UPD_STATS_KEY = ['admin', 'upd-categorization-stats'] as const;

const DOC_STATUS: Record<
  UpdCategorizationStatsDocument['status'],
  { label: string; color: string }
> = {
  pending: { label: 'ждёт', color: 'blue' },
  running: { label: 'идёт', color: 'processing' },
  done: { label: 'готово', color: 'green' },
  failed: { label: 'сбой', color: 'red' },
  skipped: { label: 'пропущен', color: 'default' },
};

/** Строки по статусам — те же слова и цвета, что в столбце «Категория» карточки приёмки. */
const LINE_STATUS: { key: keyof UpdCategorizationLineCounts; label: string; color: string }[] = [
  { key: 'classified', label: 'уверенно', color: 'green' },
  { key: 'lowConfidence', label: 'низкая уверенность', color: 'gold' },
  { key: 'unclassified', label: 'не определена', color: 'default' },
  { key: 'service', label: 'услуга', color: 'cyan' },
  { key: 'failed', label: 'сбой', color: 'red' },
];

const SOURCE_LABEL: Record<string, string> = {
  diadoc: 'ЭДО · Диадок',
  sbis: 'ЭДО · СБИС',
  manual_xml: 'загружена вручную (XML)',
  manual_pdf: 'загружена вручную (PDF)',
  edo_diadoc: 'карточка Диадока',
};

function sourceLabel(d: UpdCategorizationStatsDocument): string {
  if (d.provider && SOURCE_LABEL[d.provider]) return SOURCE_LABEL[d.provider]!;
  return d.kind === 'edo' ? 'ЭДО' : 'загружена';
}

const fmtUsd = (v: number) => `$${v.toFixed(4)}`;

function LineTags({ lines }: { lines: UpdCategorizationLineCounts }) {
  const shown = LINE_STATUS.filter((s) => lines[s.key] > 0);
  if (shown.length === 0) return <Typography.Text type="secondary">—</Typography.Text>;
  return (
    <Space size={[4, 4]} wrap>
      {shown.map((s) => (
        <Tag key={s.key} color={s.color} style={{ marginInlineEnd: 0 }}>
          {lines[s.key]} {s.label}
        </Tag>
      ))}
    </Space>
  );
}

function StatusTag({ doc }: { doc: UpdCategorizationStatsDocument }) {
  const s = DOC_STATUS[doc.status];
  const hint = [
    doc.lastErrorCode ? `код: ${doc.lastErrorCode}` : null,
    doc.attempts > 0 ? `попыток: ${doc.attempts}` : null,
    doc.finishedAt ? `закрыт ${formatDateTimeRu(doc.finishedAt)}` : null,
  ]
    .filter(Boolean)
    .join(' · ');
  const tag = <Tag color={s.color}>{s.label}</Tag>;
  return hint ? <Tooltip title={hint}>{tag}</Tooltip> : tag;
}

/**
 * Блок admin «Автокатегоризация УПД — тестовый запуск» на странице «Настройки»: сводка очереди
 * (`GET /admin/upd-categorization/stats`) — документы по состояниям, строки по итогам, вызовы и
 * стоимость — и последние документы со ссылками на их приёмки (открываются в новой вкладке:
 * список остаётся под рукой). Фильтр «Требуют внимания» — сбой документа или строки с низкой
 * уверенностью / без категории / в сбое. Сводка перечитывается раз в 30 с. Только чтение.
 */
export function AutoUpdStatsCard() {
  const [filter, setFilter] = useState<UpdCategorizationStatsFilter>('all');
  const q = useQuery({
    queryKey: [...AUTO_UPD_STATS_KEY, filter],
    queryFn: () =>
      api.get<UpdCategorizationStats>(`/admin/upd-categorization/stats?filter=${filter}`),
    refetchInterval: AUTO_UPD_STATS_REFRESH_MS,
  });
  const s = q.data;

  const columns = [
    {
      title: 'В очереди с',
      dataIndex: 'enrolledAt',
      width: 150,
      render: (v: string) => formatDateTimeRu(v),
    },
    {
      title: 'УПД',
      key: 'doc',
      render: (_: unknown, d: UpdCategorizationStatsDocument) => (
        <div>
          <div>
            № {d.documentNumber ?? 'без номера'}
            {d.documentDate ? ` от ${formatIsoDayRu(d.documentDate)}` : ''}
          </div>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {sourceLabel(d)}
            {d.supplierName ? ` · ${d.supplierName}` : ''}
          </Typography.Text>
        </div>
      ),
    },
    {
      title: 'Состояние',
      key: 'status',
      width: 110,
      render: (_: unknown, d: UpdCategorizationStatsDocument) => <StatusTag doc={d} />,
    },
    {
      title: 'Строки',
      key: 'lines',
      render: (_: unknown, d: UpdCategorizationStatsDocument) => <LineTags lines={d.lines} />,
    },
    {
      title: 'Приёмка',
      key: 'deliveries',
      width: 130,
      render: (_: unknown, d: UpdCategorizationStatsDocument) =>
        d.deliveries.length === 0 ? (
          <Typography.Text type="secondary">нет привязки</Typography.Text>
        ) : (
          <Space direction="vertical" size={0}>
            {d.deliveries.map((dl) => (
              <Link
                key={dl.id}
                to={operationCardUrl('delivery', dl.id)}
                target="_blank"
                rel="noopener noreferrer"
              >
                Приёмка {dl.displayId}
              </Link>
            ))}
          </Space>
        ),
    },
  ];

  return (
    <Card
      title="Автокатегоризация УПД — тестовый запуск"
      size="small"
      extra={
        <Button
          size="small"
          icon={<ReloadOutlined />}
          loading={q.isFetching}
          onClick={() => void q.refetch()}
        >
          Обновить
        </Button>
      }
    >
      {q.isError && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 12 }}
          message={q.error instanceof Error ? q.error.message : 'Сводка не загрузилась'}
        />
      )}
      {s && (
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Typography.Text type="secondary">
            {s.enabled ? <Tag color="green">включена</Tag> : <Tag>выключена</Tag>}
            {s.since
              ? `Новые УПД — полученные или загруженные с ${formatDateTimeRu(s.since)}.`
              : 'Функцию ещё не включали.'}
            {s.lastFinishedAt
              ? ` Последний документ закрыт ${formatDateTimeRu(s.lastFinishedAt)}.`
              : ''}{' '}
            Обновляется раз в 30 с.
          </Typography.Text>

          <div>
            <Typography.Text strong>Документы</Typography.Text>
            <Space size={[32, 8]} wrap style={{ display: 'flex', marginTop: 4 }}>
              <Tooltip title="Новые привязанные УПД, которые фоновая задача ещё не взяла (при выключенной функции копятся здесь)">
                <Statistic title="ещё не в очереди" value={s.documents.notEnrolled} />
              </Tooltip>
              <Statistic title="ждут / идут" value={s.documents.pending + s.documents.running} />
              <Statistic title="готово" value={s.documents.done} />
              <Statistic
                title="сбой"
                value={s.documents.failed}
                valueStyle={s.documents.failed > 0 ? { color: '#cf1322' } : undefined}
              />
              <Statistic title="пропущено" value={s.documents.skipped} />
            </Space>
          </div>

          <div>
            <Typography.Text strong>Строки</Typography.Text>
            <Space size={[32, 8]} wrap style={{ display: 'flex', marginTop: 4 }}>
              {LINE_STATUS.map((st) => (
                <Statistic key={st.key} title={st.label} value={s.lines[st.key]} />
              ))}
            </Space>
          </div>

          <div>
            <Typography.Text strong>Затраты</Typography.Text>
            <Space size={[32, 8]} wrap style={{ display: 'flex', marginTop: 4 }}>
              <Statistic title="вызовов модели" value={s.calls} />
              <Statistic title="входных токенов" value={s.inputTokens} />
              <Statistic title="стоимость" value={fmtUsd(s.costUsd)} />
            </Space>
          </div>

          <Space wrap>
            <Segmented<UpdCategorizationStatsFilter>
              value={filter}
              onChange={setFilter}
              options={[
                { label: 'Все', value: 'all' },
                { label: 'Требуют внимания', value: 'attention' },
              ]}
            />
            <Typography.Text type="secondary">
              Показано {s.recent.length} из {s.total}, новые сверху
            </Typography.Text>
          </Space>
          <Table<UpdCategorizationStatsDocument>
            size="small"
            rowKey="docKey"
            pagination={false}
            scroll={{ x: 760 }}
            columns={columns}
            dataSource={s.recent}
            locale={{
              emptyText:
                filter === 'attention' ? 'Документов, требующих внимания, нет' : 'Очередь пуста',
            }}
          />
        </Space>
      )}
      {!s && !q.isError && <Typography.Text type="secondary">Загрузка…</Typography.Text>}
    </Card>
  );
}
