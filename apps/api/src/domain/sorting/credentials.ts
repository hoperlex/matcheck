/**
 * Боевые адрес и ключ OpenRouter — тем же путём, что у провайдера распознавания
 * (`buildProviderFromRow` в `domain/llm/registry.ts`): запись
 * `llm_provider_credentials` вида `openrouter`, ключ расшифровывается здесь и
 * дальше живёт только в памяти клиента.
 */
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { llmProviderCredentials } from '../../db/schema.js';
import { buildAad, decryptField } from '../auth/crypto.js';
import type { OpenRouterEndpoint } from './openrouter-endpoint.js';

export async function loadOpenRouterEndpoint(db: Db): Promise<OpenRouterEndpoint> {
  const [cred] = await db
    .select()
    .from(llmProviderCredentials)
    .where(eq(llmProviderCredentials.kind, 'openrouter'))
    .limit(1);
  if (!cred) {
    throw new Error(
      'Нет ключа OpenRouter: задайте его в админке («Ключи провайдеров», вид openrouter).',
    );
  }
  return {
    apiBaseUrl: cred.apiBaseUrl,
    apiKey: decryptField(cred.apiKeyEncrypted, buildAad('llm_provider_credentials', cred.kind)),
  };
}
