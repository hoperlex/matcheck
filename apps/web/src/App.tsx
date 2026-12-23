import { useEffect, useRef } from 'react';
import { RouterProvider } from 'react-router-dom';
import * as Sentry from '@sentry/react';
import { ConfigProvider, App as AntApp } from 'antd';
import ruRU from 'antd/locale/ru_RU';
import dayjs from 'dayjs';
import 'dayjs/locale/ru';
import { router } from './app/router';
import { QueryProvider } from './app/providers/QueryProvider';
import { AuthProvider } from './app/providers/AuthProvider';
import { useQueryClient } from '@tanstack/react-query';
import { setupInvalidation, sseAvailableForRole } from './services/invalidation';
import { startSyncLoop, syncLoopNeededForRole } from './services/sync';
import { narrowStickySiteFilter, reconcileLocalAccess } from './services/localAccessKey';
import { useAuthStore } from './stores/auth';
import { UpdateBanner } from './shared/ui/UpdateBanner';
import { MismatchRowStyle } from './shared/ui/MismatchRowStyle';
import { EditableCellStyle } from './shared/ui/EditableCellStyle';
import { TableLookStyle } from './shared/ui/TableLookStyle';
import { ModalLookStyle } from './shared/ui/ModalLookStyle';

dayjs.locale('ru');

function SideEffects() {
  const qc = useQueryClient();
  const user = useAuthStore((s) => s.user);
  // Простой (refresh ответил sso_idle): поток событий закрыт, после первого
  // действия человека и продления — открывается снова.
  const idle = useAuthStore((s) => s.idle);
  const userId = user?.id ?? null;
  const role = user?.role;
  // Запоминаем id предыдущего юзера. При смене (logout/login/expireSession
  // в одной вкладке) полностью сбрасываем React Query кэш — иначе данные
  // одного аккаунта могут «протечь» к следующему через закэшированные
  // ответы. См. отчёт от 2026-06-16 (Firefox показывал одни и те же 3
  // вместо 22 для разных пользователей).
  const prevUserIdRef = useRef<string | null>(null);
  useEffect(() => {
    const currentId = user?.id ?? null;
    if (prevUserIdRef.current !== currentId) {
      // При самом первом монтировании prev = null, current = null или
      // первый user.id — qc.clear() безопасен (пустой кэш). При смене
      // user.id или logout (id → null) кэш гарантированно чистый.
      qc.clear();
      prevUserIdRef.current = currentId;
    }
    // Только id (UUID, не ПДн) — чтобы видеть, чья сессия словила ошибку.
    Sentry.setUser(user ? { id: user.id } : null);
    if (!user) return;
    // Фоновый проход нужен всем, у кого есть локальная база: он досылает правки
    // и фото. Дельту /api/v1/sync внутри него запрашивают только роли, которым
    // сервер её отдаёт (contractor и monitor получили бы 403) — см. runSync.
    //
    // Сначала — сверка ключа локальной базы пользователя
    // (services/localAccessKey.ts): при смене его области доступа кеш
    // сбрасывается (очередь цела), у наблюдателя база очищается — ДО первой
    // синхронизации. Базы других людей в этом браузере не затрагиваются.
    narrowStickySiteFilter(user);
    let cancelled = false;
    let teardownSync: (() => void) | undefined;
    void reconcileLocalAccess(user)
      .catch(() => 'none')
      .finally(() => {
        if (cancelled) return;
        if (syncLoopNeededForRole(user.role)) teardownSync = startSyncLoop();
      });
    return () => {
      cancelled = true;
      teardownSync?.();
    };
  }, [qc, user]);

  useEffect(() => {
    if (!userId) return;
    // Поток событий открываем только ролям, которым сервер его отдаёт:
    // остальным он ответил бы 403, а браузер переподключался бы бесконечно.
    // На время простоя поток закрыт: человек отошёл, а сессию продлит только
    // его возвращение.
    return setupInvalidation(qc, { sse: sseAvailableForRole(role) && !idle });
  }, [qc, userId, role, idle]);
  return null;
}

export function App() {
  return (
    <>
      <MismatchRowStyle />
      <EditableCellStyle />
      <TableLookStyle />
      <ModalLookStyle />
      <ConfigProvider
        locale={ruRU}
        // Окна по центру экрана, как в FOT; высоту держит ModalLookStyle.
        modal={{ centered: true }}
        theme={{
          token: { colorPrimary: '#1677ff', borderRadius: 8, colorBgLayout: '#f5f5f5' },
          components: {
            // Таблицы в стиле FOT («Управление кадрами»): ячейки 4px × 8px
            // при высоте строки 40px, шапка #f1f3f4, линии #dadce0. Отступ
            // по бокам — прежние 8px, а не 12px, как в FOT: под него подобраны
            // ширины колонок портала, и на 12px в «Тип» Документов кнопки
            // переставали помещаться (появлялось «…»). Остальное —
            // заглавные подписи, стрелка и воронка вплотную, зебра — в
            // TableLookStyle. Шрифт ячеек 13px против базовых 14; size="small"
            // сам по себе шрифт НЕ уменьшает, только отступы.
            Table: {
              cellFontSize: 13,
              cellFontSizeMD: 13,
              cellFontSizeSM: 13,
              cellPaddingBlock: 4,
              cellPaddingBlockMD: 4,
              cellPaddingBlockSM: 4,
              cellPaddingInline: 8,
              cellPaddingInlineMD: 8,
              cellPaddingInlineSM: 8,
              headerBg: '#f1f3f4',
              headerColor: '#52525b',
              headerSplitColor: 'transparent',
              headerSortActiveBg: '#f1f3f4',
              headerSortHoverBg: '#f1f3f4',
              fixedHeaderSortActiveBg: '#f1f3f4',
              headerFilterHoverBg: 'transparent',
              bodySortBg: 'transparent',
              borderColor: '#dadce0',
              rowHoverBg: '#f1f3f4',
              colorText: '#09090b',
            },
          },
        }}
      >
        <AntApp>
          <Sentry.ErrorBoundary
            fallback={
              <div style={{ padding: 24 }}>Произошла ошибка интерфейса. Обновите страницу.</div>
            }
          >
            <QueryProvider>
              <AuthProvider>
                <SideEffects />
                <RouterProvider router={router} />
                {/* PWA-баннер обновления. Внутри useRegisterSW (vite-plugin-pwa)
                  и фиксированной позиции снизу-центра. Появляется только при
                  реальном обнаружении нового SW; обычный первый load — null. */}
                <UpdateBanner />
              </AuthProvider>
            </QueryProvider>
          </Sentry.ErrorBoundary>
        </AntApp>
      </ConfigProvider>
    </>
  );
}
