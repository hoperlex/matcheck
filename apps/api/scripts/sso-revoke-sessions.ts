/**
 * Погасить ВСЕ SSO-сессии (auth_method = 'oidc') — шаг отката кода или
 * миграции 0162 (docs/SSO.md, «Откат кода»). Парольные сессии (планшеты) не
 * трогает.
 *
 * Зачем до отката: старый код не знает auth_method и продлевал бы SSO-сессии
 * как парольные, без перепроверки в Keycloak; после `0162_down` их уже не
 * отличить.
 *
 * Порядок: AUTH_MODE=password и пересоздание api/worker/mail-worker (вход su10
 * закрыт) → этот скрипт → проверка «осталось 0» (печатается) → pg_dump таблиц
 * привязок → revert/down.
 *
 *   docker compose -f infra/docker-compose.prod.yml run --rm matcheck-api \
 *     tsx scripts/sso-revoke-sessions.ts --yes
 */
import { sql } from 'drizzle-orm';
import { db, sql as pgClient } from '../src/db/client.js';
import { rows } from '../src/domain/sso/identity.js';

async function main(): Promise<number> {
  const [before] = await rows<{ n: number }>(
    db,
    sql`SELECT count(*)::int AS n FROM sessions WHERE auth_method = 'oidc' AND invalidated_at IS NULL`,
  );
  console.info(`живых SSO-сессий: ${before?.n ?? 0}`);
  if (!process.argv.includes('--yes')) {
    console.info('без --yes ничего не меняется');
    return 0;
  }
  await db.transaction(async (tx) => {
    const ids = (
      await rows<{ id: string }>(
        tx,
        sql`SELECT id FROM sessions WHERE auth_method = 'oidc' AND invalidated_at IS NULL
            ORDER BY id FOR UPDATE`,
      )
    ).map((r) => r.id);
    if (ids.length === 0) return;
    await tx.execute(sql`
      UPDATE sessions SET invalidated_at = clock_timestamp() WHERE id = ANY(${sql.param(ids)}::uuid[])`);
    await tx.execute(sql`
      UPDATE refresh_tokens SET revoked_at = clock_timestamp()
      WHERE session_id = ANY(${sql.param(ids)}::uuid[]) AND revoked_at IS NULL`);
    await tx.execute(sql`
      INSERT INTO auth_events (event, meta) VALUES ('sso_sessions_revoked', ${JSON.stringify({ reason: 'rollback', count: ids.length })}::jsonb)`);
  });
  const [after] = await rows<{ n: number }>(
    db,
    sql`SELECT count(*)::int AS n FROM sessions WHERE auth_method = 'oidc' AND invalidated_at IS NULL`,
  );
  console.info(`осталось живых SSO-сессий: ${after?.n ?? 0}`);
  return (after?.n ?? 0) === 0 ? 0 : 1;
}

main()
  .then(async (code) => {
    await pgClient.end({ timeout: 5 });
    process.exit(code);
  })
  .catch(async (err: unknown) => {
    console.error(`ошибка: ${err instanceof Error ? err.name : 'unknown'}`);
    await pgClient.end({ timeout: 5 });
    process.exit(1);
  });
