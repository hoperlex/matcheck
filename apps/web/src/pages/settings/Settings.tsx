import { useEffect, useState } from 'react';
import { Button, Card, Form, Input, Radio, Select, Space, Spin, Typography, message } from 'antd';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RD_PROMPT_HINT_MAX_CHARS } from '@matcheck/contracts';
import type { AppSettings, ExternalService, UpdParseMode } from '@matcheck/contracts';
import { api } from '../../services/api';
import { getSetting, setSetting } from '../../lib/db';
import { runSync } from '../../services/sync';
import { usePwaInstall } from '../../lib/usePwaInstall';
import { usePermissions } from '../../shared/hooks/usePermissions';

type RetentionMode = 'all' | 'from_date' | 'none';

export default function SettingsPage() {
  const qc = useQueryClient();
  const [retention, setRetention] = useState<RetentionMode>('all');
  // Способ распознавания — серверная настройка (PUT /admin/settings). Просмотр
  // страницы можно выдать отдельно от правки, поэтому переключатель спрашивает
  // именно edit: иначе он выглядел бы рабочим и отвечал 403.
  const { can } = usePermissions();
  const canEditSettings = can('admin.settings', 'edit');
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

  // Внешний сервис и подсказка RD — отдельные поля со своими запросами: PUT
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

  // Черновик подсказки: null — пользователь ещё не трогал поле, показываем
  // серверное значение (оно может приехать позже первого рендера).
  const [hintDraft, setHintDraft] = useState<string | null>(null);
  const savedHint = appSettingsQ.data?.rdPromptHint ?? '';
  const hintValue = hintDraft ?? savedHint;
  const hintDirty = hintDraft !== null && hintDraft !== savedHint;
  const saveHint = useMutation({
    // Пустое поле (в том числе из одних пробелов) — «подсказка снята».
    mutationFn: (text: string) =>
      api.put<AppSettings>('/admin/settings', {
        rdPromptHint: text.trim() === '' ? null : text,
      }),
    // Сначала ответ PUT в кэш, потом сброс черновика: иначе поле на миг (а при
    // упавшем перечитывании — насовсем) вернётся к старому тексту из кэша.
    onSuccess: (data) => {
      qc.setQueryData(['admin-settings'], data);
      setHintDraft(null);
      message.success('Подсказка для RD сохранена');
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
              label="Подсказка для RD (prompt_hint)"
              extra="Уточнение к промту RD, без данных документов; смена подсказки — новый прогон."
            >
              <Input.TextArea
                aria-label="Подсказка для RD (prompt_hint)"
                value={hintValue}
                onChange={(e) => setHintDraft(e.target.value)}
                maxLength={RD_PROMPT_HINT_MAX_CHARS}
                autoSize={{ minRows: 3, maxRows: 10 }}
                disabled={saveHint.isPending || !canEditSettings}
              />
              <Typography.Text type="secondary" data-testid="rd-hint-counter">
                {hintValue.length} / {RD_PROMPT_HINT_MAX_CHARS}
              </Typography.Text>
            </Form.Item>
            <Button
              type="primary"
              onClick={() => saveHint.mutate(hintValue)}
              disabled={!hintDirty || !canEditSettings}
              loading={saveHint.isPending}
            >
              Сохранить
            </Button>
          </Form>
        )}
      </Card>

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
