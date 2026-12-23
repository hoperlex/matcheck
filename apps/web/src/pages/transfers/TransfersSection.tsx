// Вкладка «Операции → Перемещения»: список (В работе / Завершённые), карточка по
// ?transfer=<id> (прямая ссылка), форма по ?newTransfer=1. Правка и «Оформить
// довоз» открывают форму поверх карточки.

import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Button } from 'antd';
import { PlusOutlined } from '@ant-design/icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Transfer } from '@matcheck/contracts';
import { usePermissions } from '../../shared/hooks/usePermissions';
import { transfersApi, transfersKeys } from '../../services/transfers';
import { warehousesKeys } from '../../services/warehouses';
import { TransfersList } from './TransfersList';
import { TransferCardModal } from './TransferCardModal';
import { TransferFormModal } from './TransferFormModal';
import type { TransferFormInitial } from './transferForm';

/** Сколько заявок ждут согласования этим пользователем — для чипа в шапке. */
export function useAwaitingMyApproval(enabled: boolean): number {
  const q = useQuery({
    queryKey: transfersKeys.list({ bucket: 'active', limit: 1 }),
    queryFn: () => transfersApi.list({ bucket: 'active', limit: 1 }),
    enabled,
    staleTime: 30_000,
  });
  return q.data?.awaitingMyApproval ?? 0;
}

export function TransfersSection({ bucket }: { bucket: 'active' | 'closed' }) {
  const [params, setParams] = useSearchParams();
  const qc = useQueryClient();
  const { can } = usePermissions();
  const canCreate = can('operations.transfers', 'create');
  const openId = params.get('transfer');
  const creating = params.get('newTransfer') === '1';
  const [editing, setEditing] = useState<Transfer | null>(null);
  const [initial, setInitial] = useState<TransferFormInitial | undefined>(undefined);

  const setUrl = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) {
      if (v === null) next.delete(k);
      else next.set(k, v);
    }
    setParams(next, { replace: false });
  };

  const afterSave = (card: Transfer) => {
    qc.setQueryData(transfersKeys.card(card.id), card);
    void qc.invalidateQueries({ queryKey: [...transfersKeys.all, 'list'] });
    void qc.invalidateQueries({ queryKey: warehousesKeys.all });
    setEditing(null);
    setInitial(undefined);
    setUrl({ newTransfer: null, transfer: card.id });
  };

  const createButton = canCreate ? (
    <Button
      type="primary"
      icon={<PlusOutlined />}
      onClick={() => {
        setInitial(undefined);
        setUrl({ newTransfer: '1' });
      }}
    >
      Новое перемещение
    </Button>
  ) : null;

  return (
    <>
      <TransfersList bucket={bucket} onOpen={(id) => setUrl({ transfer: id })} filtersExtra={createButton} />
      {openId ? (
        <TransferCardModal
          key={`card-${openId}`}
          transferId={openId}
          onClose={() => setUrl({ transfer: null })}
          onEdit={(card) => setEditing(card)}
          onRepeat={(next) => {
            setInitial(next);
            setUrl({ newTransfer: '1', transfer: null });
          }}
        />
      ) : null}
      {creating || editing ? (
        <TransferFormModal
          key={`form-${editing?.id ?? 'new'}`}
          editing={editing}
          initial={editing ? undefined : initial}
          onClose={() => {
            setEditing(null);
            setInitial(undefined);
            if (creating) setUrl({ newTransfer: null });
          }}
          onSaved={afterSave}
        />
      ) : null}
    </>
  );
}
