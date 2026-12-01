/**
 * Подмена `getRdConfig` через `vi.mock` и `fakeRdConfigMock`: код, который
 * читает конфигурацию сам, ходит на подставной RD (порт случайный, `loadEnv`
 * кэширует env, `process.env` не годится).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRd } from './helpers/fake-rd.js';

const holder = vi.hoisted(() => ({ fake: null as { config(): unknown } | null }));
vi.mock('../src/domain/rd/config.js', async (importOriginal) => {
  const { fakeRdConfigMock } = await import('./helpers/fake-rd-config.js');
  return fakeRdConfigMock(holder, importOriginal);
});

import { createRdClient } from '../src/domain/rd/client.js';
import { getRdConfig } from '../src/domain/rd/config.js';

let fake: FakeRd | null = null;
beforeEach(() => {
  holder.fake = null;
});
afterEach(async () => {
  await fake?.close();
  fake = null;
});

describe('RD: подмена getRdConfig на подставной RD', () => {
  it('стенд не запущен — «RD не настроен», как без env', () => {
    const cfg = getRdConfig();
    expect(cfg.configured).toBe(false);
    expect(cfg.error).toContain('RD не настроен');
  });

  it('стенд запущен — конфигурация направлена на него, клиент по ней работает', async () => {
    fake = await FakeRd.start({ token: 'rdext_FAKE_CFG_TOKEN', projectName: 'Проект' });
    holder.fake = fake;
    const cfg = getRdConfig();
    expect(cfg).toMatchObject({
      configured: true,
      baseUrl: fake.origin,
      externalProjectId: 'matcheck',
      projectName: 'Проект',
    });
    expect(cfg.host).toBe(new URL(fake.origin).host);
    // Конфигурация передаётся клиенту целиком (токен неперечисляемый, spread его теряет).
    const { capabilities } = await createRdClient(
      cfg as { baseUrl: string; token: string },
    ).getCapabilities();
    expect(capabilities.enabled).toBe(true);
    expect(fake.calls('capabilities')[0]!.hasAuthorization).toBe(true);
  });
});
