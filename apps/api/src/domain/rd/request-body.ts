// Тело `POST /requests` — ГОТОВОЙ СТРОКОЙ с фиксированным порядком ключей.
//
// Инвариант окна «превью = отправленному»: строка, показанная админу, уходит в
// RD байт в байт, поэтому черновик хранит её целиком, а «Отправить» и повторы
// шлют без пересборки. Порядок ключей задан порядком вставки в литерал
// (JSON.stringify сохраняет его для строковых ключей), формат — компактный.
//
// Тело у RD строгое: незнакомое поле — 422. `files` и `include_ocr_text` можно
// слать только после их появления в `features` — это решает вызывающий (Б3),
// здесь лишь хелпер `shouldIncludeOcrText`.

export type RdBodyFile = {
  name: string;
  mime: string;
  size: number;
  sha256: string;
};

export type BuildRdRequestBodyInput = {
  externalRequestId: string;
  externalProjectId: string;
  projectName: string;
  /** Пусто или только пробелы — поле не пишется. */
  promptHint?: string | null;
  /** `true` — добавить `include_ocr_text: true`; иначе поля нет. */
  includeOcrText?: boolean;
  files: RdBodyFile[];
};

/** Шаблон идентификаторов RD для `external_request_id` и `external_project_id`. */
export const RD_EXTERNAL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+=-]{0,127}$/;

export function isValidRdExternalId(value: string): boolean {
  return RD_EXTERNAL_ID_RE.test(value);
}

/** `include_ocr_text` слать только при признаке в `features` из `GET /capabilities`. */
export function shouldIncludeOcrText(features: readonly string[]): boolean {
  return features.includes('include_ocr_text');
}

function fileEntry(f: RdBodyFile): Record<string, string | number> {
  return { file_name: f.name, mime_type: f.mime, size_bytes: f.size, sha256: f.sha256 };
}

/**
 * Порядок ключей: `external_request_id`, `external_project_id`, `project_name`,
 * `document_type`; один файл — `file_name`, `mime_type`, `size_bytes`, `sha256`
 * в корне, несколько — `files[]` с теми же четырьмя ключами; затем
 * `prompt_hint` (только непустая) и `include_ocr_text` (только `true`).
 *
 * Неверный идентификатор или пустой список файлов — исключение: тело, которое
 * RD заведомо отвергнет, превью показывать незачем.
 */
export function buildRdRequestBody(input: BuildRdRequestBodyInput): string {
  if (!isValidRdExternalId(input.externalRequestId)) {
    throw new Error('external_request_id не подходит под шаблон RD');
  }
  if (!isValidRdExternalId(input.externalProjectId)) {
    throw new Error('external_project_id не подходит под шаблон RD');
  }
  if (input.files.length === 0) throw new Error('В заявке нет файлов');

  const body: Record<string, unknown> = {
    external_request_id: input.externalRequestId,
    external_project_id: input.externalProjectId,
    project_name: input.projectName,
    document_type: 'tabular',
  };

  if (input.files.length === 1) {
    Object.assign(body, fileEntry(input.files[0]!));
  } else {
    body.files = input.files.map(fileEntry);
  }

  const hint = input.promptHint;
  if (hint != null && hint.trim() !== '') body.prompt_hint = hint;
  if (input.includeOcrText === true) body.include_ocr_text = true;

  return JSON.stringify(body);
}
