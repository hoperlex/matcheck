/**
 * Preflight единого входа su10 — ТОЛЬКО ЧТЕНИЕ. Печатает ✓/✗ и числа: ни
 * адресов с секретами, ни почт, ни ФИО, ни токенов.
 *
 * Запуск (на бою — изнутри контейнера API, чтобы проверить и сеть):
 *   docker compose -f infra/docker-compose.prod.yml run --rm matcheck-api \
 *     tsx scripts/sso-preflight.ts --mode keycloak
 *
 * --mode keycloak|mixed — проверить настройки так, будто режим уже такой (до
 * переключения). Без флага — текущий AUTH_MODE.
 * --gate — дополнительно гейт перед keycloak по РЕАЛЬНЫМ входам из БД
 * (docs/SSO.md, шаг 5): успешные входы и перепроверки, отказы токена, покрытие
 * офиса, старые сборки веба.
 *
 * Код выхода: 0 — всё ✓; 1 — есть ✗.
 */
import { sql } from 'drizzle-orm';
import type { AuthMode } from '@matcheck/contracts';
import { db, sql as pgClient } from '../src/db/client.js';
import { parseSsoConfig } from '../src/domain/sso/config.js';
import { createOidcClient } from '../src/domain/sso/oidc-client.js';
import { createKcAdminClient } from '../src/domain/sso/kc-admin.js';
import { coverage, rows } from '../src/domain/sso/identity.js';

let failed = false;
function line(ok: boolean, text: string): void {
  if (!ok) failed = true;
  console.info(`${ok ? '✓' : '✗'} ${text}`);
}
function info(text: string): void {
  console.info(`  ${text}`);
}

