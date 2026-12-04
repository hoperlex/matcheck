import { pino } from 'pino';
import { loadEnv } from './env.js';

const env = loadEnv();

export const logger = pino({
  level: env.LOG_LEVEL,
  redact: {
    paths: [
      'password',
      'currentPassword',
      'newPassword',
      'authorization',
      'cookie',
      'token',
      'refreshToken',
      'apiKey',
      'api_key',
      // Машинный канал 1С: секрет учётки и выданный токен (OAuth-имена полей).
      'client_secret',
      'access_token',
      'clientSecret',
      '*.client_secret',
      '*.access_token',
      '*.clientSecret',
      '*.password',
      '*.token',
      'headers.authorization',
      'headers.cookie',
      // Единый вход su10: PKCE и токены Keycloak. Код и state из строки запроса
      // /api/auth/* в журнал не попадают — их отрезает сериализатор req ниже;
      // верхнеуровневые 'code'/'state' не редактируем: это общие имена полей
      // (коды ошибок), их сокрытие испортило бы диагностику.
      'session_state',
      'code_verifier',
      'id_token',
      'refresh_token',
      '*.code_verifier',
      '*.id_token',
      '*.refresh_token',
      '*.refreshToken',
      'headers["set-cookie"]',
      'res.headers["set-cookie"]',
    ],
    censor: '[REDACTED]',
  },
  serializers: {
    // Строка запроса у /api/auth/* (единый вход) несёт code и state — в журнал
    // идёт только путь. Остальные запросы — как раньше.
    req(req: { method?: string; url?: string; [k: string]: unknown }) {
      const url = typeof req.url === 'string' ? req.url : '';
      return {
        method: req.method,
        url: url.startsWith('/api/auth/') ? (url.split('?')[0] ?? url) : url,
        hostname: req.hostname,
        remoteAddress: req.remoteAddress,
        remotePort: req.remotePort,
      };
    },
  },
  ...(env.NODE_ENV === 'development'
    ? {
        transport: {
          target: 'pino-pretty',
          options: { colorize: true, translateTime: 'SYS:HH:MM:ss.l', ignore: 'pid,hostname' },
        },
      }
    : {}),
});
