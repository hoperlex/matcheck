/**
 * Выход из портала (единый вход su10).
 *
 *  - до трёх попыток на сетевых и серверных сбоях; не подтвердилось — «не
 *    завершён», в su10 не уходим;
 *  - `sessionId` — sid сессии вкладки, один и тот же во всех повторах;
 *  - SSO-сессия: после подтверждения — переход на endSessionUrl;
 *  - сквозной сценарий 3: ответ на первый выход потерян, во второй вкладке
 *    вошёл другой человек; повтор получает 409 session_changed — вкладка
 *    переключается на него, в su10 НЕ уходит, неотправленное прежнего
 *    остаётся в его базе.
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

const { requestLogout, currentSessionId } = await import('./logout');
const { finishLogout } = await import('../components/useLogout');
const { useAuthStore } = await import('../stores/auth');
await import('./localDbOwner');
const { withDb, getDbOwner, setDbOwner } = await import('../lib/db');
const { onAccountSwitch } = await import('./session');

function b64url(s: string): string {
  return btoa(s).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}
const SID_A = '0000aaaa-0000-4000-8000-000000000001';
const USER_A = { id: 'aaaaaaaa-0000-4000-8000-0000000000aa', role: 'manager' } as UserDto;
const TOKEN_A = `h.${b64url(
  JSON.stringify({ sub: USER_A.id, sid: SID_A, exp: Math.floor(Date.now() / 1000) + 600 }),
)}.s`;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const NO_DELAYS = [0, 0] as const;

function sentBody(call: number): { sessionId?: string; everywhere?: boolean } {
  return JSON.parse(String(fetchMock.mock.calls[call]?.[1]?.body)) as {
    sessionId?: string;
    everywhere?: boolean;
  };
}

beforeEach(() => {
  fetchMock.mockReset();
  nav.hardNavigate.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  useAuthStore.getState().clear();
  useAuthStore.getState().setAuth(TOKEN_A, USER_A);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('requestLogout', () => {
  it('sid вкладки берётся из токена и переживает простой', () => {
    expect(currentSessionId()).toBe(SID_A);
    useAuthStore.getState().markIdle();
    expect(useAuthStore.getState().accessToken).toBeNull();
    expect(currentSessionId()).toBe(SID_A);
  });

  it('SSO-сессия: ok + endSessionUrl, тело — sessionId', async () => {
    fetchMock.mockResolvedValueOnce(
      json(200, { ok: true, endSessionUrl: '/api/auth/oidc/end-session' }),
    );
    const r = await requestLogout({ sessionId: SID_A, delaysMs: NO_DELAYS });
    expect(r).toEqual({ kind: 'done', endSessionUrl: '/api/auth/oidc/end-session' });
    expect(sentBody(0)).toEqual({ sessionId: SID_A });
    const headers = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${TOKEN_A}`);
  });

  it('«Выйти везде» уходит флагом everywhere', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { ok: true }));
    await requestLogout({ sessionId: SID_A, everywhere: true, delaysMs: NO_DELAYS });
    expect(sentBody(0)).toEqual({ sessionId: SID_A, everywhere: true });
  });

  it('три попытки на сбоях, тот же sessionId; не подтвердилось — not_confirmed', async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(json(502, {}))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const r = await requestLogout({ sessionId: SID_A, delaysMs: NO_DELAYS });
    expect(r).toEqual({ kind: 'not_confirmed' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect([0, 1, 2].map((i) => sentBody(i).sessionId)).toEqual([SID_A, SID_A, SID_A]);
  });

  it('сбой, затем подтверждение — done', async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(json(200, { ok: true }));
    expect(await requestLogout({ sessionId: SID_A, delaysMs: NO_DELAYS })).toEqual({
      kind: 'done',
      endSessionUrl: undefined,
    });
  });

  it('401 — сессии на сервере нет: выходим локально', async () => {
    fetchMock.mockResolvedValueOnce(json(401, { error: 'unauthorized' }));
    expect(await requestLogout({ sessionId: SID_A, delaysMs: NO_DELAYS })).toEqual({
      kind: 'done',
    });
  });
});

describe('finishLogout', () => {
  it('SSO: локальный выход, затем выход из su10', () => {
    const navigate = vi.fn();
    finishLogout({ kind: 'done', endSessionUrl: '/api/auth/oidc/end-session' }, navigate);
    expect(useAuthStore.getState().user).toBeNull();
    expect(nav.hardNavigate).toHaveBeenCalledWith('/api/auth/oidc/end-session');
    expect(navigate).not.toHaveBeenCalled();
  });

  it('парольная сессия — /login («Вы вышли», без автоперехода в su10)', () => {
    const navigate = vi.fn();
    finishLogout({ kind: 'done' }, navigate);
    expect(navigate).toHaveBeenCalledWith('/login?state=logged_out', { replace: true });
    expect(nav.hardNavigate).not.toHaveBeenCalled();
  });

  it('адрес выхода из su10 — только путь своего сайта', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { ok: true, endSessionUrl: '//evil.example/x' }));
    expect(await requestLogout({ sessionId: SID_A, delaysMs: NO_DELAYS })).toEqual({
      kind: 'done',
      endSessionUrl: undefined,
    });
  });
});

describe('сквозной сценарий 3: потерянный ответ выхода, во второй вкладке вошёл другой', () => {
  it('повтор получает 409 — вкладка переключается, в su10 не уходит, правки A остаются в базе A', async () => {
    // Неотправленная правка A — в его базе.
    expect(getDbOwner()).toBe(USER_A.id);
    await withDb((dbi) =>
      dbi.put('mutations', {
        id: 'm-a',
        kind: 'delivery_upsert',
        entityId: 'd-1',
        baseVersion: 1,
        payload: null,
        attempts: 0,
        createdAt: 1,
      }),
    );
    const cleared = vi.fn();
    const off = onAccountSwitch(cleared);
    const epoch = useAuthStore.getState().bootEpoch;

    // Первая попытка: сессию A сервер погасил, но ответ потерян (обрыв).
    // Тем временем во второй вкладке вошёл B — cookie уже его. Повтор с тем
    // же sessionId сервер не применяет к чужой сессии: 409.
    fetchMock
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(json(409, { error: 'session_changed' }));
    const r = await requestLogout({ sessionId: currentSessionId(), delaysMs: NO_DELAYS });
    expect(r).toEqual({ kind: 'session_changed' });
    expect(sentBody(1).sessionId).toBe(SID_A);

    const navigate = vi.fn();
    finishLogout(r, navigate);

    // В su10 не уходим (вышли бы B), на /login тоже.
    expect(nav.hardNavigate).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    // Вкладка переключается: кэш запросов, стор и база сброшены, bootstrap заново.
    expect(cleared).toHaveBeenCalledTimes(1);
    expect(useAuthStore.getState()).toMatchObject({ user: null, bootEpoch: epoch + 1 });
    expect(getDbOwner()).toBeNull();

    // Неотправленное A — по-прежнему в базе A.
    setDbOwner(USER_A.id);
    expect(await withDb((dbi) => dbi.get('mutations', 'm-a'))).toMatchObject({ id: 'm-a' });
    setDbOwner(null);
    off();
  });
});
