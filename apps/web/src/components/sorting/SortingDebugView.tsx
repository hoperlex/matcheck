import { useMemo } from 'react';
import { Alert, Collapse, Descriptions, Space, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import type {
  Classification,
  ClassificationDebugCall,
  ClassificationDebugShortlist,
} from '@matcheck/contracts';
import { JsonBlock } from './JsonBlock';
import {
  DASH,
  callTitle,
  fmtDuration,
  fmtInt,
  fmtShare,
  fmtUsd,
  knownNames,
} from './sortingLabels';

const isOk = (status: number | null) => status !== null && status >= 200 && status < 300;

/**
 * Вкладка «Отладка» (только admin): учёт вызова, сырые запросы и ответы OpenRouter по каждому
 * вызову (без ключа; у эмбеддингов вместо векторов — модель, размерность и число строк — так
 * их отдаёт сервер) и шорт-листы строк с расстояниями. Тела вызовов рисуются только при
 * раскрытии панели. Ничего не сохраняется.
 */
export function SortingDebugView({ classification: c }: { classification: Classification }) {
  const debug = c.debug;
  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Descriptions
        bordered
        size="small"
        column={{ xs: 1, md: 2, xl: 3 }}
        title="Учёт вызова"
        items={[
          { key: 'calls', label: 'Вызовов OpenRouter', children: fmtInt(c.usage.calls) },
          { key: 'tokens', label: 'Токенов на входе', children: fmtInt(c.usage.inputTokens) },
          { key: 'cost', label: 'Стоимость', children: fmtUsd(c.usage.costUsd) },
          { key: 'time', label: 'Время', children: fmtDuration(c.durationMs) },
          { key: 'decision', label: 'Модель решений', children: c.classifier.decisionModel },
          {
            key: 'embedding',
            label: 'Модель эмбеддингов',
            children: c.classifier.embeddingModel ?? 'без шорт-листа',
          },
          { key: 'k', label: 'K (вариантов в вопросе)', children: c.classifier.shortlistK },
          {
            key: 'threshold',
            label: 'Порог уверенности',
            children: fmtShare(c.classifier.thresholdLowConfidence),
          },
          {
            key: 'options',
            label: 'Действующих вариантов',
            children: c.classifier.activeOptions,
          },
          {
            key: 'version',
            label: 'Версия справочника',
            children: (
              <Typography.Text code style={{ wordBreak: 'break-all' }}>
                {c.classifier.directoryVersion}
              </Typography.Text>
            ),
          },
        ]}
      />

      {!debug ? (
        <Alert
          type="info"
          showIcon
          message="Сервер не прислал отладку"
          description="Сырые вызовы приходят только администратору и только по флагу debug=1."
        />
      ) : (
        <>
          <section>
            <Typography.Title level={5} style={{ marginTop: 0 }}>
              {`Вызовы OpenRouter (${debug.calls.length})`}
            </Typography.Title>
            {debug.calls.length === 0 ? (
              <Typography.Text type="secondary">Вызовов не было.</Typography.Text>
            ) : (
              <Collapse
                size="small"
                items={debug.calls.map((call, i) => ({
                  key: String(i),
                  label: <CallLabel call={call} index={i} />,
                  children: <CallDetails call={call} index={i} />,
                }))}
              />
            )}
          </section>

          <section>
            <Typography.Title level={5} style={{ marginTop: 0 }}>
              {`Шорт-листы (${debug.shortlists.length})`}
            </Typography.Title>
            <ShortlistTable classification={c} shortlists={debug.shortlists} />
          </section>

          <JsonBlock
            value={debug}
            label="JSON отладки целиком"
            title="Отладка целиком"
            maxHeight={320}
          />
        </>
      )}
    </Space>
  );
}

