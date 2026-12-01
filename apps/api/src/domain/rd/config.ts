import { loadEnv } from '../../lib/env.js';

/**
 * Настройки RD (служебное окно «Распознать в RD»). Проверяются здесь, а не в
 * схеме env: loadEnv бросает на любой ошибке, а файл секретов общий для api,
 * worker и mail-worker — опечатка в адресе или лишний пробел в токене не должны
 * ронять все три процесса. Неверная настройка выключает только окно RD.
 *
 * Ошибка конфигурации называет переменные и причину, но никогда не содержит
 * значений: ни токена, ни адреса (в адресе бывают логин и пароль).
 */

/** Шаблон RD для `external_project_id` / `external_request_id`. */
export const RD_EXTERNAL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+=-]{0,127}$/;

export type RdEnv = {
  RD_BASE_URL?: string | undefined;
  RD_EXTRACTION_TOKEN?: string | undefined;
  RD_EXTERNAL_PROJECT_ID?: string | undefined;
  RD_PROJECT_NAME?: string | undefined;
};

export type RdConfigured = {
  configured: true;
  error: null;
  /** Адрес RD без хвостового `/`; к нему клиент добавляет `/api/document-extraction/v1`. */
  baseUrl: string;
  /** Хост (с портом, если он есть) — единственное, что можно показывать в интерфейсе. */
  host: string;
  /**
   * Токен. Свойство НЕ перечисляемое: `JSON.stringify(config)`, spread и вывод
   * логгера его не видят, читать можно только явно (`config.token`). Поэтому
   * конфигурацию нельзя копировать spread'ом или `structuredClone`: токен
   * потеряется (`createRdClient` откажет с `config_invalid`).
   */
  token: string;
  externalProjectId: string;
  projectName: string;
};

export type RdNotConfigured = {
  configured: false;
  /** «RD не настроен: <причина>» — без значений переменных. */
  error: string;
  baseUrl: null;
  host: null;
  token: null;
  externalProjectId: null;
  projectName: null;
};

export type RdConfig = RdConfigured | RdNotConfigured;

function notConfigured(reason: string): RdNotConfigured {
  return {
    configured: false,
    error: `RD не настроен: ${reason}`,
    baseUrl: null,
    host: null,
    token: null,
    externalProjectId: null,
    projectName: null,
  };
}

export type RdConfigOptions = {
  /**
   * Боевой режим (`NODE_ENV=production`): `RD_BASE_URL` обязан быть `https:` — токен и
   * вся переписка с RD идут по этому адресу. Вне боя допустим и `http:` (подставной RD
   * в тестах на 127.0.0.1).
   */
  production?: boolean;
};

/** Разбор настроек из переданного env (чистая функция, для тестов). */
export function readRdConfig(env: RdEnv, opts: RdConfigOptions = {}): RdConfig {
  const rawUrl = env.RD_BASE_URL?.trim() ?? '';
  const token = env.RD_EXTRACTION_TOKEN?.trim() ?? '';
  const externalProjectId = env.RD_EXTERNAL_PROJECT_ID?.trim() ?? '';
  const projectName = env.RD_PROJECT_NAME?.trim() ?? '';

  const missing: string[] = [];
  if (!rawUrl) missing.push('RD_BASE_URL');
  if (!token) missing.push('RD_EXTRACTION_TOKEN');
  if (!externalProjectId) missing.push('RD_EXTERNAL_PROJECT_ID');
  if (!projectName) missing.push('RD_PROJECT_NAME');
  if (missing.length > 0) return notConfigured(`не заданы ${missing.join(', ')}`);

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    // Сообщение исходной ошибки несёт введённый адрес — не пробрасываем.
    return notConfigured('RD_BASE_URL не разбирается как адрес');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return notConfigured('RD_BASE_URL должен начинаться с https:// (или http://)');
  }
  // Текст без адреса: значение RD_BASE_URL в ошибку не попадает.
  if (opts.production && url.protocol !== 'https:') {
    return notConfigured('RD_BASE_URL должен быть https');
  }
  if (url.username || url.password) {
    return notConfigured('RD_BASE_URL не должен содержать логин и пароль');
  }
  if (url.search || url.hash) {
    return notConfigured('RD_BASE_URL не должен содержать параметры и якорь');
  }

  // Внутренние пробелы, переводы строк и не-ASCII — признак испорченной вставки,
  // а не токена; такой токен всё равно нельзя положить в заголовок.
  if (!/^[\x21-\x7e]+$/.test(token)) {
    return notConfigured('RD_EXTRACTION_TOKEN содержит пробелы или недопустимые символы');
  }
  if (!RD_EXTERNAL_ID_PATTERN.test(externalProjectId)) {
    return notConfigured('RD_EXTERNAL_PROJECT_ID не подходит под шаблон RD');
  }

  const config: RdConfigured = {
    configured: true,
    error: null,
    baseUrl: url.toString().replace(/\/+$/, ''),
    host: url.host,
    token: '',
    externalProjectId,
    projectName,
  };
  Object.defineProperty(config, 'token', {
    value: token,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return config;
}

/** Настройки из окружения процесса. */
export function getRdConfig(): RdConfig {
  const env = loadEnv();
  return readRdConfig(env, { production: env.NODE_ENV === 'production' });
}
