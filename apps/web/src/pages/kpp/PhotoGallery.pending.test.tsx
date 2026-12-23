// @vitest-environment jsdom
/**
 * Фото, которое лежит только в этом браузере, подписано «Ещё не отправлено».
 * Раньше оно выглядело загруженным, и автор не знал, что другим его не видно.
 */
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../shared/hooks/usePermissions', () => ({
  usePermissions: () => ({ can: () => true, hasCapability: () => true, loading: false }),
}));
vi.mock('../../lib/db', () => ({
  withDb: async <T,>(fn: (dbi: unknown) => Promise<T>) =>
    fn({ get: async () => ({ thumbBlob: new Blob(['t']) }), delete: async () => undefined }),
}));
vi.mock('../../lib/thumbQueue', () => ({
  enqueueThumbLoad: <T,>(fn: () => Promise<T>) => fn(),
  enqueueFullLoad: <T,>(fn: () => Promise<T>) => fn(),
}));
vi.mock('../../services/api', () => ({
  api: { delete: vi.fn(), patch: vi.fn() },
  apiDownload: async () => ({ blob: new Blob(['x']) }),
  ApiError: class extends Error {},
}));
vi.mock('../../services/photoPipeline', () => ({ uploadPhoto: vi.fn() }));
vi.mock('./PhotoDocumentPreview', () => ({ PhotoDocumentPreview: () => null }));

import { PhotoGallery, type GalleryPhoto } from './PhotoGallery';

const LABEL = 'Ещё не отправлено';
const base = {
  id: '22222222-2222-2222-2222-222222222222',
  takenAt: '2026-12-21T08:33:00Z',
  uploadedAt: null,
  kind: 'cargo',
  stage: 'before',
} as unknown as GalleryPhoto;

function gallery(photo: GalleryPhoto) {
  return (
    <QueryClientProvider client={new QueryClient()}>
      <PhotoGallery deliveryId="11111111-1111-1111-1111-111111111111" photos={[photo]} />
    </QueryClientProvider>
  );
}

beforeEach(() => {
  URL.createObjectURL = vi.fn(() => 'blob:thumb');
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => cleanup());

it('подпись есть, пока фото не отправлено, и исчезает после отправки', async () => {
  const { rerender } = render(gallery(base));
  expect(await screen.findByText(LABEL)).toBeTruthy();

  rerender(gallery({ ...base, uploadedAt: '2026-12-21T08:34:05Z' }));
  await waitFor(() => expect(screen.queryByText(LABEL)).toBeNull());
});

it('при ошибке отправки — плитка ошибки, а не «Ещё не отправлено»', async () => {
  render(gallery({ ...base, lastUploadError: { status: 503, code: 'x', at: 1 } }));
  await screen.findByText('Повторить');
  expect(screen.queryByText(LABEL)).toBeNull();
});
