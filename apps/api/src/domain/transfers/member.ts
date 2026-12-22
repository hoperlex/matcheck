// Заявка «Пользователя» (member, склады Э4b): сервер сам проверяет, что он перемещает
// свои материалы, — форма ему не судья.
//
//   • МОЛ: owner_kind 'mol', МОЛ-отправитель — его запись; «Откуда» — объект, где у
//     него сегодня что-то числится; «Куда» и МОЛ-получатель — как у всех (активные).
//   • Подрядчик: owner_kind 'contractor', подрядчик — его; «Откуда» — где числится;
//     «Куда» — его объекты из «Контрагенты → Объекты и вид».
//
// Варианты — те же, что отдаёт GET /warehouses/me/transfer-options (loadTransferOptions).

import type { FastifyInstance } from 'fastify';
import type { TransferCreate } from '@matcheck/contracts';
import { expandCustomerCounterpartyToOpIds } from '../../lib/contractor-scope.js';
import type { AuthUser } from '../../plugins/auth.js';
import type { HolderRef } from '../warehouse/key.js';
import { loadTransferOptions, readWarehouseStart } from '../warehouse/member-options.js';
import { TransferError } from './service.js';

type Body = Omit<TransferCreate, 'id'>;

/** Держатель Пользователя по привязке учётки; без привязки — null. */
export function memberHolderOf(user: Pick<AuthUser, 'responsiblePersonId' | 'contractorCustomerId'>): HolderRef | null {
  if (user.responsiblePersonId) return { kind: 'mol', id: user.responsiblePersonId };
  if (user.contractorCustomerId) return { kind: 'contractor', id: user.contractorCustomerId };
  return null;
}

/** Для роли member — проверка тела заявки (создание и правка); остальным — ничего. */
export async function assertMemberTransferBody(
  app: FastifyInstance,
  body: Body,
  user: AuthUser,
): Promise<void> {
  if (user.role !== 'member') return;
  const h = memberHolderOf(user);
  if (!h) {
    throw new TransferError(403, 'not_bound', 'Учётка не привязана к МОЛ или подрядчику');
  }
  const ownerKind = body.ownerKind ?? 'mol';
  if (h.kind === 'mol' && (ownerKind !== 'mol' || body.fromMolId !== h.id)) {
    throw new TransferError(403, 'foreign_holder', 'Перемещать можно только свои материалы');
  }
  if (h.kind === 'contractor' && (ownerKind !== 'contractor' || body.contractorCustomerId !== h.id)) {
    throw new TransferError(403, 'foreign_holder', 'Перемещать можно только материалы своего подрядчика');
  }
  const { start } = await readWarehouseStart(app.db);
  const opts = await loadTransferOptions(
    app.db,
    h,
    start,
    h.kind === 'contractor' ? await expandCustomerCounterpartyToOpIds(app, [h.id]) : undefined,
  );
  if (!opts.fromSites.some((s) => s.id === body.fromSiteId)) {
    throw new TransferError(400, 'from_site_not_available', '«Откуда»: на этом объекте у вас ничего не числится');
  }
  if (!opts.toSites.some((s) => s.id === body.toSiteId)) {
    throw new TransferError(400, 'to_site_not_available', '«Куда»: этот объект вам недоступен');
  }
}
