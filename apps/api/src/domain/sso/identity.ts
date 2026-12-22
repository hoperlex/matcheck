/**
 * Связь учёток su10 с пользователями matcheck и заявки на доступ.
 *
 * ИНВАРИАНТ. Заявка `linked` ⇔ есть `identity_links (issuer, subject)` с
 * `user_id = linked_user_id`. Держат его все переходы ниже; в БД его страхует
 * CHECK `identity_requests_linked_has_user` (удаление пользователя без сброса
 * заявки падает, а не оставляет «привязку в никуда»).
 *
 * ЗАМОК. Каждый переход первой операцией берёт
 * `pg_advisory_xact_lock(hashtextextended('sso:'||issuer||':'||subject, 0))`.
 * Переходы по одному субъекту сериализуются, поэтому встречные порядки строк
 * (вход: связь → заявка; «Привязать»: заявка → связь) не дают взаимной
 * блокировки, а «Отвязать», пришедшее во время входа, ждёт и гасит уже
 * созданную сессию. Дальше порядок строк: identity_requests →
 * identity_autolink_blocks → identity_links → users → sessions → refresh_tokens.
 *
 * АВТОПРИВЯЗКА — только при всех условиях (решение 26.11, docs/SSO.md):
 * корпоративный домен из SSO_AUTOLINK_DOMAINS, почта подтверждена в su10
 * (email_verified), ровно один активный пользователь с этой почтой и без связи,
 * его роль не admin и не роль планшета, решения «не привязывать» нет.
 * Связь держится по `sub`: смена почты в su10 владельца не меняет, почту
 * пользователя matcheck мы не переписываем.
 */
import { randomBytes } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import type {
  IdentityCreateUserBody,
  IdentityRequestDto,
  IdentityRequestFilter,
  IdentitySimilarUser,
  UserRole,
} from '@matcheck/contracts';
import type { Db } from '../../db/client.js';
import { hashPassword } from '../auth/password.js';
import type { SsoConfig } from './config.js';
import { isMolBindingTaken, resolveHolderBinding } from '../users/holder-binding.js';

export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type Exec = Db | Tx;

export const AUTO_EMAIL = 'auto:email';

export class IdentityError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'IdentityError';
  }
}

export async function rows<T>(ex: Exec, q: SQL): Promise<T[]> {
  return (await ex.execute(q)) as unknown as T[];
}

