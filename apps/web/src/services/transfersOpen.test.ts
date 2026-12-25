// @vitest-environment jsdom
/** Файлы перемещения: вкладка открывается сразу и одна, скачивание — только если её нет. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ download: vi.fn(), save: vi.fn() }));
vi.mock('./api', () => ({ api: {}, apiUploadFile: vi.fn(), apiDownload: m.download, saveBlobAsFile: m.save }));

const { openTransferAttachment, openTransferWaybill } = await import('./transfers');

const T = { id: 't1', displayId: 57 };
const blob = new Blob(['%PDF-']);
const newTab = () => ({ opener: {} as unknown, location: { href: 'about:blank' }, close: vi.fn() });
const open = vi.fn<(url: string, target: string) => Window | null>();

beforeEach(() => {
  vi.useFakeTimers();
  m.download.mockReset().mockResolvedValue({ blob, filename: 'Накладная на перемещение № 57.pdf' });
  m.save.mockReset();
  open.mockReset();
  vi.stubGlobal('open', open);
  URL.createObjectURL = vi.fn(() => 'blob:x');
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('открытие файлов перемещения', () => {
  it('накладная: вкладка — до загрузки, без opener, файл в ней и не скачивается', async () => {
    const tab = newTab();
    open.mockReturnValue(tab as unknown as Window);
    const done = openTransferWaybill(T);
    expect(open).toHaveBeenCalledTimes(1);
    expect(tab.location.href).toBe('about:blank');
    await done;
    expect(m.download).toHaveBeenCalledWith('/transfers/t1/print/waybill.pdf');
    expect(tab.opener).toBeNull();
    expect(tab.location.href).toBe('blob:x');
    expect(m.save).not.toHaveBeenCalled();
  });

  it('вкладку заблокировал браузер — файл скачивается с именем от сервера', async () => {
    open.mockReturnValue(null);
    await openTransferWaybill(T);
    expect(m.save).toHaveBeenCalledWith(blob, 'Накладная на перемещение № 57.pdf');
  });

  it('ошибка сервера: вкладка закрыта, ошибка — вызывающему', async () => {
    const tab = newTab();
    open.mockReturnValue(tab as unknown as Window);
    m.download.mockRejectedValue(new Error('Заявка отменена'));
    await expect(openTransferWaybill(T)).rejects.toThrow('Заявка отменена');
    expect(tab.close).toHaveBeenCalled();
    expect(m.save).not.toHaveBeenCalled();
  });

  it('вложения: PDF и фото — только во вкладке, Excel — только файлом', async () => {
    const tab = newTab();
    open.mockReturnValue(tab as unknown as Window);
    await openTransferAttachment('t1', { id: 'a', fileName: 'скан.pdf', mime: 'application/pdf' });
    await openTransferAttachment('t1', { id: 'a', fileName: 'фото.jpg', mime: 'image/jpeg' });
    expect(open).toHaveBeenCalledTimes(2);
    expect(m.save).not.toHaveBeenCalled();
    await openTransferAttachment('t1', { id: 'b', fileName: 'ведомость.xlsx', mime: 'application/vnd.ms-excel' });
    expect(open).toHaveBeenCalledTimes(2);
    expect(m.save).toHaveBeenCalledWith(blob, 'ведомость.xlsx');
  });
});
