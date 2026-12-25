/**
 * Продление входа планшета (парольная сессия роли из TABLET_ROLES).
 *
 * Планшет на объекте теряет ответ `/auth/refresh` вместе со связью и повторяет
 * старый токен через минуты и часы, а не через секунды. Общее окно в 60 с для
 * него мало: такой повтор считался кражей, и инспектора выкидывало на вход.
 * Здесь проверяется послабление и его границы: остальные роли и SSO-сессии
 * живут по прежним правилам (refresh-rotation.int.test.ts), а копия токена,
 * работающая параллельно с планшетом, упирается в предел поздних повторов.
 *
 * Запуск — как у refresh-rotation.int.test.ts:
 *   TEST_DATABASE_URL=… npx vitest run test/integration/refresh-tablet.int.test.ts
 */
import { randomUUID } from 'node:crypto';
import { vi, afterAll, beforeAll, describe, expect, it } from 'vitest';

vi.hoisted(() => {
  if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
});

import postgres from 'postgres';
import { db } from '../../src/db/client.js';
import { applyPasswordHash } from '../../src/domain/auth/apply-password.js';
import { hashPassword } from '../../src/domain/auth/password.js';
import { sha256Hex } from '../../src/domain/auth/crypto.js';
import { createSessionAndRefresh, rotateRefreshToken } from '../../src/domain/auth/refresh.js';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

const PASSWORD = 'Correct-Horse-9!';
const IP = '10.0.0.1';
const UA = 'vitest-tablet';
const DAY_MS = 86400_000;

