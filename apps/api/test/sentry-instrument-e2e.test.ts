/**
 * Сквозная проверка проводки чистки в настоящий `src/instrument.ts`: отдельный
 * процесс (порядок импорта у Sentry важен: init раньше http/undici/Fastify), в нём
 * Fastify, входящие запросы с Authorization и телом, исходящий PUT на presigned-ссылку
 * и ошибка с телом-паролем; ловушка — локальный приёмник конвертов (настоящий
 * транспорт Sentry). Контрольный прогон без хуков доказывает, что маркеры в этом
 * сценарии уходят, настоящий — что их нет.
 */
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const run = promisify(execFile);
const API_DIR = fileURLToPath(new URL('..', import.meta.url));
// Искомые строки — из частей: см. sentry-scrub.test.ts.
const m = (...parts: string[]) => parts.join('');
const MARKERS = {
  sig: m('SIG', 'E2E', 'X1'),
  cred: m('CRED', 'E2E', 'X1'),
  jwt: m('JWT', 'E2E', 'X1'),
  body: m('BODY', 'E2E', 'X1'),
  pass: m('PASS', 'E2E', 'X1'),
  share: m('SHARE', 'E2E', 'X1'),
  query: m('QUERY', 'E2E', 'X1'),
};

/** Окружение без прокси: транспорт Sentry их учитывает, а приёмник конвертов — локальный. */
function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(https?_proxy|no_proxy|all_proxy)$/i.test(key)) delete env[key];
  }
  return env;
}

async function runChild(mode: 'real' | 'bare'): Promise<string> {
  const { stdout } = await run(
    process.execPath,
    ['--import', 'tsx', 'test/helpers/sentry-e2e-child.mts'],
    {
      cwd: API_DIR,
      env: {
        ...childEnv(),
        NODE_ENV: 'production',
        E2E_MODE: mode,
        E2E_MARKERS: JSON.stringify(MARKERS),
      },
      timeout: 60_000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  const line = stdout.split('\n').find((l) => l.startsWith('E2E_RESULT:'));
  expect(line, 'дочерний процесс не вернул результат').toBeDefined();
  const { envelopes } = JSON.parse(line!.slice('E2E_RESULT:'.length)) as { envelopes: string[] };
  return envelopes.join('\n');
}

describe('instrument.ts: чистка подключена к Sentry.init', () => {
  it('контроль: без хуков подпись ссылки, заголовок, тело и пароль уходят в Sentry', async () => {
    const out = await runChild('bare');
    for (const [name, marker] of Object.entries(MARKERS)) {
      expect(out, `контрольный прогон: маркер ${name}`).toContain(marker);
    }
  }, 90_000);

  it('настоящий instrument.ts: ни одного маркера в отправленных конвертах', async () => {
    const out = await runChild('real');
    // Конверты были: транзакции и ошибка (иначе «чисто» ничего не доказывает).
    expect(out).toContain('"type":"transaction"');
    expect(out).toContain('boom');
    expect(out).toContain('/bucket/key');
    for (const [name, marker] of Object.entries(MARKERS)) {
      expect(out, `маркер ${name}`).not.toContain(marker);
    }
  }, 90_000);
});
