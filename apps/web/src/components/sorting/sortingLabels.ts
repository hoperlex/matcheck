/**
 * Подписи и форматы окна «Группы (бета)». Незнакомое значение не прячем: показываем кодом,
 * как пришло (бета-API, схема может расшириться раньше, чем веб).
 */
import type {
  Classification,
  ClassificationDebugCall,
  ClassificationItem,
  ClassificationItemStatus,
  ClassificationPassThresholds,
  ClassificationReason,
  ClassificationStep,
  ClassificationThresholds,
  ClassificationUsage,
} from '@matcheck/contracts';

/** Нет значения. Не «0»: отсутствие данных и ноль — разные вещи. */
export const DASH = '—';

export const STATUS_LABELS: Record<ClassificationItemStatus, string> = {
  classified: 'уверенно',
  low_confidence: 'низкая уверенность',
  unclassified: 'не определено',
  error: 'ошибка',
};

export const STATUS_COLORS: Record<ClassificationItemStatus, string> = {
  classified: 'green',
  low_confidence: 'gold',
  unclassified: 'default',
  error: 'red',
};

/** Порядок статусов при сортировке колонки: от лучшего к худшему. */
export const STATUS_ORDER: ClassificationItemStatus[] = [
  'classified',
  'low_confidence',
  'unclassified',
  'error',
];

export function statusLabel(status: string): string {
  return STATUS_LABELS[status as ClassificationItemStatus] ?? status;
}

const REASON_LABELS: Record<ClassificationReason, string> = {
  below_threshold: 'уверенность ниже порога',
  no_confidence: 'модель не дала уверенность',
  none_preferred: 'модель склонялась к «нет подходящего»',
  none: 'модель выбрала «нет подходящего»',
  refusal: 'модель отказалась отвечать',
  below_floor: 'вероятность ниже отсечки',
  empty_name: 'пустое наименование — в модель не отправлялось',
  missing_answer: 'в ответе модели нет этой строки',
  invalid_choice: 'модель вернула вариант не из списка',
  unexpected_answer: 'ответ модели незнакомого вида',
  call_failed: 'вызов модели не удался',
  directory_empty: 'в справочнике нет действующих категорий',
};

/**
 * Сервер сравнивает вероятность с отсечкой и порогом до округления, а окно показывает
 * округлённые проценты: 0,01996 при отсечке 0,02 — «2 %», но ниже отсечки. Без пояснения
 * это выглядит противоречием.
 */
const ROUNDING_NOTE = 'сравнение до округления';

/**
 * Причина по-русски. У `below_floor` и `below_threshold` — граница того захода, к которому
 * причина относится (если известна), и пояснение «сравнение до округления».
 */
export function reasonLabel(
  reason: string | null,
  limits?: ClassificationPassThresholds | null,
): string | null {
  if (reason === null) return null;
  const label = REASON_LABELS[reason as ClassificationReason] ?? reason;
  if (reason === 'below_floor' || reason === 'below_threshold') {
    const limit = reason === 'below_floor' ? limits?.floor : limits?.lowConfidence;
    const bound = typeof limit === 'number' ? ` ${fmtLimit(limit)}` : '';
    return `${label}${bound} (${ROUNDING_NOTE})`;
  }
  return label;
}

export type ClassificationPass = keyof ClassificationThresholds;

export const PASS_LABELS: Record<ClassificationPass, string> = {
  category: 'категория',
  subcategory: 'подкатегория',
};

/**
 * К какому заходу относится причина строки (план `plan-two-pass.md`, раздел 4): ошибка — тот
 * заход, где она случилась; «не определено» — заход 1; «низкая уверенность» — заход 1, если
 * категория «низкая», иначе заход 2. null — строка в модель не уходила.
 */
export function reasonPass(item: ClassificationItem): ClassificationPass | null {
  switch (item.status) {
    case 'error':
      if (item.category?.status === 'error') return 'category';
      if (item.subcategory?.status === 'error') return 'subcategory';
      return null;
    case 'unclassified':
      return item.category ? 'category' : null;
    case 'low_confidence':
      if (item.category?.status === 'low_confidence') return 'category';
      return item.subcategory ? 'subcategory' : null;
    default:
      return null;
  }
}

