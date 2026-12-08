import { useState } from 'react';
import {
  Button,
  Card,
  Form,
  Input,
  InputNumber,
  Space,
  Spin,
  Switch,
  Typography,
  message,
} from 'antd';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  RD_OR_MODEL_MAX_CHARS,
  SORTING_MAX_CONCURRENCY,
  SORTING_MAX_SHORTLIST_K,
  SORTING_SETTINGS_DEFAULTS,
  type AppSettings,
  type AppSettingsUpdate,
} from '@matcheck/contracts';
import { api } from '../../services/api';
import { APP_SETTINGS_KEY } from '../../services/sorting';

const D = SORTING_SETTINGS_DEFAULTS;

type ModelField = 'sortingDecisionModel' | 'sortingEmbeddingModel';
type NumberField = 'sortingShortlistK' | 'sortingThreshold' | 'sortingConcurrency';

/** Черновик: поле есть — его правили; `null` у числа — поле очищено (сохранять нельзя). */
type Draft = Partial<Record<ModelField, string> & Record<NumberField, number | null>>;

const MODEL_FIELDS: ModelField[] = ['sortingDecisionModel', 'sortingEmbeddingModel'];
const NUMBER_FIELDS: NumberField[] = [
  'sortingShortlistK',
  'sortingThreshold',
  'sortingConcurrency',
];

/**
 * Тело PUT из черновика: только изменённые поля. Пустая модель — значение по умолчанию
 * (сервер пустую строку не принимает). `invalid` — очищено числовое поле.
 */
export function sortingSettingsPatch(
  draft: Draft,
  saved: AppSettings,
): { body: AppSettingsUpdate; invalid: boolean } {
  const body: AppSettingsUpdate = {};
  let invalid = false;
  for (const f of MODEL_FIELDS) {
    const v = draft[f];
    if (v === undefined) continue;
    const model = v.trim() === '' ? D[f] : v.trim();
    if (model !== saved[f]) body[f] = model;
  }
  for (const f of NUMBER_FIELDS) {
    if (!(f in draft)) continue;
    const v = draft[f];
    if (v === null || v === undefined) invalid = true;
    else if (v !== saved[f]) body[f] = v;
  }
  return { body, invalid };
}

/**
 * Блок «Сортировка строк (бета)» страницы «Настройки»: включение, модели OpenRouter
 * (решений и эмбеддингов), K шорт-листа, порог уверенности, параллельность. Значения в
 * ответе GET — действующие (сохранённое или по умолчанию). «Включена» сохраняется сразу,
 * остальное — кнопкой «Сохранить», и в PUT уходят только изменённые поля: соседние
 * настройки страницы запрос не задевает. Править — с правом edit на «Настройки» (как
 * остальное на странице); сервер пускает PUT только admin.
 */
