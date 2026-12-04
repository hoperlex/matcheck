import fp from 'fastify-plugin';
import { createSsoService, type SsoService } from '../domain/sso/service.js';
import { getSsoConfig } from '../domain/sso/config.js';

declare module 'fastify' {
  interface FastifyInstance {
    /** Единый вход su10 (domain/sso). Есть всегда; выключенный — mode password. */
    sso: SsoService;
  }
}

/**
 * Единый вход su10: сервис процесса (настройки, клиент Keycloak, сверка группы,
 * уборка). Тесты подставляют свой сервис через опцию `service`.
 */
export default fp<{ service?: SsoService }>(async (app, opts) => {
  const service = opts.service ?? createSsoService({ db: app.db, log: app.log });
  app.decorate('sso', service);
  app.addHook('onReady', async () => {
    service.start();
  });
  app.addHook('onClose', async () => {
    service.stop();
  });
});

/**
 * Настройки единого входа для маршрутов, которые тесты собирают без этого
 * плагина: нет декоратора — берём из env (по умолчанию режим password, то есть
 * прежнее поведение).
 */
export function ssoConfigOf(app: { hasDecorator(name: string): boolean; sso?: SsoService }) {
  return app.hasDecorator('sso') && app.sso ? app.sso.config() : getSsoConfig();
}

export function ssoClientOf(app: { hasDecorator(name: string): boolean; sso?: SsoService }) {
  return app.hasDecorator('sso') && app.sso ? app.sso.client() : null;
}
