/**
 * Сессия вкладки: смена аккаунта, простой, новые исходы продления.
 *
 * Сеть — подменённый fetch, остальное настоящее: api.ts → session.ts →
 * authRefresh.ts → стор → база пользователя (localDbOwner).
 *
 *  - После refresh `sub` нового токена сверяется с пользователем экрана:
 *    в соседней вкладке вошёл другой — исходный запрос НЕ повторяется, кэш
 *    запросов и стор сброшены, база закрыта, bootstrap — заново.
 *  - Простой (`sso_idle`): не разлогин; запросы сразу получают транзиентную
 *    ApiError(0, 'idle') — без ожиданий, даже если замок refresh занят;
 *    первое действие человека продлевает сессию и даёт тик синхронизации.
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserDto } from '@matcheck/contracts';
import type * as NavigationModule from './navigation';

const nav = vi.hoisted(() => ({ hardNavigate: vi.fn() }));
vi.mock('./navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof NavigationModule>()),
  hardNavigate: nav.hardNavigate,
}));

const { api, apiDownload, ApiError } = await import('./api');
const { useAuthStore } = await import('../stores/auth');
await import('./localDbOwner');
const { getDbOwner } = await import('../lib/db');
const session = await import('./session');
const { noteUserActivity, setLastActivityForTest } = await import('./userActivity');

function b64url(s: string): string {
  return btoa(s).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}
function jwt(claims: Record<string, unknown>): string {
  return `h.${b64url(JSON.stringify(claims))}.s`;
}

const USER_A = { id: 'aaaaaaaa-0000-4000-8000-000000000001', role: 'manager' } as UserDto;
const USER_B_ID = 'bbbbbbbb-0000-4000-8000-000000000002';
const TOKEN_A = jwt({ sub: USER_A.id, sid: 'sid-a', exp: Math.floor(Date.now() / 1000) + 300 });
const TOKEN_A2 = jwt({ sub: USER_A.id, sid: 'sid-a', exp: Math.floor(Date.now() / 1000) + 300 });
const TOKEN_B = jwt({ sub: USER_B_ID, sid: 'sid-b', exp: Math.floor(Date.now() / 1000) + 300 });

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

beforeEach(() => {
  fetchMock.mockReset();
  nav.hardNavigate.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  useAuthStore.getState().clear();
  useAuthStore.getState().setAuth(TOKEN_A, USER_A);
  session.resetResumeCooldownForTest();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('смена аккаунта после продления', () => {
  it('sub нового токена — другой человек: запрос не повторяется, стор, кэш и база сброшены', async () => {
    const cleared = vi.fn();
    const off = session.onAccountSwitch(cleared);
    const epoch = useAuthStore.getState().bootEpoch;
    expect(getDbOwner()).toBe(USER_A.id);
    fetchMock
      .mockResolvedValueOnce(json(401, { error: 'unauthorized' })) // исходный запрос
      .mockResolvedValueOnce(json(200, { accessToken: TOKEN_B, expiresIn: 900 })); // refresh

    const err = await api.post('/deliveries', { id: 'd-1' }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 0, code: 'account_changed' });
    // Повтора с чужим токеном нет: исходный запрос + refresh.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/v1/auth/refresh');
    const st = useAuthStore.getState();
    expect(st.user).toBeNull();
    expect(st.accessToken).toBeNull();
    expect(st.bootEpoch).toBe(epoch + 1);
    expect(cleared).toHaveBeenCalledTimes(1);
    expect(getDbOwner()).toBeNull();
    off();
  });

  it('тот же человек — запрос повторяется с новым токеном', async () => {
    fetchMock
      .mockResolvedValueOnce(json(401, { error: 'unauthorized' }))
      .mockResolvedValueOnce(json(200, { accessToken: TOKEN_A2, expiresIn: 900 }))
      .mockResolvedValueOnce(json(200, { ok: true }));

    await expect(api.get('/auth/me')).resolves.toEqual({ ok: true });
    const retryHeaders = new Headers(fetchMock.mock.calls[2]?.[1]?.headers);
    expect(retryHeaders.get('Authorization')).toBe(`Bearer ${TOKEN_A2}`);
    expect(useAuthStore.getState().user).toEqual(USER_A);
  });

  it('запрос от имени одного пользователя не уходит с токеном другого', async () => {
    await expect(api.post('/deliveries', {}, { asUser: USER_B_ID })).rejects.toMatchObject({
      code: 'account_changed',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('apiDownload: смена аккаунта — без повтора', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(json(200, { accessToken: TOKEN_B }));
    await expect(apiDownload('/reports/x.xlsx')).rejects.toMatchObject({
      code: 'account_changed',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('исходы продления', () => {
  it('sso_required — сессия мертва: expireSession', async () => {
    fetchMock
      .mockResolvedValueOnce(json(401, {}))
      .mockResolvedValueOnce(json(401, { error: 'sso_required' }));
    await expect(api.get('/sites')).rejects.toMatchObject({ status: 401 });
    expect(useAuthStore.getState()).toMatchObject({ user: null, sessionExpired: true });
  });

  it('sso_no_access — страница «Нет доступа», не вход', async () => {
    fetchMock
      .mockResolvedValueOnce(json(401, {}))
      .mockResolvedValueOnce(json(403, { error: 'sso_no_access' }));
    await expect(api.get('/sites')).rejects.toMatchObject({ status: 403, code: 'sso_no_access' });
    expect(nav.hardNavigate).toHaveBeenCalledWith('/no-access', { replace: true });
    expect(useAuthStore.getState()).toMatchObject({ user: null, sessionExpired: false });
  });

  it('503 перепроверки su10 — транзиент, сессия жива', async () => {
    fetchMock
      .mockResolvedValueOnce(json(401, {}))
      .mockResolvedValueOnce(json(503, { error: 'sso_recheck_pending' }, { 'Retry-After': '1' }));
    await expect(api.get('/sites')).rejects.toMatchObject({ status: 0, code: 'sso_pending' });
    expect(useAuthStore.getState().user).toEqual(USER_A);
  });

  it('refresh сообщает секунды простоя', async () => {
    setLastActivityForTest(Date.now() - 125_000);
    fetchMock.mockResolvedValueOnce(json(200, { accessToken: TOKEN_A2 }));
    await session.refreshSession();
    const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    const sec = Number(headers.get('x-matcheck-idle-sec'));
    expect(sec).toBeGreaterThanOrEqual(125);
    expect(sec).toBeLessThan(130);
    expect(headers.get('X-Matcheck-Capabilities')).toContain('sso_v1');
  });
});

describe('простой', () => {
  it('sso_idle — не разлогин: токен сброшен, пользователь на месте', async () => {
    fetchMock.mockResolvedValueOnce(json(401, { error: 'sso_idle' }));
    await expect(session.refreshSession()).resolves.toEqual({ kind: 'idle' });
    expect(useAuthStore.getState()).toMatchObject({
      user: USER_A,
      accessToken: null,
      idle: true,
      sessionExpired: false,
      sessionId: 'sid-a',
    });
  });

  it('запросы сразу получают транзиентную ошибку — без сети и без ожидания замка', async () => {
    useAuthStore.getState().markIdle();
    // Замок refresh занят «навсегда» — запрос всё равно не ждёт.
    vi.stubGlobal('navigator', { locks: { request: () => new Promise(() => undefined) } });
    const started = Date.now();
    await expect(api.get('/sites')).rejects.toMatchObject({ status: 0, code: 'idle' });
    await expect(apiDownload('/x')).rejects.toMatchObject({ status: 0, code: 'idle' });
    expect(Date.now() - started).toBeLessThan(100);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('первое действие человека продлевает сессию и даёт тик синхронизации', async () => {
    useAuthStore.getState().markIdle();
    const tick = vi.fn();
    const off = session.onSessionResumed(tick);
    fetchMock.mockResolvedValueOnce(json(200, { accessToken: TOKEN_A2 }));

    noteUserActivity();
    await vi.waitFor(() => expect(tick).toHaveBeenCalledTimes(1));

    expect(useAuthStore.getState()).toMatchObject({ idle: false, accessToken: TOKEN_A2 });
    const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(Number(headers.get('x-matcheck-idle-sec'))).toBeLessThan(2);
    off();
  });

  it('без простоя действие человека refresh не трогает', async () => {
    noteUserActivity();
    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
