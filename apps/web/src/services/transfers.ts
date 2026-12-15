// Заявки на перемещение между объектами (0172) — вызовы API для портала.
// Все команды возвращают карточку заявки целиком: экран просто подменяет её в
// кэше и перечитывает список.

import type {
  Transfer,
  TransferArrive,
  TransferCreate,
  TransferItemsImportResponse,
  TransferLink,
  TransferLinkCandidate,
  TransferListQuery,
  TransferListResponse,
  TransferMakePrimary,
  TransferReceive,
  TransferShip,
  TransferUpdate,
} from '@matcheck/contracts';
import { api, apiDownload, apiUploadFile, saveBlobAsFile } from './api';

export const TRANSFERS_KEY = 'transfers';

export const transfersKeys = {
  all: [TRANSFERS_KEY] as const,
  list: (q: Partial<TransferListQuery>) => [TRANSFERS_KEY, 'list', q] as const,
  card: (id: string) => [TRANSFERS_KEY, 'card', id] as const,
  candidates: (id: string, side: 'shipment' | 'delivery') =>
    [TRANSFERS_KEY, 'candidates', id, side] as const,
};

function qs(q: Partial<TransferListQuery>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) {
      if (v.length) p.set(k, v.join(','));
    } else {
      p.set(k, String(v));
    }
  }
  const s = p.toString();
  return s ? `?${s}` : '';
}

export const transfersApi = {
  list: (q: Partial<TransferListQuery>) => api.get<TransferListResponse>(`/transfers${qs(q)}`),
  card: (id: string) => api.get<Transfer>(`/transfers/${id}`),
  create: (body: TransferCreate) => api.post<Transfer>('/transfers', body),
  update: (id: string, body: TransferUpdate) => api.patch<Transfer>(`/transfers/${id}`, body),
  approve: (id: string) => api.post<Transfer>(`/transfers/${id}/approve`, {}),
  reject: (id: string, reason: string) => api.post<Transfer>(`/transfers/${id}/reject`, { reason }),
  cancel: (id: string, reason: string) => api.post<Transfer>(`/transfers/${id}/cancel`, { reason }),
  ship: (id: string, body: TransferShip) => api.post<Transfer>(`/transfers/${id}/ship`, body),
  arrive: (id: string, body: TransferArrive) => api.post<Transfer>(`/transfers/${id}/arrive`, body),
  receive: (id: string, body: TransferReceive) =>
    api.post<Transfer>(`/transfers/${id}/receive`, body),
  link: (id: string, body: TransferLink) => api.post<Transfer>(`/transfers/${id}/link`, body),
  makePrimary: (id: string, body: TransferMakePrimary) =>
    api.post<Transfer>(`/transfers/${id}/make-primary`, body),
  candidates: (id: string, side: 'shipment' | 'delivery') =>
    api.get<{ items: TransferLinkCandidate[] }>(`/transfers/${id}/link-candidates?side=${side}`),
  addAttachment: (id: string, file: File) =>
    apiUploadFile<Transfer>(`/transfers/${id}/attachments`, file),
  removeAttachment: (id: string, attachmentId: string) =>
    api.delete<Transfer>(`/transfers/${id}/attachments/${attachmentId}`),
  importItems: (file: File) => apiUploadFile<TransferItemsImportResponse>('/transfers/items-import', file),
};

/** Скачать вложение (с авторизацией) и открыть: PDF и фото — во вкладке, Excel — файлом. */
export async function openTransferAttachment(
  transferId: string,
  attachment: { id: string; fileName: string; mime: string },
): Promise<void> {
  const { blob } = await apiDownload(`/transfers/${transferId}/attachments/${attachment.id}/file`);
  if (attachment.mime === 'application/pdf' || attachment.mime.startsWith('image/')) {
    const url = URL.createObjectURL(blob);
    const w = window.open(url, '_blank', 'noopener');
    if (!w) saveBlobAsFile(blob, attachment.fileName);
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return;
  }
  saveBlobAsFile(blob, attachment.fileName);
}

export async function downloadItemsTemplate(): Promise<void> {
  const { blob, filename } = await apiDownload('/transfers/items-template.xlsx');
  saveBlobAsFile(blob, filename || 'Шаблон позиций перемещения.xlsx');
}
