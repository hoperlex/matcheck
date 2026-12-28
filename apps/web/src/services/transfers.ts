// Заявки на перемещение между объектами (0172) — вызовы API для портала.
// Все команды возвращают карточку заявки целиком: экран просто подменяет её в
// кэше и перечитывает список.

import type {
  Transfer,
  TransferApprove,
  TransferArrive,
  TransferCardPreview,
  TransferConfirm,
  TransferCorrect,
  TransferCreate,
  TransferItemsImportResponse,
  TransferLink,
  TransferLinkCandidate,
  TransferListQuery,
  TransferListResponse,
  TransferMakePrimary,
  TransferPreview,
  TransferPreviewResponse,
  TransferReceive,
  TransferRevoke,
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
  preview: (body: string) => [TRANSFERS_KEY, 'preview', body] as const,
  cardPreview: (id: string, version: number, body: string) =>
    [TRANSFERS_KEY, 'card-preview', id, version, body] as const,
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
  /** «Что изменится» — ничего не записывает; считает той же функцией, что проводит передачу. */
  preview: (body: TransferPreview) => api.post<TransferPreviewResponse>('/transfers/preview', body),
  cardPreview: (id: string, body: TransferCardPreview) =>
    api.post<TransferPreviewResponse>(`/transfers/${id}/preview`, body),
  approve: (id: string, body: TransferApprove) => api.post<Transfer>(`/transfers/${id}/approve`, body),
  /** На одном объекте: согласование и передача одной командой. */
  confirm: (id: string, body: TransferConfirm) => api.post<Transfer>(`/transfers/${id}/confirm`, body),
  correct: (id: string, body: TransferCorrect) => api.post<Transfer>(`/transfers/${id}/correct`, body),
  revoke: (id: string, body: TransferRevoke) => api.post<Transfer>(`/transfers/${id}/revoke`, body),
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

/**
 * Файл с авторизацией — в новой вкладке. Вкладка открывается сразу по нажатию: открытую
 * после загрузки браузер блокирует. noopener в window.open не подходит — с ним он всегда
 * возвращает null, и вкладку не отличить от заблокированной; связь рвём сами. Вкладка не
 * открылась — файл скачивается.
 */
async function openInTab(path: string, fileName: string): Promise<void> {
  const tab = window.open('about:blank', '_blank');
  if (tab) tab.opener = null;
  try {
    const { blob, filename } = await apiDownload(path);
    if (!tab) {
      saveBlobAsFile(blob, filename || fileName);
      return;
    }
    const url = URL.createObjectURL(blob);
    tab.location.href = url;
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  } catch (err) {
    tab?.close();
    throw err;
  }
}

/** Вложение: PDF и фото — во вкладке, Excel — файлом. */
export async function openTransferAttachment(
  transferId: string,
  attachment: { id: string; fileName: string; mime: string },
): Promise<void> {
  const path = `/transfers/${transferId}/attachments/${attachment.id}/file`;
  if (attachment.mime === 'application/pdf' || attachment.mime.startsWith('image/')) {
    return openInTab(path, attachment.fileName);
  }
  const { blob } = await apiDownload(path);
  saveBlobAsFile(blob, attachment.fileName);
}

/** Накладная MatCheck: PDF строит сервер, каждый раз заново — количество могли исправить. */
export function openTransferWaybill(t: { id: string; displayId: number }): Promise<void> {
  return openInTab(`/transfers/${t.id}/print/waybill.pdf`, `Накладная на перемещение № ${t.displayId}.pdf`);
}

export async function downloadItemsTemplate(): Promise<void> {
  const { blob, filename } = await apiDownload('/transfers/items-template.xlsx');
  saveBlobAsFile(blob, filename || 'Шаблон позиций перемещения.xlsx');
}
