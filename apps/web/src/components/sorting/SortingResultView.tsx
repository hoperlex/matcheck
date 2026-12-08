import { useMemo } from 'react';
import { Alert, Col, Row, Space, Table, Tabs, Tag, Tooltip, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import type { Classification, ClassificationItem } from '@matcheck/contracts';
import { useAuthStore } from '../../stores/auth';
import { JsonBlock } from './JsonBlock';
import { SortingDebugView } from './SortingDebugView';
import {
  DASH,
  STATUS_COLORS,
  STATUS_LABELS,
  STATUS_ORDER,
  fmtDuration,
  fmtInt,
  fmtPercent,
  fmtShare,
  fmtUsd,
  knownNames,
  reasonLabel,
  statusLabel,
  withoutDebug,
} from './sortingLabels';

/**
 * Результат сортировки строк (блок `classification` ответа API): сводка и два блока рядом —
 * JSON ответа с «Копировать» и таблица с сортировкой по заголовкам и фильтром по статусу.
 * На узком экране блоки друг под другом. Таблица строится из того же JSON, что показан слева.
 *
 * У admin — вкладки «Результат» | «Отладка» (сырые вызовы OpenRouter, шорт-листы); у manager
 * вкладок нет. Ничего не сохраняется: компонент только показывает ответ.
 */
export function SortingResultView({ classification }: { classification: Classification }) {
  const role = useAuthStore((s) => s.user?.role ?? null);
  const result = <SortingResultBody classification={classification} />;
  if (role !== 'admin') return result;
  return (
    <Tabs
      items={[
        { key: 'result', label: 'Результат', children: result },
        {
          key: 'debug',
          label: 'Отладка',
          children: <SortingDebugView classification={classification} />,
        },
      ]}
    />
  );
}

function SortingResultBody({ classification }: { classification: Classification }) {
  // В JSON — ответ без `debug`: ровно то, что получает manager; сырьё — во вкладке «Отладка».
  const response = useMemo(() => withoutDebug(classification), [classification]);
  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <SortingSummary classification={classification} />
      {classification.status !== 'ok' && (
        <Alert
          type={classification.status === 'error' ? 'error' : 'warning'}
          showIcon
          message={
            classification.status === 'error'
              ? 'Сортировка не удалась: ни одна строка не получила ответа'
              : 'Часть строк осталась без ответа'
          }
          description={
            classification.error ? (
              <>
                <div>{classification.error.message}</div>
                <Typography.Text type="secondary">{classification.error.code}</Typography.Text>
              </>
            ) : undefined
          }
        />
      )}
      {/* Таблице — больше места: у неё восемь колонок, JSON переносит строки сам. */}
      <Row gutter={[16, 16]}>
        <Col xs={24} lg={10} xl={8}>
          <JsonBlock
            value={response}
            label="JSON ответа сортировки"
            title="JSON"
            maxHeight="60vh"
          />
        </Col>
        <Col xs={24} lg={14} xl={16}>
          <Typography.Text strong style={{ display: 'block', marginBottom: 8 }}>
            Таблица
          </Typography.Text>
          <SortingTable classification={classification} />
        </Col>
      </Row>
    </Space>
  );
}

// ───────────────────────────── сводка ─────────────────────────────

/** Строка-сводка: счёт по статусам и чем сортировали (модели, K, порог, вызовы, цена, время). */
function SortingSummary({ classification: c }: { classification: Classification }) {
  const s = c.summary;
  const counts: { label: string; value: number; color?: string }[] = [
    { label: 'всего', value: s.total },
    { label: STATUS_LABELS.classified, value: s.classified, color: STATUS_COLORS.classified },
    {
      label: STATUS_LABELS.low_confidence,
      value: s.lowConfidence,
      color: STATUS_COLORS.low_confidence,
    },
    { label: STATUS_LABELS.unclassified, value: s.unclassified },
    { label: 'ошибки', value: s.errors, color: s.errors > 0 ? STATUS_COLORS.error : undefined },
  ];
  const facts: [string, string][] = [
    ['модель решений', c.classifier.decisionModel],
    ['эмбеддинги', c.classifier.embeddingModel ?? 'без шорт-листа'],
    ['K', String(c.classifier.shortlistK)],
    ['порог', fmtShare(c.classifier.thresholdLowConfidence)],
    ['вызовов', fmtInt(c.usage.calls)],
    ['токенов', fmtInt(c.usage.inputTokens)],
    ['стоимость', fmtUsd(c.usage.costUsd)],
    ['время', fmtDuration(c.durationMs)],
  ];
  return (
    <div aria-label="Сводка сортировки" role="group">
      <Space wrap size={[4, 4]} style={{ marginBottom: 4 }}>
        {counts.map((x) => (
          <Tag key={x.label} color={x.color} style={{ marginInlineEnd: 0 }}>
            {`${x.label}: ${x.value}`}
          </Tag>
        ))}
      </Space>
      <div>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {facts.map(([k, v], i) => (
            <span key={k}>
              {/* Точка держится за предыдущий факт (неразрывный пробел перед ней): на узком
                  экране строка не начинается с «·». */}
              {i > 0 && '\u00a0· '}
              <span style={{ whiteSpace: 'nowrap' }}>
                {`${k}: `}
                <Typography.Text style={{ fontSize: 12 }}>{v}</Typography.Text>
              </span>
            </span>
          ))}
        </Typography.Text>
      </div>
    </div>
  );
}

