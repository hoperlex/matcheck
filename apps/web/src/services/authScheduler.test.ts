/**
 * Проактивное продление и единый вход su10.
 *
 *  - простой (`sso_idle`) — не разлогин: таймер не зовёт expireSession, а
 *    продление ждёт первого действия человека (services/session.ts);
 *  - задержка до продления не короче 30 с: токен SSO-сессии бывает коротким
 *    (от 120 с), и «за 60 с до истечения» дало бы немедленный повтор и петлю.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ refreshSession: vi.fn() }));
vi.mock('./session', () => ({ refreshSession: mocks.refreshSession }));

function b64url(s: string): string {
  return btoa(s).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}
function tokenExpiringIn(sec: number): string {
  return `h.${b64url(JSON.stringify({ sub: 'u', exp: Math.floor(Date.now() / 1000) + sec }))}.s`;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('window', globalThis);
  mocks.refreshSession.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function load() {
  vi.resetModules();
  const { useAuthStore } = await import('../stores/auth');
  await import('./authScheduler');
  return useAuthStore;
}

describe('authScheduler', () => {
  it('короткий токен: продление не раньше чем через 30 с', async () => {
    const store = await load();
    mocks.refreshSession.mockResolvedValue({ kind: 'transient', reason: 'network' });
    store.getState().setAccessToken(tokenExpiringIn(70)); // «за 60 с» = через 10 с

    await vi.advanceTimersByTimeAsync(29_000);
    expect(mocks.refreshSession).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(mocks.refreshSession).toHaveBeenCalledTimes(1);
  });

  it('простой — без expireSession и без повторов по таймеру', async () => {
    const store = await load();
    const expire = vi.spyOn(store.getState(), 'expireSession');
    mocks.refreshSession.mockResolvedValue({ kind: 'idle' });
    store.getState().setAccessToken(tokenExpiringIn(120));

    await vi.advanceTimersByTimeAsync(61_000);
    expect(mocks.refreshSession).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(mocks.refreshSession).toHaveBeenCalledTimes(1);
    expect(expire).not.toHaveBeenCalled();
  });
});
