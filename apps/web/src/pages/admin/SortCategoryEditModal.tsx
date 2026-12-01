import { useState } from 'react';
import { Alert, Form, Input, InputNumber, Modal, Select, Switch, Typography, message } from 'antd';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  SORT_CATEGORY_CODE_PATTERN,
  type SortCategory,
  type SortCategoryCreate,
  type SortCategoryPatch,
} from '@matcheck/contracts';
import {
  SORT_CATEGORIES_KEY,
  createSortCategory,
  patchSortCategory,
  sortCategoryErrorText,
} from '../../services/sortCategories';

/** Что делает окно: новая категория, новая подкатегория выбранной категории или правка записи. */
export type SortCategoryModalMode =
  | { kind: 'create-category' }
  | { kind: 'create-sub'; parent: SortCategory }
  | { kind: 'edit'; item: SortCategory };

type FormValues = {
  code?: string;
  name: string;
  description?: string;
  sortOrder: number;
  isActive: boolean;
  /** Правка: id категории-родителя или TOP — запись верхнего уровня (категория). */
  parent?: string;
};

/** Значение пункта «верхний уровень» в выборе родителя (parentId: null в запросе). */
const TOP = '__top__';

const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;

function initialValues(mode: SortCategoryModalMode): FormValues {
  if (mode.kind !== 'edit') return { name: '', description: '', sortOrder: 0, isActive: true };
  const { item } = mode;
  return {
    name: item.name,
    description: item.description ?? '',
    sortOrder: item.sortOrder,
    isActive: item.isActive,
    parent: item.parentId ?? TOP,
  };
}

function titleOf(mode: SortCategoryModalMode): string {
  if (mode.kind === 'create-category') return 'Новая категория';
  if (mode.kind === 'create-sub') return `Новая подкатегория: ${mode.parent.name}`;
  return mode.item.parentId ? 'Изменить подкатегорию' : 'Изменить категорию';
}

/**
 * Окно создания и правки записи справочника. Рисуется только пока открыто:
 * родитель размонтирует его при закрытии, поэтому каждое открытие — чистая форма.
 *
 * Код задаётся только при создании. Ошибки сервера (409/422) показываются прямо
 * в окне понятным текстом, а не всплывающей строкой, которая успевает пропасть.
 */