export async function lockSubject(tx: Tx, issuer: string, subject: string): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`sso:${issuer}:${subject}`}, 0))`,
  );
}

export type SsoEvent = {
  event: string;
  userId?: string | null;
  meta?: Record<string, unknown>;
  ip?: string | null;
  userAgent?: string | null;
};

/** Событие в журнал auth_events: только id, причина и числа — без почт и токенов. */
export async function recordSsoEvent(ex: Exec, e: SsoEvent): Promise<void> {
  await ex.execute(sql`
    INSERT INTO auth_events (user_id, event, ip, user_agent, meta)
    VALUES (${e.userId ?? null}, ${e.event}, ${e.ip ?? null}, ${e.userAgent ?? null},
            ${JSON.stringify(e.meta ?? {})}::jsonb)`);
}

/** Учётка su10, как её видит вход (из токена) или сверка (из Admin API). */
export type SsoIdentity = {
  issuer: string;
  subject: string;
  email: string | null;
  emailVerified: boolean;
  fullName: string | null;
};

function domainOf(email: string): string {
  return email.slice(email.lastIndexOf('@') + 1);
}

type AutolinkResult =
  | { kind: 'linked'; userId: string }
  | { kind: 'conflict'; userId: string }
  | { kind: 'none' };

/**
 * Попытка автопривязки под уже взятым замком субъекта. Связи у субъекта нет
 * (проверил вызывающий).
 */
async function tryAutolink(tx: Tx, id: SsoIdentity, cfg: SsoConfig): Promise<AutolinkResult> {
  if (!id.email || !id.emailVerified) return { kind: 'none' };
  if (!cfg.autolinkDomains.has(domainOf(id.email))) return { kind: 'none' };

  const [block] = await rows<{ one: number }>(
    tx,
    sql`SELECT 1 AS one FROM identity_autolink_blocks WHERE issuer = ${id.issuer} AND subject = ${id.subject}`,
  );
  if (block) return { kind: 'none' };
  const [req] = await rows<{ status: string }>(
    tx,
    sql`SELECT status FROM identity_requests WHERE issuer = ${id.issuer} AND subject = ${id.subject}`,
  );
  if (req?.status === 'rejected') return { kind: 'none' };

  const candidates = await rows<{ id: string; role: UserRole; is_active: boolean }>(
    tx,
    sql`SELECT id, role, is_active FROM users WHERE lower(email) = ${id.email} LIMIT 2`,
  );
  if (candidates.length !== 1) return { kind: 'none' };
  const user = candidates[0]!;
  if (!user.is_active || user.role === 'admin' || cfg.passwordRoles.has(user.role)) {
    return { kind: 'none' };
  }

  const [other] = await rows<{ subject: string }>(
    tx,
    sql`SELECT subject FROM identity_links WHERE issuer = ${id.issuer} AND user_id = ${user.id}`,
  );
  if (other) return { kind: 'conflict', userId: user.id };

  // Гонка с привязкой этого пользователя к другому субъекту (другой замок):
  // уникальность (issuer, user_id) решает, кто успел; проигравший — конфликт.
  const inserted = await rows<{ user_id: string }>(
    tx,
    sql`INSERT INTO identity_links (issuer, subject, user_id, source, linked_by)
        VALUES (${id.issuer}, ${id.subject}, ${user.id}, 'email', ${AUTO_EMAIL})
        ON CONFLICT DO NOTHING
        RETURNING user_id`,
  );
  if (inserted.length === 0) return { kind: 'conflict', userId: user.id };
  return { kind: 'linked', userId: user.id };
}

async function markRequestLinked(
  tx: Tx,
  id: SsoIdentity,
  userId: string,
  decidedBy: string,
  origin: 'login' | 'kc_sync',
  seen: boolean,
): Promise<void> {
  await tx.execute(sql`
    INSERT INTO identity_requests
      (issuer, subject, email, full_name, status, origin, first_seen_at, last_seen_at,
       decided_by, decided_at, linked_user_id)
    VALUES (${id.issuer}, ${id.subject}, ${id.email}, ${id.fullName}, 'linked', ${origin},
            ${seen ? sql`now()` : null}, ${seen ? sql`now()` : null},
            ${decidedBy}, now(), ${userId})
    ON CONFLICT (issuer, subject) DO UPDATE SET
      status = 'linked',
      decided_by = EXCLUDED.decided_by,
      decided_at = now(),
      linked_user_id = EXCLUDED.linked_user_id,
      email = COALESCE(EXCLUDED.email, identity_requests.email),
      full_name = COALESCE(EXCLUDED.full_name, identity_requests.full_name),
      first_seen_at = CASE WHEN ${seen} THEN COALESCE(identity_requests.first_seen_at, now())
                           ELSE identity_requests.first_seen_at END,
      last_seen_at = CASE WHEN ${seen} THEN now() ELSE identity_requests.last_seen_at END`);
}

export type LoginResolution =
  | { kind: 'user'; userId: string; role: UserRole; linkedVia: 'existing' | 'email' }
  | { kind: 'inactive'; userId: string }
  | { kind: 'request'; created: boolean; conflict: boolean }
  | { kind: 'rejected' };

/**
 * Вход (callback), шаги 3.2 шаблона. Вызывать внутри транзакции: дальше в ней
 * же создаётся сессия, и «Отвязать» ждёт замок субъекта до её фиксации.
 */
export async function resolveLogin(
  tx: Tx,
  id: SsoIdentity,
  cfg: SsoConfig,
  ctx: { ip?: string | null; userAgent?: string | null } = {},
): Promise<LoginResolution> {
  await lockSubject(tx, id.issuer, id.subject);

  const [link] = await rows<{ user_id: string }>(
    tx,
    sql`SELECT user_id FROM identity_links WHERE issuer = ${id.issuer} AND subject = ${id.subject} FOR SHARE`,
  );
  let userId = link?.user_id ?? null;
  let linkedVia: 'existing' | 'email' = 'existing';

  if (!userId) {
    const auto = await tryAutolink(tx, id, cfg);
    if (auto.kind === 'linked') {
      userId = auto.userId;
      linkedVia = 'email';
      await markRequestLinked(tx, id, auto.userId, AUTO_EMAIL, 'login', true);
      await recordSsoEvent(tx, {
        event: 'sso_link',
        userId: auto.userId,
        meta: { via: 'login', source: 'email' },
        ...ctx,
      });
    } else if (auto.kind === 'conflict') {
      await recordSsoEvent(tx, {
        event: 'sso_link_conflict',
        userId: auto.userId,
        meta: { via: 'login' },
        ...ctx,
      });
    }
  }

  if (userId) {
    const [user] = await rows<{ id: string; role: UserRole; is_active: boolean }>(
      tx,
      sql`SELECT id, role, is_active FROM users WHERE id = ${userId}`,
    );
    if (!user) return { kind: 'request', created: false, conflict: false };
    if (!user.is_active) return { kind: 'inactive', userId: user.id };
    await tx.execute(sql`
      UPDATE identity_links SET last_login_at = now()
      WHERE issuer = ${id.issuer} AND subject = ${id.subject}`);
    await tx.execute(sql`
      UPDATE identity_requests
      SET first_seen_at = COALESCE(first_seen_at, now()), last_seen_at = now()
      WHERE issuer = ${id.issuer} AND subject = ${id.subject}`);
    return { kind: 'user', userId: user.id, role: user.role, linkedVia };
  }

  // Заявка: pending — обновить почту, ФИО и времена; rejected — «Нет доступа».
  const upserted = await rows<{ status: string; inserted: boolean }>(
    tx,
    sql`INSERT INTO identity_requests
          (issuer, subject, email, full_name, status, origin, first_seen_at, last_seen_at)
        VALUES (${id.issuer}, ${id.subject}, ${id.email}, ${id.fullName}, 'pending', 'login', now(), now())
        ON CONFLICT (issuer, subject) DO UPDATE SET
          email = COALESCE(EXCLUDED.email, identity_requests.email),
          full_name = COALESCE(EXCLUDED.full_name, identity_requests.full_name),
          first_seen_at = COALESCE(identity_requests.first_seen_at, now()),
          last_seen_at = now()
        WHERE identity_requests.status = 'pending'
        RETURNING status, (xmax = 0) AS inserted`,
  );
  const row = upserted[0];
  if (!row) {
    const [current] = await rows<{ status: string }>(
      tx,
      sql`SELECT status FROM identity_requests WHERE issuer = ${id.issuer} AND subject = ${id.subject}`,
    );
    if (current?.status === 'rejected') return { kind: 'rejected' };
    return { kind: 'request', created: false, conflict: false };
  }
  if (row.inserted) {
    await recordSsoEvent(tx, { event: 'sso_request_create', meta: { origin: 'login' }, ...ctx });
  }
  return { kind: 'request', created: row.inserted, conflict: false };
}

export type MemberOutcome = 'created' | 'linked' | 'updated' | 'none';

/** Сверка группы: один включённый участник, в своей транзакции под замком субъекта. */
export async function applyMember(tx: Tx, id: SsoIdentity, cfg: SsoConfig): Promise<MemberOutcome> {
  await lockSubject(tx, id.issuer, id.subject);
  const [link] = await rows<{ user_id: string }>(
    tx,
    sql`SELECT user_id FROM identity_links WHERE issuer = ${id.issuer} AND subject = ${id.subject}`,
  );
  if (link) return 'none';

  const auto = await tryAutolink(tx, id, cfg);
  if (auto.kind === 'linked') {
    await markRequestLinked(tx, id, auto.userId, AUTO_EMAIL, 'kc_sync', false);
    await recordSsoEvent(tx, {
      event: 'sso_link',
      userId: auto.userId,
      meta: { via: 'kc_sync', source: 'email' },
    });
    return 'linked';
  }
  if (auto.kind === 'conflict') {
    await recordSsoEvent(tx, { event: 'sso_link_conflict', userId: auto.userId, meta: { via: 'kc_sync' } });
  }

  const [req] = await rows<{ status: string; email: string | null; full_name: string | null }>(
    tx,
    sql`SELECT status, email, full_name FROM identity_requests
        WHERE issuer = ${id.issuer} AND subject = ${id.subject} FOR UPDATE`,
  );
  if (req) {
    if (req.status !== 'pending') return 'none';
    const email = id.email ?? req.email;
    const fullName = id.fullName ?? req.full_name;
    if (email === req.email && fullName === req.full_name) return 'none';
    await tx.execute(sql`
      UPDATE identity_requests SET email = ${email}, full_name = ${fullName}
      WHERE issuer = ${id.issuer} AND subject = ${id.subject} AND status = 'pending'`);
    return 'updated';
  }
  const inserted = await rows<{ id: string }>(
    tx,
    sql`INSERT INTO identity_requests (issuer, subject, email, full_name, status, origin)
        VALUES (${id.issuer}, ${id.subject}, ${id.email}, ${id.fullName}, 'pending', 'kc_sync')
        ON CONFLICT (issuer, subject) DO NOTHING
        RETURNING id`,
  );
  if (inserted.length === 0) return 'none';
  await recordSsoEvent(tx, { event: 'sso_request_create', meta: { origin: 'kc_sync' } });
  return 'created';
}

/**
 * Погасить SSO-сессии пользователя (только auth_method='oidc'; парольные сессии
 * планшета не трогаем никогда). Строки oidc_sessions удалит триггер.
 */
export async function revokeSsoSessionsOfUser(tx: Tx, userId: string, reason: string): Promise<number> {
  const ids = await rows<{ id: string }>(
    tx,
    sql`SELECT s.id FROM sessions s
        WHERE s.user_id = ${userId} AND s.auth_method = 'oidc' AND s.invalidated_at IS NULL
        ORDER BY s.id
        FOR UPDATE OF s`,
  );
  if (ids.length === 0) return 0;
  const list = ids.map((r) => r.id);
  await tx.execute(sql`
    UPDATE sessions SET invalidated_at = clock_timestamp()
    WHERE id = ANY(${sql.param(list)}::uuid[]) AND invalidated_at IS NULL`);
  await tx.execute(sql`
    UPDATE refresh_tokens SET revoked_at = clock_timestamp()
    WHERE session_id = ANY(${sql.param(list)}::uuid[]) AND revoked_at IS NULL`);
  await recordSsoEvent(tx, { event: 'sso_sessions_revoked', userId, meta: { reason, count: list.length } });
  return list.length;
}

// ─── Действия администратора ─────────────────────────────────────────────

type RequestRow = {
  id: string;
  issuer: string;
  subject: string;
  email: string | null;
  full_name: string | null;
  status: 'pending' | 'linked' | 'rejected';
  linked_user_id: string | null;
};

async function lockRequest(tx: Tx, requestId: string): Promise<RequestRow> {
  const [head] = await rows<{ issuer: string; subject: string }>(
    tx,
    sql`SELECT issuer, subject FROM identity_requests WHERE id = ${requestId}`,
  );
  if (!head) throw new IdentityError('not_found', 404, 'Заявка не найдена');
  await lockSubject(tx, head.issuer, head.subject);
  const [req] = await rows<RequestRow>(
    tx,
    sql`SELECT id, issuer, subject, email, full_name, status, linked_user_id
        FROM identity_requests WHERE id = ${requestId} FOR UPDATE`,
  );
  if (!req) throw new IdentityError('not_found', 404, 'Заявка не найдена');
  return req;
}

function requirePending(req: RequestRow): void {
  if (req.status !== 'pending') {
    throw new IdentityError('request_not_pending', 409, 'Заявку уже разобрали — обновите список');
  }
}

/** Правила «роль → объект / подрядчик / объекты наблюдателя» (как у PATCH пользователя). */
export async function normalizeRoleBindings(
  ex: Exec,
  role: UserRole,
  input: {
    siteId?: string | null;
    siteIds?: string[];
    contractorCustomerId?: string | null;
    responsiblePersonId?: string | null;
  },
  /** Учётка создаётся активной (одобрение su10): Пользователю нужна привязка сразу. */
  opts: { isActive: boolean } = { isActive: true },
): Promise<{
  siteId: string | null;
  siteIds: string[];
  contractorCustomerId: string | null;
  responsiblePersonId: string | null;
}> {
  const siteId = role === 'inspector_kpp' ? (input.siteId ?? null) : null;
  const siteIds = role === 'observer' ? [...new Set(input.siteIds ?? [])] : [];
  // Держатель материалов (МОЛ или подрядчик): правила — общие с правкой пользователя.
  const holder = await resolveHolderBinding(ex, {
    role,
    isActive: opts.isActive,
    userId: null,
    currentResponsiblePersonId: null,
    responsiblePersonId: input.responsiblePersonId ?? null,
    contractorCustomerId: input.contractorCustomerId ?? null,
  });
  const contractorCustomerId = holder.contractorCustomerId;
  const checkSites = [...siteIds, ...(siteId ? [siteId] : [])];
  if (checkSites.length > 0) {
    const found = await rows<{ id: string }>(
      ex,
      sql`SELECT id FROM sites WHERE id = ANY(${sql.param(checkSites)}::uuid[]) AND is_active`,
    );
    if (found.length !== new Set(checkSites).size) {
      throw new IdentityError('site_not_available', 400, 'Объект не найден или неактивен');
    }
  }
  return { siteId, siteIds, contractorCustomerId, responsiblePersonId: holder.responsiblePersonId };
}

/** Пароль, который никто не знает: вход только через su10 (или после «Задать пароль»). */
export async function unusablePasswordHash(): Promise<string> {
  return hashPassword(randomBytes(32).toString('base64url'));
}

async function insertUserOrConflict(
  tx: Tx,
  values: {
    email: string;
    fullName: string | null;
    role: UserRole;
    siteId: string | null;
    contractorCustomerId: string | null;
    responsiblePersonId: string | null;
    phone: string | null;
    passwordHash: string;
  },
): Promise<string> {
  const [dup] = await rows<{ id: string }>(
    tx,
    sql`SELECT id FROM users WHERE lower(email) = ${values.email}`,
  );
  if (dup) {
    throw new IdentityError('email_taken', 409, 'Почта уже занята пользователем портала', {
      existingUserId: dup.id,
    });
  }
  try {
    // Точка сохранения: гонка уникальности не должна обрывать всю транзакцию.
    return await tx.transaction(async (sp) => {
      const [row] = await rows<{ id: string }>(
        sp,
        sql`INSERT INTO users (email, password_hash, role, is_active, site_id, contractor_customer_id,
                               responsible_person_id, phone, full_name)
            VALUES (${values.email}, ${values.passwordHash}, ${values.role}, true, ${values.siteId},
                    ${values.contractorCustomerId}, ${values.responsiblePersonId}, ${values.phone},
                    ${values.fullName})
            RETURNING id`,
      );
      return row!.id;
    });
  } catch (err) {
    // Гонка двух учёток за одну запись МОЛ мимо блокировки — тот же ответ, что у проверки.
    if (isMolBindingTaken(err)) {
      throw new IdentityError('mol_taken', 409, 'Запись МОЛ уже привязана к другой учётке');
    }
    if ((err as { code?: string }).code === '23505') {
      const [again] = await rows<{ id: string }>(
        tx,
        sql`SELECT id FROM users WHERE lower(email) = ${values.email}`,
      );
      throw new IdentityError('email_taken', 409, 'Почта уже занята пользователем портала', {
        existingUserId: again?.id ?? null,
      });
    }
    throw err;
  }
}

async function replaceObserverSites(tx: Tx, userId: string, siteIds: string[]): Promise<void> {
  if (siteIds.length === 0) return;
  await tx.execute(sql`
    INSERT INTO user_sites (user_id, site_id)
    SELECT ${userId}, unnest(${sql.param(siteIds)}::uuid[])
    ON CONFLICT DO NOTHING`);
}

/** «Создать пользователя» по заявке: пользователь, связь `request`, заявка → linked. */
export async function adminCreateUser(
  db: Db,
  requestId: string,
  body: IdentityCreateUserBody,
  adminId: string,
): Promise<{ userId: string }> {
  const passwordHash = await unusablePasswordHash();
  return db.transaction(async (tx) => {
    const req = await lockRequest(tx, requestId);
    requirePending(req);
    const email = (body.email ?? req.email ?? '').trim().toLowerCase();
    if (!email) throw new IdentityError('email_required', 400, 'Укажите почту пользователя');
    const bindings = await normalizeRoleBindings(tx, body.role, body);
    const fullName = body.fullName?.trim() || req.full_name || null;
    const phone = body.phone?.trim() || null;
    const userId = await insertUserOrConflict(tx, {
      email,
      fullName,
      role: body.role,
      siteId: bindings.siteId,
      contractorCustomerId: bindings.contractorCustomerId,
      responsiblePersonId: bindings.responsiblePersonId,
      phone,
      passwordHash,
    });
    await replaceObserverSites(tx, userId, bindings.siteIds);
    await tx.execute(sql`
      INSERT INTO identity_links (issuer, subject, user_id, source, linked_by)
      VALUES (${req.issuer}, ${req.subject}, ${userId}, 'request', ${adminId})`);
    await tx.execute(sql`
      UPDATE identity_requests
      SET status = 'linked', decided_by = ${adminId}, decided_at = now(), linked_user_id = ${userId}
      WHERE id = ${req.id}`);
    await recordSsoEvent(tx, {
      event: 'sso_request_decide',
      userId,
      meta: { requestId: req.id, decision: 'create_user', by: adminId },
    });
    return { userId };
  });
}

/** «Привязать к существующему»: users.id, роль и объекты человека не меняются. */
export async function adminLink(db: Db, requestId: string, userId: string, adminId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const req = await lockRequest(tx, requestId);
    requirePending(req);
    const [user] = await rows<{ id: string }>(tx, sql`SELECT id FROM users WHERE id = ${userId}`);
    if (!user) throw new IdentityError('user_not_found', 404, 'Пользователь не найден');
    const inserted = await rows<{ user_id: string }>(
      tx,
      sql`INSERT INTO identity_links (issuer, subject, user_id, source, linked_by)
          VALUES (${req.issuer}, ${req.subject}, ${userId}, 'admin', ${adminId})
          ON CONFLICT DO NOTHING
          RETURNING user_id`,
    );
    if (inserted.length === 0) {
      throw new IdentityError(
        'user_already_linked',
        409,
        'Пользователь уже связан с другой учёткой su10 — сначала отвяжите её',
      );
    }
    await tx.execute(sql`
      UPDATE identity_requests
      SET status = 'linked', decided_by = ${adminId}, decided_at = now(), linked_user_id = ${userId}
      WHERE id = ${req.id}`);
    await recordSsoEvent(tx, {
      event: 'sso_request_decide',
      userId,
      meta: { requestId: req.id, decision: 'link', by: adminId },
    });
  });
}

/** «Отклонить»: решение «не привязывать автоматически» переживает чистку очереди. */
export async function adminReject(db: Db, requestId: string, adminId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const req = await lockRequest(tx, requestId);
    requirePending(req);
    await tx.execute(sql`
      UPDATE identity_requests SET status = 'rejected', decided_by = ${adminId}, decided_at = now()
      WHERE id = ${req.id} AND status = 'pending'`);
    await tx.execute(sql`
      INSERT INTO identity_autolink_blocks (issuer, subject, reason, decided_by)
      VALUES (${req.issuer}, ${req.subject}, 'reject', ${adminId})
      ON CONFLICT (issuer, subject) DO UPDATE SET reason = 'reject', decided_by = EXCLUDED.decided_by, decided_at = now()`);
    await recordSsoEvent(tx, {
      event: 'sso_request_decide',
      meta: { requestId: req.id, decision: 'reject', by: adminId },
    });
  });
}

/** «Открыть заново» отклонённую заявку. Запрет автопривязки остаётся: решение за администратором. */
export async function adminReopen(db: Db, requestId: string, adminId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const req = await lockRequest(tx, requestId);
    if (req.status !== 'rejected') {
      throw new IdentityError('request_not_rejected', 409, 'Заявка не отклонена — обновите список');
    }
    await tx.execute(sql`
      UPDATE identity_requests SET status = 'pending', decided_by = NULL, decided_at = NULL
      WHERE id = ${req.id} AND status = 'rejected'`);
    await recordSsoEvent(tx, {
      event: 'sso_request_decide',
      meta: { requestId: req.id, decision: 'reopen', by: adminId },
    });
  });
}

/**
 * «Отвязать»: связь удалена, запрет автопривязки записан (иначе сверка через
 * 5 минут привязала бы снова), заявка → pending, SSO-сессии погашены.
 */
export async function adminUnlinkUser(db: Db, userId: string, adminId: string): Promise<{ revoked: number }> {
  return db.transaction(async (tx) => {
    const [head] = await rows<{ issuer: string; subject: string }>(
      tx,
      sql`SELECT issuer, subject FROM identity_links WHERE user_id = ${userId}`,
    );
    if (!head) throw new IdentityError('not_linked', 404, 'Пользователь не связан с единым входом');
    await lockSubject(tx, head.issuer, head.subject);
    const deleted = await rows<{ subject: string }>(
      tx,
      sql`DELETE FROM identity_links
          WHERE issuer = ${head.issuer} AND subject = ${head.subject} AND user_id = ${userId}
          RETURNING subject`,
    );
    if (deleted.length === 0) throw new IdentityError('not_linked', 409, 'Связь уже снята — обновите список');
    await tx.execute(sql`
      INSERT INTO identity_autolink_blocks (issuer, subject, reason, decided_by)
      VALUES (${head.issuer}, ${head.subject}, 'unlink', ${adminId})
      ON CONFLICT (issuer, subject) DO UPDATE SET reason = 'unlink', decided_by = EXCLUDED.decided_by, decided_at = now()`);
    await tx.execute(sql`
      UPDATE identity_requests
      SET status = 'pending', decided_by = NULL, decided_at = NULL, linked_user_id = NULL
      WHERE issuer = ${head.issuer} AND subject = ${head.subject}`);
    const revoked = await revokeSsoSessionsOfUser(tx, userId, 'unlink');
    await recordSsoEvent(tx, { event: 'sso_unlink', userId, meta: { by: adminId, revoked } });
    return { revoked };
  });
}

/** Перед удалением пользователя: заявка → pending (иначе CHECK не даст удалить). */
export async function releaseRequestsOfUser(tx: Tx, userId: string): Promise<void> {
  await tx.execute(sql`
    UPDATE identity_requests
    SET status = 'pending', decided_by = NULL, decided_at = NULL, linked_user_id = NULL
    WHERE linked_user_id = ${userId}`);
}

// ─── Список заявок ───────────────────────────────────────────────────────

type ListRow = RequestRow & {
  origin: 'login' | 'kc_sync';
  created_at: Date;
  first_seen_at: Date | null;
  last_seen_at: Date | null;
  decided_by: string | null;
  decided_at: Date | null;
  lu_email: string | null;
  lu_full_name: string | null;
  lu_role: UserRole | null;
  db_name: string | null;
  blocked: boolean;
};

const iso = (d: Date | null): string | null => (d ? new Date(d).toISOString() : null);

function filterSql(filter: IdentityRequestFilter): SQL {
  switch (filter) {
    case 'pending':
      return sql`r.status = 'pending'`;
    case 'rejected':
      return sql`r.status = 'rejected'`;
    case 'auto':
      return sql`r.status = 'linked' AND r.decided_by = ${AUTO_EMAIL}`;
    case 'linked':
      return sql`r.status = 'linked'`;
  }
}

async function similarUsers(ex: Exec, issuer: string, req: ListRow): Promise<IdentitySimilarUser[]> {
  const email = req.email?.toLowerCase() ?? null;
  const local = email ? email.slice(0, email.indexOf('@')) : null;
  const name = req.full_name?.trim().toLowerCase() || null;
  if (!email && !name) return [];
  const found = await rows<{
    id: string;
    email: string;
    full_name: string | null;
    role: UserRole;
    is_active: boolean;
    last_login_at: Date | null;
    match: 'email' | 'full_name' | 'email_local';
  }>(
    ex,
    sql`SELECT u.id, u.email, u.full_name, u.role, u.is_active,
          (SELECT max(e.ts) FROM auth_events e
            WHERE e.user_id = u.id AND e.event IN ('login_success', 'sso_login')) AS last_login_at,
          CASE WHEN ${email}::text IS NOT NULL AND lower(u.email) = ${email} THEN 'email'
               WHEN ${name}::text IS NOT NULL AND lower(trim(coalesce(u.full_name, ''))) = ${name} THEN 'full_name'
               ELSE 'email_local' END AS match
        FROM users u
        WHERE NOT EXISTS (SELECT 1 FROM identity_links l WHERE l.issuer = ${issuer} AND l.user_id = u.id)
          AND (
            (${email}::text IS NOT NULL AND lower(u.email) = ${email})
            OR (${name}::text IS NOT NULL AND lower(trim(coalesce(u.full_name, ''))) = ${name})
            OR (${local}::text IS NOT NULL AND length(${local}) >= 3
                AND split_part(lower(u.email), '@', 1) = ${local})
          )
        ORDER BY u.is_active DESC, u.created_at DESC
        LIMIT 5`,
  );
  return found.map((u) => ({
    id: u.id,
    email: u.email,
    fullName: u.full_name,
    role: u.role,
    isActive: u.is_active,
    lastLoginAt: iso(u.last_login_at),
    match: u.match,
  }));
}

async function loadItems(db: Db, issuer: string, where: SQL): Promise<IdentityRequestDto[]> {
  const list = await rows<ListRow>(
    db,
    sql`SELECT r.id, r.issuer, r.subject, r.email, r.full_name, r.status, r.origin, r.linked_user_id,
               r.created_at, r.first_seen_at, r.last_seen_at, r.decided_by, r.decided_at,
               lu.email AS lu_email, lu.full_name AS lu_full_name, lu.role AS lu_role,
               coalesce(du.full_name, du.email) AS db_name,
               EXISTS (SELECT 1 FROM identity_autolink_blocks b
                        WHERE b.issuer = r.issuer AND b.subject = r.subject) AS blocked
        FROM identity_requests r
        LEFT JOIN users lu ON lu.id = r.linked_user_id
        -- CASE, а не «regex AND ::uuid»: порядок условий в ON не гарантирован,
        -- и приведение 'auto:email'::uuid упало бы раньше проверки.
        LEFT JOIN users du ON du.id = CASE WHEN r.decided_by ~ '^[0-9a-f-]{36}$'
                                           THEN r.decided_by::uuid END
        WHERE r.issuer = ${issuer} AND ${where}
        ORDER BY coalesce(r.last_seen_at, r.created_at) DESC
        LIMIT 500`,
  );
  const items: IdentityRequestDto[] = [];
  for (const r of list) {
    const similar = r.status === 'linked' ? [] : await similarUsers(db, issuer, r);
    items.push({
      id: r.id,
      subject: r.subject,
      email: r.email,
      fullName: r.full_name,
      status: r.status,
      origin: r.origin,
      createdAt: iso(r.created_at)!,
      firstSeenAt: iso(r.first_seen_at),
      lastSeenAt: iso(r.last_seen_at),
      decidedAt: iso(r.decided_at),
      autoLinked: r.decided_by === AUTO_EMAIL,
      decidedByName: r.decided_by === AUTO_EMAIL ? null : r.db_name,
      linkedUser:
        r.status === 'linked' && r.linked_user_id && r.lu_email && r.lu_role
          ? { id: r.linked_user_id, email: r.lu_email, fullName: r.lu_full_name, role: r.lu_role }
          : null,
      autoLinkBlocked: r.blocked,
      similar,
    });
  }
  return items;
}

/** Одна заявка по id (для ответа на действие администратора). */
export async function getRequest(db: Db, issuer: string, id: string): Promise<IdentityRequestDto | null> {
  const [item] = await loadItems(db, issuer, sql`r.id = ${id}`);
  return item ?? null;
}

export async function listRequests(
  db: Db,
  issuer: string,
  filter: IdentityRequestFilter,
): Promise<{ items: IdentityRequestDto[]; counts: Record<IdentityRequestFilter, number> }> {
  const items = await loadItems(db, issuer, filterSql(filter));
  const [c] = await rows<{ pending: number; auto: number; rejected: number; linked: number }>(
    db,
    sql`SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending,
               count(*) FILTER (WHERE status = 'linked' AND decided_by = ${AUTO_EMAIL})::int AS auto,
               count(*) FILTER (WHERE status = 'rejected')::int AS rejected,
               count(*) FILTER (WHERE status = 'linked')::int AS linked
        FROM identity_requests WHERE issuer = ${issuer}`,
  );
  return { items, counts: c ?? { pending: 0, auto: 0, rejected: 0, linked: 0 } };
}

/**
 * «Связаны N из M»: активные пользователи ролей без пароля, работавшие за 30
 * дней (была сессия), и сколько из них связаны с su10.
 */
export async function coverage(
  ex: Exec,
  issuer: string,
  passwordRoles: ReadonlySet<UserRole>,
): Promise<{ linked: number; total: number }> {
  const excluded = [...passwordRoles];
  const [row] = await rows<{ total: number; linked: number }>(
    ex,
    sql`SELECT count(*)::int AS total,
               count(*) FILTER (WHERE EXISTS (
                 SELECT 1 FROM identity_links l WHERE l.issuer = ${issuer} AND l.user_id = u.id))::int AS linked
        FROM users u
        WHERE u.is_active
          AND NOT (u.role::text = ANY(${sql.param(excluded)}::text[]))
          AND EXISTS (SELECT 1 FROM sessions s
                       WHERE s.user_id = u.id AND s.last_seen_at > now() - interval '30 days')`,
  );
  return row ?? { linked: 0, total: 0 };
}
