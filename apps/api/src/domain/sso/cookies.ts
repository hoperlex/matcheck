/**
 * Cookie единого входа. Токенов Keycloak в cookie нет, кроме одного случая —
 * одноразовой подсказки выхода на страницах «Нет доступа» и «Заявка», где сессии
 * портала нет (см. ниже). Всё зашифровано ключами APP_FIELD_ENCRYPTION_KEYS.
 *
 * ТРАНЗАКЦИЯ ВХОДА. Своя cookie на каждый `state`: вход доводится во всех
 * вкладках с формой su10, и каждая возвращается в callback со своим `state`.
 * Имя — `__Host-mc_oidc_<первые 16 hex sha256(state)>`, SameSite=Lax (callback —
 * переход верхнего уровня), Max-Age 600. Не больше 5 таких cookie: при переборе
 * гасятся самые старые, иначе страница, дёргающая вход в цикле, переполнила бы
 * лимит cookie домена.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { createHash } from 'node:crypto';
import { decryptField, encryptToString } from '../auth/crypto.js';
import { loadEnv } from '../../lib/env.js';

const ENV = loadEnv();

const TX_PREFIX = ENV.COOKIE_SECURE ? '__Host-mc_oidc_' : 'mc_oidc_';
/** Подсказка выхода (id_token) для страниц без сессии портала. */
export const REFUSAL_IDT_COOKIE = ENV.COOKIE_SECURE ? '__Host-mc_sso_idt' : 'mc_sso_idt';

export const TX_MAX_PER_BROWSER = 5;
export const TX_TTL_SECONDS = 600;
export const REFUSAL_IDT_TTL_SECONDS = 600;

export type OidcTransaction = {
  state: string;
  nonce: string;
  codeVerifier: string;
  returnUrl: string;
  /** Unix-время создания, мс: по нему гасятся самые старые и проверяется срок. */
  createdAt: number;
};

function cookieOptions(maxAge: number) {
  return {
    path: '/',
    httpOnly: true as const,
    secure: ENV.COOKIE_SECURE,
    sameSite: 'lax' as const,
    maxAge,
  };
}

function hash16(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function seal(plaintext: string, aad: string): string {
  return Buffer.from(encryptToString(plaintext, aad), 'utf8').toString('base64url');
}

function unseal(value: string, aad: string): string | null {
  try {
    return decryptField(Buffer.from(value, 'base64url').toString('utf8'), aad);
  } catch {
    return null;
  }
}

export function txCookieName(state: string): string {
  return `${TX_PREFIX}${hash16(state)}`;
}

function txAad(name: string): string {
  return `oidc_tx:${name.slice(TX_PREFIX.length)}`;
}

function txCookieNames(request: FastifyRequest): string[] {
  return Object.keys(request.cookies ?? {}).filter((n) => n.startsWith(TX_PREFIX));
}

function readTxAt(request: FastifyRequest, name: string): OidcTransaction | null {
  const raw = request.cookies?.[name];
  if (!raw) return null;
  const json = unseal(raw, txAad(name));
  if (!json) return null;
  try {
    const tx = JSON.parse(json) as OidcTransaction;
    return typeof tx.state === 'string' && typeof tx.createdAt === 'number' ? tx : null;
  } catch {
    return null;
  }
}

/** Поставить cookie новой транзакции, погасив самые старые сверх предела. */
export function setTxCookie(request: FastifyRequest, reply: FastifyReply, tx: OidcTransaction): void {
  const existing = txCookieNames(request)
    .map((name) => ({ name, createdAt: readTxAt(request, name)?.createdAt ?? 0 }))
    .sort((a, b) => a.createdAt - b.createdAt);
  const excess = existing.length - (TX_MAX_PER_BROWSER - 1);
  for (const { name } of existing.slice(0, Math.max(0, excess))) clearCookie(reply, name);
  const name = txCookieName(tx.state);
  reply.setCookie(name, seal(JSON.stringify(tx), txAad(name)), cookieOptions(TX_TTL_SECONDS));
}

export type TxRead =
  | { ok: true; tx: OidcTransaction; name: string }
  | { ok: false; reason: 'no_transaction' | 'tx_invalid' | 'tx_expired'; name: string | null };

/** Транзакция своего `state`. Гасить её вызывающий обязан при любом исходе. */
export function readTxCookie(request: FastifyRequest, state: string): TxRead {
  if (!state) return { ok: false, reason: 'no_transaction', name: null };
  const name = txCookieName(state);
  if (!request.cookies?.[name]) return { ok: false, reason: 'no_transaction', name: null };
  const tx = readTxAt(request, name);
  if (!tx || tx.state !== state) return { ok: false, reason: 'tx_invalid', name };
  if (Date.now() - tx.createdAt > TX_TTL_SECONDS * 1000) return { ok: false, reason: 'tx_expired', name };
  return { ok: true, tx, name };
}

export function clearCookie(reply: FastifyReply, name: string): void {
  reply.clearCookie(name, { path: '/', httpOnly: true, secure: ENV.COOKIE_SECURE, sameSite: 'lax' });
}

/**
 * Подсказка выхода для страниц «Нет доступа» и «Заявка»: сессии портала нет, а
 * кнопке «Выйти» нужен id_token_hint, чтобы su10 не спрашивал подтверждение.
 */
export function setRefusalIdToken(reply: FastifyReply, idToken: string): void {
  reply.setCookie(
    REFUSAL_IDT_COOKIE,
    seal(idToken, 'oidc_refusal_idt'),
    cookieOptions(REFUSAL_IDT_TTL_SECONDS),
  );
}

export function takeRefusalIdToken(request: FastifyRequest, reply: FastifyReply): string | null {
  const raw = request.cookies?.[REFUSAL_IDT_COOKIE];
  if (!raw) return null;
  clearCookie(reply, REFUSAL_IDT_COOKIE);
  return unseal(raw, 'oidc_refusal_idt');
}
