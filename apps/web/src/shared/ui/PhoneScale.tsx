import { ConfigProvider } from 'antd';
import type { ReactNode } from 'react';
import { useBreakpoint } from '../hooks/useBreakpoint';

/**
 * На телефоне поля и кнопки крупные: в них попадает палец, а iPhone не приближает страницу
 * при нажатии на поле (он это делает, когда шрифт поля меньше 16px). На компьютере — как было.
 */
export function PhoneScale({ children }: { children: ReactNode }) {
  const phone = useBreakpoint() === 'mobile';
  return <ConfigProvider componentSize={phone ? 'large' : undefined}>{children}</ConfigProvider>;
}
