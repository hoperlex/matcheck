/**
 * Подмена `getRdConfig` для тестов кода, который читает конфигурацию RD сам
 * (прогоны, Б3). `loadEnv()` кэширует env при первом импорте, а порт подставного
 * RD случайный, поэтому `process.env` не годится.
 *
 * Файл НЕ импортирует `domain/rd/config.js` и `fake-rd.ts` статически: фабрика
 * `vi.mock` выполняется, пока подменяемый модуль ещё не готов, и общий импорт
 * замкнул бы цикл. Использование в тесте:
 *
 *   import { FakeRd } from './helpers/fake-rd.js';
 *   const holder = vi.hoisted(() => ({ fake: null as { config(): unknown } | null }));
 *   vi.mock('../src/domain/rd/config.js', async (importOriginal) => {
 *     const { fakeRdConfigMock } = await import('./helpers/fake-rd-config.js');
 *     return fakeRdConfigMock(holder, importOriginal);
 *   });
 *   // в beforeEach: fake = await FakeRd.start(); holder.fake = fake;
 *
 * Пока `holder.fake` пуст, `getRdConfig()` отвечает «RD не настроен» (как без env).
 */
import type * as RdConfigModule from '../../src/domain/rd/config.js';

type ConfigModule = typeof RdConfigModule;

export async function fakeRdConfigMock(
  holder: { fake: { config(): unknown } | null },
  importOriginal: () => Promise<ConfigModule>,
): Promise<ConfigModule> {
  const actual = await importOriginal();
  return {
    ...actual,
    getRdConfig: () =>
      (holder.fake ? holder.fake.config() : actual.readRdConfig({})) as ReturnType<
        ConfigModule['getRdConfig']
      >,
  };
}
