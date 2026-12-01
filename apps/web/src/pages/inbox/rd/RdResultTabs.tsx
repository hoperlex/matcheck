import { useMemo, useState, type ReactNode } from 'react';
import { Alert, Button, Space, Table, Tabs, Tooltip, Typography, message } from 'antd';
import { WarningOutlined } from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import type { RdRunDetail } from '@matcheck/contracts';
import { DASH } from './rdLabels';
import {
  parseRdResult,
  parseRdStatus,
  type RdField,
  type RdParsedResult,
  type RdSelectedRow,
  type RdTable,
} from './rdResultParse';
import { RdServiceTab } from './RdServiceTab';
import { RdSortingPanel } from './RdSortingPanel';

function WarningList({ items }: { items: string[] }) {
  if (items.length === 0) return null;
  return (
    <Alert
      type="warning"
      showIcon
      style={{ marginBottom: 12 }}
      message={
        items.length === 1 ? (
          items[0]
        ) : (
          <ul style={{ margin: 0, paddingLeft: 18 }}>
            {items.map((w, i) => (
              <li key={`${i}:${w}`}>{w}</li>
            ))}
          </ul>
        )
      }
    />
  );
}

function tabLabel(title: string, hasWarning: boolean): ReactNode {
  if (!hasWarning) return title;
  return (
    <span>
      {title}{' '}
      <Tooltip title="Часть данных не разобралась — подробности во вкладке">
        <WarningOutlined style={{ color: '#faad14' }} />
      </Tooltip>
    </span>
  );
}

// ───────────────────────────── Документ ─────────────────────────────

function DocumentTab({ result }: { result: RdParsedResult }) {
  const columns: ColumnsType<RdField & { key: number }> = [
    { title: 'Наименование', key: 'name', render: (_, f) => f.name ?? DASH },
    { title: 'Содержание', key: 'content', render: (_, f) => f.content ?? DASH },
    {
      title: 'Лист',
      key: 'page',
      render: (_, f) => (f.pageIndex === null ? DASH : f.pageIndex + 1),
    },
  ];
  return (
    <div>
      <WarningList items={result.warnings.document} />
      <Typography.Paragraph>
        <Typography.Text type="secondary">Заголовок: </Typography.Text>
        {result.title ?? DASH}
      </Typography.Paragraph>
      <Table
        size="small"
        pagination={false}
        scroll={{ x: true }}
        dataSource={(result.fields ?? []).map((f, i) => ({ ...f, key: i }))}
        columns={columns}
        locale={{ emptyText: 'Полей нет' }}
      />
    </div>
  );
}

// ───────────────────────────── Таблицы ─────────────────────────────

interface TableRow {
  key: number;
  cells: string[];
}

function ResultTable({
  table,
  selected,
  onSelect,
}: {
  table: RdTable;
  selected: number[];
  onSelect: (rowIndexes: number[]) => void;
}) {
  // Колонки — по индексу: шапки повторяются и бывают пустыми, имя колонки ключом быть не может.
  const columns: ColumnsType<TableRow> = table.headers.map((title, k) => ({
    title,
    key: String(k),
    render: (_, r) =>
      k < r.cells.length ? r.cells[k] : <Typography.Text type="secondary">{DASH}</Typography.Text>,
  }));
  // Ключ строки — её номер в исходном `rows[]` результата (пропущенная кривая строка номера не сдвигает).
  const data = useMemo<TableRow[]>(
    () => table.rows.map((cells, i) => ({ key: table.rowIndexes[i] ?? i, cells })),
    [table.rows, table.rowIndexes],
  );
  return (
    <Table
      size="small"
      pagination={false}
      scroll={{ x: true }}
      columns={columns}
      dataSource={data}
      locale={{ emptyText: 'Строк нет' }}
      rowSelection={{
        selectedRowKeys: selected,
        onChange: (keys) => onSelect(keys.map(Number)),
      }}
    />
  );
}

function tableTitle(t: RdTable): string {
  const name = t.name && t.name.trim() !== '' ? t.name : 'без названия';
  const page = t.pageIndex === null ? '' : `, лист ${t.pageIndex + 1}`;
  return `Таблица ${t.tableIndex + 1}: ${name}${page}`;
}

