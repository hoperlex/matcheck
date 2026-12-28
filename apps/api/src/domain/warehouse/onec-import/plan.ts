// Разовый импорт остатков МОЛ из 1С: сопоставление и план (план temp/warehouse-1c/plan-2026-12-22.md).
//
// Решения владельца 22.12.2026:
//   - грузим только людей, найденных в справочнике МОЛ по точному ФИО; новых МОЛ не создаём;
//   - объекты 1С, которых нет в MatCheck, не грузим (служба механизации, «без объекта»…);
//   - объект — по названию 1С из «Объекты и вид» (customer_counterparty_sites.onec_objects)
//     плюс OWNER_OBJECT_MAP; архивные объекты грузим;
//   - на каждого МОЛ — одна загрузка остатков на дату (заменяет его остатки целиком).
//
// id загрузки детерминирован (файл + держатель + дата): повторный запуск с тем же файлом
// ничего не меняет, а --cancel находит те же загрузки.

import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { WarehouseUploadCreate } from '@matcheck/contracts';
import type { DbOrTx } from '../../transfers/service.js';
import { buildUnitResolver, norm } from '../../transfers/items-import.js';
import { mskDayOf, mskDayStart, mskToday, type HolderRef } from '../key.js';
import { normalizeAccount, typeOfAccount } from '../material-type.js';
import { readWarehouseStart } from '../member-options.js';
import { uploadRequestHash } from '../upload.js';
import {
  parseOnecItem,
  type OnecRow,
  type OnecSheet,
  type OnecSkipReason,
  type UnitVia,
} from './parse.js';

export const FINGERPRINT_SHOWN = 16;

/**
 * Объекты 1С, которых нет в «Объекты и вид», → код объекта MatCheck. ТГЛ и ГЖТ — решение
 * владельца 22.12.2026 (рабочие карточки, не СИП/ЛК); остальные — по адресу объекта.
 */
export const OWNER_OBJECT_MAP: { onecName: string; code: string }[] = [
  {
    onecName:
      'ЭЛЕКТРОЛИТНЫЙ ПР-Д, ВЛ. 7А, ЖК TOPHILLS, К. 1 - 6, Н/Ч, ПОДЗЕМ. А/СТ (2 УРОВНЯ) + РАМПА, СТИЛОБАТ (ФОК, ТЦ), БЛАГОУСТРОЙСТВО',
    code: 'ТОПХ',
  },
  {
    onecName:
      'РАМЕНКИ Р-Н, ЖК "СОБЫТИЕ -2" (ГЕНПОДРЯД), М/У УЛ. ЛОБАЧЕВСКОГО И ПЛАТФОРМОЙ "МАТВЕЕВСКОЕ", КВ. 9.1',
    code: 'СОБ2',
  },
  {
    onecName:
      'РАМЕНКИ Р-Н, ЖК ОГНИ-2 (ГЕНПОДРЯД), М/У УЛ. ЛОБАЧЕВСКОГО И ПЛАТФОРМОЙ "МАТВЕЕВСКОЕ", К. 1, 2',
    code: 'ОГН',
  },
  {
    onecName:
      'ИЛЬМЕНСКИЙ ПР-Д, ВЛ. 14, ОЧ. 3-Я, К. Е1, Е2, П/Ч, БЛАГОУСТРОЙСТВО И НАРУЖНОЕ ОСВЕЩЕНИЕ, РАЗРАБОТКА ПРОЕКТНОЙ ДОКУМЕНТАЦИИ',
    code: 'СС3',
  },
  { onecName: 'ТАГИЛЬСКАЯ УЛ., ВЛ. 4, ЭТАП 5, участок 3', code: 'ТГЛ' },
  { onecName: 'ГЖАТСКАЯ УЛ., ВЛ. 9, ОЧ. 2', code: 'ГЖТ' },
];

type Exec = Pick<DbOrTx, 'execute'>;
async function rows<T>(ex: Exec, q: ReturnType<typeof sql>): Promise<T[]> {
  return (await ex.execute(q)) as unknown as T[];
}

// ─── Состояние базы ─────────────────────────────────────────────────────────

export type MolRow = { id: string; fullName: string; isActive: boolean };
export type SiteRow = { id: string; code: string; name: string; isActive: boolean };

export type OnecImportState = {
  start: Date | null;
  mols: MolRow[];
  sites: SiteRow[];
  /** Название объекта 1С → объект MatCheck из «Объекты и вид». */
  objectLinks: { onecName: string; siteId: string }[];
  units: { code: string; name: string }[];
  actor: { id: string; name: string } | null;
  /** Есть ли учётка с --actor-email (null — флаг не задан). */
  actorFound: boolean | null;
};

