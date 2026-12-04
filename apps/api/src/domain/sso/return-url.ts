/**
 * Куда вернуть человека после входа: только относительный путь портала.
 *
 * Отклоняем всё, что браузер может понять как переход на чужой сайт или в API:
 * не с «/», протокольно-относительное «//host», «/\host» (браузеры читают «\»
 * как «/»), пути API и управляющие символы. Длина — до 2000 символов.
 * Иначе — корень портала.
 */
export const RETURN_URL_MAX = 2000;

export function safeReturnUrl(value: unknown): string {
  if (typeof value !== 'string') return '/';
  const v = value;
  if (v.length === 0 || v.length > RETURN_URL_MAX) return '/';
  if (!v.startsWith('/')) return '/';
  if (v.startsWith('//') || v.startsWith('/\\')) return '/';
  for (let i = 0; i < v.length; i += 1) {
    const c = v.charCodeAt(i);
    // Управляющие символы (в том числе перевод строки) и «\».
    if (c < 0x20 || c === 0x7f || c === 0x5c) return '/';
  }
  if (v === '/api' || v.startsWith('/api/') || v.startsWith('/api?')) return '/';
  return v;
}
