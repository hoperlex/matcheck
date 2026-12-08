// Тело `POST /requests` RD OCR v1 — ГОТОВОЙ СТРОКОЙ с фиксированным порядком ключей.
//
// Заявка RD принимает ровно ОДИН файл: каждый файл документа уходит своей заявкой со своим
// `external_request_id`. Инвариант окна «превью = отправленному» действует на каждый файл:
// строка, показанная админу, уходит в RD байт в байт, поэтому черновик хранит её целиком, а
// «Отправить» и повторы шлют без пересборки. Порядок ключей задан порядком вставки в
// литерал (JSON.stringify сохраняет его для строковых ключей), формат — компактный.
//
// Тело у RD строгое: незнакомое поле — 422. Поэтому здесь нет `recognition_mode` (штатный
// режим — поле не шлём, режим `careful` нам не нужен), `prompt_hint`, `files[]` и
// `document_type` — их в контракте OCR v1 больше нет.

export type RdBodyFile = {
  /** `file_name`: имя файла, 1–1024 символа. */
  name: string;
  /** `display_name`: человекочитаемое имя в дереве RD. */
  displayName: string;
  mime: string;
  /** Точный размер файла, целое больше нуля. */
  size: number;
  /** 64 hex либо null; если передан, RD сверяет его с загруженными байтами. */
  sha256: string | null;
};

export type BuildRdOcrRequestBodyInput = {
  /**
   * Ключ идемпотентности файла. Строит вызывающий: `matcheck:sd:<doc>:<run>:f<i>`
   * (повторная постановка с другим содержимым — `…:r2`). Шаблон — `isValidRdExternalId`.
   */
  externalRequestId: string;
  externalProjectId: string;
  projectName: string;
  file: RdBodyFile;
};

/** Шаблон идентификаторов RD для `external_request_id` и `external_project_id`. */
export const RD_EXTERNAL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+=-]{0,127}$/;

export function isValidRdExternalId(value: string): boolean {
  return RD_EXTERNAL_ID_RE.test(value);
}

/** Потолок длины `file_name` по контракту. */
export const RD_FILE_NAME_MAX = 1024;

/**
 * Порядок ключей — как в примере контракта: `external_request_id`, `external_project_id`,
 * `project_name`, `file_name`, `display_name`, `mime_type`, `size_bytes`, `sha256`.
 * `sha256: null` пишется явно (так в контракте).
 *
 * Неверный идентификатор, имя, размер или sha256 — исключение: тело, которое RD заведомо
 * отвергнет, превью показывать незачем. Пустой `displayName` заменяется именем файла.
 */
export function buildRdOcrRequestBody(input: BuildRdOcrRequestBodyInput): string {
  const { file } = input;
  if (!isValidRdExternalId(input.externalRequestId)) {
    throw new Error('external_request_id не подходит под шаблон RD');
  }
  if (!isValidRdExternalId(input.externalProjectId)) {
    throw new Error('external_project_id не подходит под шаблон RD');
  }
  if (file.name.length < 1 || file.name.length > RD_FILE_NAME_MAX) {
    throw new Error(`file_name: от 1 до ${RD_FILE_NAME_MAX} символов`);
  }
  if (file.mime === '') throw new Error('mime_type не задан');
  if (!Number.isInteger(file.size) || file.size <= 0) {
    throw new Error('size_bytes: нужно целое больше нуля');
  }
  if (file.sha256 !== null && !/^[0-9a-fA-F]{64}$/.test(file.sha256)) {
    throw new Error('sha256: нужно 64 hex-символа либо null');
  }

  return JSON.stringify({
    external_request_id: input.externalRequestId,
    external_project_id: input.externalProjectId,
    project_name: input.projectName,
    file_name: file.name,
    display_name: file.displayName.trim() === '' ? file.name : file.displayName,
    mime_type: file.mime,
    size_bytes: file.size,
    sha256: file.sha256,
  });
}