export async function readOnecImportState(
  ex: DbOrTx,
  opts: { actorEmail?: string | null } = {},
): Promise<OnecImportState> {
  const { start } = await readWarehouseStart(ex);
  const mols = await rows<{ id: string; full_name: string; is_active: boolean }>(
    ex,
    sql`SELECT id, full_name, is_active FROM responsible_persons ORDER BY id`,
  );
  const sites = await rows<{ id: string; code: string; name: string; is_active: boolean }>(
    ex,
    sql`SELECT id, code, name, is_active FROM sites ORDER BY code`,
  );
  const links = await rows<{ onec_name: string; site_id: string }>(
    ex,
    sql`SELECT DISTINCT o AS onec_name, ccs.site_id
          FROM customer_counterparty_sites ccs CROSS JOIN LATERAL unnest(ccs.onec_objects) o
         WHERE ccs.onec_objects IS NOT NULL
         ORDER BY 1, 2`,
  );
  const units = await rows<{ code: string; name: string }>(
    ex,
    sql`SELECT code, name FROM units WHERE is_active ORDER BY code`,
  );
  let actor: OnecImportState['actor'] = null;
  let actorFound: boolean | null = null;
  if (opts.actorEmail) {
    const [u] = await rows<{ id: string; name: string }>(
      ex,
      sql`SELECT id, COALESCE(NULLIF(btrim(full_name), ''), email) AS name FROM users
           WHERE lower(email) = lower(${opts.actorEmail}) AND role = 'admin' LIMIT 1`,
    );
    actorFound = Boolean(u);
    actor = u ?? null;
  }
  return {
    start,
    mols: mols.map((m) => ({ id: m.id, fullName: m.full_name, isActive: m.is_active })),
    sites: sites.map((s) => ({ id: s.id, code: s.code, name: s.name, isActive: s.is_active })),
    objectLinks: links.map((l) => ({ onecName: l.onec_name, siteId: l.site_id })),
    units,
    actor,
    actorFound,
  };
}

// ─── Сопоставление ──────────────────────────────────────────────────────────

export type MolMatch =
  | { kind: 'matched'; mol: MolRow }
  | { kind: 'ambiguous'; candidates: MolRow[] }
  | { kind: 'not_found' };

/**
 * МОЛ по точному ФИО (регистр, ё, пробелы не важны). Несколько записей — единственная
 * активная (дубли «локальная активная + ФОТ неактивная»); иначе — неоднозначно.
 */
export function molMatcher(mols: MolRow[]): (person: string) => MolMatch {
  const byName = new Map<string, MolRow[]>();
  for (const m of mols) {
    const k = norm(m.fullName);
    if (!k) continue;
    byName.set(k, [...(byName.get(k) ?? []), m]);
  }
  return (person) => {
    const all = byName.get(norm(person)) ?? [];
    if (!all.length) return { kind: 'not_found' };
    const active = all.filter((m) => m.isActive);
    if (active.length === 1) return { kind: 'matched', mol: active[0]! };
    if (active.length === 0 && all.length === 1) return { kind: 'matched', mol: all[0]! };
    return { kind: 'ambiguous', candidates: active.length ? active : all };
  };
}

export type ObjectMatch =
  | { kind: 'site'; site: SiteRow; via: 'directory' | 'owner' }
  | { kind: 'none' }
  | { kind: 'conflict'; message: string };

/** Объект 1С → объект MatCheck: «Объекты и вид», затем OWNER_OBJECT_MAP. */
export function objectMatcher(state: OnecImportState): {
  match: (onecName: string | null) => ObjectMatch;
  /** Ошибки дополнения: кода нет среди объектов MatCheck. */
  configErrors: string[];
} {
  const siteById = new Map(state.sites.map((s) => [s.id, s]));
  const siteByCode = new Map(state.sites.map((s) => [norm(s.code), s]));
  const dir = new Map<string, Set<string>>();
  for (const l of state.objectLinks) {
    const k = norm(l.onecName);
    if (!dir.has(k)) dir.set(k, new Set());
    dir.get(k)!.add(l.siteId);
  }
  const configErrors: string[] = [];
  const owner = new Map<string, SiteRow>();
  for (const o of OWNER_OBJECT_MAP) {
    const site = siteByCode.get(norm(o.code));
    if (!site)
      configErrors.push(`Объекта с кодом «${o.code}» нет в MatCheck (для «${o.onecName}»)`);
    else owner.set(norm(o.onecName), site);
  }
  return {
    configErrors,
    match: (onecName) => {
      if (!onecName) return { kind: 'none' };
      const k = norm(onecName);
      const fromDir = dir.get(k);
      const fromOwner = owner.get(k);
      if (fromDir && fromDir.size > 1) {
        const codes = [...fromDir].map((id) => siteById.get(id)?.code ?? id).join(', ');
        return {
          kind: 'conflict',
          message: `«${onecName}» в «Объекты и вид» привязан к нескольким объектам: ${codes}`,
        };
      }
      if (fromDir && fromDir.size === 1) {
        const site = siteById.get([...fromDir][0]!)!;
        if (fromOwner && fromOwner.id !== site.id) {
          return {
            kind: 'conflict',
            message: `«${onecName}»: «Объекты и вид» — ${site.code}, дополнение — ${fromOwner.code}`,
          };
        }
        return { kind: 'site', site, via: 'directory' };
      }
      if (fromOwner) return { kind: 'site', site: fromOwner, via: 'owner' };
      return { kind: 'none' };
    },
  };
}

