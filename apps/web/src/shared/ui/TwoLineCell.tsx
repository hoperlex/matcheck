import type { ReactNode } from 'react';
import { Typography } from 'antd';

/**
 * Ячейка в две строки: сверху значение, снизу мелкое уточнение — как у сторон документа
 * (documentPartyColumns.partyCell). Верхняя строка — шрифтом таблицы: на «Складах» он крупнее,
 * чем в «Операциях». Вторая строка есть всегда, даже пустая:
 * строки таблицы одной высоты. Не поместилось — целиком в подсказке.
 */
export function TwoLineCell({
  top,
  bottom,
  bottomTip,
}: {
  /** Текст — с обрезкой и подсказкой; узел (бейдж) — как есть. */
  top: ReactNode;
  bottom?: ReactNode;
  /** Подсказка нижней строки, если она не просто текст. */
  bottomTip?: string;
}): JSX.Element {
  const tip = bottomTip ?? (typeof bottom === 'string' ? bottom : undefined);
  return (
    <div style={{ width: '100%', minWidth: 0 }}>
      {typeof top === 'string' ? (
        <Typography.Text
          style={{ display: 'block', width: '100%', fontSize: 'inherit', lineHeight: 1.2 }}
          ellipsis={{ tooltip: top }}
        >
          {top}
        </Typography.Text>
      ) : (
        top
      )}
      <Typography.Text
        type="secondary"
        style={{ display: 'block', width: '100%', fontSize: 11, lineHeight: 1.2 }}
        ellipsis={tip ? { tooltip: tip } : true}
      >
        {bottom || '\u00a0'}
      </Typography.Text>
    </div>
  );
}
