/**
 * Подписи и форматы окна «Группы (бета)». Незнакомое значение не прячем: показываем кодом,
 * как пришло (альфа-API, схема может расшириться раньше, чем веб).
 */
import type {
  Classification,
  ClassificationDebugCall,
  ClassificationItemStatus,
  ClassificationReason,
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
  none: 'модель выбрала «нет подходящего»',
  refusal: 'модель отказалась отвечать',
  empty_name: 'пустое наименование — в модель не отправлялось',
  missing_answer: 'в ответе модели нет этой строки',
  invalid_choice: 'модель вернула вариант не из списка',
  unexpected_answer: 'ответ модели незнакомого вида',
  call_failed: 'вызов модели не удался',
  directory_empty: 'в справочнике нет действующих вариантов',
};

export function reasonLabel(reason: string | null): string | null {
  if (reason === null) return null;
  return REASON_LABELS[reason as ClassificationReason] ?? reason;
}

const KIND_LABELS: Record<ClassificationDebugCall['kind'], string> = {
  embeddings: 'эмбеддинги',
  decisions: 'решения',
};
const PURPOSE_LABELS: Record<ClassificationDebugCall['purpose'], string> = {
  options: 'справочник',
  rows: 'строки',
};

/** «эмбеддинги · строки · часть 2» — что за вызов, без модели и цифр. */
export function callTitle(call: ClassificationDebugCall): string {
  const parts = [KIND_LABELS[call.kind] ?? call.kind, PURPOSE_LABELS[call.purpose] ?? call.purpose];
  if (call.chunk !== null) parts.push(`часть ${call.chunk + 1}`);
  return parts.join(' · ');
}

/** Уверенность 0..1 → «93 %»; нет — «—». */
export function fmtPercent(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DASH;
  return `${Math.round(value * 100)} %`;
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

/** Порог 0..1 → «0,6». */
export function fmtShare(value: number): string {
  return String(value).replace('.', ',');
}

/**
 * Названия вариантов по коду — из самого ответа: выбранные категории и подкатегории всех
 * строк. Код альтернативы, которого ни одна строка не выбрала, остаётся кодом: справочник
 * окно не грузит (его берёт сервер).
 */
export function knownNames(classification: Classification): Map<string, string> {
  const names = new Map<string, string>();
  for (const item of classification.items) {
    if (item.group) names.set(item.group.code, item.group.name);
    if (item.subgroup) names.set(item.subgroup.code, item.subgroup.name);
  }
  return names;
}

/** Ответ API без поля `debug`: то, что видит manager; отладка — отдельной вкладкой. */
export function withoutDebug(classification: Classification): { classification: Classification } {
  const { debug: _debug, ...rest } = classification;
  return { classification: rest };
}
