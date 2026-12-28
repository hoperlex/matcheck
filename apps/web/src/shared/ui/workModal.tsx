// Рабочее окно портала — с таблицей, поиском или полями строк. Размер постоянный: antd ставит
// окно по центру, и высота «по содержимому» двигала бы строку поиска и поля при каждом ответе
// сервера. Окно во весь экран по высоте (mc-modal-fill, ModalLookStyle), прокручивается тело.

import type { ReactNode } from 'react';
import { Alert } from 'antd';

/** Свойства antd Modal: один размер у всех рабочих окон — окно поверх окна встаёт точно на место. */
export const WORK_MODAL = {
  width: 1400,
  rootClassName: 'mc-modal-fill',
  // Место под полосу прокрутки занято всегда: её появление не сдвигает поля.
  styles: { body: { scrollbarGutter: 'stable' } },
} as const;

/** То же окно, на телефоне — во весь экран, кнопки во всю ширину (mc-modal-phone, ModalLookStyle). */
export const PHONE_WORK_MODAL = { ...WORK_MODAL, rootClassName: 'mc-modal-fill mc-modal-phone' } as const;

/** Подвал с ошибкой над кнопками: видна при любой прокрутке, поля не сдвигает. */
export const footerWithError = (error: string | null, note?: ReactNode) => (buttons: ReactNode) => (
  <>
    {note}
    {error ? (
      <Alert
        type="error"
        showIcon
        message={error}
        style={{ marginBottom: 12, textAlign: 'left' }}
      />
    ) : null}
    {buttons}
  </>
);

/** Поля строки таблицы — на одной линии: подсказка под одним полем не сдвигает соседние. */
export const topCell = () => ({ style: { verticalAlign: 'top' as const } });

/** Текст в ячейке рядом с полями: отступ — до строки текста внутри поля высотой 32. */
export const CellText = ({ children }: { children: ReactNode }) => (
  <div style={{ paddingTop: 5 }}>{children}</div>
);
