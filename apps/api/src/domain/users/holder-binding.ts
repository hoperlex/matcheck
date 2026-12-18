// Привязка учётки к держателю материалов (склады, этап Э4): запись справочника МОЛ
// (users.responsible_person_id) или подрядчик (users.contractor_customer_id).
//
// Общая для правки пользователя (routes/admin/users.ts) и создания учётки по заявке su10
// (domain/sso/identity.ts): правила обязаны совпадать, иначе одобрение заявки создало бы
// то, что правка потом не сохранит.

import { sql } from 'drizzle-orm';
import type { UserRole } from '@matcheck/contracts';
import { IdentityError, rows, type Exec } from '../sso/identity.js';

/** Кому разрешена привязка к записи МОЛ: Пользователю-МОЛ и менеджеру («Мои материалы»). */
export function rolesWithMolBinding(role: UserRole): boolean {
  return role === 'member' || role === 'manager';
}

/** Кому разрешена привязка к подрядчику: старой роли contractor и Пользователю-подрядчику. */
export function rolesWithContractorBinding(role: UserRole): boolean {
  return role === 'contractor' || role === 'member';
}

export type HolderBindingInput = {
  role: UserRole;
  isActive: boolean;
  /** Учётка, которой ставится привязка; null — учётка ещё создаётся. */
  userId: string | null;
  /** Привязка к МОЛ, которая уже стоит у учётки (неактивную запись можно оставить). */
  currentResponsiblePersonId: string | null;
  responsiblePersonId: string | null;
  contractorCustomerId: string | null;
};

export type HolderBinding = {
  responsiblePersonId: string | null;
  contractorCustomerId: string | null;
};

/**
 * Итоговая привязка по роли, с проверками. Вызывается внутри транзакции записи:
 * запись МОЛ берётся FOR UPDATE и держится до конца транзакции, поэтому две учётки,
 * которые одновременно привязывают к одной записи, встают в очередь, и вторая видит
 * первую (409). Частичный UNIQUE в БД — страховка на случай пути мимо этой функции.
 *
 * Повтор с теми же данными даёт тот же результат: занятость проверяется без учёта
 * самой учётки, а уже стоящая неактивная запись не считается ошибкой.
 */
export async function resolveHolderBinding(
  ex: Exec,
  input: HolderBindingInput,
): Promise<HolderBinding> {
  const responsiblePersonId = rolesWithMolBinding(input.role) ? input.responsiblePersonId : null;
  const contractorCustomerId = rolesWithContractorBinding(input.role)
    ? input.contractorCustomerId
    : null;

  if (input.role === 'member') {
    if (responsiblePersonId && contractorCustomerId) {
      throw new IdentityError(
        'binding_conflict',
        400,
        'Укажите что-то одно: Пользователь — это МОЛ или подрядчик',
      );
    }
    if (input.isActive && !responsiblePersonId && !contractorCustomerId) {
      throw new IdentityError(
        'binding_required',
        400,
        'Чтобы включить Пользователя, укажите, чьи материалы ему видны: МОЛ или подрядчик',
      );
    }
  }

  if (responsiblePersonId) {
    const [mol] = await rows<{ id: string; full_name: string; is_active: boolean }>(
      ex,
      sql`SELECT id, full_name, is_active FROM responsible_persons
           WHERE id = ${responsiblePersonId} FOR UPDATE`,
    );
    if (!mol) throw new IdentityError('mol_not_found', 400, 'Запись МОЛ не найдена');
    if (!mol.is_active && input.currentResponsiblePersonId !== responsiblePersonId) {
      throw new IdentityError('mol_not_available', 400, 'Запись МОЛ неактивна');
    }
    const [taken] = await rows<{ id: string; name: string }>(
      ex,
      sql`SELECT id, coalesce(nullif(btrim(full_name), ''), email) AS name FROM users
           WHERE responsible_person_id = ${responsiblePersonId}
             AND (${input.userId}::uuid IS NULL OR id <> ${input.userId}::uuid)
           LIMIT 1`,
    );
    if (taken) {
      throw new IdentityError(
        'mol_taken',
        409,
        `Запись МОЛ «${mol.full_name}» уже привязана к учётке ${taken.name}`,
        { userId: taken.id, userName: taken.name },
      );
    }
  }

  if (contractorCustomerId) {
    const [cc] = await rows<{ id: string }>(
      ex,
      sql`SELECT id FROM customer_counterparties WHERE id = ${contractorCustomerId}`,
    );
    if (!cc) throw new IdentityError('contractor_not_found', 400, 'Подрядчик не найден');
  }

  return { responsiblePersonId, contractorCustomerId };
}

/** Нарушение частичного UNIQUE привязки к МОЛ (гонка мимо resolveHolderBinding). */
export function isMolBindingTaken(err: unknown): boolean {
  const e = err as { code?: string; constraint_name?: string; constraint?: string } | null;
  if (e?.code !== '23505') return false;
  const name = e.constraint_name ?? e.constraint ?? '';
  return name === 'users_responsible_person_unique';
}

/**
 * Учётки, привязанные к записям МОЛ (любая роль) или к подрядчикам (только member):
 * id записи → имя учётки. Удаление таких записей справочника запрещено — человек
 * молча потерял бы свои материалы, а БД ответила бы ошибкой (RESTRICT у МОЛ, CHECK
 * у активного Пользователя после SET NULL подрядчика).
 *
 * У подрядчика старая роль contractor не учитывается: её привязка по-прежнему
 * обнуляется при удалении, как до складов.
 */
export async function boundHolders(
  ex: Exec,
  kind: 'mol' | 'contractor',
  ids: readonly string[],
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const found =
    kind === 'mol'
      ? await rows<{ holder_id: string; name: string }>(
          ex,
          sql`SELECT responsible_person_id AS holder_id,
                     coalesce(nullif(btrim(full_name), ''), email) AS name
                FROM users WHERE responsible_person_id = ANY(${sql.param([...ids])}::uuid[])`,
        )
      : await rows<{ holder_id: string; name: string }>(
          ex,
          sql`SELECT contractor_customer_id AS holder_id,
                     coalesce(nullif(btrim(full_name), ''), email) AS name
                FROM users
               WHERE role = 'member'
                 AND contractor_customer_id = ANY(${sql.param([...ids])}::uuid[])`,
        );
  const out = new Map<string, string>();
  for (const r of found) if (!out.has(r.holder_id)) out.set(r.holder_id, r.name);
  return out;
}
