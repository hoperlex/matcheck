import { describe, expect, it, vi } from 'vitest';
import { readRdConfig } from '../src/domain/rd/config.js';

const OK = {
  RD_BASE_URL: 'https://rd.example.test',
  RD_OCR_TOKEN: 'rdext_CONFIG_TEST_TOKEN_123',
  RD_EXTERNAL_PROJECT_ID: 'matcheck',
  RD_PROJECT_NAME: 'MatCheck',
};

describe('RD: конфигурация из env', () => {
  it('всё задано — настроен; адрес без хвостового слэша, хост без пути', () => {
    const cfg = readRdConfig({ ...OK, RD_BASE_URL: 'https://rd.example.test:8443/' });
    expect(cfg.configured).toBe(true);
    expect(cfg.error).toBeNull();
    expect(cfg.baseUrl).toBe('https://rd.example.test:8443');
    expect(cfg.host).toBe('rd.example.test:8443');
    expect(cfg.token).toBe(OK.RD_OCR_TOKEN);
    expect(cfg.externalProjectId).toBe('matcheck');
    expect(cfg.projectName).toBe('MatCheck');
  });

  it('путь в адресе сохраняется, лишние слэши в конце убираются; http допустим', () => {
    const cfg = readRdConfig({ ...OK, RD_BASE_URL: 'http://127.0.0.1:9000/rd//' });
    expect(cfg.configured).toBe(true);
    expect(cfg.baseUrl).toBe('http://127.0.0.1:9000/rd');
    expect(cfg.host).toBe('127.0.0.1:9000');
  });

  it('пробелы вокруг значений обрезаются', () => {
    const cfg = readRdConfig({
      RD_BASE_URL: '  https://rd.example.test  ',
      RD_OCR_TOKEN: ` ${OK.RD_OCR_TOKEN}\n`,
      RD_EXTERNAL_PROJECT_ID: ' matcheck ',
      RD_PROJECT_NAME: ' MatCheck ',
    });
    expect(cfg.configured).toBe(true);
    expect(cfg.token).toBe(OK.RD_OCR_TOKEN);
    expect(cfg.projectName).toBe('MatCheck');
  });

  it('нет переменных — configured: false, причина называет их, значений нет', () => {
    const cfg = readRdConfig({});
    expect(cfg.configured).toBe(false);
    expect(cfg.error).toBe(
      'RD не настроен: не заданы RD_BASE_URL, RD_OCR_TOKEN, RD_EXTERNAL_PROJECT_ID, RD_PROJECT_NAME',
    );
    expect(cfg.baseUrl).toBeNull();
    expect(cfg.token).toBeNull();
  });

  it.each([
    ['нет токена', { RD_OCR_TOKEN: '' }, 'не заданы RD_OCR_TOKEN'],
    ['пустые пробелы вместо адреса', { RD_BASE_URL: '   ' }, 'не заданы RD_BASE_URL'],
    ['нет проекта', { RD_EXTERNAL_PROJECT_ID: undefined }, 'не заданы RD_EXTERNAL_PROJECT_ID'],
    ['нет названия', { RD_PROJECT_NAME: '' }, 'не заданы RD_PROJECT_NAME'],
  ])('%s — configured: false', (_name, patch, reason) => {
    const cfg = readRdConfig({ ...OK, ...patch });
    expect(cfg.configured).toBe(false);
    expect(cfg.error).toBe(`RD не настроен: ${reason}`);
  });

  it('прежняя переменная RD_EXTRACTION_TOKEN (контракт v2) не читается: токена нет — не настроен', () => {
    const { RD_OCR_TOKEN: _drop, ...rest } = OK;
    const cfg = readRdConfig({ ...rest, RD_EXTRACTION_TOKEN: 'rdext_OLD_V2_TOKEN' } as never);
    expect(cfg.configured).toBe(false);
    expect(cfg.error).toBe('RD не настроен: не заданы RD_OCR_TOKEN');
    expect(String(cfg.error)).not.toContain('OLD_V2');
  });

  it.each([
    ['кривой адрес', 'это не адрес', 'RD_BASE_URL не разбирается как адрес'],
    ['ftp', 'ftp://rd.example.test', 'RD_BASE_URL должен начинаться с https:// (или http://)'],
    [
      'логин и пароль в адресе',
      'https://user:SECRETPASS@rd.example.test',
      'RD_BASE_URL не должен содержать логин и пароль',
    ],
    [
      'параметры в адресе',
      'https://rd.example.test/?key=SECRETKEY',
      'RD_BASE_URL не должен содержать параметры и якорь',
    ],
  ])('%s — configured: false с причиной, без значения адреса и без падения', (_n, url, reason) => {
    const cfg = readRdConfig({ ...OK, RD_BASE_URL: url });
    expect(cfg.configured).toBe(false);
    expect(cfg.error).toBe(`RD не настроен: ${reason}`);
    expect(String(cfg.error)).not.toMatch(/SECRET|rd\.example/);
  });

  it('токен с пробелом внутри и проект не по шаблону — configured: false', () => {
    const spaced = readRdConfig({ ...OK, RD_OCR_TOKEN: 'rdext_AAA BBB' });
    expect(spaced.configured).toBe(false);
    expect(spaced.error).toContain('RD_OCR_TOKEN');
    expect(spaced.error).not.toContain('AAA');

    const badProject = readRdConfig({ ...OK, RD_EXTERNAL_PROJECT_ID: '-matcheck' });
    expect(badProject.configured).toBe(false);
    expect(badProject.error).toContain('RD_EXTERNAL_PROJECT_ID');
  });

  it('на бою (production) http-адрес — configured: false, без значения адреса; https проходит', () => {
    const http = readRdConfig(
      { ...OK, RD_BASE_URL: 'http://rd-internal.example.test:8080' },
      { production: true },
    );
    expect(http.configured).toBe(false);
    expect(http.error).toBe('RD не настроен: RD_BASE_URL должен быть https');
    expect(String(http.error)).not.toMatch(/rd-internal|8080/);
    expect(http.token).toBeNull();

    const https = readRdConfig(OK, { production: true });
    expect(https.configured).toBe(true);
    expect(https.baseUrl).toBe('https://rd.example.test');
  });

  it('вне боя http-адрес по-прежнему допустим (подставной RD): без опции и с production: false', () => {
    const url = { ...OK, RD_BASE_URL: 'http://127.0.0.1:9000' };
    expect(readRdConfig(url).configured).toBe(true);
    expect(readRdConfig(url, {}).configured).toBe(true);
    expect(readRdConfig(url, { production: false }).configured).toBe(true);
  });

  it('getRdConfig берёт признак боя из NODE_ENV окружения процесса', async () => {
    const saved = { ...process.env };
    try {
      Object.assign(process.env, {
        RD_BASE_URL: 'http://127.0.0.1:9000',
        RD_OCR_TOKEN: OK.RD_OCR_TOKEN,
        RD_EXTERNAL_PROJECT_ID: 'matcheck',
        RD_PROJECT_NAME: 'MatCheck',
      });
      for (const [nodeEnv, configured] of [
        ['production', false],
        ['development', true],
        ['test', true],
      ] as const) {
        process.env.NODE_ENV = nodeEnv;
        vi.resetModules();
        const { getRdConfig } = await import('../src/domain/rd/config.js');
        const cfg = getRdConfig();
        expect(cfg.configured, nodeEnv).toBe(configured);
        if (!configured) expect(cfg.error).toBe('RD не настроен: RD_BASE_URL должен быть https');
      }
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
      vi.resetModules();
    }
  });

  it('токен не перечисляется: ни JSON, ни spread его не выносят', () => {
    const cfg = readRdConfig(OK);
    expect(JSON.stringify(cfg)).not.toContain('CONFIG_TEST_TOKEN');
    expect(JSON.stringify({ ...cfg })).not.toContain('CONFIG_TEST_TOKEN');
    expect(Object.keys(cfg)).not.toContain('token');
    expect(cfg.token).toBe(OK.RD_OCR_TOKEN);
  });
});