// ───────────────────────────── таблица ─────────────────────────────

const byText = (a: string | null | undefined, b: string | null | undefined): number => {
  // Пустое — в конец при сортировке по возрастанию.
  if (!a && !b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  return a.localeCompare(b, 'ru');
};
const byNumber = (a: number | null | undefined, b: number | null | undefined): number => {
  const x = typeof a === 'number' ? a : -1;
  const y = typeof b === 'number' ? b : -1;
  return x - y;
};

/** У категории без подкатегорий `group` и `subgroup` — одна запись: подкатегории нет. */
const ownSubgroup = (r: ClassificationItem) =>
  r.subgroup && r.group && r.subgroup.code === r.group.code ? null : r.subgroup;

/** Длинный текст ячейки переносится, но не уже `minWidth`: на узком экране таблица прокручивается. */
const CELL_TEXT = { display: 'block', minWidth: 140, maxWidth: 280, whiteSpace: 'normal' } as const;

function RefCell({ value }: { value: { code: string; name: string } | null }) {
  if (!value) return <>{DASH}</>;
  return (
    <Tooltip title={`Код: ${value.code}`}>
      <span style={{ ...CELL_TEXT, minWidth: 100, maxWidth: 220 }}>{value.name}</span>
    </Tooltip>
  );
}

function SortingTable({ classification }: { classification: Classification }) {
  const names = useMemo(() => knownNames(classification), [classification]);
  const statusesPresent = useMemo(
    () => new Set(classification.items.map((i) => i.status)),
    [classification],
  );

  const columns: ColumnsType<ClassificationItem> = [
    {
      title: '№',
      key: 'n',
      dataIndex: 'n',
      sorter: (a, b) => a.n - b.n,
      defaultSortOrder: 'ascend',
    },
    {
      title: 'Наименование',
      key: 'text',
      sorter: (a, b) => byText(a.text, b.text),
      render: (_, r) => <span style={CELL_TEXT}>{r.text === '' ? DASH : r.text}</span>,
    },
    {
      title: 'Ед. изм.',
      key: 'unit',
      sorter: (a, b) => byText(a.unit, b.unit),
      render: (_, r) => r.unit ?? DASH,
    },
    {
      title: 'Категория',
      key: 'group',
      sorter: (a, b) => byText(a.group?.name, b.group?.name),
      render: (_, r) => <RefCell value={r.group} />,
    },
    {
      title: 'Подкатегория',
      key: 'subgroup',
      sorter: (a, b) => byText(ownSubgroup(a)?.name, ownSubgroup(b)?.name),
      render: (_, r) => <RefCell value={ownSubgroup(r)} />,
    },
    {
      title: 'Уверенность',
      key: 'confidence',
      align: 'right',
      sorter: (a, b) => byNumber(a.confidence, b.confidence),
      render: (_, r) => fmtPercent(r.confidence),
    },
    {
      title: 'Статус',
      key: 'status',
      sorter: (a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status),
      // Фильтр — только по статусам, которые есть в ответе: пустой пункт ничего не даст.
      filters: STATUS_ORDER.filter((s) => statusesPresent.has(s)).map((s) => ({
        text: STATUS_LABELS[s],
        value: s,
      })),
      onFilter: (value, r) => r.status === value,
      render: (_, r) => {
        const tag = (
          <Tag color={STATUS_COLORS[r.status]} style={{ marginInlineEnd: 0 }}>
            {statusLabel(r.status)}
          </Tag>
        );
        const reason = reasonLabel(r.reason);
        return reason ? <Tooltip title={reason}>{tag}</Tooltip> : tag;
      },
    },
    {
      title: 'Альтернативы',
      key: 'alternatives',
      // По самой вероятной альтернативе; строки без альтернатив — в конце.
      sorter: (a, b) => byNumber(a.alternatives[0]?.confidence, b.alternatives[0]?.confidence),
      render: (_, r) =>
        r.alternatives.length === 0 ? (
          DASH
        ) : (
          <div style={{ minWidth: 120, maxWidth: 240 }}>
            {r.alternatives.map((alt) => {
              const name = names.get(alt.subgroupCode);
              return (
                <div key={alt.subgroupCode}>
                  <Tooltip title={name ? `Код: ${alt.subgroupCode}` : undefined}>
                    <span>{name ?? alt.subgroupCode}</span>
                  </Tooltip>{' '}
                  <Typography.Text type="secondary">{fmtPercent(alt.confidence)}</Typography.Text>
                </div>
              );
            })}
          </div>
        ),
    },
  ];

  return (
    <Table<ClassificationItem>
      size="small"
      rowKey="rowKey"
      columns={columns}
      dataSource={classification.items}
      pagination={{ pageSize: 50, hideOnSinglePage: true, showSizeChanger: false }}
      locale={{ emptyText: 'Строк нет' }}
      // Колонки сжимаются до своих минимумов (текст переносится), дальше таблица прокручивается
      // вбок: на широком экране помещается целиком, на узком — не рвёт слова.
      scroll={{ x: true }}
    />
  );
}