export function SortingSettingsCard({
  settings,
  loading,
  canEdit,
}: {
  settings: AppSettings | undefined;
  loading: boolean;
  canEdit: boolean;
}) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState<Draft>({});

  const saveEnabled = useMutation({
    mutationFn: (sortingEnabled: boolean) =>
      api.put<AppSettings>('/admin/settings', { sortingEnabled }),
    onSuccess: (data) => {
      qc.setQueryData(APP_SETTINGS_KEY, data);
      message.success(
        data.sortingEnabled ? 'Сортировка строк включена' : 'Сортировка строк выключена',
      );
    },
    onError: (err: unknown) => {
      message.error(err instanceof Error ? err.message : 'Не удалось сохранить');
    },
  });

  const save = useMutation({
    mutationFn: (body: AppSettingsUpdate) => api.put<AppSettings>('/admin/settings', body),
    // Ответ PUT — все настройки: сначала в кэш, потом сброс черновика (иначе поля на миг
    // вернутся к старым значениям из кэша).
    onSuccess: (data) => {
      qc.setQueryData(APP_SETTINGS_KEY, data);
      setDraft({});
      message.success('Настройки сортировки сохранены');
    },
    onError: (err: unknown) => {
      message.error(err instanceof Error ? err.message : 'Не удалось сохранить');
    },
  });

  if (loading || !settings) {
    return (
      <Card title="Сортировка строк (бета)" size="small">
        {loading ? (
          <Spin />
        ) : (
          <Typography.Text type="secondary">Настройки не загрузились.</Typography.Text>
        )}
      </Card>
    );
  }

  const value = <F extends ModelField | NumberField>(f: F) =>
    (f in draft ? draft[f] : settings[f]) as F extends ModelField ? string : number | null;
  const { body, invalid } = sortingSettingsPatch(draft, settings);
  const dirty = Object.keys(body).length > 0;
  const busy = save.isPending || !canEdit;
  const setField = (f: ModelField | NumberField, v: string | number | null) =>
    setDraft((d) => ({ ...d, [f]: v }));

  return (
    <Card title="Сортировка строк (бета)" size="small">
      <Typography.Paragraph type="secondary">
        Строки распознанных документов раскладываются по справочнику «Категории материалов» моделью
        решений OpenRouter: кнопка «Группы (бета)» в карточке документа и сортировка позиций в окне
        «Распознать в RD» (admin и manager). Результат нигде не сохраняется.
      </Typography.Paragraph>
      <Form layout="vertical">
        <Form.Item
          label="Включена"
          extra="Выключено — кнопок сортировки нет, сервер на запрос отвечает отказом."
        >
          <Switch
            aria-label="Сортировка строк включена"
            checked={settings.sortingEnabled}
            loading={saveEnabled.isPending}
            disabled={saveEnabled.isPending || !canEdit}
            onChange={(checked) => saveEnabled.mutate(checked)}
          />
        </Form.Item>
        <Form.Item
          label="Модель решений"
          extra={`По умолчанию ${D.sortingDecisionModel} (пустое поле — оно же). Id вида vendor/model.`}
        >
          <Input
            aria-label="Модель решений"
            value={value('sortingDecisionModel')}
            placeholder={D.sortingDecisionModel}
            maxLength={RD_OR_MODEL_MAX_CHARS}
            disabled={busy}
            onChange={(e) => setField('sortingDecisionModel', e.target.value)}
          />
        </Form.Item>
        <Form.Item
          label="Модель эмбеддингов (шорт-лист)"
          extra={`По умолчанию ${D.sortingEmbeddingModel} (пустое поле — оно же).`}
        >
          <Input
            aria-label="Модель эмбеддингов"
            value={value('sortingEmbeddingModel')}
            placeholder={D.sortingEmbeddingModel}
            maxLength={RD_OR_MODEL_MAX_CHARS}
            disabled={busy}
            onChange={(e) => setField('sortingEmbeddingModel', e.target.value)}
          />
        </Form.Item>
        <Space wrap size={[24, 0]} align="start">
          <Form.Item
            style={{ maxWidth: 260 }}
            label="K — вариантов на строку"
            extra={`Ближайших из справочника, 1–${SORTING_MAX_SHORTLIST_K}. По умолчанию ${D.sortingShortlistK}.`}
          >
            <InputNumber
              aria-label="K — вариантов на строку"
              min={1}
              max={SORTING_MAX_SHORTLIST_K}
              precision={0}
              value={value('sortingShortlistK')}
              disabled={busy}
              onChange={(v) => setField('sortingShortlistK', v)}
            />
          </Form.Item>
          <Form.Item
            style={{ maxWidth: 260 }}
            label="Порог уверенности"
            extra={`Ниже — «низкая уверенность», 0–1. По умолчанию ${String(D.sortingThreshold).replace('.', ',')}.`}
          >
            <InputNumber
              aria-label="Порог уверенности"
              min={0}
              max={1}
              step={0.05}
              precision={2}
              decimalSeparator=","
              value={value('sortingThreshold')}
              disabled={busy}
              onChange={(v) => setField('sortingThreshold', v)}
            />
          </Form.Item>
          <Form.Item
            style={{ maxWidth: 260 }}
            label="Параллельность"
            extra={`Частей по 25 строк одновременно, 1–${SORTING_MAX_CONCURRENCY}. По умолчанию ${D.sortingConcurrency}.`}
          >
            <InputNumber
              aria-label="Параллельность"
              min={1}
              max={SORTING_MAX_CONCURRENCY}
              precision={0}
              value={value('sortingConcurrency')}
              disabled={busy}
              onChange={(v) => setField('sortingConcurrency', v)}
            />
          </Form.Item>
        </Space>
        <div>
          <Button
            type="primary"
            onClick={() => save.mutate(body)}
            disabled={!dirty || invalid || !canEdit}
            loading={save.isPending}
          >
            Сохранить
          </Button>
        </div>
      </Form>
    </Card>
  );
}
