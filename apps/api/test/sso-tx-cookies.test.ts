/**
 * Cookie транзакции входа su10 (domain/sso/cookies.ts).
 *
 * Своя cookie на каждый state (вход доводится во всех вкладках), не больше 5
 * (самые старые гасятся), значение зашифровано с AAD = хеш state: подмена
 * значения или имени не проходит. Режим COOKIE_SECURE=true — как на бою
 * (`__Host-` префикс); значение читается на импорте модуля, поэтому выставлено
 * в vi.hoisted.
 */
import { vi, beforeAll, afterAll, describe, expect, it } from 'vitest';

vi.hoisted(() => {
  process.env.COOKIE_SECURE = 'true';
  process.env.APP_FIELD_ENCRYPTION_KEYS = '{"v1":"bWF0Y2hlY2stc3NvLXRlc3Qta2V5LTAxMjM0NTY3ODk="}';
});

import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import {
  readTxCookie,
  REFUSAL_IDT_COOKIE,
  setRefusalIdToken,
  setTxCookie,
  takeRefusalIdToken,
  txCookieName,
  TX_MAX_PER_BROWSER,
  TX_TTL_SECONDS,
} from '../src/domain/sso/cookies.js';

let app: FastifyInstance;

type Cookie = { name: string; value: string; maxAge?: number; expires?: Date; sameSite?: string; secure?: boolean; httpOnly?: boolean; path?: string };

