import { useMemo, useState } from 'react';
import { Alert, Button, Descriptions, Space, Table, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import type { RdOrExtraction, SortingInputRow } from '@matcheck/contracts';
import { canUseSorting, useSortingEnabled } from '../../../services/sorting';
import { useAuthStore } from '../../../stores/auth';
import { DASH, fmtMs, rdErrorLabel, rdPricingLabel } from './rdLabels';
import {
  itemsToSortingRows,
  parseDocumentResult,
  type RdDocItem,
  type RdDocParty,
} from './rdResultParse';
import { RdSortingPanel, type RdSortingPanelProps } from './RdSortingPanel';

const orDash = (v: string | null): string => (v === null || v === '' ? DASH : v);

/** Сторона документа одной строкой: имя, ИНН, КПП — как вернула модель. */
function PartyCell({ party }: { party: RdDocParty | null }) {
  if (!party) return <>{DASH}</>;
  return (
    <div>
      <div>{orDash(party.name)}</div>
      <Typography.Text type="secondary">{`ИНН ${orDash(party.inn)} · КПП ${orDash(party.kpp)}`}</Typography.Text>
    </div>
  );
}

interface ItemRow extends RdDocItem {
  key: number;
}

const ITEM_COLUMNS: ColumnsType<ItemRow> = [
  { title: '№', key: 'rowNo', render: (_, r) => orDash(r.rowNo) },
  { title: 'Наименование', key: 'name', render: (_, r) => orDash(r.name) },
  { title: 'Кол-во', key: 'qty', render: (_, r) => orDash(r.qty) },
  { title: 'Ед.', key: 'unit', render: (_, r) => orDash(r.unit) },
  { title: 'Цена', key: 'price', render: (_, r) => orDash(r.price) },
  { title: 'Сумма', key: 'sum', render: (_, r) => orDash(r.sum) },
  { title: 'Ставка НДС', key: 'vatRate', render: (_, r) => orDash(r.vatRate) },
  { title: 'Сумма НДС', key: 'vatSum', render: (_, r) => orDash(r.vatSum) },
];

/**
 * Вкладка «Документ»: шапка и позиции результата OpenRouter выбранной попытки (по умолчанию —
 * последней удачной). Значения — как вернула модель, без нормализации: числа не форматируются,
 * даты не переписываются. Позиции — таблицей в порядке ответа.
 *
 * Сортировка по «Категориям материалов» (бета; кнопки — только admin и только если она включена в
 * «Настройках»): «Сортировать строки» — все позиции сразу, «На сортировку (N)» — отмеченные.
 * Обе открывают панель с результатом вместо позиций; уходят наименование и единица.
 */
export function RdDocumentTab({ attempt }: { attempt: RdOrExtraction | null }) {
  const doc = useMemo(() => (attempt ? parseDocumentResult(attempt.result) : null), [attempt]);
  const [selected, setSelected] = useState<number[]>([]);
  const [sorting, setSorting] = useState<{
    rows: SortingInputRow[];
    scope: RdSortingPanelProps['scope'];
  } | null>(null);
  // Сортировка — только admin: у остальных (окно RD открыто и менеджеру) нет ни кнопок, ни
  // отметок позиций, ни запроса настроек.
  const canSort = useAuthStore((s) => canUseSorting(s.user?.role));
  const sortingEnabled = useSortingEnabled(canSort);

  const rows = useMemo<ItemRow[]>(
    () => (doc?.items ?? []).map((it) => ({ ...it, key: it.index })),
    [doc],
  );

  if (!attempt) {
    return <Typography.Text type="secondary">Извлечение ещё не выполнялось.</Typography.Text>;
  }
  if (sorting && canSort) {
    return (
      <RdSortingPanel rows={sorting.rows} scope={sorting.scope} onBack={() => setSorting(null)} />
    );
  }
  if (!doc) {
    return (
      <Alert
        type={attempt.phase === 'running' ? 'info' : 'error'}
        showIcon
        message={
          attempt.phase === 'running'
            ? `Попытка №${attempt.attemptNo} ещё идёт`
            : `У попытки №${attempt.attemptNo} нет результата`
        }
        description={
          <>
            {attempt.errorCode && <div>{rdErrorLabel(attempt.errorCode)}</div>}
            {attempt.errorMessage && <div>{attempt.errorMessage}</div>}
          </>
        }
      />
    );
  }

  const items = doc.items ?? [];
  return (
    <div>
      <Typography.Paragraph type="secondary">
        {`Попытка №${attempt.attemptNo}${attempt.model ? `, модель ${attempt.model}` : ''}${
          attempt.latencyMs !== null ? `, ${fmtMs(attempt.latencyMs)}` : ''
        }. Значения — как вернула модель, без правок.`}
      </Typography.Paragraph>
      {doc.warnings.length > 0 && (
        <Alert
          style={{ marginBottom: 12 }}
          type="warning"
          showIcon
          message="Часть ответа модели не разобралась"
          description={
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {doc.warnings.map((w, i) => (
                <li key={`${i}:${w}`}>{w}</li>
              ))}
            </ul>
          }
        />
      )}
      <Descriptions bordered size="small" column={{ xs: 1, md: 2 }} style={{ marginBottom: 16 }}>
        <Descriptions.Item label="Номер">{orDash(doc.docNumber)}</Descriptions.Item>
        <Descriptions.Item label="Дата">{orDash(doc.docDate)}</Descriptions.Item>
        <Descriptions.Item label="Поставщик" span="filled">
          <PartyCell party={doc.supplier} />
        </Descriptions.Item>
        <Descriptions.Item label="Покупатель" span="filled">
          <PartyCell party={doc.recipient} />
        </Descriptions.Item>
        <Descriptions.Item label="Грузополучатель" span="filled">
          <PartyCell party={doc.consignee} />
          {doc.consigneeRaw !== null && (
            // Отдельной строкой: иначе после «—» (стороны нет) текст склеивается с ним.
            <div>
              <Typography.Text type="secondary">{`в графе напечатано: ${doc.consigneeRaw}`}</Typography.Text>
            </div>
          )}
        </Descriptions.Item>
        <Descriptions.Item label="Сумма">{orDash(doc.totalSum)}</Descriptions.Item>
        <Descriptions.Item label="НДС">{orDash(doc.vatSum)}</Descriptions.Item>
        <Descriptions.Item label="Цены в документе">
          {doc.pricing === null || doc.pricing === '' ? DASH : rdPricingLabel(doc.pricing)}
        </Descriptions.Item>
        <Descriptions.Item label="Всего наименований">{orDash(doc.itemsCount)}</Descriptions.Item>
        <Descriptions.Item label="Уверенность (confidence)">
          {orDash(doc.confidence)}
        </Descriptions.Item>
      </Descriptions>

      <Space style={{ marginBottom: 8 }} wrap>
        <Typography.Text strong>{`Позиции (${items.length})`}</Typography.Text>
        {sortingEnabled && (
          <>
            <Button
              type="primary"
              disabled={items.length === 0}
              onClick={() =>
                setSorting({
                  rows: itemsToSortingRows(items, null, attempt.attemptNo),
                  scope: 'all',
                })
              }
            >
              Сортировать строки
            </Button>
            <Button
              disabled={selected.length === 0}
              onClick={() =>
                setSorting({
                  rows: itemsToSortingRows(items, selected, attempt.attemptNo),
                  scope: 'selected',
                })
              }
            >
              {`На сортировку (${selected.length})`}
            </Button>
          </>
        )}
      </Space>
      <Table<ItemRow>
        size="small"
        pagination={false}
        scroll={{ x: 'max-content' }}
        dataSource={rows}
        columns={ITEM_COLUMNS}
        locale={{ emptyText: 'Позиций нет' }}
        // Отметки нужны только «На сортировку»: сортировка выключена — их нет.
        rowSelection={
          sortingEnabled
            ? {
                selectedRowKeys: selected,
                onChange: (keys) => setSelected(keys.map(Number)),
              }
            : undefined
        }
      />
    </div>
  );
}
