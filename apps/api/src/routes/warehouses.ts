// Склады (план temp/warehouse/plan-2026-12-17.md, этап Э1): остатки держателей на дату,
// за период, история держателя и путь материала. Чтение — admin, manager, monitor
// (наблюдатель — галочкой матрицы, только свои объекты); начало учёта — только admin.
// Инспектору КПП и подрядчику склады закрыты (решение владельца 17.12.2026).

import type { FastifyInstance, FastifyReply } from 'fastify';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  ErrorResponseSchema,
  WarehouseHistoryQuerySchema,
  WarehouseHistoryResponseSchema,
  WarehouseHolderQuerySchema,
  WarehouseHolderResponseSchema,
  WarehouseHoldersQuerySchema,
  WarehouseHoldersResponseSchema,
  WarehouseItemsQuerySchema,
  WarehouseMeTrailQuerySchema,
  WarehousePositionsResponseSchema,
  WarehouseSettingsSchema,
  WarehouseSettingsUpdateSchema,
  WarehouseSiteResponseSchema,
  WarehouseSitesQuerySchema,
  WarehouseSitesResponseSchema,
  WarehouseTrailQuerySchema,
  WarehouseTrailResponseSchema,
  WarehouseTransferOptionsSchema,
  WarehouseUploadCreateSchema,
  WarehouseUploadParseQuerySchema,
  WarehouseUploadParseResponseSchema,
  WarehouseUploadSchema,
  WarehouseUploadsResponseSchema,
} from '@matcheck/contracts';
import { asZod } from '../lib/fastify.js';
import type { AuthUser } from '../plugins/auth.js';
import { parseUuidCsv } from '../lib/uuid-csv.js';
import { siteScopeOf } from '../lib/site-scope.js';
import { expandCustomerCounterpartyToOpIds } from '../lib/contractor-scope.js';
import { setSetting } from '../domain/settings/app-settings.js';
import {
  holderRef,
  mskDayEnd,
  mskDayOf,
  mskDayStart,
  mskToday,
  parseHolder,
  type HolderRef,
} from '../domain/warehouse/key.js';
import {
  loadHistory,
  loadHolderNames,
  loadHolders,
  loadPositions,
  NO_TYPE_COUNTS,
  loadTrail,
  loadUnmatched,
  type LedgerFilter,
} from '../domain/warehouse/ledger.js';
import { loadSiteCard, loadSiteRows } from '../domain/warehouse/sites.js';
import {
  WarehouseError,
  cancelUpload,
  listUploads,
  parseUploadXlsx,
  saveUpload,
  uploadTemplate,
} from '../domain/warehouse/upload.js';
import {
  WAREHOUSE_START_KEY,
  loadTransferOptions,
  readWarehouseStart,
} from '../domain/warehouse/member-options.js';

type MultipartFile = { filename: string; toBuffer: () => Promise<Buffer> };
type MultipartRequest = {
  file: (opts?: { limits?: { fileSize?: number; files?: number } }) => Promise<MultipartFile | undefined>;
};

/** Файл из multipart-запроса (один, до maxBytes). */
async function readFile(req: unknown, maxBytes: number): Promise<{ filename: string; buffer: Buffer }> {
  try {
    const file = await (req as MultipartRequest).file({ limits: { fileSize: maxBytes, files: 1 } });
    if (!file) throw new WarehouseError(400, 'no_file', 'Файл не приложен');
    return { filename: file.filename, buffer: await file.toBuffer() };
  } catch (err) {
    const code = (err as { code?: string } | null)?.code ?? '';
    if (code === 'FST_REQ_FILE_TOO_LARGE') throw new WarehouseError(400, 'file_too_large', 'Файл больше 10 МБ');
    if (code === 'FST_INVALID_MULTIPART_CONTENT_TYPE') throw new WarehouseError(400, 'no_file', 'Файл не приложен');
    throw err;
  }
}

function sendError(reply: FastifyReply, err: unknown) {
  if (err instanceof WarehouseError) {
    return reply.code(err.statusCode).send({ error: err.code, message: err.message });
  }
  throw err;
}

export { WAREHOUSE_START_KEY };
const VIEW_ROLES = ['admin', 'manager', 'monitor'] as const;

const HolderParams = z.object({ holder: z.string() });
const IdParams = z.object({ id: z.string().uuid() });
const errors = { 400: ErrorResponseSchema, 404: ErrorResponseSchema, 409: ErrorResponseSchema };