/** Детерминированный id загрузки (формат UUID v5): файл + держатель + дата. */
export function onecUploadId(fileSha256: string, holder: string, asOfDate: string): string {
  const h = createHash('sha256')
    .update(`matcheck:warehouse-1c:${fileSha256}:${holder}:${asOfDate}`)
    .digest('hex');
  const variant = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// ─── План ───────────────────────────────────────────────────────────────────

export type OnecMode = 'load' | 'cancel';

/** new — записать; same — уже записана (действует); cancelled — записана и отменена; conflict — id занят другим телом. */
export type UploadStatus = 'new' | 'same' | 'cancelled' | 'conflict';

export type PlannedUpload = {
  holder: HolderRef;
  holderRef: string;
  mol: MolRow;
  /** ФИО как в файле (варианты написания). */
  fileNames: string[];
  input: WarehouseUploadCreate;
  /** Счёт 1С каждой строки input.rows (для типа материала); в requestHash не входит. */
  accounts: (string | null)[];
  /** Название каждой строки input.rows как в файле 1С; в requestHash не входит. */
  onecNames: string[];
  requestHash: string;
  status: UploadStatus;
  assets: number;
  sites: { site: SiteRow; rows: number }[];
};

export type SkippedRow = {
  row: OnecRow;
  reason: OnecSkipReason | 'no_site' | 'object_conflict' | 'mol_ambiguous';
};

export type OutsidePerson = {
  name: string;
  personId: string | null;
  rows: number;
  objects: Map<string, number>;
};

export type ObjectStat = {
  onecName: string;
  match: ObjectMatch;
  /** Строк у сопоставленных МОЛ. */
  rows: number;
  people: number;
};

export type UnitStat = { text: string | null; unit: string; via: UnitVia; rows: number };

export type OnecPlan = {
  mode: OnecMode;
  asOfDate: string;
  fileName: string;
  fileSha256: string;
  sheet: Pick<OnecSheet, 'sheetName' | 'totalRows' | 'duplicates'> & { uniqueRows: number };
  uploads: PlannedUpload[];
  skipped: SkippedRow[];
  outside: OutsidePerson[];
  ambiguous: { name: string; candidates: MolRow[]; rows: number }[];
  objects: ObjectStat[];
  units: UnitStat[];
  /** Счета, которых нет в таблице «счёт → тип»: у этих строк тип «—». */
  untypedAccounts: { account: string; rows: number }[];
  /** МОЛ справочника, найденных в файле (у части может не остаться строк к загрузке). */
  matchedMols: MolRow[];
  /** Активные МОЛ справочника, которых нет в файле: их остатки не трогаем. */
  activeMolsAbsent: MolRow[];
  /** Ошибки, при которых записывать нельзя. */
  fatal: string[];
  /** Сколько загрузок запишет (load) или отменит (cancel) запуск с --apply. */
  ops: number;
  fingerprint: string;
  actor: OnecImportState['actor'];
};

export type OnecFile = { name: string; sha256: string; sheet: OnecSheet };

/** План импорта по файлу и состоянию базы; existing — загрузки с плановыми id (из базы). */
export function buildOnecPlan(
  file: OnecFile,
  state: OnecImportState,
  existing: Map<string, { requestHash: string; cancelled: boolean }>,
  opts: { mode: OnecMode; asOfDate: string; today?: string },
): OnecPlan {
  const fatal: string[] = [];
  const today = opts.today ?? mskToday();
  if (!state.start) fatal.push('Учёт не начат — сначала задайте дату начала учёта в «Складах»');
  else if (mskDayStart(opts.asOfDate) < state.start) {
    fatal.push(`Дата остатков ${opts.asOfDate} раньше начала учёта (${mskDayOf(state.start)})`);
  }
  if (opts.asOfDate > today)
    fatal.push(`Дата остатков ${opts.asOfDate} позже сегодняшней (${today})`);
  if (state.actorFound === false) fatal.push('Учётка администратора с --actor-email не найдена');

  const matchMol = molMatcher(state.mols);
  const objects = objectMatcher(state);
  fatal.push(...objects.configErrors);
  const resolveUnit = buildUnitResolver(state.units);

  type Acc = {
    mol: MolRow;
    fileNames: Set<string>;
    rows: WarehouseUploadCreate['rows'];
    accounts: (string | null)[];
    onecNames: string[];
    assets: number;
    sites: Map<string, { site: SiteRow; rows: number }>;
  };
  const byMol = new Map<string, Acc>();
  const skipped: SkippedRow[] = [];
  const outside = new Map<string, OutsidePerson>();
  const ambiguous = new Map<string, { name: string; candidates: MolRow[]; rows: number }>();
  const objStats = new Map<string, ObjectStat & { peopleSet: Set<string> }>();
  const unitStats = new Map<string, UnitStat>();
  const untyped = new Map<string, number>();
  const matchedMolIds = new Set<string>();
  const conflicts = new Set<string>();

  for (const row of file.sheet.rows) {
    const m = matchMol(row.person);
    if (m.kind === 'not_found') {
      const k = norm(row.person);
      const o = outside.get(k) ?? {
        name: row.person,
        personId: row.personId,
        rows: 0,
        objects: new Map(),
      };
      o.rows++;
      const obj = row.object ?? '(без объекта)';
      o.objects.set(obj, (o.objects.get(obj) ?? 0) + 1);
      outside.set(k, o);
      continue;
    }
    if (m.kind === 'ambiguous') {
      const k = norm(row.person);
      const a = ambiguous.get(k) ?? { name: row.person, candidates: m.candidates, rows: 0 };
      a.rows++;
      ambiguous.set(k, a);
      skipped.push({ row, reason: 'mol_ambiguous' });
      continue;
    }
    const mol = m.mol;
    matchedMolIds.add(mol.id);
    const objKey = row.object ? norm(row.object) : '';
    const om = objects.match(row.object);
    const st = objStats.get(objKey) ?? {
      onecName: row.object ?? '(без объекта)',
      match: om,
      rows: 0,
      people: 0,
      peopleSet: new Set(),
    };
    st.rows++;
    st.peopleSet.add(mol.id);
    objStats.set(objKey, st);
    if (om.kind === 'conflict') {
      conflicts.add(om.message);
      skipped.push({ row, reason: 'object_conflict' });
      continue;
    }
    if (om.kind === 'none') {
      skipped.push({ row, reason: 'no_site' });
      continue;
    }
    const parsed = parseOnecItem(row, resolveUnit);
    if (!parsed.ok) {
      skipped.push({ row, reason: parsed.reason });
      continue;
    }
    const it = parsed.item;
    const uk = `${it.unitVia}|${it.unitText ?? ''}|${it.unit}`;
    const us = unitStats.get(uk) ?? { text: it.unitText, unit: it.unit, via: it.unitVia, rows: 0 };
    us.rows++;
    unitStats.set(uk, us);
    const acc: Acc = byMol.get(mol.id) ?? {
      mol,
      fileNames: new Set(),
      rows: [],
      accounts: [],
      onecNames: [],
      assets: 0,
      sites: new Map(),
    };
    acc.fileNames.add(row.person);
    acc.rows.push({
      siteId: om.site.id,
      itemKind: it.itemKind,
      nameRaw: it.nameRaw,
      unit: it.unit,
      qty: it.qty,
      inventoryNumber: it.inventoryNumber,
      serialNumber: null,
      purpose: null,
    });
    acc.accounts.push(normalizeAccount(row.account));
    acc.onecNames.push(row.name);
    if (!typeOfAccount(row.account)) untyped.set(row.account, (untyped.get(row.account) ?? 0) + 1);
    if (it.itemKind === 'asset') acc.assets++;
    const ss = acc.sites.get(om.site.id) ?? { site: om.site, rows: 0 };
    ss.rows++;
    acc.sites.set(om.site.id, ss);
    byMol.set(mol.id, acc);
  }
  fatal.push(...[...conflicts].sort());

  const comment = `Остатки из 1С на ${opts.asOfDate.split('-').reverse().join('.')}`;
  const uploads: PlannedUpload[] = [...byMol.values()]
    .map((a) => {
      const holder: HolderRef = { kind: 'mol', id: a.mol.id };
      const holderRefStr = `mol:${a.mol.id}`;
      const input: WarehouseUploadCreate = {
        id: onecUploadId(file.sha256, holderRefStr, opts.asOfDate),
        asOfDate: opts.asOfDate,
        fileName: file.name.slice(0, 255),
        sha256: file.sha256,
        comment,
        rows: a.rows,
      };
      const requestHash = uploadRequestHash(holder, input);
      const ex = existing.get(input.id);
      const status: UploadStatus = !ex
        ? 'new'
        : ex.requestHash !== requestHash
          ? 'conflict'
          : ex.cancelled
            ? 'cancelled'
            : 'same';
      return {
        holder,
        holderRef: holderRefStr,
        mol: a.mol,
        fileNames: [...a.fileNames],
        input,
        accounts: a.accounts,
        onecNames: a.onecNames,
        requestHash,
        status,
        assets: a.assets,
        sites: [...a.sites.values()].sort((x, y) => x.site.code.localeCompare(y.site.code)),
      };
    })
    .sort((x, y) => x.holderRef.localeCompare(y.holderRef));

  for (const u of uploads) {
    if (u.status === 'conflict')
      fatal.push(`Загрузка ${u.input.id} (${u.mol.fullName}) уже есть с другим содержимым`);
  }
  const ops =
    opts.mode === 'load'
      ? uploads.filter((u) => u.status === 'new').length
      : uploads.filter((u) => u.status === 'same').length;
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        mode: opts.mode,
        asOfDate: opts.asOfDate,
        file: file.sha256,
        uploads: uploads.map((u) => [u.holderRef, u.input.id, u.requestHash, u.status]),
        fatal,
      }),
    )
    .digest('hex');

  return {
    mode: opts.mode,
    asOfDate: opts.asOfDate,
    fileName: file.name,
    fileSha256: file.sha256,
    sheet: {
      sheetName: file.sheet.sheetName,
      totalRows: file.sheet.totalRows,
      duplicates: file.sheet.duplicates,
      uniqueRows: file.sheet.rows.length,
    },
    uploads,
    skipped,
    outside: [...outside.values()].sort(
      (a, b) => b.rows - a.rows || a.name.localeCompare(b.name, 'ru'),
    ),
    ambiguous: [...ambiguous.values()],
    objects: [...objStats.values()]
      .map(({ peopleSet, ...s }) => ({ ...s, people: peopleSet.size }))
      .sort((a, b) => b.rows - a.rows),
    units: [...unitStats.values()].sort((a, b) => b.rows - a.rows),
    untypedAccounts: [...untyped]
      .map(([account, n]) => ({ account, rows: n }))
      .sort((a, b) => a.account.localeCompare(b.account)),
    matchedMols: state.mols
      .filter((m) => matchedMolIds.has(m.id))
      .sort((a, b) => a.fullName.localeCompare(b.fullName, 'ru')),
    activeMolsAbsent: state.mols
      .filter((m) => m.isActive && !matchedMolIds.has(m.id))
      .sort((a, b) => a.fullName.localeCompare(b.fullName, 'ru')),
    fatal,
    ops,
    fingerprint,
    actor: state.actor,
  };
}