function CallLabel({ call, index }: { call: ClassificationDebugCall; index: number }) {
  return (
    <Space wrap size={[6, 2]}>
      <Typography.Text strong>{`№${index + 1} · ${callTitle(call)}`}</Typography.Text>
      <Typography.Text type="secondary">{call.model}</Typography.Text>
      <Tag color={isOk(call.httpStatus) ? 'green' : 'red'} style={{ marginInlineEnd: 0 }}>
        {call.httpStatus === null ? 'нет ответа' : `HTTP ${call.httpStatus}`}
      </Tag>
      <Typography.Text type="secondary">{fmtDuration(call.durationMs)}</Typography.Text>
      {call.error && (
        <Tag color="red" style={{ marginInlineEnd: 0 }}>
          ошибка
        </Tag>
      )}
    </Space>
  );
}

function CallDetails({ call, index }: { call: ClassificationDebugCall; index: number }) {
  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <Descriptions
        bordered
        size="small"
        column={{ xs: 1, md: 2 }}
        items={[
          {
            key: 'url',
            label: 'URL',
            span: 'filled',
            children: <span style={{ wordBreak: 'break-all' }}>{call.url}</span>,
          },
          { key: 'model', label: 'Модель (запрошена)', children: call.model },
          { key: 'served', label: 'Модель (ответила)', children: call.servedModel ?? DASH },
          { key: 'http', label: 'HTTP', children: call.httpStatus ?? DASH },
          { key: 'attempts', label: 'Попыток', children: call.attempts },
          { key: 'time', label: 'Время', children: fmtDuration(call.durationMs) },
          { key: 'tokens', label: 'Токенов на входе', children: fmtInt(call.inputTokens) },
          { key: 'cost', label: 'Стоимость', children: fmtUsd(call.costUsd) },
          {
            key: 'error',
            label: 'Ошибка',
            span: 'filled',
            children: call.error ? (
              <Typography.Text type="danger">{call.error}</Typography.Text>
            ) : (
              DASH
            ),
          },
        ]}
      />
      <JsonBlock
        value={call.request}
        label={`JSON запроса, вызов ${index + 1}`}
        title="Запрос"
        maxHeight={360}
      />
      <JsonBlock
        value={call.response}
        label={`JSON ответа, вызов ${index + 1}`}
        title="Ответ"
        maxHeight={360}
      />
    </Space>
  );
}

function ShortlistTable({
  classification,
  shortlists,
}: {
  classification: Classification;
  shortlists: ClassificationDebugShortlist[];
}) {
  const names = useMemo(() => knownNames(classification), [classification]);
  const texts = useMemo(
    () => new Map(classification.items.map((i) => [i.rowKey, i.text])),
    [classification],
  );
  const columns: ColumnsType<ClassificationDebugShortlist> = [
    {
      title: '№',
      key: 'n',
      dataIndex: 'n',
      sorter: (a, b) => a.n - b.n,
      defaultSortOrder: 'ascend',
    },
    {
      title: 'Ключ строки',
      key: 'rowKey',
      render: (_, r) => <Typography.Text code>{r.rowKey}</Typography.Text>,
    },
    {
      title: 'Наименование',
      key: 'text',
      render: (_, r) => (
        <span style={{ display: 'block', minWidth: 160, maxWidth: 280, whiteSpace: 'normal' }}>
          {texts.get(r.rowKey) || DASH}
        </span>
      ),
    },
    {
      title: 'Варианты (ближайший первым), расстояние',
      key: 'options',
      render: (_, r) => (
        <div style={{ minWidth: 220 }}>
          {r.options.map((o) => (
            <div key={o.code}>
              <Typography.Text code>{o.code}</Typography.Text>
              {names.has(o.code) && <span>{` ${names.get(o.code)}`}</span>}{' '}
              <Typography.Text type="secondary">{o.distance.toFixed(3)}</Typography.Text>
            </div>
          ))}
        </div>
      ),
    },
  ];
  return (
    <Table<ClassificationDebugShortlist>
      size="small"
      rowKey="rowKey"
      columns={columns}
      dataSource={shortlists}
      pagination={{ pageSize: 20, hideOnSinglePage: true, showSizeChanger: false }}
      locale={{ emptyText: 'Шорт-листов нет (строились не для всех строк или не строились вовсе)' }}
      scroll={{ x: 'max-content' }}
    />
  );
}
