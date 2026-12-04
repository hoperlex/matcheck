/**
 * Публичные поля access-JWT вкладки: чей токен (`sub`), какой сессии (`sid`) и
 * когда истекает (`exp`). Подпись не проверяем — её проверяет сервер; здесь
 * токен нужен только чтобы узнать, не вошёл ли в соседней вкладке другой
 * человек, и какой сессией выходить.
 *
 * Сам токен никуда не пишется и не логируется.
 */
export type AccessClaims = { sub?: string; sid?: string; exp?: number };

export function jwtClaims(token: string | null | undefined): AccessClaims | null {
  if (!token) return null;
  try {
    const [, payload] = token.split('.');
    if (!payload) return null;
    const json = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as Record<
      string,
      unknown
    >;
    return {
      sub: typeof json.sub === 'string' ? json.sub : undefined,
      sid: typeof json.sid === 'string' ? json.sid : undefined,
      exp: typeof json.exp === 'number' ? json.exp : undefined,
    };
  } catch {
    return null;
  }
}