/** Загрузки с плановыми id, уже записанные в базу. */
export async function readExistingUploads(
  ex: Exec,
  ids: string[],
): Promise<Map<string, { requestHash: string; cancelled: boolean }>> {
  const out = new Map<string, { requestHash: string; cancelled: boolean }>();
  if (!ids.length) return out;
  const found = await rows<{ id: string; request_hash: string; cancelled: boolean }>(
    ex,
    sql`SELECT id, request_hash, cancelled_at IS NOT NULL AS cancelled FROM warehouse_uploads
         WHERE id = ANY(${sql.param(ids)}::uuid[])`,
  );
  for (const r of found)
    out.set(r.id, { requestHash: r.request_hash, cancelled: Boolean(r.cancelled) });
  return out;
}

/** Состояние + план: id известны только после сопоставления, поэтому план строится дважды. */
export async function planOnecImport(
  ex: DbOrTx,
  file: OnecFile,
  opts: { mode: OnecMode; asOfDate: string; actorEmail?: string | null },
): Promise<{ state: OnecImportState; plan: OnecPlan }> {
  const state = await readOnecImportState(ex, { actorEmail: opts.actorEmail });
  const draft = buildOnecPlan(file, state, new Map(), opts);
  const existing = await readExistingUploads(
    ex,
    draft.uploads.map((u) => u.input.id),
  );
  return { state, plan: buildOnecPlan(file, state, existing, opts) };
}