type StartInfo = { started: boolean; startDate: string | null; start: Date | null };
/** Кто смотрит: для скоупа наблюдателя по объектам. */
type Viewer = Parameters<typeof siteScopeOf>[0];

export async function warehouseRoutes(rawApp: FastifyInstance): Promise<void> {
  const app = asZod(rawApp);

  async function startInfo(): Promise<StartInfo> {
    const { startDate, start } = await readWarehouseStart(app.db);
    return { started: startDate !== null, startDate, start };
  }

  /** Объекты: скоуп наблюдателя ∩ фильтр запроса. null — без ограничения. */
  function sitesFor(user: Parameters<typeof siteScopeOf>[0], siteIdCsv: string | undefined): string[] | null {
    const scope = siteScopeOf(user);
    const asked = parseUuidCsv(siteIdCsv);
    if (scope === null) return asked.length ? asked : null;
    return asked.length ? asked.filter((id) => scope.includes(id)) : scope;
  }

  async function holderFilter(h: HolderRef): Promise<Pick<LedgerFilter, 'holder' | 'holderOpIds'>> {
    if (h.kind !== 'contractor') return { holder: h };
    return { holder: h, holderOpIds: await expandCustomerCounterpartyToOpIds(app, [h.id]) };
  }

  async function holderExists(h: HolderRef): Promise<boolean> {
    const table = h.kind === 'mol' ? 'responsible_persons' : h.kind === 'contractor' ? 'customer_counterparties' : 'counterparties';
    const found = (await app.db.execute(
      sql`SELECT 1 FROM ${sql.raw(table)} WHERE id = ${h.id} LIMIT 1`,
    )) as unknown as unknown[];
    return found.length > 0;
  }

  /** «На дату» или период → границы; ошибка — текст для 400. */
  function bounds(q: { date?: string; from?: string; to?: string }):
    | { mode: 'date'; date: string; end: Date; current: boolean }
    | { mode: 'period'; from: string; to: string; fromAt: Date; end: Date; current: boolean }
    | { error: string } {
    const today = mskToday();
    if (q.from || q.to) {
      if (q.date) return { error: 'Укажите либо дату, либо период' };
      const from = q.from ?? q.to!;
      const to = q.to ?? today;
      if (from > to) return { error: 'Начало периода позже конца' };
      return { mode: 'period', from, to, fromAt: mskDayStart(from), end: mskDayEnd(to), current: to >= today };
    }
    const date = q.date ?? today;
    return { mode: 'date', date, end: mskDayEnd(date), current: date >= today };
  }

  const bad = (reply: FastifyReply, message: string) =>
    reply.code(400).send({ error: 'bad_request', message });

  // ─── Начало учёта ─────────────────────────────────────────────────────────
  app.get(
    '/api/v1/warehouses/settings',
    {
      preHandler: [app.authenticate, app.authorize(...VIEW_ROLES)],
      schema: { response: { 200: WarehouseSettingsSchema } },
    },
    async () => ({ startDate: (await startInfo()).startDate }),
  );

  app.put(
    '/api/v1/warehouses/settings',
    {
      preHandler: [app.authenticate, app.authorize('admin')],
      schema: { body: WarehouseSettingsUpdateSchema, response: { 200: WarehouseSettingsSchema } },
    },
    async (req) => {
      await setSetting(WAREHOUSE_START_KEY, req.body.startDate, app.db);
      return { startDate: req.body.startDate };
    },
  );

  // ─── Держатели ────────────────────────────────────────────────────────────
  app.get(
    '/api/v1/warehouses',
    {
      preHandler: [app.authenticate, app.authorize(...VIEW_ROLES)],
      schema: {
        querystring: WarehouseHoldersQuerySchema,
        response: { 200: WarehouseHoldersResponseSchema, 400: ErrorResponseSchema },
      },
    },
    async (req) => {
      const st = await startInfo();
      const date = req.query.date ?? mskToday();
      if (!st.start) return { started: false, startDate: null, date, items: [], total: 0 };
      const { items, total } = await loadHolders(app.db, {
        start: st.start,
        end: mskDayEnd(date),
        siteIds: sitesFor(req.user, req.query.siteId),
        kind: req.query.kind,
        q: req.query.q,
        includeEmpty: req.query.includeEmpty,
        limit: req.query.limit,
        offset: req.query.offset,
      });
      return { started: true, startDate: st.startDate, date, items, total };
    },
  );

  // ─── Все позиции ──────────────────────────────────────────────────────────
  app.get(
    '/api/v1/warehouses/items',
    {
      preHandler: [app.authenticate, app.authorize(...VIEW_ROLES)],
      schema: {
        querystring: WarehouseItemsQuerySchema,
        response: { 200: WarehousePositionsResponseSchema, 400: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const b = bounds(req.query);
      if ('error' in b) return bad(reply, b.error);
      const st = await startInfo();
      const empty = {
        started: st.started,
        startDate: st.startDate,
        date: b.mode === 'date' ? b.date : null,
        from: b.mode === 'period' ? b.from : null,
        to: b.mode === 'period' ? b.to : null,
        sites: [],
        items: [],
        total: 0,
        typeCounts: NO_TYPE_COUNTS,
        unitCounts: [],
        siteTotals: [],
        unmatched: [],
      };
      if (!st.start) return empty;
      const f: LedgerFilter = { start: st.start, end: b.end, siteIds: sitesFor(req.user, req.query.siteId) };
      const [pos, unmatched] = await Promise.all([
        loadPositions(app.db, {
          ...f,
          ...(req.query.holder?.length ? { holders: req.query.holder.map((h) => h.toLowerCase()) } : {}),
          from: b.mode === 'period' ? b.fromAt : undefined,
          current: b.current,
          holderKind: req.query.holderKind,
          q: req.query.q,
          purpose: req.query.purpose,
          assetsOnly: req.query.assetsOnly,
          type: req.query.type,
          includeZero: req.query.includeZero,
          units: req.query.unit,
          only: req.query.only,
          sort: req.query.sort,
          order: req.query.order,
          limit: req.query.limit,
          offset: req.query.offset,
        }),
        loadUnmatched(app.db, f),
      ]);
      return { ...empty, ...pos, unmatched };
    },
  );

  // ─── Объекты ──────────────────────────────────────────────────────────────
  app.get(
    '/api/v1/warehouses/sites',
    {
      preHandler: [app.authenticate, app.authorize(...VIEW_ROLES)],
      schema: {
        querystring: WarehouseSitesQuerySchema,
        response: { 200: WarehouseSitesResponseSchema, 400: ErrorResponseSchema },
      },
    },
    async (req) => {
      const st = await startInfo();
      const date = req.query.date ?? mskToday();
      const items = await loadSiteRows(app.db, {
        start: st.start,
        end: mskDayEnd(date),
        siteIds: sitesFor(req.user, undefined),
        q: req.query.q,
      });
      return { started: st.started, startDate: st.startDate, date, items };
    },
  );

  app.get(
    '/api/v1/warehouses/sites/:id',
    {
      preHandler: [app.authenticate, app.authorize(...VIEW_ROLES)],
      schema: {
        params: IdParams,
        querystring: WarehouseSitesQuerySchema.pick({ date: true }),
        response: { 200: WarehouseSiteResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const st = await startInfo();
      const date = req.query.date ?? mskToday();
      const scope = sitesFor(req.user, undefined);
      const card =
        scope && !scope.includes(req.params.id)
          ? null
          : await loadSiteCard(app.db, req.params.id, { start: st.start, end: mskDayEnd(date) });
      if (!card) return reply.code(404).send({ error: 'not_found', message: 'Объект не найден' });
      return { started: st.started, startDate: st.startDate, date, ...card };
    },
  );

  // ─── Материалы держателя ──────────────────────────────────────────────────
  app.get(
    '/api/v1/warehouses/holders/:holder',
    {
      preHandler: [app.authenticate, app.authorize(...VIEW_ROLES)],
      schema: {
        params: HolderParams,
        querystring: WarehouseHolderQuerySchema,
        response: { 200: WarehouseHolderResponseSchema, 400: ErrorResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const h = parseHolder(req.params.holder);
      if (!h || !(await holderExists(h))) {
        return reply.code(404).send({ error: 'not_found', message: 'Держатель не найден' });
      }
      return sendHolder(reply, h, req.query, req.user);
    },
  );

  /** Материалы держателя — общее для «Складов» и «Моих материалов». */
  async function sendHolder(
    reply: FastifyReply,
    h: HolderRef,
    query: z.infer<typeof WarehouseHolderQuerySchema>,
    user: Viewer,
  ) {
    // Тело перенесено из обработчика без изменений: req — запрос и кто смотрит.
    const req = { query, user };
    const b = bounds(req.query);
    if ('error' in b) return bad(reply, b.error);
    const st = await startInfo();
    const holder = (await loadHolderNames(app.db, [holderRef(h)])).get(holderRef(h))!;
    const base = {
      started: st.started,
      startDate: st.startDate,
      date: b.mode === 'date' ? b.date : null,
      from: b.mode === 'period' ? b.from : null,
      to: b.mode === 'period' ? b.to : null,
      holder,
      sites: [],
      items: [],
      total: 0,
      typeCounts: NO_TYPE_COUNTS,
      unitCounts: [],
      siteTotals: [],
      unmatched: [],
      anchor: null,
    };
    if (!st.start) return base;
    const f: LedgerFilter = {
      start: st.start,
      end: b.end,
      siteIds: sitesFor(req.user, req.query.siteId),
      ...(await holderFilter(h)),
    };
    const [pos, unmatched, anchor] = await Promise.all([
      loadPositions(app.db, {
        ...f,
        from: b.mode === 'period' ? b.fromAt : undefined,
        current: b.current,
        q: req.query.q,
        purpose: req.query.purpose,
        assetsOnly: req.query.assetsOnly,
        type: req.query.type,
        includeZero: req.query.includeZero,
        units: req.query.unit,
        only: req.query.only,
        sort: req.query.sort,
        order: req.query.order,
        limit: req.query.limit,
        offset: req.query.offset,
      }),
      loadUnmatched(app.db, f),
      loadAnchor(h, st.start, b.end),
    ]);
    return { ...base, ...pos, unmatched, anchor };
  }

  /** Действующая загрузка держателя на момент end. */
  async function loadAnchor(h: HolderRef, start: Date, end: Date) {
    if (h.kind === 'contractor_op') return null;
    const col = h.kind === 'mol' ? sql`mol_id` : sql`contractor_customer_id`;
    const found = (await app.db.execute(sql`
      SELECT id, as_of FROM warehouse_uploads
       WHERE ${col} = ${h.id} AND cancelled_at IS NULL
         AND as_of >= ${start.toISOString()}::timestamptz AND as_of < ${end.toISOString()}::timestamptz
       ORDER BY as_of DESC, created_at DESC LIMIT 1`)) as unknown as { id: string; as_of: Date | string }[];
    const row = found[0];
    return row ? { uploadId: row.id, asOfDate: mskDayOf(new Date(row.as_of)) } : null;
  }

  // ─── История держателя ────────────────────────────────────────────────────
  app.get(
    '/api/v1/warehouses/holders/:holder/history',
    {
      preHandler: [app.authenticate, app.authorize(...VIEW_ROLES)],
      schema: {
        params: HolderParams,
        querystring: WarehouseHistoryQuerySchema,
        response: { 200: WarehouseHistoryResponseSchema, 400: ErrorResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const h = parseHolder(req.params.holder);
      if (!h || !(await holderExists(h))) {
        return reply.code(404).send({ error: 'not_found', message: 'Держатель не найден' });
      }
      return sendHistory(reply, h, req.query, req.user);
    },
  );

  /** История держателя — общее для «Складов» и «Моих материалов». */
  async function sendHistory(
    reply: FastifyReply,
    h: HolderRef,
    query: z.infer<typeof WarehouseHistoryQuerySchema>,
    user: Viewer,
  ) {
    // Тело перенесено из обработчика без изменений: req — запрос и кто смотрит.
    const req = { query, user };
    const { from, to } = req.query;
    if (from && to && from > to) return bad(reply, 'Начало периода позже конца');
    const st = await startInfo();
    const holder = (await loadHolderNames(app.db, [holderRef(h)])).get(holderRef(h))!;
    if (!st.start) return { started: false, startDate: null, holder, items: [], total: 0 };
    const { items, total } = await loadHistory(app.db, {
      start: st.start,
      end: mskDayEnd(to ?? mskToday()),
      siteIds: sitesFor(req.user, req.query.siteId),
      ...(await holderFilter(h)),
      from: from ? mskDayStart(from) : undefined,
      q: req.query.q,
      kinds: req.query.kind,
      sort: req.query.sort,
      order: req.query.order,
      limit: req.query.limit,
      offset: req.query.offset,
    });
    return { started: true, startDate: st.startDate, holder, items, total };
  }

  // ─── Путь материала ───────────────────────────────────────────────────────
  app.get(
    '/api/v1/warehouses/trail',
    {
      preHandler: [app.authenticate, app.authorize(...VIEW_ROLES)],
      schema: {
        querystring: WarehouseTrailQuerySchema,
        response: { 200: WarehouseTrailResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const h = parseHolder(req.query.holder);
      if (!h || !(await holderExists(h))) {
        return reply.code(404).send({ error: 'not_found', message: 'Держатель не найден' });
      }
      return loadTrailOf(h, req.query.key, req.user);
    },
  );

  /** Путь материала от держателя — общее для «Складов» и «Моих материалов». */
  async function loadTrailOf(h: HolderRef, key: string, user: Viewer) {
    // Тело перенесено из обработчика без изменений: req — запрос и кто смотрит.
    const req = { query: { key }, user };
    const st = await startInfo();
    const empty = {
      started: st.started,
      startDate: st.startDate,
      key: req.query.key,
      name: '',
      unit: '',
      purpose: null,
      now: [],
      entries: [],
    };
    if (!st.start) return empty;
    const trail = await loadTrail(app.db, {
      start: st.start,
      end: mskDayEnd(mskToday()),
      siteIds: sitesFor(req.user, undefined),
      origin: holderRef(h),
      key: req.query.key,
    });
    return { ...empty, ...trail };
  }

  // ─── «Мои материалы» (этап Э4b) ───────────────────────────────────────────
  // Держатель — из привязки учётки, а не из адреса: Пользователь не может подставить
  // чужого. Менеджеру с привязанной записью МОЛ — те же маршруты.

  const ME_ROLES = ['member', 'manager'] as const;

  /** Держатель учётки: запись МОЛ, иначе подрядчик (только у роли member). */
  function meHolder(user: AuthUser | undefined): HolderRef | null {
    if (!user) return null;
    if (user.responsiblePersonId) return { kind: 'mol', id: user.responsiblePersonId };
    if (user.role === 'member' && user.contractorCustomerId) {
      return { kind: 'contractor', id: user.contractorCustomerId };
    }
    return null;
  }

  const notBound = (reply: FastifyReply) =>
    reply.code(404).send({
      error: 'not_bound',
      message: 'Учётка не привязана к МОЛ или подрядчику — обратитесь к администратору',
    });

  /**
   * Пользователю — без ссылок на операции: приёмки и отгрузки ему не открыты, номер
   * остаётся подписью, id — null.
   */
  function hideOps<T extends { deliveryId: string | null; shipmentId: string | null }>(
    items: T[],
    user: AuthUser | undefined,
  ): T[] {
    if (user?.role !== 'member') return items;
    return items.map((e) => ({ ...e, deliveryId: null, shipmentId: null }));
  }

  app.get(
    '/api/v1/warehouses/me',
    {
      preHandler: [app.authenticate, app.authorize(...ME_ROLES)],
      schema: {
        querystring: WarehouseHolderQuerySchema,
        response: { 200: WarehouseHolderResponseSchema, 400: ErrorResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const h = meHolder(req.user);
      if (!h) return notBound(reply);
      return sendHolder(reply, h, req.query, req.user);
    },
  );

  app.get(
    '/api/v1/warehouses/me/history',
    {
      preHandler: [app.authenticate, app.authorize(...ME_ROLES)],
      schema: {
        querystring: WarehouseHistoryQuerySchema,
        response: { 200: WarehouseHistoryResponseSchema, 400: ErrorResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const h = meHolder(req.user);
      if (!h) return notBound(reply);
      const out = await sendHistory(reply, h, req.query, req.user);
      if (!('items' in out)) return out;
      return { ...out, items: hideOps(out.items, req.user) };
    },
  );

  app.get(
    '/api/v1/warehouses/me/trail',
    {
      preHandler: [app.authenticate, app.authorize(...ME_ROLES)],
      schema: {
        querystring: WarehouseMeTrailQuerySchema,
        response: { 200: WarehouseTrailResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const h = meHolder(req.user);
      if (!h) return notBound(reply);
      const trail = await loadTrailOf(h, req.query.key, req.user);
      if (req.user?.role !== 'member') return trail;
      // Пользователь видит путь только своих позиций: куда и кому ушло — да (вторая
      // сторона перемещения), но не что потом стало у получателя и сколько у него числится.
      const own = holderRef(h);
      return {
        ...trail,
        now: trail.now.filter((n) => n.holder.holder === own),
        entries: hideOps(
          trail.entries.filter((e) => e.holder.holder === own),
          req.user,
        ),
      };
    },
  );

  app.get(
    '/api/v1/warehouses/me/transfer-options',
    {
      preHandler: [app.authenticate, app.authorize(...ME_ROLES)],
      schema: { response: { 200: WarehouseTransferOptionsSchema, 404: ErrorResponseSchema } },
    },
    async (req, reply) => {
      const h = meHolder(req.user);
      if (!h) return notBound(reply);
      const holder = (await loadHolderNames(app.db, [holderRef(h)])).get(holderRef(h))!;
      const st = await startInfo();
      const opts = await loadTransferOptions(
        app.db,
        h,
        st.start,
        (await holderFilter(h)).holderOpIds,
      );
      return { holder, ...opts };
    },
  );

  // ─── Загрузки остатков (этап Э2): только admin ───────────────────────────
  app.get(
    '/api/v1/warehouses/uploads/template.xlsx',
    { preHandler: [app.authenticate, app.authorize('admin')] },
    async (_req, reply) =>
      reply
        .header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        .header(
          'content-disposition',
          `attachment; filename="warehouse-balances.xlsx"; filename*=UTF-8''${encodeURIComponent('Шаблон остатков.xlsx')}`,
        )
        .send(await uploadTemplate(app.db)),
  );

  /** Держатель для загрузки: МОЛ или подрядчик справочника, существует. */
  async function uploadHolder(raw: string): Promise<HolderRef> {
    const h = parseHolder(raw);
    if (!h || !(await holderExists(h))) throw new WarehouseError(404, 'not_found', 'Держатель не найден');
    if (h.kind === 'contractor_op') {
      throw new WarehouseError(400, 'holder_not_uploadable', 'Остатки загружаются МОЛ или подрядчику из справочника');
    }
    return h;
  }

  app.post(
    '/api/v1/warehouses/holders/:holder/uploads/parse',
    {
      preHandler: [app.authenticate, app.authorize('admin')],
      schema: {
        params: HolderParams,
        querystring: WarehouseUploadParseQuerySchema.extend({ siteId: z.string().uuid().optional() }),
        response: { 200: WarehouseUploadParseResponseSchema, ...errors },
      },
    },
    async (req, reply) => {
      try {
        const h = await uploadHolder(req.params.holder);
        const file = await readFile(req, 10 * 1024 * 1024);
        const st = await startInfo();
        return await parseUploadXlsx(app.db, file.buffer, {
          holder: h,
          asOfDate: req.query.asOfDate ?? mskToday(),
          defaultSiteId: req.query.siteId,
          start: st.start,
        });
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  app.post(
    '/api/v1/warehouses/holders/:holder/uploads',
    {
      preHandler: [app.authenticate, app.authorize('admin')],
      schema: {
        params: HolderParams,
        body: WarehouseUploadCreateSchema,
        response: { 200: WarehouseUploadSchema, ...errors },
      },
    },
    async (req, reply) => {
      try {
        const h = await uploadHolder(req.params.holder);
        const st = await startInfo();
        const { id } = await saveUpload(app.db, h, req.body, req.user!.id, st.start);
        const [dto] = await listUploads(app.db, { id });
        return dto!;
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  app.get(
    '/api/v1/warehouses/holders/:holder/uploads',
    {
      preHandler: [app.authenticate, app.authorize(...VIEW_ROLES)],
      schema: { params: HolderParams, response: { 200: WarehouseUploadsResponseSchema, ...errors } },
    },
    async (req, reply) => {
      try {
        const h = await uploadHolder(req.params.holder);
        return { items: await listUploads(app.db, { holder: h }) };
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  app.post(
    '/api/v1/warehouses/uploads/:id/cancel',
    {
      preHandler: [app.authenticate, app.authorize('admin')],
      schema: { params: IdParams, response: { 200: WarehouseUploadSchema, ...errors } },
    },
    async (req, reply) => {
      try {
        await cancelUpload(app.db, req.params.id, req.user!.id);
        const [dto] = await listUploads(app.db, { id: req.params.id });
        return dto!;
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );
}
