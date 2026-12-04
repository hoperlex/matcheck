/**
 * Клиент Keycloak (domain/sso/oidc-client.ts): discovery и проверка access token.
 *
 * Keycloak — фейк из test/helpers/fake-keycloak.ts, подставленный как fetchImpl;
 * подпись настоящая (RS256), так что iss, aud, azp, срок и подпись проверяет
 * jose, а не заглушка. Каждый отказ — отдельный тест: пропуск одной проверки
 * означал бы вход по чужому токену.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { SignJWT } from 'jose';
import {
  createOidcClient,
  hasPortalAccess,
  OidcTokenError,
  OidcUnavailableError,
  OIDC_RETRY_DELAYS_MS,
  type OidcClient,
} from '../src/domain/sso/oidc-client.js';
import {
  createFakeKeycloak,
  KC_CLIENT_ID,
  KC_CLIENT_SECRET,
  KC_ISSUER,
  oidcSettings,
  type FakeKeycloak,
  type KcAccount,
} from './helpers/fake-keycloak.js';

const SUB = '3f2a0f4e-9c1d-4b7a-8e55-0a1b2c3d4e5f';
const account: KcAccount = { sub: SUB, email: 'p.petrov@su10.ru', emailVerified: true };

let kc: FakeKeycloak;
let logs: string[];
let timers: Array<{ fn: () => void; delayMs: number }>;

function makeClient(): OidcClient {
  const record = (level: string) => (obj: object, msg: string) => {
    logs.push(`${level} ${msg} ${JSON.stringify(obj)}`);
  };
  return createOidcClient({
    settings: () => oidcSettings(),
    log: { info: record('info'), warn: record('warn'), error: record('error') },
    fetchImpl: kc.fetch,
    schedule: (fn, delayMs) => {
      timers.push({ fn, delayMs });
      return () => {};
    },
  });
}

async function readyClient(): Promise<OidcClient> {
  const client = makeClient();
  expect(await client.start()).toBe('ready');
  return client;
}

async function rejectionOf(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  throw new Error('ожидался отказ, а токен принят');
}

beforeEach(async () => {
  kc = await createFakeKeycloak();
  logs = [];
  timers = [];
});

describe('access token: каждый отказ — отдельно', () => {
  it('годный токен принят: sub — UUID, роль access видна', async () => {
    const client = await readyClient();
    const claims = await client.verifyAccessToken(await kc.accessToken(account));
    expect(claims.sub).toBe(SUB);
    expect(hasPortalAccess(claims, KC_CLIENT_ID)).toBe(true);
  });

  it('aud без matcheck → token_invalid', async () => {
    const client = await readyClient();
    const token = await kc.accessToken(account, { aud: ['account', 'estimat'] });
    const err = await rejectionOf(client.verifyAccessToken(token));
    expect(err).toBeInstanceOf(OidcTokenError);
    expect((err as OidcTokenError).reason).toBe('token_invalid');
  });

  it('чужой azp (токен выпущен другому клиенту, matcheck лишь в aud) → azp_mismatch', async () => {
    const client = await readyClient();
    const token = await kc.accessToken(account, { aud: ['estimat', KC_CLIENT_ID], azp: 'estimat' });
    const err = await rejectionOf(client.verifyAccessToken(token));
    expect(err).toBeInstanceOf(OidcTokenError);
    expect((err as OidcTokenError).reason).toBe('azp_mismatch');
  });

  it('подмена iss (тот же ключ, другой realm) → token_invalid', async () => {
    const client = await readyClient();
    const token = await kc.accessToken(account, { iss: 'https://auth.su10.test/realms/other' });
    const err = await rejectionOf(client.verifyAccessToken(token));
    expect((err as OidcTokenError).reason).toBe('token_invalid');
  });

  it('просроченный токен (за пределом допуска часов) → token_invalid', async () => {
    const client = await readyClient();
    const token = await kc.accessToken(account, { exp: Math.floor(Date.now() / 1000) - 60 });
    const err = await rejectionOf(client.verifyAccessToken(token));
    expect((err as OidcTokenError).reason).toBe('token_invalid');
  });

  it('чужая подпись (ключ не из JWKS) → token_invalid, а не «Keycloak недоступен»', async () => {
    const client = await readyClient();
    const token = await kc.accessToken(account, { key: 'foreign' });
    const err = await rejectionOf(client.verifyAccessToken(token));
    expect(err).toBeInstanceOf(OidcTokenError);
    expect((err as OidcTokenError).reason).toBe('token_invalid');
  });

  it('HS256, подписанный секретом клиента (подмена алгоритма) → token_invalid', async () => {
    const client = await readyClient();
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({ azp: KC_CLIENT_ID, aud: KC_CLIENT_ID, sub: SUB })
      .setProtectedHeader({ alg: 'HS256', kid: 'k1' })
      .setIssuer(KC_ISSUER)
      .setIssuedAt(now)
      .setExpirationTime(now + 300)
      .sign(new TextEncoder().encode(KC_CLIENT_SECRET));
    const err = await rejectionOf(client.verifyAccessToken(token));
    expect((err as OidcTokenError).reason).toBe('token_invalid');
  });

  it('sub не UUID → sub_not_uuid (явный отказ, а не тихая привязка)', async () => {
    const client = await readyClient();
    const token = await kc.accessToken(account, { sub: 'f:provider:ivanov' });
    const err = await rejectionOf(client.verifyAccessToken(token));
    expect(err).toBeInstanceOf(OidcTokenError);
    expect((err as OidcTokenError).reason).toBe('sub_not_uuid');
  });

  it('нет sub вовсе → token_invalid', async () => {
    const client = await readyClient();
    const token = await kc.accessToken(account, { omitSub: true });
    const err = await rejectionOf(client.verifyAccessToken(token));
    expect((err as OidcTokenError).reason).toBe('token_invalid');
  });

  it('пустая строка вместо токена → token_invalid', async () => {
    const client = await readyClient();
    const err = await rejectionOf(client.verifyAccessToken(''));
    expect((err as OidcTokenError).reason).toBe('token_invalid');
  });

  it('нет роли: токен подлинный, но доступа к порталу нет', async () => {
    const client = await readyClient();
    const none = await client.verifyAccessToken(await kc.accessToken(account, { roles: null }));
    expect(hasPortalAccess(none, KC_CLIENT_ID)).toBe(false);
    const other = await client.verifyAccessToken(await kc.accessToken(account, { roles: ['view'] }));
    expect(hasPortalAccess(other, KC_CLIENT_ID)).toBe(false);
    // Роль access, но у ЧУЖОГО клиента — тоже не доступ к matcheck.
    const foreignRole = await client.verifyAccessToken(
      await kc.accessToken(account, {
        roles: null,
        extra: { resource_access: { estimat: { roles: ['access'] } } },
      }),
    );
    expect(hasPortalAccess(foreignRole, KC_CLIENT_ID)).toBe(false);
  });

  it('JWKS недоступен → OidcUnavailableError: токен не виноват', async () => {
    const client = await readyClient();
    kc.faults.jwks = 'down';
    const err = await rejectionOf(client.verifyAccessToken(await kc.accessToken(account)));
    expect(err).toBeInstanceOf(OidcUnavailableError);
  });

  it('до discovery проверка не идёт: OidcUnavailableError, сеть не тронута', async () => {
    const client = makeClient();
    const err = await rejectionOf(client.verifyAccessToken(await kc.accessToken(account)));
    expect(err).toBeInstanceOf(OidcUnavailableError);
    expect(kc.calls.discovery).toBe(0);
  });
});

describe('discovery', () => {
  it('чужой issuer в ответе — вход закрыт (failed), процесс жив, ensureReady отказывает без сети', async () => {
    kc.faults.discovery = 'foreign_issuer';
    const client = makeClient();
    expect(await client.start()).toBe('failed');
    expect(logs.some((l) => l.startsWith('error') && l.includes('issuer_mismatch'))).toBe(true);
    const before = kc.calls.discovery;
    await expect(client.ensureReady()).rejects.toBeInstanceOf(OidcUnavailableError);
    expect(kc.calls.discovery).toBe(before);
    expect(timers).toHaveLength(0);
  });

  it('Keycloak недоступен — unavailable и повтор по расписанию; появился — ready', async () => {
    kc.faults.discovery = 'network';
    const client = makeClient();
    expect(await client.start()).toBe('unavailable');
    expect(timers.map((t) => t.delayMs)).toEqual([OIDC_RETRY_DELAYS_MS[0]]);
    kc.faults.discovery = 'ok';
    await client.ensureReady();
    expect(client.status).toBe('ready');
  });

  it('параллельные ensureReady — одна попытка discovery', async () => {
    const client = makeClient();
    await Promise.all([client.ensureReady(), client.ensureReady(), client.ensureReady()]);
    expect(kc.calls.discovery).toBe(1);
  });

  it('каждый запрос к Keycloak уходит с signal (таймаут на нашей стороне)', async () => {
    const client = await readyClient();
    await client.verifyAccessToken(await kc.accessToken(account));
    expect(kc.calls.withoutSignal).toEqual([]);
  });
});
