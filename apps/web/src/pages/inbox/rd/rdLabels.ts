/**
 * Подписи окна «Распознать в RD»: состояния RD, причины ожидания, коды отказа,
 * статус OCR — и форматы (секунды, даты, размер). Незнакомое значение не
 * прячем и не подменяем догадкой: показываем кодом, как пришло от RD.
 */

/** Нет значения. Не «0»: отсутствие данных и ноль — разные вещи. */
export const DASH = '—';

/** Состояния заявки RD (контракт v2). */
const STATE_LABELS: Record<string, string> = {
  uploading: 'Загрузка файлов',
  uploaded: 'Файлы загружены, ждёт обработки',
  rendering: 'Подготовка листов',
  ready: 'Готова к запуску',
  launching: 'Запуск',
  running: 'Идёт распознавание',
  assembling: 'Сборка результата',
  completed: 'Готово',
  failed: 'Ошибка',
  canceled: 'Отменена',
  expired: 'Истекла',
};

export function rdStateLabel(state: string | null | undefined): string {
  if (!state) return DASH;
  return STATE_LABELS[state] ?? state;
}

/** Причины ожидания (`waiting_reason`): заявка ждёт, просто продолжаем опрос. */
const WAITING_LABELS: Record<string, string> = {
  inflight_limit: 'ждёт место в нашей квоте: у нас одна заявка разом',
  render_capacity: 'ждёт свободного места на отрисовку листов у RD',
  intake_closed: 'приём заявок у RD временно закрыт',
  route_unavailable: 'у RD нет доступного маршрута обработки',
  document_job_active: 'у RD уже идёт обработка этого документа',
};

export function rdWaitingReasonLabel(reason: string): string {
  return WAITING_LABELS[reason] ?? reason;
}

/** Этап обработки (`progress.run_kind`): `ocr` → `extract`. */
const RUN_KIND_LABELS: Record<string, string> = {
  ocr: 'Распознавание текста (OCR)',
  extract: 'Извлечение данных',
};

export function rdRunKindLabel(kind: string): string {
  return RUN_KIND_LABELS[kind] ?? kind;
}

/** Этапы в `execution.stages[].name`: `render`, `ocr`, `extract`. */
const STAGE_LABELS: Record<string, string> = {
  render: 'Отрисовка листов',
  ocr: 'OCR',
  extract: 'Извлечение',
};

export function rdStageLabel(name: string): string {
  return STAGE_LABELS[name] ?? name;
}

/** Фаза нашего прогона. */
const PHASE_LABELS: Record<string, string> = {
  draft: 'Черновик',
  submitted: 'Отправлен',
  finished: 'Завершён',
};

export function rdPhaseLabel(phase: string): string {
  return PHASE_LABELS[phase] ?? phase;
}

/** Коды ошибок: ответы RD (`error.code`) и наши локальные (`error_code` прогона). */
const ERROR_LABELS: Record<string, string> = {
  too_many_pages: 'листов больше допустимого',
  pdf_encrypted: 'PDF защищён паролем',
  empty_document: 'пустой документ',
  corrupt_file: 'файл повреждён',
  image_too_large: 'изображение слишком большое',
  image_too_small: 'изображение слишком маленькое',
  content_mismatch: 'содержимое файла не совпало с заявленным',
  unsupported_content: 'тип содержимого не поддерживается',
  source_missing: 'исходный файл у RD пропал',
  intake_failed: 'не удалось принять файл',
  document_render_failed: 'не удалось отрисовать листы',
  no_recognizable_pages: 'нет листов, пригодных для распознавания',
  recognition_failed: 'распознавание не удалось',
  deadline_exceeded: 'срок обработки истёк',
  result_assembly_failed: 'не удалось собрать результат',
  job_canceled: 'задача отменена',
  job_missing: 'задача пропала у RD',
  upload_expired: 'файлы не подтвердили вовремя',
  result_missing: 'результат у RD пропал',
  result_unavailable: 'результата у заявки нет',
  request_not_found: 'заявка у RD не найдена',
  abandoned_local: 'закрыт у нас: RD недоступен по доступу',
  // Отказы приёма загрузки (`POST /complete`) и ответы RD, которые мы не смогли принять.
  upload_missing: 'файл не загружен по выданной ссылке',
  upload_empty: 'загруженный файл пустой',
  size_mismatch: 'размер загруженного файла не совпал с заявленным',
  request_conflict: 'ключ заявки уже занят другим запросом',
  result_fetch_failed: 'не удалось забрать результат у RD',
  bad_response: 'RD вернул ответ, который не удалось разобрать',
  response_too_large: 'ответ RD слишком большой',
  aborted: 'запрос к RD прерван',
  rd_access_denied: 'RD отказал в доступе — настройка на стороне RD',
  // Наши коды прогона (`error_code` в БД и `error` в ответах API окна; русский текст сервер даёт сам).
  send_timeout: 'отправка не уложилась в отведённое время',
  rd_failed: 'заявка завершилась ошибкой у RD',
  rd_rejected: 'RD отклонил заявку',
  rd_send_failed: 'не удалось отправить заявку в RD',
  rd_busy: 'сервер занят другой сборкой или отправкой',
  draft_race: 'черновик заменила параллельная сборка',
  draft_timeout: 'сборка превью не уложилась в отведённое время',
  draft_expired: 'черновик устарел',
  draft_bytes_missing: 'байты черновика пропали',
  file_changed: 'файл изменился после сборки превью',
  storage_failed: 'не удалось прочитать файл из хранилища',
  send_in_progress: 'отправка уже идёт',
  send_blocked: 'отправка заблокирована проверками',
  already_sent: 'черновик уже отправлен',
  run_finished: 'прогон уже завершён',
  open_run_exists: 'по документу уже есть незавершённый прогон',
  rd_not_configured: 'RD не настроен',
  rd_unavailable: 'RD недоступен',
  rd_cancel_failed: 'не удалось отменить заявку в RD',
  send_internal_error: 'внутренняя ошибка отправки',
  poll_internal_error: 'внутренняя ошибка опроса',
  rd_internal_error: 'внутренняя ошибка прогона RD',
  // Сбои клиента RD (`RD_LOCAL_CODES`): их код попадает в `error_code` как есть.
  network_error: 'нет связи с RD',
  timeout: 'RD не ответил вовремя',
  etag_mismatch: 'результат не совпал с контрольной суммой (ETag)',
  redirect_not_followed: 'RD ответил переадресацией',
  request_invalid: 'запрос к RD собран неверно',
  upload_failed: 'не удалось загрузить файл',
  config_invalid: 'настройка RD потеряна или неверна',
  document_not_found: 'документ не найден',
  run_not_found: 'прогон не найден',
  result_not_found: 'результата у прогона нет',
};

