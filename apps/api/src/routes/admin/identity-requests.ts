/**
 * «Заявки на доступ» — раздел администратора (раздел 3.4 шаблона единого входа).
 *
 * Только администратор (authorize('admin'); страница admin.access_requests в
 * NEVER_GRANTABLE). Изменения — только по заголовку Authorization: Bearer (его
 * браузер сам не подставляет — подделка запроса с чужой страницы невозможна;
 * общий CSRF-гард в plugins/security.ts стоит поверх).
 *
 * Все переходы — domain/sso/identity.ts, под замком субъекта.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  AccessSyncResponseSchema,
  ErrorResponseSchema,
  IdentityCreateUserBodySchema,
  IdentityLinkBodySchema,
  IdentityRequestActionResponseSchema,
  IdentityRequestListQuerySchema,
  IdentityRequestListResponseSchema,
} from '@matcheck/contracts';
import { asZod } from '../../lib/fastify.js';
import {
  adminCreateUser,
  adminLink,
  adminReject,
  adminReopen,
  adminUnlinkUser,
  coverage,
  getRequest,
  IdentityError,
  listRequests,
} from '../../domain/sso/identity.js';

/** Изменения — только с Bearer: cookie браузер подставил бы сам. */
async function requireBearer(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (req.authVia !== 'bearer') {
    await reply.code(403).send({ error: 'bearer_required', message: 'Нужна авторизация заголовком' });
  }
}

function sendIdentityError(reply: FastifyReply, err: unknown) {
  if (err instanceof IdentityError) {
    return reply.code(err.status).send({
      error: err.code,
      message: err.message,
      ...(err.details ? { details: err.details } : {}),
    });
  }
  throw err;
}

export async function identityRequestRoutes(rawApp: FastifyInstance): Promise<void> {
  const app = asZod(rawApp);
  const guard = [app.authenticate, app.authorize('admin')];
  const mutate = [app.authenticate, app.authorize('admin'), requireBearer];
  const idParams = z.object({ id: z.string().uuid() });

  const issuerOrNull = () => app.sso.config().oidc?.issuer ?? null;

  async function itemById(id: string) {
    const issuer = issuerOrNull();
    return issuer ? getRequest(app.db, issuer, id) : null;
  }

  app.get(
    '/api/v1/admin/identity-requests',
    {
      preHandler: guard,
      schema: {
        querystring: IdentityRequestListQuerySchema,
        response: { 200: IdentityRequestListResponseSchema },
      },
    },
    async (req) => {
      const cfg = app.sso.config();
      const sync = app.sso.sync.state();
      const issuer = cfg.oidc?.issuer;
      if (!issuer) {
        return {
          items: [],
          counts: { pending: 0, auto: 0, rejected: 0, linked: 0 },
          coverage: { linked: 0, total: 0 },
          sync,
        };
      }
      const { items, counts } = await listRequests(app.db, issuer, req.query.filter);
      return {
        items,
        counts,
        coverage: await coverage(app.db, issuer, cfg.passwordRoles),
        sync,
      };
    },
  );

  app.post(
    '/api/v1/admin/identity-requests/sync',
    {
      preHandler: mutate,
      schema: {
        response: { 200: AccessSyncResponseSchema, 409: ErrorResponseSchema, 503: ErrorResponseSchema },
      },
    },
    async (_req, reply) => {
      const outcome = await app.sso.sync.run({ manual: true });
      if (outcome.kind === 'ok') {
        return { result: outcome.result, ranAt: outcome.ranAt, cached: outcome.cached };
      }
      if (outcome.kind === 'unavailable') {
        return reply.code(409).send({
          error: 'kc_sync_unavailable',
          message: 'Сверка с единым входом не настроена или выключена',
        });
      }
      if (outcome.kind === 'busy') {
        return reply.code(409).send({ error: 'kc_sync_busy', message: 'Сверка уже идёт — повторите позже' });
      }
      return reply.code(503).send({ error: 'kc_sync_failed', message: outcome.message });
    },
  );

  const actionResponse = {
    200: IdentityRequestActionResponseSchema,
    400: ErrorResponseSchema,
    404: ErrorResponseSchema,
    409: ErrorResponseSchema,
  };

  const respondWith = async (reply: FastifyReply, id: string) => {
    const request = await itemById(id);
    if (!request) return reply.code(404).send({ error: 'not_found', message: 'Заявка не найдена' });
    return { request };
  };

  app.post(
    '/api/v1/admin/identity-requests/:id/create-user',
    { preHandler: mutate, schema: { params: idParams, body: IdentityCreateUserBodySchema, response: actionResponse } },
    async (req, reply) => {
      try {
        await adminCreateUser(app.db, req.params.id, req.body, req.user!.id);
      } catch (err) {
        return sendIdentityError(reply, err);
      }
      return respondWith(reply, req.params.id);
    },
  );

  app.post(
    '/api/v1/admin/identity-requests/:id/link',
    { preHandler: mutate, schema: { params: idParams, body: IdentityLinkBodySchema, response: actionResponse } },
    async (req, reply) => {
      try {
        await adminLink(app.db, req.params.id, req.body.userId, req.user!.id);
      } catch (err) {
        return sendIdentityError(reply, err);
      }
      return respondWith(reply, req.params.id);
    },
  );

  app.post(
    '/api/v1/admin/identity-requests/:id/reject',
    { preHandler: mutate, schema: { params: idParams, response: actionResponse } },
    async (req, reply) => {
      try {
        await adminReject(app.db, req.params.id, req.user!.id);
      } catch (err) {
        return sendIdentityError(reply, err);
      }
      return respondWith(reply, req.params.id);
    },
  );

  app.post(
    '/api/v1/admin/identity-requests/:id/reopen',
    { preHandler: mutate, schema: { params: idParams, response: actionResponse } },
    async (req, reply) => {
      try {
        await adminReopen(app.db, req.params.id, req.user!.id);
      } catch (err) {
        return sendIdentityError(reply, err);
      }
      return respondWith(reply, req.params.id);
    },
  );

  app.delete(
    '/api/v1/admin/users/:id/identity',
    {
      preHandler: mutate,
      schema: {
        params: idParams,
        response: { 200: z.object({ ok: z.literal(true) }), 404: ErrorResponseSchema, 409: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      try {
        await adminUnlinkUser(app.db, req.params.id, req.user!.id);
      } catch (err) {
        return sendIdentityError(reply, err);
      }
      return { ok: true as const };
    },
  );
}
