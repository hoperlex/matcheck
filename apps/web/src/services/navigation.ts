/**
 * Переход с полной загрузкой страницы — туда, где отвечает сервер, а не SPA:
 * вход и выход через единый вход su10 (`/api/auth/oidc/*`), страница «Нет
 * доступа» после отзыва доступа. Отдельной функцией, чтобы тесты могли
 * подменить её: jsdom навигацию не умеет.
 */
export function hardNavigate(url: string, opts: { replace?: boolean } = {}): void {
  if (opts.replace) window.location.replace(url);
  else window.location.assign(url);
}

/** Адрес входа через su10 с возвратом на `returnUrl` (только относительный путь). */
export function ssoLoginUrl(returnUrl?: string | null): string {
  const safe = safeReturnUrl(returnUrl);
  return safe === '/'
    ? '/api/auth/oidc/login'
    : `/api/auth/oidc/login?returnUrl=${encodeURIComponent(safe)}`;
}

export const SSO_END_SESSION_URL = '/api/auth/oidc/end-session';

/** Страницы, куда после входа возвращаться бессмысленно. */
const NO_RETURN_PREFIXES = ['/login', '/register', '/no-access', '/access-requested'];

/**
 * Куда вернуть человека после входа. Только относительный путь портала: не
 * `//host`, не `/\`, не `/api/`, без управляющих символов, не длиннее 2000
 * знаков. Те же правила проверяет сервер — здесь они нужны, чтобы не уводить
 * человека по ссылке из адресной строки на чужой сайт или на сам вход.
 */
export function safeReturnUrl(raw: string | null | undefined): string {
  if (!raw || raw.length > 2000) return '/';
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return '/';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw)) return '/';
  if (raw === '/api' || raw.startsWith('/api/') || raw.startsWith('/api?')) return '/';
  const path = raw.split(/[?#]/, 1)[0] ?? '/';
  if (NO_RETURN_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`))) return '/';
  return raw;
}
