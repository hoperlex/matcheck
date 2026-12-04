/**
 * Единое название покупателя и грузополучателя для уже распознанных документов
 * (миграция 0158, domain/directories/party-canonical.ts).
 *
 * По умолчанию — ТОЛЬКО ЧТЕНИЕ: считает, как сопоставились бы стороны, и
 * печатает распределение и образцы для ручной сверки с оригиналами. Работает и
 * до миграции 0158 (новые колонки не читает).
 *
 *   --from YYYY-MM-DD   с какой даты создания документа (по умолчанию 90 дней назад)
 *   --samples N         сколько образцов by_name / конфликтов печатать (по умолчанию 30)
 *   --apply             записать ссылку и след (нужна миграция 0158). Пишет только
 *                       новые колонки; документы с ручным выбором стороны не трогает.
 *
 * Запуск на чтение с adm1 (строка подключения не печатается):
 *   set -a; . infra/secrets/mcp-db.env; set +a
 *   DATABASE_URL=$MATCHECK_DB_RO_URL DATABASE_POOL_MAX=2 \
 *     NODE_EXTRA_CA_CERTS=infra/secrets/yandex-ca/root.crt \
 *     npx tsx apps/api/scripts/backfill-party-canonical.ts --from 2026-08-26
 */
import { sql } from '../src/db/client.js';
import {
  buildDirectoryIndex,
  canonicalCounterpartyId,
  canonicalParty,
  type DirectoryParty,
  type PartyCanonical,
} from '../src/domain/directories/party-canonical.js';

function arg(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i >= 0 ? (process.argv[i + 1] ?? null) : null;
}

const apply = process.argv.includes('--apply');
const samples = Number(arg('--samples') ?? 30);
const from = arg('--from') ?? new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10);

type DocRow = {
  id: string;
  buyer_name_raw: string | null;
  buyer_inn_raw: string | null;
  consignee_name_raw: string | null;
  consignee_inn_raw: string | null;
  party_canonical?: { buyer?: PartyCanonical; consignee?: PartyCanonical } | null;
};

async function main(): Promise<void> {
  const directory = await sql<DirectoryParty[]>`
    SELECT id, inn, name, coalesce(aliases, '{}') AS aliases FROM customer_counterparties`;
  const index = buildDirectoryIndex(directory);
  const nameOf = new Map(directory.map((d) => [d.id, d.name]));

  const docs = apply
    ? await sql<DocRow[]>`
        SELECT id, buyer_name_raw, buyer_inn_raw, consignee_name_raw, consignee_inn_raw, party_canonical
          FROM source_documents
         WHERE created_at >= ${from}::date AND NOT is_technical
           AND kind IN ('upd', 'transport_waybill')
           AND (buyer_name_raw IS NOT NULL OR consignee_name_raw IS NOT NULL)`
    : await sql<DocRow[]>`
        SELECT id, buyer_name_raw, buyer_inn_raw, consignee_name_raw, consignee_inn_raw
          FROM source_documents
         WHERE created_at >= ${from}::date AND NOT is_technical
           AND kind IN ('upd', 'transport_waybill')
           AND (buyer_name_raw IS NOT NULL OR consignee_name_raw IS NOT NULL)`;

  const stats: Record<string, Record<string, number>> = { buyer: {}, consignee: {} };
  const byName: string[] = [];
  const conflicts: string[] = [];
  const suggestions: string[] = [];
  let written = 0;
  let skippedManual = 0;

  for (const d of docs) {
    const prev = d.party_canonical ?? null;
    const sides = {
      buyer: canonicalParty({ name: d.buyer_name_raw, inn: d.buyer_inn_raw }, index),
      consignee: canonicalParty({ name: d.consignee_name_raw, inn: d.consignee_inn_raw }, index),
    } as const;
    for (const side of ['buyer', 'consignee'] as const) {
      const raw = side === 'buyer' ? d.buyer_name_raw : d.consignee_name_raw;
      const inn = side === 'buyer' ? d.buyer_inn_raw : d.consignee_inn_raw;
      if (!raw && !inn) continue;
      const c = sides[side];
      stats[side]![c.mode] = (stats[side]![c.mode] ?? 0) + 1;
      if (c.mode === 'by_name' && byName.length < samples) {
        byName.push(`${d.id} ${side}: «${raw}» → «${nameOf.get(c.counterpartyId)}»`);
      }
      if (c.mode === 'name_inn_conflict' && conflicts.length < samples) {
        conflicts.push(
          `${d.id} ${side}: «${raw}» ИНН ${inn} — в справочнике «${nameOf.get(c.innOwnerId)}»`,
        );
      }
      if (c.mode === 'inn_suggestion') {
        suggestions.push(
          `${d.id} ${side}: «${raw}» ИНН ${inn} → похоже на ${c.suggestedInn} «${nameOf.get(c.suggestedId)}»`,
        );
      }
    }

    if (!apply) continue;
    // Ручной выбор стороны в карточке — источник истины, не перезаписываем.
    const buyer = prev?.buyer?.mode === 'manual' ? prev.buyer : sides.buyer;
    const consignee = prev?.consignee?.mode === 'manual' ? prev.consignee : sides.consignee;
    if (prev?.buyer?.mode === 'manual' || prev?.consignee?.mode === 'manual') skippedManual += 1;
    await sql`
      UPDATE source_documents
         SET buyer_customer_counterparty_id = ${canonicalCounterpartyId(buyer)},
             consignee_customer_counterparty_id = ${canonicalCounterpartyId(consignee)},
             party_canonical = ${JSON.stringify({ buyer, consignee })}::jsonb
       WHERE id = ${d.id}`;
    written += 1;
  }

  console.log(`документов с ${from}: ${docs.length}; справочник: ${directory.length} записей`);
  for (const side of ['buyer', 'consignee'] as const) {
    console.log(`\n${side === 'buyer' ? 'Покупатель' : 'Грузополучатель'}:`);
    for (const [mode, n] of Object.entries(stats[side]!).sort((a, b) => b[1] - a[1])) {
      console.log(`  ${mode.padEnd(18)} ${n}`);
    }
  }
  console.log(`\nОбразцы by_name (сверить с оригиналами):\n  ${byName.join('\n  ') || '—'}`);
  console.log(
    `\nКонфликты «ИНН наш, имя чужое» (первые ${samples}):\n  ${conflicts.join('\n  ') || '—'}`,
  );
  console.log(
    `\nПодсказки по ИНН (все ${suggestions.length}):\n  ${suggestions.join('\n  ') || '—'}`,
  );
  if (apply) console.log(`\nзаписано: ${written}; с ручным выбором (сохранён): ${skippedManual}`);
  else console.log('\nрежим чтения: ничего не записано (--apply для записи)');
  await sql.end({ timeout: 5 });
}

main().catch(async (err) => {
  console.error(err);
  await sql.end({ timeout: 5 });
  process.exit(1);
});
