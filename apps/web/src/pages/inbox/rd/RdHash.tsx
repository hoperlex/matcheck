import { Typography } from 'antd';
import { DASH } from './rdLabels';

/** Сколько первых символов sha256 показываем в таблицах. */
const SHORT_LEN = 12;

const MONO_STYLE = {
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
  fontSize: 12,
  whiteSpace: 'nowrap',
} as const;

/** «a3f9c01b22de…» — короткая запись sha256 для таблиц (полное значение — в `title` и в копировании). */
export function shortHash(value: string): string {
  return value.length > SHORT_LEN ? `${value.slice(0, SHORT_LEN)}…` : value;
}

/**
 * sha256 в таблице: первые 12 символов и «…», полное значение — в подсказке и по
 * кнопке копирования. Длинная строка в узкой колонке раздувала высоту строки; сверка
 * «совпадает» от этого не зависит — она идёт по полным значениям.
 */
export function RdHash({ value }: { value: string | null | undefined }) {
  if (!value) return <>{DASH}</>;
  return (
    <Typography.Text
      title={value}
      style={MONO_STYLE}
      copyable={{ text: value, tooltips: ['Копировать sha256', 'Скопировано'] }}
    >
      {shortHash(value)}
    </Typography.Text>
  );
}