export function SortCategoryEditModal({
  mode,
  categories,
  onClose,
}: {
  mode: SortCategoryModalMode;
  /** Все записи справочника: из них берутся категории верхнего уровня для выбора родителя. */
  categories: readonly SortCategory[];
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [form] = Form.useForm<FormValues>();
  const [error, setError] = useState<string | null>(null);
  const isEdit = mode.kind === 'edit';
  const isSub = mode.kind === 'edit' && mode.item.parentId !== null;
  // Запись с подкатегориями подкатегорией не стать (сервер ответит has_children):
  // выбор родителя у неё выключен, пока подкатегории не перенесены.
  const hasChildren = mode.kind === 'edit' && categories.some((c) => c.parentId === mode.item.id);

  const save = useMutation({
    mutationFn: async (v: FormValues) => {
      if (mode.kind === 'edit') {
        const { item } = mode;
        const body: SortCategoryPatch = {};
        const name = v.name.trim();
        const description = (v.description ?? '').trim();
        if (name !== item.name) body.name = name;
        if (description !== (item.description ?? '')) body.description = description;
        if (v.sortOrder !== item.sortOrder) body.sortOrder = v.sortOrder;
        if (v.isActive !== item.isActive) body.isActive = v.isActive;
        if (v.parent !== undefined) {
          const parentId = v.parent === TOP ? null : v.parent;
          if (parentId !== item.parentId) body.parentId = parentId;
        }
        // Ничего не менялось — запрос не нужен.
        if (Object.keys(body).length === 0) return;
        await patchSortCategory(item.id, body);
        return;
      }
      const body: SortCategoryCreate = {
        code: (v.code ?? '').trim(),
        name: v.name.trim(),
        description: (v.description ?? '').trim() || null,
        sortOrder: v.sortOrder,
        isActive: v.isActive,
      };
      if (mode.kind === 'create-sub') body.parentId = mode.parent.id;
      await createSortCategory(body);
    },
    onSuccess: () => {
      message.success('Сохранено');
      void qc.invalidateQueries({ queryKey: SORT_CATEGORIES_KEY });
      onClose();
    },
    onError: (err: unknown) => {
      setError(sortCategoryErrorText(err));
      // Запись или родитель пропали, пока окно было открыто, — список устарел.
      void qc.invalidateQueries({ queryKey: SORT_CATEGORIES_KEY });
    },
  });

  const parentOptions = [
    {
      value: TOP,
      label: isSub ? 'Сделать категорией (верхний уровень)' : 'Верхний уровень (категория)',
    },
    ...categories
      .filter((c) => c.parentId === null && (mode.kind !== 'edit' || c.id !== mode.item.id))
      .map((c) => ({ value: c.id, label: c.name })),
  ];

  return (
    <Modal
      open
      title={titleOf(mode)}
      okText="Сохранить"
      cancelText="Отмена"
      onOk={() => form.submit()}
      onCancel={onClose}
      confirmLoading={save.isPending}
      maskClosable={false}
    >
      <Form<FormValues>
        form={form}
        layout="vertical"
        initialValues={initialValues(mode)}
        onFinish={(v) => {
          setError(null);
          save.mutate(v);
        }}
      >
        {error && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />}
        {mode.kind === 'create-sub' && (
          <Form.Item label="Категория">
            <Typography.Text strong>{mode.parent.name}</Typography.Text>
          </Form.Item>
        )}
        {isEdit ? (
          <Form.Item label="Код">
            <Typography.Text code>{mode.item.code}</Typography.Text>
            <Typography.Text type="secondary" style={{ marginLeft: 8 }}>
              после создания не меняется
            </Typography.Text>
          </Form.Item>
        ) : (
          <Form.Item
            name="code"
            label="Код"
            extra="Строчные латинские буквы, цифры и «_», до 32 символов. После создания не меняется."
            rules={[
              { required: true, message: 'Укажите код' },
              {
                pattern: SORT_CATEGORY_CODE_PATTERN,
                message: 'Только строчные латинские буквы, цифры и «_», до 32 символов',
              },
            ]}
          >
            <Input maxLength={32} autoComplete="off" />
          </Form.Item>
        )}
        {isEdit && (
          <Form.Item
            name="parent"
            label="Категория"
            extra={
              hasChildren
                ? 'У категории есть подкатегории: сначала перенесите их в другую категорию, тогда её можно будет сделать подкатегорией.'
                : isSub
                  ? undefined
                  : 'Чтобы сделать запись подкатегорией, выберите категорию.'
            }
            rules={[{ required: true, message: 'Выберите категорию' }]}
          >
            <Select options={parentOptions} disabled={hasChildren} />
          </Form.Item>
        )}
        <Form.Item
          name="name"
          label="Название"
          rules={[
            { required: true, whitespace: true, message: 'Укажите название' },
            { max: 200, message: 'Не длиннее 200 символов' },
          ]}
        >
          <Input maxLength={200} />
        </Form.Item>
        <Form.Item
          name="description"
          label="Описание"
          extra="Подсказка сортировщику: что относится к этой категории."
          rules={[{ max: 2000, message: 'Не длиннее 2000 символов' }]}
        >
          <Input.TextArea rows={3} />
        </Form.Item>
        <Form.Item
          name="sortOrder"
          label="Порядок"
          extra="Меньше — выше в списке; при равенстве — по названию."
          rules={[{ required: true, type: 'number', message: 'Укажите целое число' }]}
        >
          <InputNumber precision={0} min={INT32_MIN} max={INT32_MAX} style={{ width: 160 }} />
        </Form.Item>
        <Form.Item name="isActive" label="Активна" valuePropName="checked">
          <Switch />
        </Form.Item>
      </Form>
    </Modal>
  );
}
