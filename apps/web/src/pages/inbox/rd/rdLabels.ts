/**
 * Подписи окна «Распознать в RD» (OCR v1 + извлечение OpenRouter): состояния заявки RD,
 * причины ожидания, коды отказа, статусы листов — и форматы (время, секунды, размер).
 * Незнакомое значение не прячем и не подменяем догадкой: показываем кодом, как пришло.
 */

/** Нет значения. Не «0»: отсутствие данных и ноль — разные вещи. */
export const DASH = '—';

/** Состояния заявки RD OCR v1 (12). Незнакомое показывается как есть. */
const STATE_LABELS: Record<string, string> = {
  uploading: 'Загрузка файла',
  uploaded: 'Файл загружен, ждёт обработки',
  rendering: 'Подготовка листов',
  ready: 'Листы готовы, ждёт запуска',
  launching: 'Запуск распознавания',
  queued: 'В очереди на распознавание',
  running: 'Идёт распознавание',
  completed: 'Готово',
  completed_with_issues: 'Готово, часть листов не распознана',
  failed: 'Ошибка',
  canceled: 'Отменена',
  expired: 'Истекла',
};

export function rdStateLabel(state: string | null | undefined): string {
  if (!state) return DASH;
  return STATE_LABELS[state] ?? state;
}

/** Причины ожидания (`waiting_reason`, 5): заявка ждёт, это не ошибка, опрос продолжается. */
const WAITING_LABELS: Record<string, string> = {
  document_ocr_disabled: 'распознавание у RD выключено — ждёт включения',
  inflight_limit: 'занят общий потолок распознаваний проекта у RD',
  intake_closed: 'приём задач у RD остановлен оператором',
  route_unavailable: 'у RD нет доступной модели распознавания',
  document_job_active: 'у RD на этом документе идёт другой запуск',
};

export function rdWaitingReasonLabel(reason: string): string {
  return WAITING_LABELS[reason] ?? reason;
}

/**
 * Коды ошибок: ответы RD (`error.code`, контракт §6), отказы приёма, наши локальные коды
 * заявки и прогона, коды извлечения OpenRouter и ворот `POST /extract`.
 */
