import { ApiError } from './api';
import { LocalDbOwnerError } from '../lib/db';

/**
 * Отказ из-за СЕССИИ, а не из-за самой правки или фото. Повтор после входа
 * пройдёт, поэтому запись остаётся в очереди как есть: без attempts++, без
 * backoff и без пометки «заблокировано», а проход очереди прерывается —
 * следующие записи упрутся в то же самое.
 *
 *  - 401 (любой): сессия кончилась или сервер её не узнал. Раньше очередь
 *    удаляла мутацию при любом 4xx — и неотправленная правка пропадала
 *    вместе с сессией;
 *  - 403 `sso_no_access`: в su10 отозван доступ; вернут — правка уйдёт;
 *  - `ApiError(0, 'idle')`: вкладка простаивает, продление ждёт действия;
 *  - `ApiError(0, 'account_changed')` и LocalDbOwnerError: во вкладке другой
 *    человек — чужое не отправляем и в чужую базу не пишем.
 */
export function isSessionHold(err: unknown): boolean {
  if (err instanceof LocalDbOwnerError) return true;
  if (!(err instanceof ApiError)) return false;
  if (err.status === 401) return true;
  if (err.status === 403 && err.code === 'sso_no_access') return true;
  return err.status === 0 && (err.code === 'idle' || err.code === 'account_changed');
}