suite('продление входа планшета (реальный PostgreSQL)', () => {
  let sql: ReturnType<typeof postgres>;
  let passwordHash: string;
  const inspector = randomUUID();
  const manager = randomUUID();
  const users = [inspector, manager];

  const rotate = (token: string) => rotateRefreshToken(token, IP, UA);

  const alive = async (sessionId: string) => {
    const [row] = await sql<{ invalidated_at: Date | null }[]>`
      SELECT invalidated_at FROM sessions WHERE id = ${sessionId}`;
    return row!.invalidated_at === null;
  };

  const events = (sessionId: string, event: string) => sql<{ meta: Record<string, unknown> }[]>`
    SELECT meta FROM auth_events WHERE event = ${event} AND meta->>'sessionId' = ${sessionId} ORDER BY id`;

  /** «С прошлой ротации прошло столько-то» — вместо ожидания вживую. */
  const age = async (token: string, interval: string) => {
    await sql`UPDATE refresh_tokens SET revoked_at = revoked_at - ${interval}::interval
      WHERE token_hash = ${sha256Hex(token)}`;
  };

  /** Сдвинуть журнал сессии в прошлое — «прошли сутки». */
  const ageEvents = async (sessionId: string, interval: string) => {
    await sql`UPDATE auth_events SET ts = ts - ${interval}::interval
      WHERE meta->>'sessionId' = ${sessionId}`;
  };

  const absoluteOf = async (token: string) => {
    const [row] = await sql<{ a: Date }[]>`
      SELECT absolute_expires_at AS a FROM refresh_tokens WHERE token_hash = ${sha256Hex(token)}`;
    return row!.a.getTime();
  };

  /** Ротация, ответ которой планшет не получил, и поздний повтор старого токена. */
  const loseAnswer = async (token: string, interval = '10 minutes') => {
    const lost = await rotate(token);
    expect(lost?.replayed).toBe(false);
    await age(token, interval);
    return { lost: lost!, again: await rotate(token) };
  };

  beforeAll(async () => {
    sql = postgres(TEST_DATABASE_URL!, { max: 4 });
    passwordHash = await hashPassword(PASSWORD);
    await sql`INSERT INTO users (id, email, password_hash, role, is_active) VALUES
      (${inspector}, ${`tab-${inspector}@example.com`}, ${passwordHash}, 'inspector_kpp', true),
      (${manager}, ${`mgr-${manager}@example.com`}, ${passwordHash}, 'manager', true)`;
  });

  afterAll(async () => {
    if (!sql) return;
    await sql`DELETE FROM auth_events WHERE user_id = ANY(${users}::uuid[])`;
    await sql`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    await sql.end({ timeout: 5 });
  });

  describe('потерянный ответ', () => {
    it.each(['61 seconds', '10 minutes', '2 days'])(
      'повтор через %s: та же замена, вход жив, дальше продлевается',
      async (interval) => {
        const s = await createSessionAndRefresh(inspector, IP, UA);
        const { lost, again } = await loseAnswer(s.token, interval);

        expect(again).not.toBeNull();
        expect(again!.replayed).toBe(true);
        expect(again!.newToken).toBe(lost.newToken);
        // Повтор не продлевает жизнь замены: срок остаётся от ротации.
        expect(again!.expiresAt.getTime()).toBe(lost.expiresAt.getTime());
        expect(await alive(s.sessionId)).toBe(true);
        expect(await events(s.sessionId, 'refresh_reuse_detected')).toHaveLength(0);

        const next = await rotate(again!.newToken);
        expect(next?.replayed).toBe(false);
      },
    );

    it('в журнале — id токена, возраст и признак позднего повтора', async () => {
      const s = await createSessionAndRefresh(inspector, IP, UA);
      await loseAnswer(s.token, '10 minutes');
      const [e] = await events(s.sessionId, 'refresh_grace_replay');
      const [t] = await sql<{ id: string }[]>`
        SELECT id FROM refresh_tokens WHERE token_hash = ${sha256Hex(s.token)}`;
      expect(e!.meta).toMatchObject({ sessionId: s.sessionId, tokenId: t!.id, late: true });
      expect(e!.meta.ageSec).toBeGreaterThanOrEqual(600);
      expect(e!.meta.ageSec).toBeLessThan(660);
    });

    it('повтор внутри 60 с поздним не считается', async () => {
      const s = await createSessionAndRefresh(inspector, IP, UA);
      await rotate(s.token);
      await rotate(s.token);
      const [e] = await events(s.sessionId, 'refresh_grace_replay');
      expect(e!.meta.late).toBe(false);
    });
  });

  describe('границы послабления', () => {
    it('отстал на два шага → вход погашен', async () => {
      const s = await createSessionAndRefresh(inspector, IP, UA);
      const second = await rotate(s.token);
      await rotate(second!.newToken);
      await age(s.token, '10 minutes');

      expect(await rotate(s.token)).toBeNull();
      expect(await alive(s.sessionId)).toBe(false);
      const [e] = await events(s.sessionId, 'refresh_reuse_detected');
      expect(e!.meta.reason).toBe('two_steps_behind');
    });

    it('замена просрочена → вход погашен', async () => {
      const s = await createSessionAndRefresh(inspector, IP, UA);
      const lost = await rotate(s.token);
      await age(s.token, '15 days');
      await sql`UPDATE refresh_tokens SET expires_at = now() - interval '1 minute'
        WHERE token_hash = ${sha256Hex(lost!.newToken)}`;

      expect(await rotate(s.token)).toBeNull();
      expect(await alive(s.sessionId)).toBe(false);
    });

    it('менеджер через 10 минут → погашен, как раньше', async () => {
      const s = await createSessionAndRefresh(manager, IP, UA);
      const { again } = await loseAnswer(s.token);
      expect(again).toBeNull();
      expect(await alive(s.sessionId)).toBe(false);
      const [e] = await events(s.sessionId, 'refresh_reuse_detected');
      expect(e!.meta).toMatchObject({ reason: 'outside_window' });
      expect(e!.meta.ageSec).toBeGreaterThanOrEqual(600);
    });

    it('роль читается из базы на момент повтора: перестал быть инспектором → погашен', async () => {
      const s = await createSessionAndRefresh(inspector, IP, UA);
      await rotate(s.token);
      await age(s.token, '10 minutes');
      await sql`UPDATE users SET role = 'manager' WHERE id = ${inspector}`;
      try {
        expect(await rotate(s.token)).toBeNull();
        expect(await alive(s.sessionId)).toBe(false);
      } finally {
        await sql`UPDATE users SET role = 'inspector_kpp' WHERE id = ${inspector}`;
      }
    });

    it('SSO-сессия инспектора послабления не получает', async () => {
      const s = await createSessionAndRefresh(inspector, IP, UA, undefined, { authMethod: 'oidc' });
      const { again } = await loseAnswer(s.token);
      expect(again).toBeNull();
      expect(await alive(s.sessionId)).toBe(false);
    });

    it('«Задать пароль» → не работают ни старый токен, ни его замена', async () => {
      const s = await createSessionAndRefresh(inspector, IP, UA);
      const lost = await rotate(s.token);
      await age(s.token, '10 minutes');
      await applyPasswordHash(db, inspector, passwordHash, { event: 'password_set_by_admin' });

      expect(await rotate(s.token)).toBeNull();
      expect(await rotate(lost!.newToken)).toBeNull();
      expect(await alive(s.sessionId)).toBe(false);
    });
  });

  describe('копия токена, работающая параллельно с планшетом', () => {
    it('8 поздних повторов за сутки проходят, девятый гасит вход у обоих', async () => {
      const s = await createSessionAndRefresh(inspector, IP, UA);
      let token = s.token;
      for (let i = 1; i <= 8; i += 1) {
        // Один клиент продлевает вход, второй приходит со старым токеном.
        const { lost, again } = await loseAnswer(token);
        expect(again?.newToken, `повтор ${i}`).toBe(lost.newToken);
        token = lost.newToken;
      }
      expect(await alive(s.sessionId)).toBe(true);

      const { lost, again } = await loseAnswer(token);
      expect(again).toBeNull();
      expect(await alive(s.sessionId)).toBe(false);
      expect(await rotate(lost.newToken)).toBeNull();
      const killed = await events(s.sessionId, 'refresh_reuse_detected');
      expect(killed).toHaveLength(1);
      expect(killed[0]!.meta.reason).toBe('late_replay_limit');
    });

    it('реже: три повтора в сутки — гасит 21-й за 7 дней', async () => {
      const s = await createSessionAndRefresh(inspector, IP, UA);
      let token = s.token;
      for (let i = 1; i <= 20; i += 1) {
        const { lost, again } = await loseAnswer(token);
        expect(again?.newToken, `повтор ${i}`).toBe(lost.newToken);
        token = lost.newToken;
        if (i % 3 === 0) await ageEvents(s.sessionId, '1 day');
      }
      expect(await alive(s.sessionId)).toBe(true);
      expect((await loseAnswer(token)).again).toBeNull();
      expect(await alive(s.sessionId)).toBe(false);
    });

    it('старые повторы забываются: 8 вчера и 8 сегодня планшет не выкидывают', async () => {
      const s = await createSessionAndRefresh(inspector, IP, UA);
      let token = s.token;
      for (let i = 1; i <= 16; i += 1) {
        const { lost, again } = await loseAnswer(token);
        expect(again?.newToken, `повтор ${i}`).toBe(lost.newToken);
        token = lost.newToken;
        if (i === 8) await ageEvents(s.sessionId, '25 hours');
      }
      expect(await alive(s.sessionId)).toBe(true);
    });

    it('много запросов с одним и тем же токеном — один повтор', async () => {
      // Связь рвётся раз за разом: планшет шлёт тот же токен, пока не дойдёт ответ.
      const s = await createSessionAndRefresh(inspector, IP, UA);
      const { lost } = await loseAnswer(s.token);
      for (let i = 0; i < 12; i += 1) {
        expect((await rotate(s.token))?.newToken).toBe(lost.newToken);
      }
      expect(await alive(s.sessionId)).toBe(true);
    });

    it('повторы соседнего планшета той же учётки в счёт не идут', async () => {
      const a = await createSessionAndRefresh(inspector, IP, UA);
      const b = await createSessionAndRefresh(inspector, IP, UA);
      let token = a.token;
      for (let i = 1; i <= 8; i += 1) token = (await loseAnswer(token)).lost.newToken;
      expect((await loseAnswer(b.token)).again).not.toBeNull();
      expect(await alive(b.sessionId)).toBe(true);
    });
  });

  describe('предел 90 дней', () => {
    const soon = async (token: string) => {
      await sql`UPDATE refresh_tokens SET absolute_expires_at = now() + interval '1 day'
        WHERE token_hash = ${sha256Hex(token)}`;
    };

    it('у планшета отсчитывается заново при каждом продлении', async () => {
      const s = await createSessionAndRefresh(inspector, IP, UA);
      await soon(s.token);
      const next = await rotate(s.token);
      expect(await absoluteOf(next!.newToken)).toBeGreaterThan(Date.now() + 89 * DAY_MS);
    });

    it('у менеджера наследуется', async () => {
      const s = await createSessionAndRefresh(manager, IP, UA);
      await soon(s.token);
      const before = await absoluteOf(s.token);
      const next = await rotate(s.token);
      expect(await absoluteOf(next!.newToken)).toBe(before);
    });

    it('уже истёкший вход планшета не оживает', async () => {
      const s = await createSessionAndRefresh(inspector, IP, UA);
      await sql`UPDATE refresh_tokens SET absolute_expires_at = now() - interval '1 minute'
        WHERE token_hash = ${sha256Hex(s.token)}`;
      expect(await rotate(s.token)).toBeNull();
    });
  });
});