const ERROR_LABELS: Record<string, string> = {
  // RD §6: терминальные отказы заявки.
  too_many_pages: 'листов больше допустимого',
  pdf_encrypted: 'PDF защищён паролем',
  empty_document: 'в документе нет страниц',
  corrupt_file: 'файл повреждён',
  image_too_large: 'изображение слишком большое',
  image_too_small: 'изображение слишком маленькое',
  content_mismatch: 'содержимое файла не совпало с заявленным',
  unsupported_content: 'тип содержимого не поддерживается',
  source_missing: 'исходный файл у RD пропал',
  intake_failed: 'не удалось принять файл',
  document_render_failed: 'не удалось отрисовать листы',
  no_recognizable_pages: 'нет листов, пригодных для распознавания',
  recognition_failed: 'ни один лист не распознан',
  job_canceled: 'распознавание отменено в RD',
  job_missing: 'запуск у RD пропал до завершения',
  upload_expired: 'файл не подтвердили вовремя',
  // Отказы приёма (`POST /requests`, `/complete`) и ответы RD, которые не удалось принять.
  invalid_request: 'RD отклонил запрос: тело не по схеме',
  request_conflict: 'ключ заявки уже занят другим содержимым',
  file_too_large: 'файл больше допустимого размера',
  unsupported_media_type: 'тип файла RD не принимает',
  recognition_mode_disabled: 'режим распознавания у RD выключен',
  recognition_mode_not_allowed: 'режим распознавания проекту не разрешён',
  size_mismatch: 'размер загруженного файла не совпал с заявленным',
  upload_empty: 'загруженный файл пустой',
  upload_missing: 'файл не загружен по выданной ссылке',
  invalid_state: 'заявка в RD уже закрыта (отменена или истекла)',
  request_not_found: 'заявка у RD не найдена',
  rate_limited: 'превышен темп запросов к RD',
  client_backlog_full: 'у проекта в RD уже максимум незакрытых заявок',
  document_ocr_disabled: 'приём заявок у RD выключен',
  storage_unavailable: 'хранилище RD временно недоступно',
  database_unavailable: 'база RD временно недоступна',
  // Наши локальные коды заявки файла и прогона.
  rd_access_denied: 'RD отказал в доступе — настройка на стороне RD',
  canceled_local: 'закрыта у нас по отмене',
  canceled_by_user: 'отменена из окна',
  abandoned_local: 'закрыта у нас: RD не отвечает слишком долго или недоступен по доступу',
  file_changed: 'файл изменился после сборки превью',
  draft_bytes_missing: 'байты вырезки пропали',
  result_fetch_failed: 'не удалось забрать результат у RD',
  result_unavailable: 'результата у заявки нет',
  result_schema_unsupported: 'RD отдал результат другой версии схемы',
  bad_response: 'RD вернул ответ, который не удалось разобрать',
  response_too_large: 'ответ RD слишком большой',
  aborted: 'запрос к RD прерван',
  rd_failed: 'заявка завершилась ошибкой у RD',
  send_internal_error: 'внутренняя ошибка отправки',
  resend_internal_error: 'внутренняя ошибка досылки файла',
  poll_internal_error: 'внутренняя ошибка опроса',
  request_body_invalid: 'тело запроса файла не прошло проверку',
  send_timeout: 'отправка не уложилась в отведённое время',
  ocr_incomplete: 'у части файлов нет результата OCR',
  no_files: 'у прогона нет заявок по файлам (превью собрано прежней версией)',
  contract_v2_retired: 'прогон старого контракта RD (v2) закрыт при переходе на OCR v1',
  // Ответы маршрутов окна.
  rd_busy: 'сервер занят другой сборкой или отправкой',
  draft_race: 'черновик заменила параллельная сборка',
  draft_timeout: 'сборка превью не уложилась в отведённое время',
  draft_expired: 'черновик устарел',
  send_in_progress: 'отправка уже идёт',
  send_blocked: 'отправка заблокирована проверками',
  already_sent: 'черновик уже отправлен',
  run_finished: 'прогон уже завершён',
  open_run_exists: 'по документу уже есть незавершённый прогон',
  rd_not_configured: 'RD не настроен',
  rd_unavailable: 'RD недоступен',
  rd_cancel_failed: 'RD не принял отмену',
  rd_internal_error: 'внутренняя ошибка прогона RD',
  document_not_found: 'документ не найден',
  run_not_found: 'прогон не найден',
  result_not_found: 'результата у прогона нет',
  // Сбои клиента RD и хранилища.
  network_error: 'нет связи с RD',
  timeout: 'RD не ответил вовремя',
  etag_mismatch: 'результат не совпал с контрольной суммой (ETag)',
  redirect_not_followed: 'RD ответил переадресацией',
  request_invalid: 'запрос к RD собран неверно',
  upload_failed: 'не удалось загрузить файл',
  config_invalid: 'настройка RD потеряна или неверна',
  storage_failed: 'не удалось прочитать файл из хранилища',
  // Извлечение OpenRouter: ошибки попытки и ворота `POST /extract`.
  ocr_not_ready: 'OCR готов не по всем файлам',
  no_prompt_for_kind: 'для этого вида документа промта нет',
  creds_missing: 'ключ OpenRouter не настроен',
  limiter_busy: 'сервер занят другим извлечением',
  extraction_in_progress: 'извлечение уже идёт',
  extraction_already_attempted: 'у прогона уже была попытка извлечения',
  source_changed: 'вложение изменилось с момента сборки превью',
  render_failed: 'листы не отрисовались',
  payload_too_large: 'тело запроса к модели не влезло в предел размера',
  openrouter_http: 'OpenRouter ответил ошибкой',
  openrouter_timeout: 'OpenRouter не ответил вовремя',
  output_truncated: 'ответ модели обрезан (лимит вывода)',
  invalid_json: 'ответ модели не JSON',
  schema_mismatch: 'ответ модели не подошёл под форму документа',
  budget_exceeded: 'исчерпан общий срок извлечения',
  lease_expired: 'аренда истекла — сбой или перезапуск сервера, либо попытку закрыла другая',
  internal_error: 'внутренняя ошибка извлечения',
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

/** Код ошибки с подписью в таблице (не «голый» незнакомый код). */
export function rdErrorKnown(code: string): boolean {
  return ERROR_LABELS[code] !== undefined;
}

/** Текст без регистра, «ё» и знаков препинания: «Хранилище RD, недоступно.» = «хранилище RD недоступно». */
function plainText(text: string): string {
  return text
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * Текст сервера или RD к коду ошибки — только если он что-то добавляет к подписи кода. Совпадает
 * с подписью (с точностью до регистра и знаков препинания) или с самим кодом — повтор, `null`.
 * Иначе — как пришёл: значения RD и сервера не переписываем.
 */
export function rdErrorDetail(code: string | null, message: string | null): string | null {
  if (message === null || message.trim() === '') return null;
  if (code === null) return message;
  const text = plainText(message);
  const label = ERROR_LABELS[code];
  if (text === plainText(code) || (label !== undefined && text === plainText(label))) return null;
  return message;
}

/** «Цены в документе» (`pricing` ответа модели): подпись и сам код; незнакомое значение — как пришло. */
const PRICING_LABELS: Record<string, string> = {
  printed: 'напечатаны',
  absent: 'в документе нет',
  unclear: 'по качеству скана не определить',
};

export function rdPricingLabel(value: string): string {
  const label = PRICING_LABELS[value];
  return label ? `${label} (${value})` : value;
}

/** Вид документа (`source_documents.kind` и «m15»), для текста «для вида X промта нет». */
const DOC_KIND_LABELS: Record<string, string> = {
  upd: 'УПД',
  m15: 'М-15',
  transport_waybill: 'накладная (ТН / 1-Т)',
  request: 'заявка',
  os2_transfer: 'ОС-2',
};

/** «УПД», «накладная (ТН / 1-Т)»; незнакомый вид — кодом; нет значения — «—». */
export function rdDocKindLabel(kind: string | null | undefined): string {
  if (!kind) return DASH;
  return DOC_KIND_LABELS[kind] ?? kind;
}

/** Статус листа в результате RD (`pages[].status`). */
export function rdPageStatusLabel(status: string | null | undefined): string {
  if (!status) return DASH;
  if (status === 'recognized') return 'распознан';
  if (status === 'failed') return 'не распознан';
  if (status === 'non_retriable') return 'не распознан (повтор не поможет)';
  if (status === 'missing') return 'результата нет';
  return status;
}

/** Причины отказа листа (`pages[].reason`) и наши `not_in_result` / `empty_text`. */
const PAGE_REASON_LABELS: Record<string, string> = {
  page_render_failed: 'лист не отрисовался у RD',
  not_recognized: 'лист не распознан',
  output_truncated: 'ответ модели RD обрезан',
  not_in_result: 'листа нет в результате RD',
  empty_text: 'текст листа пустой',
};

export function rdPageReasonLabel(reason: string | null | undefined): string {
  if (!reason) return DASH;
  const label = PAGE_REASON_LABELS[reason];
  return label ? `${label} (${reason})` : reason;
}

/** Состояние листа в метке попытки извлечения (`pages.pages[].ocr`). */
export function rdAttemptPageOcrLabel(ocr: string | null | undefined): string {
  if (!ocr) return DASH;
  if (ocr === 'recognized') return 'текст есть';
  if (ocr === 'blank') return 'лист пустой';
  if (ocr === 'missing') return 'текста нет — только картинка';
  return ocr;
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

/** Миллисекунды → «12,3 с»; нет значения — «—». */
export function fmtMs(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DASH;
  return fmtSec(value / 1000);
}

/** Стоимость вызова в долларах: до 6 знаков, без хвоста нулей; нет значения — «—». */
export function fmtUsd(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DASH;
  const text = value.toFixed(6).replace(/0+$/, '').replace(/\.$/, '').replace('.', ',');
  return `$${text}`;
}

/** Число токенов с разделителем тысяч; нет значения — «—». */
export function fmtTokens(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DASH;
  return value.toLocaleString('ru-RU');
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

/** «14:05» — время в часовом поясе браузера, для «ждёт места в очереди до …». */
export function fmtTime(iso: string | null | undefined): string {
  if (!iso) return DASH;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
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
