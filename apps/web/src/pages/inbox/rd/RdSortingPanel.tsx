import { useMemo } from 'react';
import { Alert, Button, Space, Spin, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  buildSortingCategories,
  buildSortingRequest,
  buildSortingRows,
  type AppSettings,
  type ExternalService,
  type SortingCategory,
  type SortingCategoryParent,
  type SortingRequest,
  type SortingResponse,
  type SortingRow,
} from '@matcheck/contracts';
import { ApiError, api } from '../../../services/api';
import { SORT_CATEGORIES_KEY, fetchSortCategories } from '../../../services/sortCategories';
import type { RdSelectedRow } from './rdResultParse';

export interface RdSortingPanelProps {
  /**
   * Выбранные позиции результата OpenRouter (наименование и единица как вернула модель) — в
   * порядке ответа, как их собирает окно; панель порядок не меняет.
   */
  rows: RdSelectedRow[];
  /** Вернуться к позициям (выбор сохраняется). */
  onBack: () => void;
}

const SERVICE_LABEL: Record<ExternalService, string> = { openrouter: 'OpenRouter', rd: 'RD' };

/** Тот же ключ, что у «Настроек»: настройка берётся из общего кэша. */
const SETTINGS_KEY = ['admin-settings'] as const;

/**
 * Панель «На сортировку»: открывается вместо содержимого вкладки «Документ».
 * Показывает превью запроса к будущему сортировщику — сервис из настроек,
 * действующие листья справочника категорий и выбранные строки, — и кнопку
 * «Отправить». Тело собирает общая функция `buildSortingRequest` из
 * `@matcheck/contracts`, та же, что разбирает маршрут; превью категорий и строк
 * строится теми же её частями (`buildSortingCategories`, `buildSortingRows`),
 * поэтому показывает ровно то, что уйдёт. Строки не ждут ни настроек, ни
 * справочника. Сортировщик не подключён: сервер отвечает 501, ничего не
 * сохраняется и никуда не уходит.
 */
export function RdSortingPanel({ rows, onBack }: RdSortingPanelProps) {
  const settingsQ = useQuery({
    queryKey: SETTINGS_KEY,
    queryFn: () => api.get<AppSettings>('/admin/settings'),
  });
  const categoriesQ = useQuery({ queryKey: SORT_CATEGORIES_KEY, queryFn: fetchSortCategories });

  const service = settingsQ.data?.externalService;
  const catalogue = categoriesQ.data;
  const categories = useMemo(
    () => (catalogue ? buildSortingCategories(catalogue) : []),
    [catalogue],
  );
  const previewRows = useMemo(() => buildSortingRows(rows), [rows]);

  const body = useMemo<SortingRequest | null>(
    () =>
      service && catalogue
        ? buildSortingRequest({ service, categories: catalogue, selection: rows })
        : null,
    [service, catalogue, rows],
  );

  const send = useMutation({
    mutationFn: (request: SortingRequest) =>
      api.post<SortingResponse>('/admin/sorting/run', request),
  });

  const noLeaves = catalogue !== undefined && categories.length === 0;
  const canSend = body !== null && body.categories.length > 0 && body.rows.length > 0;

  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <Space wrap>
        <Button onClick={onBack}>Назад</Button>
        <Button
          type="primary"
          disabled={!canSend}
          loading={send.isPending}
          onClick={() => body && send.mutate(body)}
        >
          Отправить
        </Button>
      </Space>

      <SendResult error={send.error} />

      <Typography.Title level={5} style={{ margin: 0 }}>
        Превью запроса на сортировку
      </Typography.Title>
      <Typography.Text>{`Выбрано позиций: ${rows.length}.`}</Typography.Text>

      <Section title="Сервис">
        {settingsQ.isPending ? (
          <Spin size="small" />
        ) : service ? (
          <Tag>{SERVICE_LABEL[service]}</Tag>
        ) : (
          <Alert type="error" showIcon message="Не удалось получить настройки внешнего сервиса" />
        )}
      </Section>

      <Section title={`Категории${catalogue ? ` (${categories.length})` : ''}`}>
        {categoriesQ.isPending ? (
          <Spin size="small" />
        ) : categoriesQ.isError ? (
          <Alert type="error" showIcon message="Не удалось загрузить справочник категорий" />
        ) : noLeaves ? (
          <Alert
            type="warning"
            showIcon
            message="Нет действующих категорий: заполните справочник"
            description="Администрирование → Категории материалов."
          />
        ) : (
          <CategoryTree categories={categories} />
        )}
      </Section>

      <Section title={`Позиции (${previewRows.length})`}>
        <RowsPreview rows={previewRows} />
      </Section>
    </Space>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <Typography.Text strong style={{ display: 'block', marginBottom: 6 }}>
        {title}
      </Typography.Text>
      {children}
    </section>
  );
}