function TablesTab({ result }: { result: RdParsedResult }) {
  const tables = result.tables ?? [];
  /** Выбранные строки: номер таблицы → номера строк. */
  const [selection, setSelection] = useState<Record<number, number[]>>({});
  const [sortingRows, setSortingRows] = useState<RdSelectedRow[] | null>(null);

  const total = Object.values(selection).reduce((n, rows) => n + rows.length, 0);

  const collect = (): RdSelectedRow[] => {
    const rows: RdSelectedRow[] = [];
    for (const t of tables) {
      const picked = [...(selection[t.tableIndex] ?? [])].sort((a, b) => a - b);
      const byIndex = new Map(t.rowIndexes.map((rowIndex, i) => [rowIndex, t.rows[i]!]));
      for (const rowIndex of picked) {
        const row = byIndex.get(rowIndex);
        if (!row) continue;
        rows.push({
          tableIndex: t.tableIndex,
          rowIndex,
          table: { name: t.name, pageIndex: t.pageIndex },
          columns: t.columns,
          row,
        });
      }
    }
    return rows;
  };

  if (sortingRows) {
    return <RdSortingPanel rows={sortingRows} onBack={() => setSortingRows(null)} />;
  }

  return (
    <div>
      <WarningList items={result.warnings.tables} />
      {tables.length === 0 ? (
        <Typography.Text type="secondary">В результате нет таблиц.</Typography.Text>
      ) : (
        <>
          <Space style={{ marginBottom: 12 }}>
            <Button type="primary" disabled={total === 0} onClick={() => setSortingRows(collect())}>
              {`На сортировку (${total})`}
            </Button>
          </Space>
          {tables.map((t) => (
            <section key={t.tableIndex} style={{ marginBottom: 20 }}>
              <Typography.Title level={5} style={{ marginTop: 0 }}>
                {tableTitle(t)}
              </Typography.Title>
              <ResultTable
                table={t}
                selected={selection[t.tableIndex] ?? []}
                onSelect={(rows) => setSelection((s) => ({ ...s, [t.tableIndex]: rows }))}
              />
            </section>
          ))}
        </>
      )}
    </div>
  );
}

// ───────────────────────────── JSON ─────────────────────────────

function JsonTab({ result }: { result: RdParsedResult }) {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(result.pretty);
      message.success('JSON скопирован');
    } catch {
      message.error('Не удалось скопировать');
    }
  };
  return (
    <div>
      {!result.jsonOk && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message="Ответ RD не разобрался как JSON — показан текст как пришёл."
        />
      )}
      <Space style={{ marginBottom: 8 }}>
        <Button onClick={() => void copy()}>Копировать</Button>
      </Space>
      <pre
        style={{
          margin: 0,
          padding: 8,
          background: '#fafafa',
          borderRadius: 4,
          fontSize: 12,
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
        }}
      >
        {result.pretty}
      </pre>
    </div>
  );
}

// ───────────────────────────── окно результата ─────────────────────────────

/**
 * Результат завершённого прогона: «Служебное» / «Документ» / «Таблицы» / «JSON».
 * Версия схемы не v2 — только JSON с предупреждением (поля другой версии нам не
 * известны, разбирать по вкладкам нечего).
 */
export function RdResultTabs({ run, resultRaw }: { run: RdRunDetail; resultRaw: string }) {
  const result = useMemo(() => parseRdResult(resultRaw), [resultRaw]);
  const status = useMemo(() => parseRdStatus(run.lastStatus), [run.lastStatus]);

  if (!result.isV2) {
    return (
      <div>
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message={
            result.schemaVersion
              ? `Версия схемы результата — ${result.schemaVersion}, а не v2: разбор по вкладкам отключён, показан только JSON.`
              : 'У результата нет версии схемы v2: разбор по вкладкам отключён, показан только JSON.'
          }
        />
        <Tabs items={[{ key: 'json', label: 'JSON', children: <JsonTab result={result} /> }]} />
      </div>
    );
  }

  const serviceWarn = result.warnings.service.length > 0 || status.warnings.length > 0;
  return (
    <Tabs
      items={[
        {
          key: 'service',
          label: tabLabel('Служебное', serviceWarn),
          children: <RdServiceTab run={run} status={status} result={result} />,
        },
        {
          key: 'document',
          label: tabLabel('Документ', result.warnings.document.length > 0),
          children: <DocumentTab result={result} />,
        },
        {
          key: 'tables',
          label: tabLabel('Таблицы', result.warnings.tables.length > 0),
          children: <TablesTab result={result} />,
        },
        { key: 'json', label: 'JSON', children: <JsonTab result={result} /> },
      ]}
    />
  );
}
