import { useMemo, useState } from 'react';
import { Button, Card, Space, Switch, Tag, Typography, message } from 'antd';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { SortCategory } from '@matcheck/contracts';
import {
  SORT_CATEGORIES_KEY,
  buildSortCategoryTree,
  fetchSortCategories,
  patchSortCategory,
  sortCategoryErrorText,
  type SortCategoryRow,
} from '../../services/sortCategories';
import { ResponsiveTable } from '../../shared/ui/ResponsiveTable';
import { StickyPageHeader } from '../../shared/ui/StickyPageHeader';
import { SortCategoryEditModal, type SortCategoryModalMode } from './SortCategoryEditModal';

/**
 * Администрирование → Категории материалов: справочник «категория →
 * подкатегория» для сортировки строк таблиц, распознанных RD. Два уровня,
 * удаления нет — запись можно только отключить. Отключённые скрыты, пока не
 * включён переключатель «Показывать отключённые»; в шапке — число действующих
 * вариантов (листьев: категории без подкатегорий и включённые подкатегории).
 *
 * Только администратор: страница в NEVER_GRANTABLE, маршруты — под authorize('admin').
 */
export default function SortCategories() {
  const qc = useQueryClient();
  const [modal, setModal] = useState<SortCategoryModalMode | null>(null);
  /** Свёрнутые категории; по умолчанию раскрыты все, и новая тоже. */
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  /** По умолчанию отключённые скрыты: в справочнике их большинство. */
  const [showDisabled, setShowDisabled] = useState(false);

  const list = useQuery({ queryKey: SORT_CATEGORIES_KEY, queryFn: fetchSortCategories });
  const items = useMemo(() => list.data ?? [], [list.data]);
  const tree = useMemo(() => buildSortCategoryTree(items), [items]);
  const visibleTree = useMemo(() => (showDisabled ? tree : hideDisabled(tree)), [tree, showDisabled]);
  const expandedKeys = useMemo(
    () => visibleTree.filter((r) => r.children && !collapsed.has(r.id)).map((r) => r.id),
    [visibleTree, collapsed],
  );
  /** Действующий вариант: категория без подкатегорий или подкатегория, которая сама включена и действует. */
  const activeLeaves = useMemo(
    () =>
      items.filter(
        (c) => c.effectiveActive && (c.parentId !== null || !items.some((s) => s.parentId === c.id)),
      ).length,
    [items],
  );

  const toggle = useMutation({
    mutationFn: (c: SortCategory) => patchSortCategory(c.id, { isActive: !c.isActive }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: SORT_CATEGORIES_KEY }),
    onError: (err: unknown) => {
      message.error(sortCategoryErrorText(err));
      void qc.invalidateQueries({ queryKey: SORT_CATEGORIES_KEY });
    },
  });

  const stateTags = (c: SortCategory) =>
    // Сама запись включена, а действует не она, а категория выше: запись не менялась,
    // для сортировки не работает — один серый тег вместо «Активна».
    c.isActive && !c.effectiveActive ? (
      <Tag>выключена вместе с категорией</Tag>
    ) : (
      <Tag color={c.isActive ? 'green' : 'default'}>{c.isActive ? 'Активна' : 'Отключена'}</Tag>
    );

  const actions = (c: SortCategoryRow, size?: 'small') => (
    <Space size={8} wrap>
      {c.parentId === null && (
        <Button size={size} onClick={() => setModal({ kind: 'create-sub', parent: c })}>
          Добавить подкатегорию
        </Button>
      )}
      <Button size={size} onClick={() => setModal({ kind: 'edit', item: c })}>
        Изменить
      </Button>
      <Button
        size={size}
        danger={c.isActive}
        loading={toggle.isPending && toggle.variables?.id === c.id}
        onClick={() => toggle.mutate(c)}
      >
        {c.isActive ? 'Отключить' : 'Включить'}
      </Button>
    </Space>
  );

  const card = (c: SortCategoryRow) => (
    <Card size="small" style={{ width: '100%' }}>
      <Space direction="vertical" style={{ width: '100%' }} size={8}>
        <Space size={8} wrap>
          <Typography.Text strong>{c.name}</Typography.Text>
          <Typography.Text code>{c.code}</Typography.Text>
        </Space>
        {c.description && (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {c.description}
          </Typography.Text>
        )}
        {stateTags(c)}
        {actions(c, 'small')}
        {(c.children ?? []).map((s) => (
          <Card key={s.id} size="small" style={{ marginLeft: 12 }}>
            <Space direction="vertical" style={{ width: '100%' }} size={8}>
              <Space size={8} wrap>
                <Typography.Text strong>{s.name}</Typography.Text>
                <Typography.Text code>{s.code}</Typography.Text>
              </Space>
              {stateTags(s)}
              {actions(s, 'small')}
            </Space>
          </Card>
        ))}
      </Space>
    </Card>
  );

  return (
    <StickyPageHeader
      header={
        <Space style={{ width: '100%', justifyContent: 'space-between' }} wrap>
          <Space size={16} wrap>
            <Typography.Title level={3} style={{ margin: 0 }}>
              Категории материалов
            </Typography.Title>
            <Typography.Text type="secondary">Действующих вариантов: {activeLeaves}</Typography.Text>
          </Space>
          <Space size={16} wrap>
            <Space size={8}>
              <Switch
                aria-label="Показывать отключённые"
                checked={showDisabled}
                onChange={setShowDisabled}
              />
              <Typography.Text>Показывать отключённые</Typography.Text>
            </Space>
            <Button type="primary" onClick={() => setModal({ kind: 'create-category' })}>
              Добавить категорию
            </Button>
          </Space>
        </Space>
      }
    >
      <ResponsiveTable<SortCategoryRow>
        items={visibleTree}
        loading={list.isLoading}
        rowKey="id"
        emptyText="Категорий пока нет"
        pagination={false}
        expandable={{
          expandedRowKeys: expandedKeys,
          onExpand: (expanded, row) =>
            setCollapsed((prev) => {
              const next = new Set(prev);
              if (expanded) next.delete(row.id);
              else next.add(row.id);
              return next;
            }),
          indentSize: 24,
        }}
        columns={[
          {
            title: 'Код',
            key: 'code',
            width: 220,
            render: (_: unknown, c: SortCategoryRow) => (
              <Typography.Text code>{c.code}</Typography.Text>
            ),
          },
          {
            title: 'Название',
            key: 'name',
            width: 240,
            render: (_: unknown, c: SortCategoryRow) => c.name,
          },
          {
            title: 'Описание',
            key: 'description',
            render: (_: unknown, c: SortCategoryRow) => c.description ?? '—',
          },
          {
            title: 'Порядок',
            key: 'sortOrder',
            width: 90,
            align: 'right',
            render: (_: unknown, c: SortCategoryRow) => c.sortOrder,
          },
          {
            title: 'Состояние',
            key: 'state',
            width: 260,
            render: (_: unknown, c: SortCategoryRow) => stateTags(c),
          },
          {
            title: 'Действия',
            key: 'actions',
            width: 330,
            render: (_: unknown, c: SortCategoryRow) => actions(c),
          },
        ]}
        cardRender={card}
      />

      {modal && (
        <SortCategoryEditModal mode={modal} categories={items} onClose={() => setModal(null)} />
      )}
    </StickyPageHeader>
  );
}

/**
 * Скрывает отключённые записи вместе с отключённой категорией: её подкатегории
 * в таком режиме не видны, даже если сами включены.
 */
function hideDisabled(rows: readonly SortCategoryRow[]): SortCategoryRow[] {
  return rows
    .filter((r) => r.isActive)
    .map((r) => {
      const kids = (r.children ?? []).filter((c) => c.isActive);
      return { ...r, children: kids.length > 0 ? kids : undefined };
    });
}
