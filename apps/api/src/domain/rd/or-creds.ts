// Ключ и адрес OpenRouter для вызова извлечения в окне RD.
//
// Читает ТОЛЬКО `llm_provider_credentials` (kind `openrouter`) — ровно то, что
// делает боевой vision-путь после выбора провайдера, и расшифровывает так же:
// `decryptField` + `buildAad('llm_provider_credentials', kind)`.
//
// `llm_providers` не читается и не пишется. Строка провайдера нужна боевому
// пути ради модели и потолка токенов, а окно RD берёт модель из настройки
// `rd.or_model`; новая активная строка в `llm_providers` попала бы в резервную
// цепочку текстового пути (`loadActiveProvidersOrdered`).
//
// Ключ наружу из модуля выходит только в возвращаемом значении: ни в логи, ни
// в ошибки он не попадает. Ошибка расшифровки тоже не несёт ни шифртекста, ни
// ключа — наружу идёт обобщённое сообщение.

import { eq } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { llmProviderCredentials } from '../../db/schema.js';
import { buildAad, decryptField } from '../auth/crypto.js';

export type RdOpenRouterCreds = { apiKey: string; baseUrl: string };

/** Вид провайдера в `llm_provider_credentials`, как у боевого пути. */
const OPENROUTER_KIND = 'openrouter' as const;

/**
 * Ключ и базовый URL OpenRouter; `null` — записи нет (или в ней нет адреса или
 * ключа): вызывающий отвечает `creds_missing`. Умолчания для адреса нет: в
 * боевом пути его тоже нет, колонка `api_base_url` обязательна.
 *
 * Бросает `Error('Не удалось расшифровать ключ OpenRouter')`, если запись есть,
 * а расшифровка не удалась (не тот ключ шифрования, битый конверт): это поломка
 * окружения, а не «ключ не задан».
 */
export async function loadRdOpenRouterCreds(): Promise<RdOpenRouterCreds | null> {
  const [cred] = await db
    .select()
    .from(llmProviderCredentials)
    .where(eq(llmProviderCredentials.kind, OPENROUTER_KIND))
    .limit(1);
  if (!cred) return null;
  const baseUrl = (cred.apiBaseUrl ?? '').trim();
  if (!baseUrl || !cred.apiKeyEncrypted) return null;
  let apiKey: string;
  try {
    apiKey = decryptField(cred.apiKeyEncrypted, buildAad('llm_provider_credentials', cred.kind));
  } catch {
    // Текст исходной ошибки не пробрасываем: в нём могут оказаться куски
    // конверта.
    throw new Error('Не удалось расшифровать ключ OpenRouter');
  }
  if (!apiKey) return null;
  return { apiKey, baseUrl };
}
