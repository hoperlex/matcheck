import { useMemo, type ReactNode } from 'react';
import { Alert, Col, Row, Space, Table, Tabs, Tag, Tooltip, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import type {
  Classification,
  ClassificationAlternative,
  ClassificationItem,
  ClassificationPassThresholds,
  ClassificationStep,
} from '@matcheck/contracts';
import { useAuthStore } from '../../stores/auth';
import { JsonBlock } from './JsonBlock';
import { SortingDebugView } from './SortingDebugView';
import {
  DASH,
  STATUS_COLORS,
  STATUS_LABELS,
  STATUS_ORDER,
  fmtCalls,
  fmtDuration,
  fmtInt,
  fmtPassThresholds,
  fmtPercent,
  fmtUsd,
  knownNames,
  reasonLabel,
  rowReasonText,
  statusLabel,
  stepPercent,
  withoutDebug,
} from './sortingLabels';

/**
 * Результат сортировки строк (блок `classification` ответа API): сводка и два блока рядом —
 * JSON ответа с «Копировать» и таблица с сортировкой по заголовкам и фильтром по статусу.
 * На узком экране блоки друг под другом. Таблица строится из того же JSON, что показан слева.
 * Сортировщик идёт в два захода (план `temp/material-groups/plan-two-pass.md`, ред. 3): у
 * категории и подкатегории — своя уверенность в своей колонке, «Статус» — итог строки.
 *
 * У admin — вкладки «Результат» | «Отладка» (сырые вызовы OpenRouter); у остальных ролей вкладок нет.
 * Ничего не сохраняется: компонент только показывает ответ.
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
              : 'Сортировка завершилась с ошибками. Полученные результаты показаны в таблице.'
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
      {/* Таблице — больше места: у неё семь колонок, JSON переносит строки сам. */}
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

/**
 * Строка-сводка: счёт по итогам строк и чем сортировали (модель, размер справочника, отсечка
 * и порог двух заходов, вызовы по заходам, токены, цена, время).
 */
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
    [
      'категорий / подкатегорий',
      `${fmtInt(c.classifier.categories)} / ${fmtInt(c.classifier.subcategories)}`,
    ],
    ['категория', fmtPassThresholds(c.classifier.thresholds.category)],
    ['подкатегория', fmtPassThresholds(c.classifier.thresholds.subcategory)],
    ['вызовов', fmtCalls(c.usage)],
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
              {i > 0 && ' · '}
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

/** Длинный текст ячейки переносится, но не уже `minWidth`: на узком экране таблица прокручивается. */
const CELL_TEXT = { display: 'block', minWidth: 140, maxWidth: 280, whiteSpace: 'normal' } as const;
const STEP_CELL = { ...CELL_TEXT, minWidth: 120, maxWidth: 240 } as const;

/** Не назначено на заходе — что показать в ячейке вместо названия. */
function unassignedText(step: ClassificationStep): string {
  if (step.status === 'error') return 'ошибка';
  switch (step.reason) {
    case 'none':
      return 'нет подходящей';
    case 'refusal':
      return 'модель отказалась';
    case 'below_floor': {
      const c = step.candidate;
      return c ? `ниже отсечки: ${c.name} ${fmtPercent(c.confidence)}` : 'ниже отсечки';
    }
    default:
      return reasonLabel(step.reason) ?? DASH;
  }
}

/** Варианты с процентом: название из ответа, если оно известно, иначе код. */
function AlternativesList({
  alternatives,
  names,
}: {
  alternatives: ClassificationAlternative[];
  names: Map<string, string>;
}) {
  return (
    <>
      {alternatives.map((alt) => {
        const name = names.get(alt.code);
        return (
          <div key={alt.code}>
            <Tooltip title={name ? `Код: ${alt.code}` : undefined}>
              <span>{name ?? alt.code}</span>
            </Tooltip>{' '}
            <Typography.Text type="secondary">{fmtPercent(alt.confidence)}</Typography.Text>
          </div>
        );
      })}
    </>
  );
}

/**
 * Ячейка одного захода: назначенное — название и процент (у «низкой уверенности» процент —
 * жёлтой меткой); не назначенное — по причине шага. Подсказка — код, причина шага с границей
 * этого захода, вероятность «нет подходящего» и (у подкатегории) альтернативы захода 2.
 */
