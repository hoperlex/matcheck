// @vitest-environment jsdom
/**
 * «Загрузить УПД» в окне «+ ЭДО» — УПД вручную, когда её нет в ЭДО.
 *
 * Обещания: файл уходит на POST /deliveries/:id/legal-upd с блоком (или без
 * него — ко всей приёмке); после успеха окно «+ ЭДО» закрывается вызовом
 * onUploaded; файл больше лимита не отправляется; ошибка сервера показана, окно
 * не закрыто. Кнопка — только там, где её ждут (не в групповой привязке).
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

const apiUploadFile = vi.fn();
vi.mock('../../services/api', () => ({ apiUploadFile }));

const { UploadLegalUpdButton } = await import('./UploadLegalUpdButton');

function wrap(node: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{node}</QueryClientProvider>;
}

function pick(file: File) {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  fireEvent.change(input, { target: { files: [file] } });
}

const okButton = () => screen.getByRole('button', { name: 'Загрузить' });

beforeEach(() => {
  apiUploadFile.mockReset();
});
afterEach(cleanup);

describe('UploadLegalUpdButton', () => {
  it('к блоку: файл и блок уходят на legal-upd, после успеха — onUploaded', async () => {
    apiUploadFile.mockResolvedValue({ matchId: 'm1', documentId: 'doc1', status: 'queued' });
    const onUploaded = vi.fn();
    render(
      wrap(
        <UploadLegalUpdButton
          deliveryId="d1"
          section={{ id: 'scan-153', label: 'УПД № 153' }}
          onUploaded={onUploaded}
        />,
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: /Загрузить УПД/ }));
    expect(await screen.findByText('Загрузить УПД к блоку «УПД № 153»')).toBeTruthy();
    expect((okButton() as HTMLButtonElement).disabled).toBe(true);

    const file = new File(['%PDF-1.4'], 'upd-153.pdf', { type: 'application/pdf' });
    pick(file);
    await screen.findByText('upd-153.pdf');
    fireEvent.click(okButton());

    await waitFor(() => expect(onUploaded).toHaveBeenCalledTimes(1));
    expect(apiUploadFile).toHaveBeenCalledWith('/deliveries/d1/legal-upd', file, {
      fields: { sectionDocumentId: 'scan-153' },
    });
  });

  it('ко всей приёмке — без блока в форме', async () => {
    apiUploadFile.mockResolvedValue({ matchId: 'm1', documentId: 'doc1', status: 'parsed' });
    render(wrap(<UploadLegalUpdButton deliveryId="d1" section={null} onUploaded={vi.fn()} />));
    fireEvent.click(screen.getByRole('button', { name: /Загрузить УПД/ }));
    expect(await screen.findByText('Загрузить УПД к приёмке')).toBeTruthy();
    const file = new File(['<Файл/>'], 'upd.xml', { type: 'application/xml' });
    pick(file);
    await screen.findByText('upd.xml');
    fireEvent.click(okButton());
    await waitFor(() =>
      expect(apiUploadFile).toHaveBeenCalledWith('/deliveries/d1/legal-upd', file, { fields: {} }),
    );
  });

  it('файл больше 10 МБ — не отправляется, объяснение на месте', async () => {
    render(wrap(<UploadLegalUpdButton deliveryId="d1" section={null} onUploaded={vi.fn()} />));
    fireEvent.click(screen.getByRole('button', { name: /Загрузить УПД/ }));
    await screen.findByText('Загрузить УПД к приёмке');
    const big = new File(['x'], 'scan.pdf', { type: 'application/pdf' });
    Object.defineProperty(big, 'size', { value: 11 * 1024 * 1024 });
    pick(big);
    expect(await screen.findByText(/больше 10 МБ/)).toBeTruthy();
    expect((okButton() as HTMLButtonElement).disabled).toBe(true);
    expect(apiUploadFile).not.toHaveBeenCalled();
  });

  it('ошибка сервера — текст в окне, окно «+ ЭДО» не закрывается', async () => {
    apiUploadFile.mockRejectedValue(new Error('Этот файл уже загружен в приёмку как УПД'));
    const onUploaded = vi.fn();
    render(wrap(<UploadLegalUpdButton deliveryId="d1" section={null} onUploaded={onUploaded} />));
    fireEvent.click(screen.getByRole('button', { name: /Загрузить УПД/ }));
    await screen.findByText('Загрузить УПД к приёмке');
    pick(new File(['%PDF'], 'a.pdf', { type: 'application/pdf' }));
    await screen.findByText('a.pdf');
    fireEvent.click(okButton());
    expect(await screen.findByText('Этот файл уже загружен в приёмку как УПД')).toBeTruthy();
    expect(onUploaded).not.toHaveBeenCalled();
  });
});
