/**
 * CSRF-гард запросов, авторизованных cookie (plugins/security.ts, csrfVerdict).
 *
 * SameSite=Strict не защищает от соседних порталов *.su10.ru: для браузера это
 * тот же сайт. Поэтому изменяющий запрос по cookie обязан прийти со своей
 * страницы. Учётные данные в Authorization браузер сам не подставит — такие
 * запросы гард пропускает. Подключение гарда к боевым маршрутам проверяет
 * интеграционный набор sso-refresh (refresh и logout по cookie без заголовков → 403).
 */
import { describe, expect, it } from 'vitest';
import { allowedOriginsFromEnv, csrfVerdict } from '../src/plugins/security.js';

const PORTAL = 'https://mat.su10.ru';
const allowed = allowedOriginsFromEnv({ PUBLIC_BASE_URL: `${PORTAL}/`, CORS_ORIGIN: 'http://localhost:5173' });

type Req = Parameters<typeof csrfVerdict>[0];
const req = (over: {
  method?: string;
  route?: string;
  authVia?: 'bearer' | 'cookie';
  headers?: Record<string, string>;
}): Req =>
  ({
    method: over.method ?? 'POST',
    headers: over.headers ?? {},
    authVia: over.authVia,
    routeOptions: { url: over.route ?? '/api/v1/deliveries' },
  }) as Req;

describe('allowedOriginsFromEnv', () => {
  it('PUBLIC_BASE_URL и CORS_ORIGIN сводятся к origin (без пути и «/»)', () => {
    expect([...allowed].sort()).toEqual(['http://localhost:5173', PORTAL].sort());
  });
});

describe('csrfVerdict: запрос по cookie', () => {
  it('cross-site с cookie → reject', () => {
    expect(csrfVerdict(req({ authVia: 'cookie', headers: { 'sec-fetch-site': 'cross-site' } }), allowed)).toBe('reject');
  });

  it('соседний портал *.su10.ru (same-site) с cookie → reject: SameSite его не останавливает', () => {
    expect(
      csrfVerdict(
        req({ authVia: 'cookie', headers: { 'sec-fetch-site': 'same-site', origin: 'https://estimat.su10.ru' } }),
        allowed,
      ),
    ).toBe('reject');
  });

  it('без Sec-Fetch-Site и без Origin с cookie → reject', () => {
    expect(csrfVerdict(req({ authVia: 'cookie' }), allowed)).toBe('reject');
  });

  it('same-origin → ok', () => {
    expect(csrfVerdict(req({ authVia: 'cookie', headers: { 'sec-fetch-site': 'same-origin' } }), allowed)).toBe('ok');
  });

  it('нет Sec-Fetch-Site, Origin портала → ok; чужой Origin или "null" → reject', () => {
    expect(csrfVerdict(req({ authVia: 'cookie', headers: { origin: PORTAL } }), allowed)).toBe('ok');
    expect(csrfVerdict(req({ authVia: 'cookie', headers: { origin: 'https://estimat.su10.ru' } }), allowed)).toBe(
      'reject',
    );
    expect(csrfVerdict(req({ authVia: 'cookie', headers: { origin: 'null' } }), allowed)).toBe('reject');
  });

  it('Sec-Fetch-Site решает раньше Origin: same-site при «своём» Origin всё равно reject', () => {
    expect(
      csrfVerdict(req({ authVia: 'cookie', headers: { 'sec-fetch-site': 'same-site', origin: PORTAL } }), allowed),
    ).toBe('reject');
  });

  it('Sec-Fetch-Site: none (POST не со страницы) → reject', () => {
    expect(csrfVerdict(req({ authVia: 'cookie', headers: { 'sec-fetch-site': 'none' } }), allowed)).toBe('reject');
  });

  it('безопасные методы (GET/HEAD/OPTIONS) по cookie не проверяются: SSE, <img>, скачивание', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      expect(csrfVerdict(req({ method, authVia: 'cookie', headers: { 'sec-fetch-site': 'cross-site' } }), allowed)).toBe(
        'ok',
      );
    }
  });

  it('DELETE/PATCH/PUT по cookie проверяются как POST', () => {
    for (const method of ['DELETE', 'PATCH', 'PUT']) {
      expect(csrfVerdict(req({ method, authVia: 'cookie' }), allowed)).toBe('reject');
    }
  });
});

describe('csrfVerdict: учётные данные в Authorization', () => {
  it('Bearer веба → ok даже cross-site', () => {
    expect(csrfVerdict(req({ authVia: 'bearer', headers: { 'sec-fetch-site': 'cross-site' } }), allowed)).toBe('ok');
  });

  it('публичный маршрут без учётных данных → ok', () => {
    expect(csrfVerdict(req({ route: '/api/v1/public/password-reset/request' }), allowed)).toBe('ok');
  });
});

describe('csrfVerdict: refresh и logout — учётные данные веба в refresh-cookie', () => {
  for (const route of ['/api/v1/auth/refresh', '/api/v1/auth/logout']) {
    it(`${route} веба без заголовков → reject (cookie, даже если Bearer есть)`, () => {
      expect(csrfVerdict(req({ route }), allowed)).toBe('reject');
      expect(csrfVerdict(req({ route, authVia: 'bearer', headers: { authorization: 'Bearer x' } }), allowed)).toBe(
        'reject',
      );
    });

    it(`${route} веба same-origin → ok`, () => {
      expect(csrfVerdict(req({ route, headers: { 'sec-fetch-site': 'same-origin' } }), allowed)).toBe('ok');
    });

    it(`${route} планшета (X-Client-Type: mobile, без Sec-Fetch-*) → ok`, () => {
      expect(
        csrfVerdict(req({ route, headers: { 'x-client-type': 'mobile', authorization: 'Bearer rt' } }), allowed),
      ).toBe('ok');
    });
  }
});