// ───────────────────────────── результат отправки ─────────────────────────────

/** Сервер пока всегда отвечает 501; показ ответа 200 появится вместе с сортировщиком. */
function SendResult({ error }: { error: Error | null }) {
  if (!error) return null;
  if (error instanceof ApiError && error.status === 501) {
    return (
      <Alert
        type="info"
        showIcon
        message="Сортировщик не подключён"
        description="Сервер принял запрос и проверил его, но отправлять некуда. Ничего не сохранено."
      />
    );
  }
  return (
    <Alert
      type="error"
      showIcon
      message="Не удалось отправить на сортировку"
      description={error.message}
    />
  );
}

// ───────────────────────────── категории ─────────────────────────────

type CategoryNode =
  | { kind: 'leaf'; category: SortingCategory }
  | { kind: 'group'; parent: SortingCategoryParent; kids: SortingCategory[] };

/**
 * Категории из тела запроса деревом: лист-категория — на верхнем уровне,
 * листья-подкатегории — под своей категорией (`parent` из тела). Порядок — как в теле.
 */
function CategoryTree({ categories }: { categories: readonly SortingCategory[] }) {
  const nodes: CategoryNode[] = [];
  const groups = new Map<string, Extract<CategoryNode, { kind: 'group' }>>();
  for (const category of categories) {
    if (!category.parent) {
      nodes.push({ kind: 'leaf', category });
      continue;
    }
    let group = groups.get(category.parent.code);
    if (!group) {
      group = { kind: 'group', parent: category.parent, kids: [] };
      groups.set(category.parent.code, group);
      nodes.push(group);
    }
    group.kids.push(category);
  }

  return (
    <ul style={{ margin: 0, paddingLeft: 20 }}>
      {nodes.map((n) =>
        n.kind === 'leaf' ? (
          <li key={`leaf:${n.category.code}`}>
            <CategoryLine c={n.category} />
          </li>
        ) : (
          <li key={`group:${n.parent.code}`}>
            <CategoryLine c={n.parent} />
            <ul style={{ margin: 0, paddingLeft: 20 }}>
              {n.kids.map((k) => (
                <li key={k.code}>
                  <CategoryLine c={k} />
                </li>
              ))}
            </ul>
          </li>
        ),
      )}
    </ul>
  );
}

function CategoryLine({ c }: { c: SortingCategoryParent }) {
  return (
    <span>
      <Typography.Text code>{c.code}</Typography.Text>
      <Typography.Text>{c.name}</Typography.Text>
      {c.description && <Typography.Text type="secondary">{` — ${c.description}`}</Typography.Text>}
    </span>
  );
}

// ───────────────────────────── строки ─────────────────────────────

function RowsPreview({ rows }: { rows: readonly SortingRow[] }) {
  const columns: ColumnsType<SortingRow> = [
    {
      title: 'Откуда',
      key: 'table',
      width: 260,
      render: (_: unknown, r) => {
        // `rowKey` — «<номер таблицы>:<номер строки>» с 0 (схема проверяет вид); у позиций
        // результата OpenRouter таблица одна (0), строка — номер позиции в ответе модели.
        const [, rowIndex = 0] = r.rowKey.split(':').map(Number);
        const name = r.table.name && r.table.name.trim() !== '' ? r.table.name : 'без названия';
        return (
          <div>
            <div>{name}</div>
            <Typography.Text type="secondary">{`позиция ${rowIndex + 1}`}</Typography.Text>
          </div>
        );
      },
    },
    {
      title: 'Ячейки',
      key: 'cells',
      render: (_: unknown, r) => (
        <div>
          {r.cells.map((c) => (
            <div key={c.index}>
              <Typography.Text type="secondary">
                {c.column ?? `(без шапки) №${c.index + 1}`}
              </Typography.Text>
              {': '}
              {c.value === '' ? '—' : c.value}
            </div>
          ))}
        </div>
      ),
    },
  ];

  return (
    <Table<SortingRow>
      size="small"
      rowKey="rowKey"
      columns={columns}
      dataSource={[...rows]}
      pagination={{ pageSize: 20, hideOnSinglePage: true, showSizeChanger: false }}
      // Узкий экран: колонки держат натуральную ширину, таблица прокручивается (а не рвёт слова).
      scroll={{ x: 'max-content' }}
    />
  );
}
