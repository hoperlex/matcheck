import { Alert, Collapse, Descriptions, Space, Tag, Typography } from 'antd';
import type { Classification, ClassificationDebugCall } from '@matcheck/contracts';
import { JsonBlock } from './JsonBlock';
import { DASH, callTitle, fmtCalls, fmtDuration, fmtInt, fmtShare, fmtUsd } from './sortingLabels';

const isOk = (status: number | null) => status !== null && status >= 200 && status < 300;

/**
 * Вкладка «Отладка» (только admin): учёт вызова и сырые запросы и ответы Decisions по каждому
 * вызову (без ключа): заход 1 — «категории», заход 2 — «подкатегории», по частям строк. Тела
 * вызовов рисуются только при раскрытии панели. Ничего не сохраняется.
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
          { key: 'calls', label: 'Вызовов Decisions', children: fmtCalls(c.usage) },
          { key: 'tokens', label: 'Токенов на входе', children: fmtInt(c.usage.inputTokens) },
          { key: 'cost', label: 'Стоимость', children: fmtUsd(c.usage.costUsd) },
          { key: 'time', label: 'Время', children: fmtDuration(c.durationMs) },
          { key: 'decision', label: 'Модель решений', children: c.classifier.decisionModel },
          { key: 'categories', label: 'Категорий', children: fmtInt(c.classifier.categories) },
          {
            key: 'subcategories',
            label: 'Подкатегорий',
            children: fmtInt(c.classifier.subcategories),
          },
          {
            key: 'categoryFloor',
            label: 'Категория: отсечка',
            children: fmtShare(c.classifier.thresholds.category.floor),
          },
          {
            key: 'categoryThreshold',
            label: 'Категория: порог уверенности',
            children: fmtShare(c.classifier.thresholds.category.lowConfidence),
          },
          {
            key: 'subcategoryFloor',
            label: 'Подкатегория: отсечка',
            children: fmtShare(c.classifier.thresholds.subcategory.floor),
          },
          {
            key: 'subcategoryThreshold',
            label: 'Подкатегория: порог уверенности',
            children: fmtShare(c.classifier.thresholds.subcategory.lowConfidence),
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
