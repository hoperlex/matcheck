/**
 * Чтение группы `matcheck-access` через Admin API служебным клиентом
 * `matcheck-access-sync` (client_credentials, у сервис-аккаунта только
 * view-users). Перенесено из EstiMat (server/src/lib/auth/oidc/kc-admin.ts).
 *
 * `view-users` видит все учётки realm: читаем только свою группу и храним
 * только нужные поля. Ответы Admin API в журнал не пишутся — в них персональные
 * данные; ошибки описываются шагом и HTTP-кодом.
 */
import * as oidc from 'openid-client';
import type { KcAdminSettings, OidcSettings } from './config.js';
import { describeOidcFailure } from './oidc-client.js';

export type KcMember = {
  /** id учётки — это и есть `sub` в токенах. */
  id: string;
  username: string | null;
  email: string | null;
  emailVerified: boolean;
  firstName: string | null;
  lastName: string | null;
  enabled: boolean;
};

/** Admin API не ответил как ожидалось. Текст — без адресов, секретов и тел ответов. */
export class KcAdminUnavailableError extends Error {
  constructor(
    readonly step: string,
    readonly status: number | null,
    detail?: string,
  ) {
    super(`Admin API: ${step}${status !== null ? ` (HTTP ${status})` : ''}${detail ? ` — ${detail}` : ''}`);
    this.name = 'KcAdminUnavailableError';
  }
}

export interface KcAdminClient {
  groupMembers(name: string): Promise<KcMember[]>;
}

export type KcAdminDeps = {
  settings: KcAdminSettings;
  oidc: OidcSettings;
  /** Конфигурация входа (метаданные discovery) — берём token_endpoint. */
  configuration: () => Promise<oidc.Configuration>;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

export const KC_MEMBERS_PAGE = 100;
const MAX_PAGES = 200;
const HTTP_TIMEOUT_MS = 10_000;
const TOKEN_MARGIN_MS = 30_000;
const TOKEN_FALLBACK_MS = 60_000;

type GroupRepresentation = { id?: unknown; name?: unknown; subGroups?: unknown };

/** Группа с ТОЧНЫМ именем: поиск Keycloak возвращает и частичные совпадения, и подгруппы. */
function findGroup(groups: unknown, name: string): string | null {
  if (!Array.isArray(groups)) return null;
  for (const raw of groups as GroupRepresentation[]) {
    if (raw && raw.name === name && typeof raw.id === 'string') return raw.id;
    const nested = findGroup(raw?.subGroups, name);
    if (nested) return nested;
  }
  return null;
}

const text = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null;

function toMember(raw: unknown): KcMember | null {
  const r = raw as Record<string, unknown> | null;
  if (!r || typeof r.id !== 'string') return null;
  return {
    id: r.id,
    username: text(r.username),
    email: text(r.email),
    emailVerified: r.emailVerified === true,
    firstName: text(r.firstName),
    lastName: text(r.lastName),
    enabled: r.enabled === true,
  };
}

export function createKcAdminClient(deps: KcAdminDeps): KcAdminClient {
  const now = deps.now ?? Date.now;
  const doFetch = deps.fetchImpl ?? fetch;
  const base = deps.settings.apiBase;
  let cached: { token: string; expiresAt: number } | null = null;

  async function token(fresh: boolean): Promise<string> {
    if (!fresh && cached && cached.expiresAt > now()) return cached.token;
    cached = null;
    let response: Awaited<ReturnType<typeof oidc.clientCredentialsGrant>>;
    try {
      const login = await deps.configuration();
      const config = new oidc.Configuration(
        login.serverMetadata(),
        deps.settings.clientId,
        undefined,
        oidc.ClientSecretBasic(deps.settings.clientSecret),
      );
      config.timeout = HTTP_TIMEOUT_MS / 1000;
      if (deps.fetchImpl) config[oidc.customFetch] = deps.fetchImpl as oidc.CustomFetch;
      if (new URL(deps.oidc.issuer).protocol === 'http:') oidc.allowInsecureRequests(config);
      response = await oidc.clientCredentialsGrant(config);
    } catch (err) {
      const status = (err as { status?: unknown } | null)?.status;
      throw new KcAdminUnavailableError(
        'токен служебного клиента',
        typeof status === 'number' ? status : null,
        describeOidcFailure(err),
      );
    }
    const lifetime =
      typeof response.expires_in === 'number' ? response.expires_in * 1000 : TOKEN_FALLBACK_MS;
    cached = {
      token: response.access_token,
      expiresAt: now() + Math.max(0, lifetime - TOKEN_MARGIN_MS),
    };
    return response.access_token;
  }

  async function request(path: string, bearer: string, step: string): Promise<Response> {
    try {
      return await doFetch(`${base}${path}`, {
        headers: { authorization: `Bearer ${bearer}`, accept: 'application/json' },
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
    } catch (err) {
      throw new KcAdminUnavailableError(step, null, describeOidcFailure(err));
    }
  }

  /** GET с одним повтором при 401: токен мог истечь раньше срока. */
  async function get(path: string, step: string): Promise<unknown> {
    let res = await request(path, await token(false), step);
    if (res.status === 401) res = await request(path, await token(true), step);
    if (!res.ok) throw new KcAdminUnavailableError(step, res.status);
    try {
      return await res.json();
    } catch {
      throw new KcAdminUnavailableError(step, res.status, 'ответ не JSON');
    }
  }

  return {
    async groupMembers(name) {
      const groups = await get(
        `/groups?search=${encodeURIComponent(name)}&exact=true&briefRepresentation=true`,
        'поиск группы',
      );
      const id = findGroup(groups, name);
      if (!id) throw new KcAdminUnavailableError('поиск группы', null, 'группа не найдена');

      const members: KcMember[] = [];
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const batch = await get(
          `/groups/${encodeURIComponent(id)}/members?briefRepresentation=true&first=${page * KC_MEMBERS_PAGE}&max=${KC_MEMBERS_PAGE}`,
          'участники группы',
        );
        if (!Array.isArray(batch)) {
          throw new KcAdminUnavailableError('участники группы', null, 'ответ не список');
        }
        for (const raw of batch) {
          const member = toMember(raw);
          if (member) members.push(member);
        }
        if (batch.length < KC_MEMBERS_PAGE) return members;
      }
      throw new KcAdminUnavailableError('участники группы', null, 'слишком много страниц');
    },
  };
}