const silentLog = { info() {}, warn() {}, error() {} };

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const modeArg = args[args.indexOf('--mode') + 1];
  const modeOverride: AuthMode | undefined =
    args.includes('--mode') && (modeArg === 'keycloak' || modeArg === 'mixed' || modeArg === 'password')
      ? modeArg
      : undefined;
  const gate = args.includes('--gate');

  const cfg = parseSsoConfig(modeOverride ? { modeOverride } : {});
  console.info(`Режим для проверки: ${cfg.mode}${modeOverride ? ' (--mode)' : ''}`);

  // 1. Настройки.
  line(cfg.status !== 'misconfigured', `настройки: ${cfg.status}`);
  for (const p of cfg.problems) info(`— ${p}`);
  for (const w of cfg.warnings) info(`(предупреждение) ${w}`);
  info(`роли с паролем (планшет): ${[...cfg.passwordRoles].join(', ') || '—'}`);
  info(`домены автопривязки: ${cfg.autolinkDomains.size > 0 ? [...cfg.autolinkDomains].join(', ') : '— (автопривязка выключена)'}`);
  if (!cfg.oidc) {
    line(cfg.mode === 'password', 'OIDC не настроен');
    return;
  }

  // 2. Discovery изнутри контейнера и равенство issuer.
  const client = createOidcClient({ settings: () => cfg.oidc!, log: silentLog });
  const status = await client.start();
  line(status === 'ready', `discovery ${status === 'ready' ? 'отвечает, issuer совпадает' : `— ${status}`}`);
  if (status !== 'ready') {
    client.close();
    return;
  }

  // 3. Служебный клиент и группа.
  if (!cfg.kcAdmin) {
    line(false, 'KC_ADMIN_* не заданы — сверка группы выключена (к приёмке обязательна)');
  } else {
    const admin = createKcAdminClient({
      settings: cfg.kcAdmin,
      oidc: cfg.oidc,
      configuration: () => client.ensureReady(),
    });
    try {
      const members = await admin.groupMembers(cfg.kcAdmin.group);
      const enabled = members.filter((m) => m.enabled);
      line(true, `группа найдена: участников ${members.length}, включённых ${enabled.length}`);
      const verified = enabled.filter((m) => m.email && m.emailVerified);
      const corp = verified.filter((m) => cfg.autolinkDomains.has((m.email ?? '').split('@')[1]?.toLowerCase() ?? ''));
      info(`с подтверждённой почтой: ${verified.length}; из них на доменах автопривязки: ${corp.length}`);
      if (corp.length > 0) {
        const emails = corp.map((m) => m.email!.toLowerCase());
        const [r] = await rows<{ n: number }>(
          db,
          sql`SELECT count(*)::int AS n FROM users u
              WHERE lower(u.email) = ANY(${sql.param(emails)}::text[]) AND u.is_active
                AND u.role <> 'admin'
                AND NOT (u.role::text = ANY(${sql.param([...cfg.passwordRoles])}::text[]))`,
        );
        info(`привяжутся автоматически (оценка): ${r?.n ?? 0}`);
      }
    } catch (err) {
      line(false, `группа: ${err instanceof Error ? err.message : 'ошибка'}`);
    }
  }
  client.close();

  // 4. Покрытие офиса и старые сборки веба.
  const cov = await coverage(db, cfg.oidc.issuer, cfg.passwordRoles);
  info(`связаны с единым входом: ${cov.linked} из ${cov.total} офисных пользователей, работавших за 30 дней`);
  const [legacy] = await rows<{ n: number }>(
    db,
    sql`SELECT count(*)::int AS n FROM sessions
        WHERE invalidated_at IS NULL AND legacy_web_seen_at > now() - interval '24 hours'`,
  );
  info(`живые сессии со старой сборкой веба за 24 ч: ${legacy?.n ?? 0}`);

  if (!gate) return;

  // 5. Гейт перед keycloak — по реальным входам.
  console.info('Гейт перед keycloak (реальные входы):');
  const byRole = await rows<{ role: string; logins: number; rechecked: number }>(
    db,
    sql`SELECT u.role::text AS role,
               count(DISTINCT e.user_id)::int AS logins,
               count(DISTINCT o.user_id) FILTER (WHERE o.kc_checked_at > o.created_at + interval '1 minute')::int AS rechecked
        FROM auth_events e
        JOIN users u ON u.id = e.user_id
        LEFT JOIN oidc_sessions o ON o.user_id = u.id
        WHERE e.event = 'sso_login' AND e.ts > now() - interval '30 days'
        GROUP BY 1 ORDER BY 1`,
  );
  for (const r of byRole) info(`${r.role}: вошли через su10 — ${r.logins}, с успешной перепроверкой — ${r.rechecked}`);
  line(byRole.length > 0, 'есть успешные входы через su10');
  const [rejects] = await rows<{ n: number }>(
    db,
    sql`SELECT count(*)::int AS n FROM auth_events
        WHERE event = 'sso_login_failed' AND ts > now() - interval '7 days'
          AND meta->>'reason' IN ('token_invalid', 'azp_mismatch', 'sub_not_uuid', 'sub_mismatch')`,
  );
  line((rejects?.n ?? 0) === 0, `отказы проверки токена за 7 дней (aud/azp/sub): ${rejects?.n ?? 0}`);
  const [sameSub] = await rows<{ n: number }>(
    db,
    sql`SELECT count(*)::int AS n FROM identity_requests
        WHERE origin = 'kc_sync' AND first_seen_at IS NOT NULL`,
  );
  info(`заявки сверки, по которым потом был вход (sub из токена = id из Admin API): ${sameSub?.n ?? 0}`);
  line(cov.total === 0 || cov.linked === cov.total, `связаны все офисные (${cov.linked}/${cov.total}) — иначе осознанный остаток`);
  line((legacy?.n ?? 0) === 0, 'нет живых сессий со старой сборкой веба за 24 ч');
}

main()
  .catch((err: unknown) => {
    failed = true;
    console.error(`✗ preflight упал: ${err instanceof Error ? err.name : 'ошибка'}`);
  })
  .finally(async () => {
    await pgClient.end({ timeout: 5 });
    process.exit(failed ? 1 : 0);
  });
