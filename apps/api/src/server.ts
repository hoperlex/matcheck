import * as Sentry from '@sentry/node';
import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import compress from '@fastify/compress';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { loadEnv } from './lib/env.js';
import { logger } from './lib/logger.js';
import { registerErrorHandler } from './lib/error-handler.js';
import dbPlugin from './plugins/db.js';
import redisPlugin from './plugins/redis.js';
import queuePlugin from './plugins/queue.js';
import securityPlugin from './plugins/security.js';
import { integrationTokenRoutes } from './routes/integration-token.js';
import { integrationOnecRoutes } from './routes/integration-onec.js';
import { integrationOnecTransferRoutes } from './routes/integration-onec-transfers.js';
import authPlugin from './plugins/auth.js';
import permissionsPlugin from './plugins/permissions.js';
import ssoPlugin from './plugins/sso.js';
import { ssoRoutes } from './routes/sso.js';
import { identityRequestRoutes } from './routes/admin/identity-requests.js';
import metricsPlugin from './plugins/metrics.js';
import errorVisibilityPlugin from './plugins/error-visibility.js';
import { healthRoutes } from './routes/health.js';
import { authRoutes } from './routes/auth.js';
import { meRoutes } from './routes/me.js';
import { counterpartyRoutes } from './routes/counterparties.js';
import { supplierRoutes } from './routes/suppliers.js';
import { customerCounterpartyRoutes } from './routes/customer-counterparties.js';
import { siteRoutes } from './routes/sites.js';
import { unitRoutes } from './routes/units.js';
import { materialRoutes } from './routes/materials.js';
import { responsiblePersonRoutes } from './routes/responsiblePersons.js';
import { molRoutes, warmUpFotMolCache } from './routes/mol.js';
import { estimatRoutes } from './routes/estimat.js';
import { supplierContractsRoutes } from './routes/supplier-contracts.js';
import { assetRoutes } from './routes/assets.js';
import { sourceDocumentRoutes } from './routes/source-documents.js';
import { machineMergeRoutes } from './routes/source-document-machine-merge.js';
import { deliveryRoutes } from './routes/deliveries.js';
import { shipmentRoutes } from './routes/shipments.js';
import { transferRoutes } from './routes/transfers.js';
import { reportRoutes } from './routes/reports.js';
import { warehouseRoutes } from './routes/warehouses.js';
import { statusRoutes } from './routes/statuses.js';
import { photoRoutes } from './routes/photos.js';
import { syncRoutes } from './routes/sync.js';
import { eventsRoutes } from './routes/events.js';
import { llmProviderRoutes } from './routes/admin/llm-providers.js';
import { llmProviderCredentialRoutes } from './routes/admin/llm-provider-credentials.js';
import { edoAccountRoutes } from './routes/admin/edo-accounts.js';
import { mailAccountRoutes } from './routes/admin/mail-accounts.js';
import { apiKeyRoutes } from './routes/admin/api-keys.js';
import { rdExtractionRoutes } from './routes/admin/rd-extraction.js';
import { rdExtractRoutes } from './routes/admin/rd-extract.js';
import { sortingRoutes } from './routes/sorting.js';
import { sortCategoryRoutes } from './routes/admin/sort-categories.js';
import { mailReviewRoutes } from './routes/mail-review.js';
import { userAdminRoutes } from './routes/admin/users.js';
import { passwordResetAdminRoutes } from './routes/admin/password-resets.js';
import { appSettingsRoutes } from './routes/admin/settings.js';
import { updCategorizationStatsRoutes } from './routes/admin/upd-categorization-stats.js';
import { rolePermissionRoutes } from './routes/admin/role-permissions.js';
import { promptRoutes } from './routes/admin/prompts.js';
import { shareRoutes } from './routes/share.js';
import { shareMessageRoutes } from './routes/share-messages.js';
import { publicUploadRoutes } from './routes/public-upload.js';
import { publicPasswordResetRoutes } from './routes/public-password-reset.js';

