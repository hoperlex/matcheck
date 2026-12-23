// Заявка «Пользователя» (member, склады Э4b): сервер сам проверяет, что он перемещает
// свои материалы, — форма ему не судья.
//
//   • Отправитель — только он сам: его МОЛ или его подрядчик; «со склада» — нельзя, там
//     и чужие позиции.
//   • «Откуда» — где у него сегодня что-то числится; у подрядчика ещё и его объекты из
//     «Контрагенты → Объекты и вид» (остатков может не быть).
//   • «Куда» — тот же объект или любой доступный: у МОЛ — действующие, у подрядчика — его.
//   • Получатель — Центральный склад, МОЛ или подрядчик, который есть на объекте «Куда».
//
// Варианты — те же, что отдаёт GET /warehouses/me/transfer-options (loadTransferOptions).

import type { FastifyInstance } from 'fastify';
import type { TransferCreate } from '@matcheck/contracts';
import { expandCustomerCounterpartyToOpIds } from '../../lib/contractor-scope.js';
import type { AuthUser } from '../../plugins/auth.js';
import type { HolderRef } from '../warehouse/key.js';
import { loadTransferOptions, readWarehouseStart } from '../warehouse/member-options.js';
import { TransferError } from './errors.js';
import { isSameSite, sidesFromInput } from './sides.js';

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
  const { sides } = sidesFromInput(body);
  if (sides.fromKind === 'central') {
    throw new TransferError(403, 'foreign_holder', 'Со склада перемещение оформляет менеджер');
  }
  if (h.kind === 'mol' && (sides.fromKind !== 'mol' || sides.fromMolId !== h.id)) {
    throw new TransferError(403, 'foreign_holder', 'Перемещать можно только свои материалы');
  }
  if (h.kind === 'contractor' && (sides.fromKind !== 'contractor' || sides.fromContractorId !== h.id)) {
    throw new TransferError(403, 'foreign_holder', 'Перемещать можно только материалы своего подрядчика');
  }
  const { start } = await readWarehouseStart(app.db);
  const opts = await loadTransferOptions(
    app.db,
    h,
    start,
    h.kind === 'contractor' ? await expandCustomerCounterpartyToOpIds(app, [h.id]) : undefined,
  );
  if (!opts.fromSites.some((s) => s.id === sides.fromSiteId)) {
    throw new TransferError(400, 'from_site_not_available', '«Откуда»: на этом объекте у вас ничего не числится');
  }
  const sameSite = isSameSite(sides);
  if (!sameSite && !opts.toSites.some((s) => s.id === sides.toSiteId)) {
    throw new TransferError(400, 'to_site_not_available', '«Куда»: этот объект вам недоступен');
  }
  const to = sides.toContractorId;
  if (
    to &&
    to !== h.id &&
    !opts.contractors.some((c) => c.id === to && c.siteIds.includes(sides.toSiteId))
  ) {
    throw new TransferError(400, 'recipient_not_on_site', '«Кому»: этого подрядчика нет на объекте');
  }
}
