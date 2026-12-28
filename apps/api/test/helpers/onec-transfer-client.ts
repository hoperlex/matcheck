/**
 * 1С для тестов канала перемещений: настоящий auth-плагин и маршруты канала на той же базе,
 * что у стенда (transfer-sides.ts), и клиент, который ведёт свои документы так, как просит
 * docs/ONEC_API.md: ключ документа — id перемещения + key движения, запись — замена.
 */
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { expect } from 'vitest';
import type { OnecQueueItem, OnecTransfer, OnecTransferBatchResponse } from '@matcheck/contracts';
import authPlugin from '../../src/plugins/auth.js';
import { integrationTokenRoutes } from '../../src/routes/integration-token.js';
import { integrationOnecRoutes } from '../../src/routes/integration-onec.js';
import { integrationOnecTransferRoutes } from '../../src/routes/integration-onec-transfers.js';
import { hashClientSecret } from '../../src/domain/auth/service-accounts.js';
import type { SidesBench } from './transfer-sides.js';

const BASE = '/api/v1/integration/1c/transfers';
const FULL = ['onec.deliveries:read', 'onec.deliveries:ack', 'onec.transfers:read', 'onec.transfers:ack'];

export async function onecBench(b: SidesBench) {
  const settings: { from: string | undefined; skip: string; deliveriesSince: string } = {
    from: '1',
    skip: 'test,test2',
    deliveriesSince: '2020-01-01T00:00:00Z',
  };
  const app = Fastify({ logger: false });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(cookie);
  app.decorate('db', b.db as never);
  app.decorate('redis', { incr: async () => 1, expire: async () => 1, ttl: async () => 1 } as never);
  await app.register(authPlugin, { integrationEnabled: () => true });
  await app.register(integrationTokenRoutes, { enabled: () => true });
  await app.register(integrationOnecRoutes, {
    exportSince: () => settings.deliveriesSince,
    windowDays: () => 30,
    readObject: async () => Buffer.from(''),
  });
  await app.register(integrationOnecTransferRoutes, {
    fromNumber: () => settings.from,
    skipSites: () => settings.skip,
  });
  await app.ready();

  const accounts: string[] = [];
  const tokenWith = async (scopes: string[]) => {
    const id = randomUUID();
    const secret = `mcs_transfers_${id}_0123456789abcdef`;
    accounts.push(id);
    await b.sql`INSERT INTO service_accounts (id, client_id, name, secret_hash, scopes)
      VALUES (${id}, ${`tr-${id}`}, 'Перемещения 1С (тест)', ${hashClientSecret(secret)},
              string_to_array(${scopes.join(',')}, ','))`;
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/public/integration/token',
      payload: { grant_type: 'client_credentials', client_id: `tr-${id}`, client_secret: secret },
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json().access_token as string;
  };
  const main = await tokenWith(FULL);

  const get = (path: string, token = main) =>
    app.inject({ method: 'GET', url: path, headers: { authorization: `Bearer ${token}` } });
  const ackRaw = (items: unknown[], token = main) =>
    app.inject({
      method: 'POST',
      url: `${BASE}/ack`,
      headers: { authorization: `Bearer ${token}` },
      payload: { items },
    });

  const page = async (qs = '') => {
    const res = await get(`${BASE}/queue${qs}`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as { items: OnecQueueItem[]; truncated: boolean; nextCursor: string | null };
  };
  /** Вся очередь: [номер, причина]. */
  const queue = async () => (await page('?limit=500')).items;
  const reason = async (id: string) => (await queue()).find((i) => i.id === id)?.reason ?? null;
  const batch = async (ids: string[]) => {
    const res = await get(`${BASE}?ids=${ids.join(',')}`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as OnecTransferBatchResponse;
  };
  const read = async (id: string): Promise<OnecTransfer> => {
    const r = await batch([id]);
    expect(r.missing).toEqual([]);
    return r.items[0]!;
  };
  const state = async (id: string) => (await batch([id])).missing[0]?.state ?? 'present';
  const ack = async (item: Record<string, unknown>) => {
    const res = await ackRaw([item]);
    expect(res.statusCode, res.body).toBe(200);
    return res.json().results[0].result as string;
  };
  const ackVersion = (t: OnecTransfer) =>
    ack({ id: t.id, contentHash: t.contentHash, hashVersion: t.hashVersion });
  /** Прочитать и подтвердить — обычный удачный обмен. */
  const load = async (id: string) => {
    const t = await read(id);
    expect(await ackVersion(t)).toBe('ok');
    return t;
  };
  const row = async (id: string) => {
    const [r] = await b.sql`SELECT content_hash, served_hash, queue_reason, ack_count, last_error
                              FROM transfer_onec_exports WHERE transfer_id = ${id}`;
    return r ? { ...r } : null;
  };
  const reset = async () => {
    await b.sql`DELETE FROM transfer_onec_exports`;
    const [m] = await b.sql`SELECT COALESCE(max(display_id), 0) + 1 AS n FROM transfers`;
    settings.from = String(m!.n);
    settings.skip = 'test,test2';
  };
  const close = async () => {
    await app.close();
    await b.sql`DELETE FROM transfer_onec_exports`;
    await b.sql`DELETE FROM auth_events WHERE meta->>'clientId' LIKE 'tr-%'`;
    await b.sql`DELETE FROM service_accounts WHERE id = ANY(${accounts})`;
  };

  return {
    BASE, settings, app, get, ackRaw, tokenWith, page, queue, reason, batch, read, state, ack, ackVersion, load,
    row, reset, close,
  };
}
export type OnecBench = Awaited<ReturnType<typeof onecBench>>;

type Doc = { transferId: string; from: string; to: string; date: string; lines: { name: string; qty: number }[] };
export class Crash extends Error {}

/** Программа 1С: документы по ключу и цикл обмена; crash бросает Crash в заданных точках. */
export class OnecClient {
  readonly docs = new Map<string, Doc>();
  created = 0;

  constructor(
    private readonly o: OnecBench,
    private readonly crash: (point: string) => void = () => {},
    private readonly pause: (point: string) => Promise<void> = async () => {},
  ) {}

  private write(t: OnecTransfer) {
    const keys = new Set(t.movements.map((m) => `${t.id}/${m.key}`));
    for (const [key, doc] of this.docs) if (doc.transferId === t.id && !keys.has(key)) this.docs.delete(key);
    for (const m of t.movements) {
      const key = `${t.id}/${m.key}`;
      if (!this.docs.has(key)) this.created += 1;
      const end = (e: typeof m.from) => `${e.holder.kind}:${e.holder.id}@${e.site.code}`;
      this.docs.set(key, {
        transferId: t.id,
        from: end(m.from),
        to: end(m.to),
        date: t.documentDate,
        lines: m.lines.map((l) => ({ name: l.name, qty: Number(l.qty) })),
      });
    }
  }
  private remove(id: string) {
    for (const [key, doc] of this.docs) if (doc.transferId === id) this.docs.delete(key);
  }

  /** Один цикл обмена; возвращает, сколько было в очереди. */
  async cycle(limit = 100): Promise<number> {
    let cursor: string | null = null;
    let seen = 0;
    do {
      const page: { items: OnecQueueItem[]; nextCursor: string | null } = await this.o.page(
        `?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
      cursor = page.nextCursor;
      seen += page.items.length;
      for (const item of page.items) {
        if (item.reason === 'deleted') {
          this.crash('до удаления');
          this.remove(item.id);
          this.crash('после удаления');
          expect(await this.o.ack({ id: item.id, deleted: true })).toBe('ok');
          continue;
        }
        const r = await this.o.batch([item.id]);
        await this.pause('после чтения');
        this.crash('после чтения');
        const t = r.items[0];
        if (!t) continue; // снято между очередью и чтением — придёт как deleted или не придёт
        this.write(t);
        this.crash('после записи');
        expect(await this.o.ackVersion(t)).toBe('ok');
        this.crash('после подтверждения');
      }
    } while (cursor);
    return seen;
  }

  /** Сумма по документам: держатель на объекте, название. */
  balance(holder: string, siteCode: string, name: string): number {
    const at = `${holder}@${siteCode}`;
    let sum = 0;
    for (const d of this.docs.values()) {
      for (const l of d.lines) {
        if (l.name !== name) continue;
        if (d.from === at) sum -= l.qty;
        if (d.to === at) sum += l.qty;
      }
    }
    return Number(sum.toFixed(6));
  }
}
