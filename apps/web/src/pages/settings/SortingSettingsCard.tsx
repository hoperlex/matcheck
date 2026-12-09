import { useState } from 'react';
import {
  Button,
  Card,
  Form,
  Input,
  InputNumber,
  Popconfirm,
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
  SORTING_SETTINGS_DEFAULTS,
  type AppSettings,
  type AppSettingsUpdate,
} from '@matcheck/contracts';
import { fmtShare } from '../../components/sorting/sortingLabels';
import { api } from '../../services/api';
import { APP_SETTINGS_KEY } from '../../services/sorting';
import { formatDateTimeRu } from '../../shared/utils/formatRu';

const D = SORTING_SETTINGS_DEFAULTS;

type ModelField = 'sortingDecisionModel';
type NumberField =
  | 'sortingCategoryFloor'
  | 'sortingCategoryThreshold'
  | 'sortingSubcategoryFloor'
  | 'sortingSubcategoryThreshold'
  | 'sortingConcurrency';

/** Черновик: поле есть — его правили; `null` у числа — поле очищено (сохранять нельзя). */
type Draft = Partial<Record<ModelField, string> & Record<NumberField, number | null>>;

const MODEL_FIELDS: ModelField[] = ['sortingDecisionModel'];
const NUMBER_FIELDS: NumberField[] = [
  'sortingCategoryFloor',
  'sortingCategoryThreshold',
  'sortingSubcategoryFloor',
  'sortingSubcategoryThreshold',
  'sortingConcurrency',
];

/**
 * Пары «отсечка + порог уверенности» двух заходов: сервер требует отсечку не выше порога.
 * `floorHint` — что значит отсечка на этом заходе.
 */
const PAIRS = {
  category: {
    level: 'Категория',
    floor: 'sortingCategoryFloor',
    threshold: 'sortingCategoryThreshold',
    floorHint: 'Ниже — категория не назначается',
  },
  subcategory: {
    level: 'Подкатегория',
    floor: 'sortingSubcategoryFloor',
    threshold: 'sortingSubcategoryThreshold',
    floorHint: 'Ниже — подкатегория не назначается, остаётся категория',
  },
} as const satisfies Record<
  string,
  { level: string; floor: NumberField; threshold: NumberField; floorHint: string }
>;
type Pass = keyof typeof PAIRS;

/**
 * Тело PUT из черновика: только изменённые поля. Пустая модель — значение по умолчанию
 * (сервер пустую строку не принимает). `invalid` — очищено числовое поле или у пары отсечка
 * выше порога (`pairInvalid` — у каких заходов): сервер такое отклонит (400
 * `sorting_threshold_invalid`), поэтому сохранять нельзя.
 */
export function sortingSettingsPatch(
  draft: Draft,
  saved: AppSettings,
): { body: AppSettingsUpdate; invalid: boolean; pairInvalid: Record<Pass, boolean> } {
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
  // Пара — по действующим значениям, как проверяет сервер: правленое поле из черновика,
  // остальное — из ответа GET. Очищенное поле здесь не считается: оно уже `invalid`.
  const current = (f: NumberField) => (f in draft ? draft[f] : saved[f]);
  const pairInvalid = { category: false, subcategory: false };
  for (const pass of Object.keys(PAIRS) as Pass[]) {
    const floor = current(PAIRS[pass].floor);
    const threshold = current(PAIRS[pass].threshold);
    if (typeof floor === 'number' && typeof threshold === 'number' && floor > threshold) {
      pairInvalid[pass] = true;
      invalid = true;
    }
  }
  return { body, invalid, pairInvalid };
}