beforeAll(async () => {
  app = Fastify();
  await app.register(cookie);
  app.get('/start', async (req, reply) => {
    const q = req.query as { state: string; createdAt?: string };
    setTxCookie(req, reply, {
      state: q.state,
      nonce: `nonce-${q.state}`,
      codeVerifier: `verifier-${q.state}-секрет`,
      returnUrl: '/deliveries',
      createdAt: q.createdAt ? Number(q.createdAt) : Date.now(),
    });
    return { ok: true };
  });
  app.get('/read', async (req) => {
    const q = req.query as { state?: string };
    return readTxCookie(req, q.state ?? '');
  });
  app.get('/refusal/set', async (_req, reply) => {
    setRefusalIdToken(reply, 'id-token-для-выхода');
    return { ok: true };
  });
  app.get('/refusal/take', async (req, reply) => ({ idToken: takeRefusalIdToken(req, reply) }));
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

const start = async (state: string, cookies: Record<string, string> = {}, createdAt?: number) => {
  const res = await app.inject({
    method: 'GET',
    url: `/start?state=${encodeURIComponent(state)}${createdAt !== undefined ? `&createdAt=${createdAt}` : ''}`,
    cookies,
  });
  expect(res.statusCode).toBe(200);
  return res.cookies as Cookie[];
};

const read = async (state: string, cookies: Record<string, string>) =>
  (await app.inject({ method: 'GET', url: `/read?state=${encodeURIComponent(state)}`, cookies })).json() as {
    ok: boolean;
    reason?: string;
    tx?: { state: string; returnUrl: string; codeVerifier: string };
  };

const isCleared = (c: Cookie) =>
  c.value === '' && (c.maxAge === 0 || (c.expires !== undefined && c.expires.getTime() <= Date.now()));

describe('cookie транзакции входа', () => {
  it('боевые атрибуты: __Host-mc_oidc_<16 hex>, HttpOnly, Secure, SameSite=Lax, Path=/, Max-Age=600', async () => {
    const [c] = await start('state-A');
    expect(c!.name).toBe(txCookieName('state-A'));
    expect(c!.name).toMatch(/^__Host-mc_oidc_[0-9a-f]{16}$/);
    expect(c!.httpOnly).toBe(true);
    expect(c!.secure).toBe(true);
    expect(c!.sameSite).toBe('Lax');
    expect(c!.path).toBe('/');
    expect(c!.maxAge).toBe(TX_TTL_SECONDS);
    // Значение зашифровано: ни state, ни PKCE verifier в открытом виде.
    const decoded = Buffer.from(c!.value, 'base64url').toString('utf8');
    expect(decoded).not.toContain('verifier-state-A');
    expect(decoded).not.toContain('nonce-state-A');
  });

  it('две вкладки — два state, две cookie; каждая читается только своим state', async () => {
    const [a] = await start('state-A');
    const [b] = await start('state-B', { [a!.name]: a!.value });
    expect(b!.name).not.toBe(a!.name);
    const jar = { [a!.name]: a!.value, [b!.name]: b!.value };
    const ra = await read('state-A', jar);
    const rb = await read('state-B', jar);
    expect(ra.ok && ra.tx!.state).toBe('state-A');
    expect(rb.ok && rb.tx!.state).toBe('state-B');
    expect(ra.tx!.codeVerifier).toBe('verifier-state-A-секрет');
    // Чужого state нет — транзакции нет (а не «первая попавшаяся»).
    expect(await read('state-C', jar)).toMatchObject({ ok: false, reason: 'no_transaction' });
    expect(await read('', jar)).toMatchObject({ ok: false, reason: 'no_transaction' });
  });

  it(`лимит ${TX_MAX_PER_BROWSER}: шестая транзакция гасит самую старую, остальные не трогает`, async () => {
    const jar: Record<string, string> = {};
    const t0 = Date.now() - 100_000;
    // Порядок установки нарочно не совпадает с возрастом: гасится по createdAt.
    for (const i of [3, 1, 5, 2, 4]) {
      const [c] = await start(`s${i}`, {}, t0 + i * 1000);
      jar[c!.name] = c!.value;
    }
    const set = await start('s6', jar);
    const cleared = set.filter(isCleared).map((c) => c.name);
    expect(cleared).toEqual([txCookieName('s1')]);
    expect(set.find((c) => c.name === txCookieName('s6'))?.value).not.toBe('');
  });

  it('переполнение сверх лимита (7 старых) гасит три самых старых — остаётся ровно 5', async () => {
    const jar: Record<string, string> = {};
    const t0 = Date.now() - 100_000;
    for (let i = 1; i <= 7; i += 1) {
      const [c] = await start(`p${i}`, {}, t0 + i * 1000);
      jar[c!.name] = c!.value;
    }
    const set = await start('p8', jar);
    const cleared = set.filter(isCleared).map((c) => c.name).sort();
    expect(cleared).toEqual([txCookieName('p1'), txCookieName('p2'), txCookieName('p3')].sort());
    expect(Object.keys(jar).length - cleared.length + 1).toBe(TX_MAX_PER_BROWSER);
  });

  it('подмена значения: значение транзакции A под именем B не читается (AAD — хеш state)', async () => {
    const [a] = await start('state-A');
    const [b] = await start('state-B');
    const swapped = { [b!.name]: a!.value };
    expect(await read('state-B', swapped)).toMatchObject({ ok: false, reason: 'tx_invalid' });
  });

  it('подмена значения: испорченный шифротекст → tx_invalid', async () => {
    const [a] = await start('state-A');
    const raw = Buffer.from(a!.value, 'base64url').toString('utf8');
    const env = JSON.parse(raw) as { ct: string };
    const bytes = Buffer.from(env.ct, 'base64');
    bytes[0] = bytes[0]! ^ 0xff;
    const forged = Buffer.from(JSON.stringify({ ...env, ct: bytes.toString('base64') }), 'utf8').toString('base64url');
    expect(await read('state-A', { [a!.name]: forged })).toMatchObject({ ok: false, reason: 'tx_invalid' });
    expect(await read('state-A', { [a!.name]: 'not-base64-json' })).toMatchObject({ ok: false, reason: 'tx_invalid' });
  });

  it('просроченная транзакция (старше 600 с) → tx_expired', async () => {
    const [a] = await start('state-old', {}, Date.now() - (TX_TTL_SECONDS + 5) * 1000);
    expect(await read('state-old', { [a!.name]: a!.value })).toMatchObject({ ok: false, reason: 'tx_expired' });
  });
});

describe('одноразовая подсказка выхода (страницы «Нет доступа» и «Заявка»)', () => {
  it('ставится зашифрованной, забирается один раз и гасится', async () => {
    const set = await app.inject({ method: 'GET', url: '/refusal/set' });
    const c = (set.cookies as Cookie[]).find((x) => x.name === REFUSAL_IDT_COOKIE)!;
    expect(c.name).toBe('__Host-mc_sso_idt');
    expect(c.httpOnly).toBe(true);
    expect(Buffer.from(c.value, 'base64url').toString('utf8')).not.toContain('id-token-для-выхода');

    const take = await app.inject({ method: 'GET', url: '/refusal/take', cookies: { [c.name]: c.value } });
    expect(take.json()).toEqual({ idToken: 'id-token-для-выхода' });
    expect((take.cookies as Cookie[]).some((x) => x.name === REFUSAL_IDT_COOKIE && isCleared(x))).toBe(true);

    // Подменённый шифротекст не расшифровывается — подсказки нет, а не мусор.
    const env = JSON.parse(Buffer.from(c.value, 'base64url').toString('utf8')) as { ct: string };
    const bytes = Buffer.from(env.ct, 'base64');
    bytes[0] = bytes[0]! ^ 0xff;
    const tampered = Buffer.from(JSON.stringify({ ...env, ct: bytes.toString('base64') }), 'utf8').toString(
      'base64url',
    );
    const forged = await app.inject({ method: 'GET', url: '/refusal/take', cookies: { [c.name]: tampered } });
    expect(forged.json()).toEqual({ idToken: null });
  });
});