/** Подсказка к итогу строки: «подкатегория: вызов модели не удался». */
export function rowReasonText(
  item: ClassificationItem,
  thresholds: ClassificationThresholds,
): string | null {
  if (item.reason === null) return null;
  const pass = reasonPass(item);
  const text = reasonLabel(item.reason, pass ? thresholds[pass] : null);
  return pass ? `${PASS_LABELS[pass]}: ${text}` : text;
}

/**
 * Процент шага для сортировки колонки: у назначенного — его уверенность, у «ниже отсечки» —
 * вероятность кандидата; иначе null (строка уходит в конец, как «без уверенности»).
 */
export function stepPercent(step: ClassificationStep | null): number | null {
  if (!step) return null;
  if (step.choice) return step.confidence;
  if (step.reason === 'below_floor') return step.candidate?.confidence ?? null;
  return null;
}

const PURPOSE_LABELS: Record<ClassificationDebugCall['purpose'], string> = {
  category: 'категории',
  subcategory: 'подкатегории',
};

/** «решения · подкатегории · часть 2» — что за вызов, без модели и цифр. */
export function callTitle(call: ClassificationDebugCall): string {
  return ['решения', PURPOSE_LABELS[call.purpose] ?? call.purpose, `часть ${call.chunk + 1}`].join(
    ' · ',
  );
}

/** Вызовы с разбивкой по заходам: «2 (категории 1, подкатегории 1)». */
export function fmtCalls(usage: ClassificationUsage): string {
  const { category, subcategory } = usage.callsByPass;
  return `${fmtInt(usage.calls)} (категории ${fmtInt(category)}, подкатегории ${fmtInt(subcategory)})`;
}

/** Отсечка и порог одного захода: «отсечка 2 %, порог 60 %». */
export function fmtPassThresholds(t: ClassificationPassThresholds): string {
  return `отсечка ${fmtLimit(t.floor)}, порог ${fmtLimit(t.lowConfidence)}`;
}

/** Уверенность 0..1 → «93 %»; нет — «—». */
export function fmtPercent(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DASH;
  return `${Math.round(value * 100)} %`;
}

/**
 * Граница 0..1 → процент без округления до целого: 0,02 → «2 %», 0,025 → «2,5 %». Граница
 * задаётся в «Настройках» числом, и «3 %» вместо 2,5 ввело бы в заблуждение.
 */
export function fmtLimit(value: number): string {
  return `${String(Number((value * 100).toFixed(2))).replace('.', ',')} %`;
}

/** Миллисекунды → «850 мс» / «1,4 с»; нет значения — «—». */
export function fmtDuration(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return DASH;
  if (ms < 1000) return `${Math.round(ms)} мс`;
  return `${(ms / 1000).toFixed(1).replace('.', ',')} с`;
}

/** Стоимость в долларах: до 8 знаков (вызов стоит доли цента), без хвоста нулей. */
export function fmtUsd(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DASH;
  const text = value.toFixed(8).replace(/0+$/, '').replace(/\.$/, '').replace('.', ',');
  return `$${text}`;
}

/** Число с разделителем тысяч; нет значения — «—». */
export function fmtInt(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DASH;
  return value.toLocaleString('ru-RU');
}

/** Доля 0..1 как в «Настройках» → «0,6». */
export function fmtShare(value: number): string {
  return String(value).replace('.', ',');
}

/**
 * Названия категорий и подкатегорий по коду — из самого ответа: назначенные и кандидаты «ниже
 * отсечки» обоих заходов всех строк. Коды справочника уникальны на обоих уровнях, поэтому
 * карта одна. Код альтернативы, которого ни одна строка не назвала, остаётся кодом:
 * справочник окно не грузит (его берёт сервер).
 */
export function knownNames(classification: Classification): Map<string, string> {
  const names = new Map<string, string>();
  const add = (ref: { code: string; name: string } | null | undefined) => {
    if (ref) names.set(ref.code, ref.name);
  };
  for (const item of classification.items) {
    add(item.group);
    add(item.subgroup);
    for (const step of [item.category, item.subcategory]) {
      add(step?.choice);
      add(step?.candidate);
    }
  }
  return names;
}

/** Ответ API без поля `debug`: то, что видит не-admin; отладка — отдельной вкладкой. */
export function withoutDebug(classification: Classification): { classification: Classification } {
  const { debug: _debug, ...rest } = classification;
  return { classification: rest };
}