/**
 * Блок «Сортировка строк (бета)» страницы «Настройки»: включение, модель решений OpenRouter,
 * отсечка и порог уверенности для каждого из двух заходов (категория, подкатегория),
 * параллельность. Значения в ответе GET — действующие (сохранённое или по умолчанию).
 * «Включена» и «Автокатегоризация УПД приёмок» сохраняются сразу (каждая — своим запросом и
 * только своим полем), остальное — кнопкой «Сохранить», и в PUT уходят только изменённые поля:
 * соседние настройки страницы запрос не задевает. Первое включение автокатегоризации — через
 * подтверждение: сервер запоминает дату один раз (`autoUpdSince`), и она больше не сдвигается.
 * Выключение — тоже через подтверждение: ② приёмок с новыми УПД, поставленные за паузу, после
 * включения придётся поставить заново (документы закроются с категориями — ② устареет). Отсечка выше порога того же
 * захода — ошибка у поля, «Сохранить» недоступна. Править — с правом edit на «Настройки» (как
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

  // Автокатегоризация УПД — свой запрос и только своё поле, в «Сохранить» не входит.
  const saveAutoUpd = useMutation({
    mutationFn: (autoUpdEnabled: boolean) =>
      api.put<AppSettings>('/admin/settings', { autoUpdEnabled }),
    onSuccess: (data) => {
      qc.setQueryData(APP_SETTINGS_KEY, data);
      message.success(
        data.autoUpdEnabled ? 'Автокатегоризация УПД включена' : 'Автокатегоризация УПД выключена',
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
  const { body, invalid, pairInvalid } = sortingSettingsPatch(draft, settings);
  const dirty = Object.keys(body).length > 0;
  const busy = save.isPending || !canEdit;
  const setField = (f: ModelField | NumberField, v: string | number | null) =>
    setDraft((d) => ({ ...d, [f]: v }));
  // Первое включение: даты ещё нет и функция выключена. Дальше дата зафиксирована навсегда —
  // повторное включение и выключение подтверждения не просят.
  const autoUpdFirstEnable = !settings.autoUpdEnabled && settings.autoUpdSince === null;
  // Подтверждение просят первое включение и любое выключение (последствие для ②, поставленных за
  // паузу); повторное включение после паузы — сразу.
  const autoUpdConfirm = autoUpdFirstEnable ? 'enable' : settings.autoUpdEnabled ? 'disable' : null;
  // Подсказка по трём состояниям: даты нет; дата есть и функция работает; дата есть, функция
  // выключена (новые УПД ждут и обработаются после включения — с учётом времени паузы).
  const autoUpdSinceText =
    settings.autoUpdSince === null ? '' : formatDateTimeRu(settings.autoUpdSince);
  const autoUpdHint =
    settings.autoUpdSince === null
      ? 'При первом включении запомнится дата: категоризироваться будут только УПД, полученные после неё'
      : settings.autoUpdEnabled
        ? `Категоризируются УПД, полученные из ЭДО или загруженные с ${autoUpdSinceText}`
        : `Выключена: новые УПД ждут. После включения категоризируются УПД, полученные из ЭДО или загруженные с ${autoUpdSinceText}, — в том числе за время паузы. ②, поставленные за паузу на приёмки с новыми УПД, после включения придётся поставить заново.`;

  return (
    <Card title="Сортировка строк (бета)" size="small">
      <Typography.Paragraph type="secondary">
        Строки распознанных документов раскладываются по справочнику «Категории материалов» моделью
        решений OpenRouter: кнопка «Группы (бета)» в карточке документа и сортировка позиций в окне
        «Распознать в RD» (только admin). Результат нигде не сохраняется.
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
        <Form.Item label="Автокатегоризация УПД приёмок" extra={autoUpdHint}>
          <Popconfirm
            disabled={autoUpdConfirm === null}
            title={
              autoUpdConfirm === 'disable'
                ? 'Выключить автокатегоризацию?'
                : 'Включить автокатегоризацию УПД?'
            }
            description={
              <div style={{ maxWidth: 360 }}>
                {autoUpdConfirm === 'disable'
                  ? 'Новые УПД будут ждать. После включения ②, поставленные за паузу на приёмки с новыми УПД, придётся поставить заново.'
                  : 'Дата включения запоминается один раз и дальше не меняется, даже если функцию выключить и включить снова. Категоризироваться будут только УПД, полученные из ЭДО или загруженные после этой даты; УПД, уже попавшие в портал, категоризироваться не будут.'}
              </div>
            }
            okText={autoUpdConfirm === 'disable' ? 'Выключить' : 'Включить'}
            cancelText="Отмена"
            onConfirm={() => saveAutoUpd.mutate(autoUpdConfirm !== 'disable')}
          >
            <Switch
              aria-label="Автокатегоризация УПД приёмок"
              checked={settings.autoUpdEnabled}
              loading={saveAutoUpd.isPending}
              disabled={saveAutoUpd.isPending || !canEdit}
              // Когда нужно подтверждение (первое включение, выключение), решает оно, а не сам
              // переключатель.
              onChange={(checked) => {
                if (autoUpdConfirm === null) saveAutoUpd.mutate(checked);
              }}
            />
          </Popconfirm>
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
        {(Object.keys(PAIRS) as Pass[]).map((pass) => {
          const { level, floor, threshold, floorHint } = PAIRS[pass];
          return (
            <Space key={pass} wrap size={[24, 0]} align="start" style={{ display: 'flex' }}>
              <Form.Item
                style={{ maxWidth: 260 }}
                label={`${level}: отсечка`}
                validateStatus={pairInvalid[pass] ? 'error' : undefined}
                help={pairInvalid[pass] ? 'Отсечка выше порога уверенности' : undefined}
                extra={`${floorHint}, 0–1. По умолчанию ${fmtShare(D[floor])}.`}
              >
                <InputNumber
                  aria-label={`${level}: отсечка`}
                  min={0}
                  max={1}
                  step={0.01}
                  precision={2}
                  decimalSeparator=","
                  value={value(floor)}
                  disabled={busy}
                  onChange={(v) => setField(floor, v)}
                />
              </Form.Item>
              <Form.Item
                style={{ maxWidth: 260 }}
                label={`${level}: порог уверенности`}
                extra={`Ниже — «низкая уверенность», 0–1. По умолчанию ${fmtShare(D[threshold])}.`}
              >
                <InputNumber
                  aria-label={`${level}: порог уверенности`}
                  min={0}
                  max={1}
                  step={0.05}
                  precision={2}
                  decimalSeparator=","
                  value={value(threshold)}
                  disabled={busy}
                  onChange={(v) => setField(threshold, v)}
                />
              </Form.Item>
            </Space>
          );
        })}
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