function StepCell({
  step,
  limits,
  names,
  showAlternatives,
}: {
  step: ClassificationStep;
  limits: ClassificationPassThresholds;
  names: Map<string, string>;
  showAlternatives: boolean;
}) {
  const ref = step.choice ?? step.candidate;
  const reason = reasonLabel(step.reason, limits);
  const tip: ReactNode[] = [];
  if (ref) tip.push(<div key="code">{`Код: ${ref.code}`}</div>);
  if (reason) tip.push(<div key="reason">{reason}</div>);
  if (step.noneConfidence !== null) {
    tip.push(<div key="none">{`«нет подходящего»: ${fmtPercent(step.noneConfidence)}`}</div>);
  }
  if (showAlternatives && step.alternatives.length > 0) {
    // В подсказке — текстом, без вложенных подсказок: название из ответа или код.
    tip.push(
      <div key="alts">
        {`Альтернативы: ${step.alternatives
          .map((alt) => `${names.get(alt.code) ?? alt.code} ${fmtPercent(alt.confidence)}`)
          .join(', ')}`}
      </div>,
    );
  }

  let content: ReactNode;
  if (step.choice) {
    const percent = fmtPercent(step.confidence);
    content = (
      <>
        {step.choice.name}{' '}
        {step.status === 'low_confidence' ? (
          <Tag color={STATUS_COLORS.low_confidence} style={{ marginInlineEnd: 0 }}>
            {percent}
          </Tag>
        ) : (
          <Typography.Text type="secondary">{percent}</Typography.Text>
        )}
      </>
    );
  } else {
    content = (
      <Typography.Text type={step.status === 'error' ? 'danger' : 'secondary'}>
        {unassignedText(step)}
      </Typography.Text>
    );
  }
  const cell = <span style={STEP_CELL}>{content}</span>;
  return tip.length > 0 ? <Tooltip title={tip}>{cell}</Tooltip> : cell;
}

function SortingTable({ classification }: { classification: Classification }) {
  const names = useMemo(() => knownNames(classification), [classification]);
  const statusesPresent = useMemo(
    () => new Set(classification.items.map((i) => i.status)),
    [classification],
  );
  const { thresholds } = classification.classifier;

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
      key: 'category',
      // По проценту шага (у «ниже отсечки» — кандидата); строки без процента — ниже любой.
      sorter: (a, b) => byNumber(stepPercent(a.category), stepPercent(b.category)),
      render: (_, r) =>
        r.category ? (
          <StepCell
            step={r.category}
            limits={thresholds.category}
            names={names}
            showAlternatives={false}
          />
        ) : (
          DASH
        ),
    },
    {
      title: 'Подкатегория',
      key: 'subcategory',
      sorter: (a, b) => byNumber(stepPercent(a.subcategory), stepPercent(b.subcategory)),
      render: (_, r) => {
        if (r.subcategorySkipped === 'no_subcategories') {
          return <Typography.Text type="secondary">— подкатегорий нет</Typography.Text>;
        }
        if (!r.subcategory) return DASH;
        return (
          <StepCell
            step={r.subcategory}
            limits={thresholds.subcategory}
            names={names}
            showAlternatives
          />
        );
      },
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
        const reason = rowReasonText(r, thresholds);
        return reason ? <Tooltip title={reason}>{tag}</Tooltip> : tag;
      },
    },
    {
      title: 'Альтернативы',
      key: 'alternatives',
      // Альтернативы захода 1 (категории); захода 2 — в подсказке ячейки подкатегории.
      // По самой вероятной альтернативе; строки без альтернатив — в конце.
      sorter: (a, b) =>
        byNumber(a.category?.alternatives[0]?.confidence, b.category?.alternatives[0]?.confidence),
      render: (_, r) => {
        const alternatives = r.category?.alternatives ?? [];
        if (alternatives.length === 0) return DASH;
        return (
          <div style={{ minWidth: 120, maxWidth: 240 }}>
            <AlternativesList alternatives={alternatives} names={names} />
          </div>
        );
      },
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