/** Короткая подпись кода без самого кода (для выбора прогона); незнакомый — голый код. */
export function rdErrorName(code: string): string {
  return ERROR_LABELS[code] ?? code;
}

/** «подпись (код)» для известного кода, голый код — для незнакомого. */
export function rdErrorLabel(code: string): string {
  const label = ERROR_LABELS[code];
  return label ? `${label} (${code})` : code;
}

/** Причина отказа листа (`pages.items[].failure_code`); список у RD открытый. */
const FAILURE_LABELS: Record<string, string> = {
  timeout: 'таймаут модели',
  parse_error: 'ответ модели не разобран',
  provider_error: 'ошибка провайдера модели',
  deadline_exceeded: 'срок обработки истёк',
};

export function rdFailureCodeLabel(code: string | null | undefined): string {
  if (!code) return DASH;
  const label = FAILURE_LABELS[code];
  return label ? `${label} (${code})` : `отказ: ${code}`;
}

/** Итог по листу (`pages.items[].status`). */
export function rdPageStatusLabel(status: string | null | undefined): string {
  if (!status) return DASH;
  if (status === 'ok') return 'распознан';
  if (status === 'failed') return 'не распознан';
  return status;
}

/** Статус OCR листа: при `blank` и `failed` модель читала только картинку. */
export function rdOcrStatusLabel(status: string | null | undefined): string {
  if (!status) return DASH;
  if (status === 'ok') return 'ok';
  if (status === 'blank') return 'лист пустой';
  if (status === 'failed') return 'не удался';
  return status;
}

export function rdFileMethodLabel(method: string): string {
  if (method === 'as_is') return 'как есть';
  if (method === 'cut') return 'вырезаны листы';
  return method;
}

/** Секунды RD — дробные, с одним знаком. Нет значения — «—», не «0,0 с». */
export function fmtSec(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DASH;
  return `${value.toFixed(1).replace('.', ',')} с`;
}

export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return DASH;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function fmtBytes(size: number | null | undefined): string {
  if (typeof size !== 'number' || !Number.isFinite(size)) return DASH;
  if (size < 1024) return `${size} Б`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1).replace('.', ',')} КБ`;
  return `${(size / (1024 * 1024)).toFixed(1).replace('.', ',')} МБ`;
}

/** Листы «1, 2, 3, 5» → «1–3, 5». */
export function fmtPages(pages: readonly number[]): string {
  if (pages.length === 0) return DASH;
  const sorted = [...pages].sort((a, b) => a - b);
  const parts: string[] = [];
  let start = sorted[0]!;
  let prev = start;
  const flush = () => parts.push(start === prev ? String(start) : `${start}–${prev}`);
  for (const p of sorted.slice(1)) {
    if (p === prev + 1) {
      prev = p;
      continue;
    }
    flush();
    start = p;
    prev = p;
  }
  flush();
  return parts.join(', ');
}
