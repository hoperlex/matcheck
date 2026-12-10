import { useEffect, useState } from 'react';
import { Button, Card, Form, Input, Radio, Select, Space, Spin, Typography, message } from 'antd';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RD_OR_MODEL_MAX_CHARS } from '@matcheck/contracts';
import type { AppSettings, ExternalService, UpdParseMode } from '@matcheck/contracts';
import { SortingSettingsCard } from './SortingSettingsCard';
import { AutoUpdStatsCard } from './AutoUpdStatsCard';
import { api } from '../../services/api';
import { getSetting, setSetting } from '../../lib/db';
import { runSync } from '../../services/sync';
import { usePwaInstall } from '../../lib/usePwaInstall';
import { usePermissions } from '../../shared/hooks/usePermissions';
import { useAuthStore } from '../../stores/auth';

type RetentionMode = 'all' | 'from_date' | 'none';

export default function SettingsPage() {
  const qc = useQueryClient();
  const [retention, setRetention] = useState<RetentionMode>('all');
  // Способ распознавания — серверная настройка (PUT /admin/settings). Просмотр
  // страницы можно выдать отдельно от правки, поэтому переключатель спрашивает
  // именно edit: иначе он выглядел бы рабочим и отвечал 403.
  const { can } = usePermissions();
  const canEditSettings = can('admin.settings', 'edit');
  // Сводка тестового запуска автокатегоризации УПД — только admin (маршрут закрыт остальным,
  // галочкой «Настройки» не выдаётся).
  const isAdmin = useAuthStore((s) => s.user?.role === 'admin');
  const { canInstall, promptInstall } = usePwaInstall();

  useEffect(() => {
    void getSetting<RetentionMode>('retention_mode').then((v) => {
      if (v) setRetention(v);
    });
  }, []);

  const saveRetention = async () => {
    await setSetting('retention_mode', retention);
    message.success('Настройки сохранены');
  };

  const appSettingsQ = useQuery({
    queryKey: ['admin-settings'],
    queryFn: () => api.get<AppSettings>('/admin/settings'),
  });
  const saveParseMode = useMutation({
    mutationFn: (mode: UpdParseMode) =>
      api.put<AppSettings>('/admin/settings', { updParseMode: mode }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin-settings'] });
      message.success('Способ распознавания сохранён');
    },
    onError: (err: unknown) => {
      const msg = err instanceof Error ? err.message : 'Не удалось сохранить';
      message.error(msg);
    },
  });

  // Внешний сервис и модель OpenRouter окна RD — отдельные поля со своими запросами: PUT
  // шлёт только то поле, которое правят, и не задевает «Способ распознавания».
  const saveExternalService = useMutation({
    mutationFn: (service: ExternalService) =>
      api.put<AppSettings>('/admin/settings', { externalService: service }),
    // Ответ PUT — все настройки целиком: кладём его в кэш, а не только помечаем
    // кэш устаревшим (иначе до перечитывания, а при сбое и после, видно старое).
    onSuccess: (data) => {
      qc.setQueryData(['admin-settings'], data);
      message.success('Внешний сервис сохранён');
    },
    onError: (err: unknown) => {
      message.error(err instanceof Error ? err.message : 'Не удалось сохранить');
    },
  });

  // Черновик модели: null — пользователь ещё не трогал поле, показываем
  // серверное значение (оно может приехать позже первого рендера).
  const [modelDraft, setModelDraft] = useState<string | null>(null);
  const savedModel = appSettingsQ.data?.rdOrModel ?? '';
  const modelDefault = appSettingsQ.data?.rdOrModelDefault ?? '';
  const modelValue = modelDraft ?? savedModel;
  const modelDirty = modelDraft !== null && modelDraft.trim() !== savedModel;
  const saveModel = useMutation({
    // Пустое поле (в том числе из одних пробелов) — «настройка снята, модель по умолчанию».
    mutationFn: (text: string) =>
      api.put<AppSettings>('/admin/settings', {
        rdOrModel: text.trim() === '' ? null : text.trim(),
      }),
    // Сначала ответ PUT в кэш, потом сброс черновика: иначе поле на миг (а при
    // упавшем перечитывании — насовсем) вернётся к старому значению из кэша.
    onSuccess: (data) => {
      qc.setQueryData(['admin-settings'], data);
      setModelDraft(null);
      message.success('Модель для окна RD сохранена');
    },
    onError: (err: unknown) => {
      message.error(err instanceof Error ? err.message : 'Не удалось сохранить');
    },
  });

  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Typography.Title level={3}>Настройки</Typography.Title>

      <Card title="Распознавание УПД-PDF" size="small">
        {appSettingsQ.isLoading ? (
          <Spin />
        ) : (
          <Form layout="vertical">
            <Form.Item label="Способ распознавания">
              <Radio.Group
                value={appSettingsQ.data?.updParseMode ?? 'llm'}
                onChange={(e) => saveParseMode.mutate(e.target.value as UpdParseMode)}
                disabled={saveParseMode.isPending || !canEditSettings}
                options={[
                  { value: 'llm', label: 'Через LLM (точнее, но медленно и расходует токены)' },
                  { value: 'local', label: 'Локально (быстро, без LLM)' },
                ]}
              />
            </Form.Item>
            <Typography.Text type="secondary">
              Локальный парсер работает на печатной форме УПД из постановления № 1137. Если не
              сможет распознать — предложит ре-распознать через LLM.
            </Typography.Text>
          </Form>
        )}
      </Card>

      <Card title="Внешний сервис" size="small">
        {appSettingsQ.isLoading ? (
          <Spin />
        ) : (
          <Form layout="vertical">
            <Form.Item label="Сервис распознавания">
              <Radio.Group
                value={appSettingsQ.data?.externalService ?? 'openrouter'}
                onChange={(e) => saveExternalService.mutate(e.target.value as ExternalService)}
                disabled={saveExternalService.isPending || !canEditSettings}
                options={[
                  { value: 'openrouter', label: 'OpenRouter' },
                  {
                    value: 'rd',
                    // RD в конвейер ещё не подключён: сервер на 'rd' отвечает 422.
                    disabled: true,
                    label: (
                      <>
                        RD{' '}
                        <Typography.Text type="secondary">
                          (RD не подключён, сортировка не готова)
                        </Typography.Text>
                      </>
                    ),
                  },
                ]}
              />
            </Form.Item>
            <Form.Item
              label="Модель OpenRouter для окна RD"
              extra="Пусто — по умолчанию (она показана серым). Id вида vendor/model; действует на следующее извлечение."
            >
              <Input
                aria-label="Модель OpenRouter для окна RD"
                value={modelValue}
                onChange={(e) => setModelDraft(e.target.value)}
                placeholder={modelDefault}
                maxLength={RD_OR_MODEL_MAX_CHARS}
                disabled={saveModel.isPending || !canEditSettings}
              />
            </Form.Item>
            <Button
              type="primary"
              onClick={() => saveModel.mutate(modelValue)}
              disabled={!modelDirty || !canEditSettings}
              loading={saveModel.isPending}
            >
              Сохранить
            </Button>
          </Form>
        )}
      </Card>

      <SortingSettingsCard
        settings={appSettingsQ.data}
        loading={appSettingsQ.isLoading}
        canEdit={canEditSettings}
      />

      {isAdmin && <AutoUpdStatsCard />}

      <Card title="Хранение данных на устройстве" size="small">
        <Form layout="vertical">
          <Form.Item label="Что хранить локально">
            <Select<RetentionMode>
              value={retention}
              onChange={setRetention}
              options={[
                { value: 'all', label: 'Все данные (без ограничений)' },
                { value: 'from_date', label: 'Только последние' },
                { value: 'none', label: 'Только мои текущие приёмки' },
              ]}
            />
          </Form.Item>
          <Button type="primary" onClick={saveRetention}>
            Сохранить
          </Button>
        </Form>
      </Card>
      <Card title="Синхронизация" size="small">
        <Button onClick={() => void runSync()}>Синхронизировать сейчас</Button>
      </Card>
      <Card title="Установка приложения" size="small">
        {canInstall ? (
          <Button type="primary" onClick={() => void promptInstall()}>
            Установить на устройство
          </Button>
        ) : (
          <Typography.Text type="secondary">
            Приложение либо уже установлено, либо браузер не поддерживает установку PWA. Используйте
            «Добавить на главный экран» в меню браузера.
          </Typography.Text>
        )}
      </Card>
    </Space>
  );
}