export async function buildServer() {
  const env = loadEnv();

  const app = Fastify({
    loggerInstance: logger,
    disableRequestLogging: env.NODE_ENV === 'production',
    trustProxy: true,
    // Потолок ожидания запроса (не задержка). Нужен для тяжёлых УПД-PDF,
    // где LLM может работать несколько минут — см. parse-upd-pdf.
    requestTimeout: 660_000,
    keepAliveTimeout: 70_000,
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(redisPlugin);
  await app.register(dbPlugin);
  // Видимость 5xx: единое событие http_5xx в логе + санитизация тела
  // необработанных ошибок. Регистрируется ПЕРВЫМ из хуковых плагинов: onSend
  // выполняются в порядке добавления, и подменённое тело должно попасть и в
  // замер respBytes (metricsPlugin), и в компрессор — иначе метрика посчитает
  // исходный размер, а сожмётся уже не то тело.
  await app.register(errorVisibilityPlugin);
  // Волна 0A: метрики per-request. Регистрируем до authPlugin, чтобы ALS-контекст
  // (счётчик SQL) был активен уже на attachUser. No-op при выключенном флаге.
  await app.register(metricsPlugin);
  // Сжатие JSON-ответов. Портал тянет крупные списки (/source-documents,
  // /counterparties?limit=5000 и подобные), и до этого они уходили в браузер
  // сырыми: у /api/v1/* не было ни content-encoding, ни Vary: Accept-Encoding,
  // тогда как статику жмёт nginx web-контейнера. Делаем это в приложении, а не
  // в nginx: vhost боевого домена лежит на сервере вне репозитория.
  //
  // threshold — не жать мелочь, на которой накладные расходы больше выигрыша.
  // globalDecompression: false — нам нужна только компрессия ОТВЕТОВ; разбор
  // сжатых тел запросов плагин по умолчанию включает, и это лишняя поверхность.
  //
  // Бинарники не затрагиваются: /photos/:id/content отдаёт image/*, а такие
  // типы mime-db помечает как non-compressible. SSE отключён явно на маршруте
  // (routes/events.ts). Регистрация ПОСЛЕ metricsPlugin осознанная: onSend
  // метрик отработает раньше, поэтому respBytes продолжит показывать честный
  // несжатый размер ответа.
  await app.register(compress, {
    threshold: 1024,
    globalDecompression: false,
  });
  await app.register(queuePlugin);
  await app.register(securityPlugin);
  await app.register(multipart, {
    limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  });
  await app.register(authPlugin);

  // Матрица прав ролей и read-only-гард для web-only ролей (contractor,
  // monitor). Оба живут в одном плагине и регистрируются ПОСЛЕ authPlugin:
  // им нужен req.user, который заполняет его onRequest-хук.
  //
  // Гард раньше жил здесь отдельным onRequest-хуком и отбивал любую мутацию
  // монитора прежде, чем она доходила до матрицы, — выданное право оставалось
  // мёртвым. Теперь он внутри плагина и выводится из матрицы. При
  // PERMISSIONS_ENFORCE=0 работает ровно как прежний хардкод: это условие
  // полноты отката, его стережёт permissions-readonly-guard.test.ts.
  await app.register(permissionsPlugin);
  // Единый вход su10 (domain/sso): сервис процесса — до маршрутов, которые им пользуются.
  await app.register(ssoPlugin);

  await app.register(healthRoutes);
  await app.register(authRoutes);
  await app.register(ssoRoutes);
  await app.register(meRoutes);
  await app.register(counterpartyRoutes);
  await app.register(supplierRoutes);
  await app.register(customerCounterpartyRoutes);
  await app.register(siteRoutes);
  await app.register(unitRoutes);
  await app.register(materialRoutes);
  await app.register(responsiblePersonRoutes);
  await app.register(molRoutes);
  await app.register(estimatRoutes);
  await app.register(supplierContractsRoutes);
  await app.register(assetRoutes);
  await app.register(sourceDocumentRoutes);
  await app.register(machineMergeRoutes);
  await app.register(deliveryRoutes);
  await app.register(shipmentRoutes);
  await app.register(transferRoutes);
  await app.register(reportRoutes);
  await app.register(warehouseRoutes);
  await app.register(statusRoutes);
  await app.register(photoRoutes);
  await app.register(syncRoutes);
  await app.register(eventsRoutes);
  await app.register(llmProviderRoutes);
  await app.register(llmProviderCredentialRoutes);
  await app.register(edoAccountRoutes);
  await app.register(mailAccountRoutes);
  await app.register(apiKeyRoutes);
  await app.register(rdExtractionRoutes);
  await app.register(rdExtractRoutes);
  await app.register(sortingRoutes);
  await app.register(sortCategoryRoutes);
  await app.register(mailReviewRoutes);
  await app.register(userAdminRoutes);
  await app.register(identityRequestRoutes);
  await app.register(passwordResetAdminRoutes);
  await app.register(appSettingsRoutes);
  await app.register(updCategorizationStatsRoutes);
  await app.register(rolePermissionRoutes);
  await app.register(promptRoutes);
  await app.register(shareRoutes);
  await app.register(shareMessageRoutes);
  // Единственный namespace без авторизации (см. plugins/auth.ts).
  await app.register(publicUploadRoutes);
  await app.register(publicPasswordResetRoutes);
  // Машинный канал 1С: выдача токена — под /public/, данные — под
  // /api/v1/integration/1c/ (своя ветка авторизации в plugins/auth.ts).
  await app.register(integrationTokenRoutes);
  await app.register(integrationOnecRoutes);
  await app.register(integrationOnecTransferRoutes);

  // Глобальный onSend hook: проставляем no-store / Vary: Authorization на
  // все API-ответы, чтобы PWA Service Worker / прокси / CDN не отдавали
  // ответ одного пользователя другому при смене JWT в той же вкладке.
  // Реальный кейс: в Firefox у разных аккаунтов отображался один и тот
  // же закэшированный ответ /reports/operations-counters (см. отчёт от
  // 2026-06-16). Hook идемпотентный: если endpoint сам уже выставил
  // Cache-Control (SSE /events, photos /content?thumb, share, raw),
  // мы не затираем — сохраняем осознанные политики кэширования.
  app.addHook('onSend', async (_req, reply, payload) => {
    if (!reply.getHeader('cache-control')) {
      reply.header('cache-control', 'no-store, no-cache, must-revalidate, private');
    }
    const existingVary = reply.getHeader('vary');
    if (existingVary) {
      const varyStr = String(existingVary);
      if (!varyStr.toLowerCase().split(',').map((s) => s.trim()).includes('authorization')) {
        reply.header('vary', `${varyStr}, Authorization`);
      }
    } else {
      reply.header('vary', 'Authorization');
    }
    return payload;
  });

  registerErrorHandler(app);

  // Подтянуть актуальный список МОЛ из ФОТ и зеркалить в
  // responsible_persons сразу после регистрации плагинов — чтобы
  // выпадающие списки во всех формах работали из коробки. Не блокирует
  // listen (fire-and-forget из onReady-хука), при недоступной ФОТ молча
  // логирует.
  app.addHook('onReady', async () => {
    void warmUpFotMolCache(app.db, app.log);
    // Каждые 10 мин пересинхронизируем без участия UI. Совпадает с TTL
    // кэша /mol и матчится с ожиданием «обновился ФОТ → в течение 10 мин
    // увижу на портале». Не делаем чаще, чтобы не нагружать ФОТ-БД.
    const FOT_MOL_RESYNC_MS = 10 * 60 * 1000;
    const timer = setInterval(() => {
      void warmUpFotMolCache(app.db, app.log);
    }, FOT_MOL_RESYNC_MS);
    timer.unref();
    app.addHook('onClose', async () => clearInterval(timer));
  });

  // Sentry: репортинг ошибок Fastify (только 5xx/необработанные). Ставим после
  // регистрации всех роутов и собственного setErrorHandler — no-op, если DSN не задан.
  Sentry.setupFastifyErrorHandler(app);

  return app;
}
