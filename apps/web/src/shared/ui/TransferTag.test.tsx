// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import { TransferTag } from './TransferTag';

const T = { id: '22222222-2222-4222-8222-222222222222', displayId: 7 };
const show = (node: JSX.Element) => render(<MemoryRouter>{node}</MemoryRouter>);

afterEach(cleanup);

describe('тег перемещения в списках операций', () => {
  it('по заявке, повтор, автоотгрузка, старое, обычная операция', () => {
    show(<TransferTag transfer={{ ...T, duplicate: false }} />);
    expect(screen.getByText('Перемещение № 7')).toBeTruthy();
    cleanup();
    show(<TransferTag transfer={{ ...T, duplicate: true }} />);
    expect(screen.getByText('Перемещение № 7 · повтор')).toBeTruthy();
    cleanup();
    show(<TransferTag transfer={{ ...T, duplicate: false, auto: true }} />);
    expect(screen.getByText('Перемещение № 7 · по приёмке')).toBeTruthy();
    cleanup();
    show(<TransferTag transfer={null} legacyPurpose="Перемещение на объект" />);
    expect(screen.getByText('Перемещение (старое)')).toBeTruthy();
    cleanup();
    const { container } = show(<TransferTag transfer={undefined} legacyPurpose="Подрядчику" />);
    expect(container.textContent).toBe('');
  });
});
