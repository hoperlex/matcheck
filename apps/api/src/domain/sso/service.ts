/**
 * Единый вход su10 в процессе API: настройки, клиент Keycloak, сверка группы,
 * уборка. Создаётся один раз в server.ts и вешается на app.sso.
 *
 * Уборка (housekeeping) работает НЕЗАВИСИМО от Admin API и от режима: гасит
 * SSO-сессии с истёкшими сроками и чистит подсказки выхода даже тогда, когда
 * сверка не настроена или Keycloak недоступен.
 */
import type { SsoHealth } from '@matcheck/contracts';
import type { Db } from '../../db/client.js';
import { getSsoConfig, effectiveMode, type SsoConfig } from './config.js';
import { createAccessSyncRunner, type AccessSyncRunner } from './access-sync.js';
import { createKcAdminClient, type KcAdminClient } from './kc-admin.js';
import { createOidcClient, type OidcClient, type OidcLogger } from './oidc-client.js';
import { runtimeSsoProblem, ssoHousekeeping } from './oidc-session.js';

const HOUSEKEEPING_FIRST_MS = 60_000;
const HOUSEKEEPING_EVERY_MS = 10 * 60_000;

export interface SsoService {
  config(): SsoConfig;
  /** Клиент Keycloak; null — OIDC не настроен (или настроен с ошибкой). */
  client(): OidcClient | null;
  sync: AccessSyncRunner;
  health(): SsoHealth;
  start(): void;
  stop(): void;
}

export type SsoServiceDeps = {
  db: Db;
  log: OidcLogger;
  config?: () => SsoConfig;
  fetchImpl?: typeof fetch;
};

export function createSsoService(deps: SsoServiceDeps): SsoService {
  const config = deps.config ?? getSsoConfig;
  const cfg0 = config();
  const client: OidcClient | null = cfg0.oidc
    ? createOidcClient({
        settings: () => config().oidc!,
        log: deps.log,
        fetchImpl: deps.fetchImpl,
      })
    : null;
  const kcAdmin: KcAdminClient | null =
    client && cfg0.oidc && cfg0.kcAdmin
      ? createKcAdminClient({
          settings: cfg0.kcAdmin,
          oidc: cfg0.oidc,
          configuration: () => client.ensureReady(),
          fetchImpl: deps.fetchImpl,
        })
      : null;
  const sync = createAccessSyncRunner({
    db: deps.db,
    config,
    kcAdmin: () => kcAdmin,
    log: deps.log,
  });

  let hkFirst: NodeJS.Timeout | null = null;
  let hkTimer: NodeJS.Timeout | null = null;
  const housekeeping = () => {
    void ssoHousekeeping(deps.db, config()).catch((err: unknown) => {
      deps.log.warn({ reason: err instanceof Error ? err.name : 'error' }, 'SSO: уборка не удалась');
    });
  };

  return {
    config,
    client: () => client,
    sync,
    health() {
      const cfg = config();
      if (cfg.status === 'misconfigured' || runtimeSsoProblem()) return 'misconfigured';
      if (effectiveMode(cfg) === 'password' || !client) return 'off';
      if (client.status === 'ready') return 'ok';
      if (client.status === 'failed') return 'misconfigured';
      return 'unavailable';
    },
    start() {
      const cfg = config();
      for (const w of cfg.warnings) deps.log.warn({}, `SSO: ${w}`);
      if (cfg.status === 'misconfigured') {
        deps.log.error({ problems: cfg.problems }, 'SSO: настройки единого входа с ошибками — вход su10 закрыт');
      }
      if (client && effectiveMode(cfg) !== 'password') void client.start();
      sync.start();
      hkFirst = setTimeout(housekeeping, HOUSEKEEPING_FIRST_MS);
      hkFirst.unref();
      hkTimer = setInterval(housekeeping, HOUSEKEEPING_EVERY_MS);
      hkTimer.unref();
    },
    stop() {
      sync.stop();
      client?.close();
      if (hkFirst) clearTimeout(hkFirst);
      if (hkTimer) clearInterval(hkTimer);
    },
  };
}
