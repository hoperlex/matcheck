import { z } from 'zod';

export const HealthResponseSchema = z.object({
  status: z.literal('ok'),
  service: z.string(),
  version: z.string(),
  uptime: z.number(),
  timestamp: z.string(),
  // Единый вход su10: off | ok | unavailable | misconfigured — без адресов и
  // секретов. На status не влияет: healthcheck Docker не должен перезапускать
  // API (и выключать планшеты) из-за недоступного Keycloak.
  sso: z.enum(['off', 'ok', 'unavailable', 'misconfigured']).optional(),
});

export type HealthResponse = z.infer<typeof HealthResponseSchema>;
