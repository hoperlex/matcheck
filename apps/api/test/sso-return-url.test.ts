/**
 * Куда вернуть человека после входа su10 (domain/sso/return-url.ts).
 *
 * returnUrl приходит из адреса /api/auth/oidc/login?returnUrl=… — его может
 * подставить кто угодно. Пропущенный «//evil» превращает вход в открытый
 * редирект на чужой сайт сразу после ввода пароля su10.
 */
import { describe, expect, it } from 'vitest';
import { RETURN_URL_MAX, safeReturnUrl } from '../src/domain/sso/return-url.js';

describe('safeReturnUrl', () => {
  it.each([
    ['/', '/'],
    ['/deliveries', '/deliveries'],
    ['/deliveries/4512?tab=docs#photo', '/deliveries/4512?tab=docs#photo'],
    ['/admin/identity-requests?filter=pending', '/admin/identity-requests?filter=pending'],
    ['/apiary', '/apiary'],
  ])('свой относительный путь %s сохраняется', (input, expected) => {
    expect(safeReturnUrl(input)).toBe(expected);
  });

  it.each([
    ['абсолютный адрес чужого сайта', 'https://evil.example/x'],
    ['протокольно-относительный', '//evil.example/x'],
    ['обратная косая сразу после /', '/\\evil.example'],
    ['обратная косая внутри пути', '/a\\b'],
    ['без ведущего /', 'deliveries'],
    ['javascript:', 'javascript:alert(1)'],
    ['пустая строка', ''],
    ['путь API', '/api/v1/auth/me'],
    ['корень API', '/api'],
    ['API с query', '/api?x=1'],
    ['вход su10 по кругу', '/api/auth/oidc/login'],
    ['перевод строки (разрыв заголовка)', '/ok\r\nSet-Cookie: x=1'],
    ['NUL', '/ok\u0000'],
    ['табуляция', '/a\tb'],
    ['DEL', '/a\u007fb'],
  ])('отклоняется: %s → /', (_name, input) => {
    expect(safeReturnUrl(input)).toBe('/');
  });

  it('длина: ровно предел проходит, на символ длиннее — /', () => {
    const atLimit = `/${'a'.repeat(RETURN_URL_MAX - 1)}`;
    expect(atLimit).toHaveLength(RETURN_URL_MAX);
    expect(safeReturnUrl(atLimit)).toBe(atLimit);
    expect(safeReturnUrl(`${atLimit}a`)).toBe('/');
  });

  it.each([[undefined], [null], [42], [['/a', '/b']], [{ href: '/a' }]])(
    'не строка (%j — например, повтор параметра в query) → /',
    (input) => {
      expect(safeReturnUrl(input)).toBe('/');
    },
  );
});
