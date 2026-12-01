import { eq } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { settings } from '../../db/schema.js';
import { ExternalServiceSchema } from '@matcheck/contracts';
import type { ExternalService, UpdParseMode } from '@matcheck/contracts';

export const UPD_PARSE_MODE_KEY = 'upd.parse_mode';
export const EXTERNAL_SERVICE_KEY = 'external_service';
export const RD_PROMPT_HINT_KEY = 'rd.prompt_hint';

export async function getSetting<T>(key: string, fallback: T): Promise<T> {
  const [row] = await db
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, key))
    .limit(1);
  if (!row) return fallback;
  return row.value as T;
}

export async function setSetting<T>(key: string, value: T): Promise<void> {
  await db
    .insert(settings)
    .values({ key, value: value as unknown })
    .onConflictDoUpdate({
      target: settings.key,
      set: { value: value as unknown, updatedAt: new Date() },
    });
}

export async function deleteSetting(key: string): Promise<void> {
  await db.delete(settings).where(eq(settings.key, key));
}

export async function getUpdParseMode(): Promise<UpdParseMode> {
  return getSetting<UpdParseMode>(UPD_PARSE_MODE_KEY, 'llm');
}

export async function setUpdParseMode(mode: UpdParseMode): Promise<void> {
  await setSetting<UpdParseMode>(UPD_PARSE_MODE_KEY, mode);
}

/**
 * Выбранный внешний сервис (ключ `external_service`, по умолчанию `openrouter`).
 * Незнакомое значение в БД (ручная правка, откат версии) читается как значение по
 * умолчанию: ответом `GET /admin/settings` с невалидным enum схема ответа
 * уронила бы страницу настроек.
 */
export async function getExternalService(): Promise<ExternalService> {
  const raw = await getSetting<unknown>(EXTERNAL_SERVICE_KEY, 'openrouter');
  const parsed = ExternalServiceSchema.safeParse(raw);
  return parsed.success ? parsed.data : 'openrouter';
}

export async function setExternalService(service: ExternalService): Promise<void> {
  await setSetting<ExternalService>(EXTERNAL_SERVICE_KEY, service);
}

/**
 * Подсказка для RD (`prompt_hint`, ключ `rd.prompt_hint`): уточнение к промту RD,
 * без данных документов. Не задана / пустая / из одних пробелов → null.
 */
export async function getRdPromptHint(): Promise<string | null> {
  const raw = await getSetting<unknown>(RD_PROMPT_HINT_KEY, null);
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  return raw;
}

/** null, пустая строка или одни пробелы — подсказка снята (строка ключа удаляется). */
export async function setRdPromptHint(hint: string | null): Promise<void> {
  if (hint === null || hint.trim() === '') {
    await deleteSetting(RD_PROMPT_HINT_KEY);
    return;
  }
  await setSetting<string>(RD_PROMPT_HINT_KEY, hint);
}

/**
 * Единая точка выбора внешнего сервиса для конвейера распознавания.
 *
 * ЗАГОТОВКА: сейчас всегда 'openrouter', настройка `external_service` не читается.
 * Её никто не вызывает — воркер и боевой конвейер не тронуты. Ветку RD (чтение
 * `getExternalService()`, вызов RD вместо OpenRouter) и снятие запрета `rd` в
 * `PUT /admin/settings` (422 external_service_unavailable) добавят вместе с RD в
 * конвейере, одним изменением.
 */
export async function resolveExternalService(): Promise<ExternalService> {
  return 'openrouter';
}
