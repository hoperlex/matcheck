import type { ReactNode } from 'react';
import { Button, Divider, Grid, Typography } from 'antd';
import { useNavigate } from 'react-router-dom';

const { useBreakpoint } = Grid;

/** Название и подзаголовок портала для страниц единого входа su10. */
export const MATBALANS_BRAND = { name: 'Матбаланс', tagline: 'Приёмка материалов на объектах' };

/**
 * Двухколоночный макет для страниц входа/регистрации. Слева — минималистичная
 * брендовая панель: логотип «М», надпись «Приёмка материалов» и вход для
 * поставщика. Справа — форма (`children`) с заголовком/подзаголовком. На узких
 * экранах левая панель скрывается, остаётся одна колонка с компактным
 * логотипом сверху, а вход для поставщика переезжает под форму.
 *
 * Только оболочка вокруг форм — никакой бизнес-логики. Формы (Login/Register)
 * передают свой контент как `children`; их обработчики и данные не меняются.
 */
export function AuthLayout({
  title,
  subtitle,
  brand,
  children,
}: {
  title: string;
  subtitle?: string;
  /**
   * Название портала в брендовой панели. С единым входом su10 портал
   * называется «Матбаланс» (так он подписан и в su10); без него — прежнее
   * «Приёмка материалов».
   */
  brand?: { name: string; tagline?: string };
  children: ReactNode;
}): JSX.Element {
  const brandName = brand?.name ?? 'Приёмка материалов';
  const screens = useBreakpoint();
  const twoCol = Boolean(screens.lg);
  const navigate = useNavigate();
  const goToUploads = () => navigate('/uploads');

  return (
    <div style={{ minHeight: '100dvh', display: 'flex', background: '#fff' }}>
      {twoCol && (
        <div
          style={{
            flex: '1 1 50%',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 20,
            padding: 48,
            background: 'linear-gradient(135deg, #eaf1ff 0%, #f6faff 55%, #ffffff 100%)',
          }}
        >
          <img src="/favicon.svg" alt="" width={72} height={72} style={{ borderRadius: 18 }} />
          <Typography.Title style={{ margin: 0, fontSize: 38, fontWeight: 700 }}>
            {brandName}
          </Typography.Title>
          {brand?.tagline ? (
            <Typography.Text type="secondary" style={{ fontSize: 17, marginTop: -12 }}>
              {brand.tagline}
            </Typography.Text>
          ) : null}
          {/*
            Вход для поставщика: логина у него нет и не будет, а документы
            присылать надо. Ведём на /uploads, где та же форма уже раскрыта, —
            вместо того чтобы рассылать эту ссылку отдельно.

            navigate, а не <Link><Button/></Link>: обёртка дала бы <a><button>,
            то есть вложенные интерактивные элементы. Button href отрендерил бы
            обычную ссылку с полной перезагрузкой вместо SPA-перехода.
          */}
          <Button type="primary" size="large" onClick={goToUploads}>
            Загрузить документы
          </Button>
        </div>
      )}

      <div
        style={{
          flex: twoCol ? '1 1 50%' : '1 1 100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 24,
          background: '#fff',
        }}
      >
        <div style={{ width: '100%', maxWidth: 400 }}>
          {!twoCol && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 20 }}>
              <img src="/favicon.svg" alt="" width={36} height={36} style={{ borderRadius: 9 }} />
              <Typography.Text strong style={{ fontSize: 17 }}>
                {brandName}
              </Typography.Text>
            </div>
          )}
          <Typography.Title level={3} style={{ margin: 0 }}>
            {title}
          </Typography.Title>
          <Typography.Paragraph type="secondary" style={{ marginTop: 4, marginBottom: 24 }}>
            {subtitle ?? ' '}
          </Typography.Paragraph>
          {children}
          {/*
            Тот же вход для поставщика, что и в брендовой панели: на узких
            экранах панели нет вовсе, а поставщик приходит как раз с телефона —
            без этого блока портал для него превращается в тупик из формы
            входа, которой у него не будет.

            Не primary: акцентная кнопка на экране одна — «Войти».
          */}
          {!twoCol && (
            <>
              <Divider style={{ marginTop: 24, marginBottom: 12 }} />
              <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                Вы поставщик?
              </Typography.Text>
              <Button block size="large" onClick={goToUploads} style={{ marginTop: 8 }}>
                Загрузить документы
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
