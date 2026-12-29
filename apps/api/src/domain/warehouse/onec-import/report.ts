// Разовый импорт остатков МОЛ из 1С: отчёт Excel для владельца (сухой прогон и запись).

import ExcelJS from 'exceljs';
import { SKIP_REASON_LABELS, type UnitVia } from './parse.js';
import {
  FINGERPRINT_SHOWN,
  type OnecPlan,
  type MolOrigin,
  type ObjectStat,
  type OutsideReason,
  type SkippedRow,
  type UploadStatus,
} from './plan.js';

const STATUS_LABELS: Record<UploadStatus, string> = {
  new: 'будет записана',
  same: 'уже записана',
  cancelled: 'записана и отменена',
  conflict: 'КОНФЛИКТ: id занят другим содержимым',
};

const SKIP_LABELS: Record<SkippedRow['reason'], string> = {
  ...SKIP_REASON_LABELS,
  no_site: 'Объекта нет в MatCheck',
  object_conflict: 'Объект 1С сопоставлен неоднозначно',
  mol_ambiguous: 'В справочнике несколько МОЛ с таким ФИО',
};

export const OUTSIDE_LABELS: Record<OutsideReason, string> = {
  organization: 'организация, а не МОЛ',
  no_rows: 'нет строк для загрузки на объектах MatCheck',
  not_in_directory: 'нет в справочнике МОЛ',
};

const ORIGIN_LABELS: Record<MolOrigin, string> = {
  directory: 'справочник МОЛ',
  owner: 'справочник МОЛ, ФИО указал владелец',
  created: 'заведена импортом',
};

const UNIT_VIA_LABELS: Record<UnitVia, string> = {
  directory: 'справочник единиц',
  alias: 'синоним 1С',
  as_written: 'как написано (нет в справочнике)',
  default: 'не найдена в названии → шт',
  asset: 'ОС → шт',
};

function objectTarget(o: ObjectStat): { code: string; how: string } {
  if (o.match.kind === 'site') {
    const archived = o.match.site.isActive ? '' : ' (архив)';
    return {
      code: `${o.match.site.code}${archived}`,
      how: o.match.via === 'directory' ? '«Объекты и вид»' : 'решение владельца / по адресу',
    };
  }
  if (o.match.kind === 'conflict') return { code: '—', how: `ОШИБКА: ${o.match.message}` };
  return { code: '—', how: 'нет в MatCheck — не загружается' };
}

export async function buildOnecReportXlsx(
  plan: OnecPlan,
  meta: { mode: 'dry-run' | 'apply'; changed: number; createdMols: number },
): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const sheet = (name: string, columns: { header: string; width: number }[]) => {
    const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.columns = columns.map((c) => ({ header: c.header, width: c.width }));
    ws.getRow(1).font = { bold: true };
    return ws;
  };

  const loadedRows = plan.uploads.reduce((s, u) => s + u.input.rows.length, 0);
  const loadedAssets = plan.uploads.reduce((s, u) => s + u.assets, 0);
  const byReason = new Map<string, number>();
  for (const s of plan.skipped)
    byReason.set(SKIP_LABELS[s.reason], (byReason.get(SKIP_LABELS[s.reason]) ?? 0) + 1);
  const byStatus = new Map<string, number>();
  for (const u of plan.uploads)
    byStatus.set(STATUS_LABELS[u.status], (byStatus.get(STATUS_LABELS[u.status]) ?? 0) + 1);

  const summary = sheet('Сводка', [
    { header: 'Показатель', width: 60 },
    { header: 'Значение', width: 70 },
  ]);
  const add = (k: string, v: string | number) => summary.addRow([k, v]);
  add(
    'Режим',
    `${plan.mode === 'load' ? 'загрузка' : plan.addedOnly ? 'отмена только догруженных' : 'отмена загрузок'} · ${meta.mode === 'apply' ? 'ЗАПИСЬ' : 'сухой прогон (ничего не записано)'}`,
  );
  if (meta.mode === 'apply')
    add(plan.mode === 'load' ? 'Записано загрузок' : 'Отменено загрузок', meta.changed);
  if (plan.mode === 'load')
    add(
      meta.mode === 'apply'
        ? 'Заведено в справочник МОЛ (выключенными)'
        : 'Завести в справочник МОЛ (выключенными)',
      meta.mode === 'apply' ? meta.createdMols : plan.newMols.length,
    );
  add('Файл', plan.fileName);
  add('sha256 файла', plan.fileSha256);
  add('Остатки на (начало дня, МСК)', plan.asOfDate.split('-').reverse().join('.'));
  add('Автор загрузок в истории', plan.actor?.name ?? '— (не указан)');
  add('Строк с данными в файле', plan.sheet.totalRows);
  add('Убрано точных копий', plan.sheet.duplicates);
  add('Строк без копий', plan.sheet.uniqueRows);
  add(
    'Людей в файле',
    plan.matchedMols.length + plan.newMols.length + plan.outside.length + plan.ambiguous.length,
  );
  add('Найдено в справочнике МОЛ', plan.matchedMols.length);
  add('Людей с загрузкой (вместе с заведёнными)', plan.uploads.length);
  for (const reason of Object.keys(OUTSIDE_LABELS) as OutsideReason[]) {
    const n = plan.outside.filter((o) => o.reason === reason).length;
    if (n) add(`Не загружаются: ${OUTSIDE_LABELS[reason]}`, n);
  }
  add('Несколько МОЛ с тем же ФИО (не загружаются)', plan.ambiguous.length);
  add('Строк загружается', loadedRows);
  add('…из них ОС', loadedAssets);
  for (const u of plan.untypedAccounts)
    add(`Тип не определён: счёта «${u.account}» нет в таблице типов, строк`, u.rows);
  for (const [k, v] of byReason) add(`Пропущено строк у загружаемых людей: ${k}`, v);
  add(
    'Строк у людей, которые не загружаются',
    plan.outside.reduce((s, o) => s + o.rows, 0),
  );
  for (const [k, v] of byStatus) add(`Загрузок: ${k}`, v);
  add(
    plan.mode === 'load' ? 'Загрузок запишет запуск с --apply' : 'Загрузок отменит запуск с --apply',
    plan.uploads.filter((u) => u.todo).length,
  );
  add('Отпечаток плана (для --confirm)', plan.fingerprint.slice(0, FINGERPRINT_SHOWN));
  for (const f of plan.fatal) add('ОШИБКА (запись невозможна)', f);

  const sitesText = (u: OnecPlan['uploads'][number]) =>
    u.sites
      .map((s) => `${s.site.code}${s.site.isActive ? '' : ' (архив)'}: ${s.rows}`)
      .join(', ');
  const byName = [...plan.uploads].sort((a, b) =>
    a.mol.fullName.localeCompare(b.mol.fullName, 'ru'),
  );

  const people = sheet('Загружено по людям', [
    { header: 'МОЛ (справочник)', width: 40 },
    { header: 'Активен', width: 9 },
    { header: 'ФИО в файле', width: 40 },
    { header: 'Строк', width: 9 },
    { header: 'Из них ОС', width: 10 },
    { header: 'Объекты (строк)', width: 70 },
    { header: 'Загрузка', width: 26 },
    { header: 'Запись МОЛ', width: 38 },
    { header: 'id загрузки', width: 38 },
  ]);
  for (const u of byName) {
    people.addRow([
      u.mol.fullName,
      u.mol.isActive ? 'да' : 'нет',
      u.fileNames.join(' / '),
      u.input.rows.length,
      u.assets,
      sitesText(u),
      STATUS_LABELS[u.status],
      ORIGIN_LABELS[u.origin],
      u.input.id,
    ]);
  }

  const created = sheet('Заведены в справочник', [
    { header: 'ФИО', width: 45 },
    { header: 'Код физлица 1С', width: 38 },
    { header: 'Запись МОЛ', width: 26 },
    { header: 'Включена', width: 10 },
    { header: 'Строк', width: 9 },
    { header: 'Из них ОС', width: 10 },
    { header: 'Объекты (строк)', width: 70 },
  ]);
  for (const u of byName.filter((x) => x.origin === 'created')) {
    created.addRow([
      u.mol.fullName,
      u.personId ?? '',
      !u.newMol ? 'заведена раньше' : meta.mode === 'apply' ? 'заведена' : 'будет заведена',
      u.mol.isActive ? 'да' : 'нет',
      u.input.rows.length,
      u.assets,
      sitesText(u),
    ]);
  }

  const outside = sheet('Не загружены', [
    { header: 'ФИО в файле', width: 45 },
    { header: 'Код физлица 1С', width: 38 },
    { header: 'Строк', width: 9 },
    { header: 'Причина', width: 46 },
    { header: 'Объекты 1С (строк)', width: 120 },
  ]);
  for (const o of plan.outside) {
    outside.addRow([
      o.name,
      o.personId ?? '',
      o.rows,
      OUTSIDE_LABELS[o.reason],
      [...o.objects]
        .sort((a, b) => b[1] - a[1])
        .map(([k, n]) => `${k}: ${n}`)
        .join('; '),
    ]);
  }
  for (const a of plan.ambiguous) {
    outside.addRow([
      a.name,
      '',
      a.rows,
      `несколько МОЛ: ${a.candidates.map((c) => c.fullName).join(', ')}`,
      '',
    ]);
  }

  const skipped = sheet('Пропущенные строки', [
    { header: 'Строка файла', width: 12 },
    { header: 'ФИО', width: 40 },
    { header: 'Счёт', width: 9 },
    { header: 'Наименование', width: 70 },
    { header: 'Объект 1С', width: 60 },
    { header: 'Кол-во', width: 10 },
    { header: 'Причина', width: 40 },
  ]);
  for (const s of [...plan.skipped].sort((a, b) => a.row.rowNo - b.row.rowNo)) {
    skipped.addRow([
      s.row.rowNo,
      s.row.person,
      s.row.account,
      s.row.name,
      s.row.object ?? '(без объекта)',
      s.row.qty ?? '',
      SKIP_LABELS[s.reason],
    ]);
  }

  const objects = sheet('Объекты 1С', [
    { header: 'Объект 1С', width: 90 },
    { header: 'Объект MatCheck', width: 18 },
    { header: 'Как сопоставлен', width: 40 },
    { header: 'Строк у загружаемых людей', width: 14 },
    { header: 'Людей', width: 8 },
  ]);
  for (const o of plan.objects) {
    const t = objectTarget(o);
    objects.addRow([o.onecName, t.code, t.how, o.rows, o.people]);
  }

  const units = sheet('Единицы', [
    { header: 'В скобках в 1С', width: 20 },
    { header: 'Единица MatCheck', width: 16 },
    { header: 'Откуда', width: 36 },
    { header: 'Строк', width: 9 },
  ]);
  for (const u of plan.units) units.addRow([u.text ?? '—', u.unit, UNIT_VIA_LABELS[u.via], u.rows]);

  const absent = sheet('МОЛ без загрузки', [
    {
      header:
        'МОЛ справочника без загрузки — их остатки не меняются (активные, которых нет в файле; найденные, у кого всё пропущено)',
      width: 70,
    },
  ]);
  for (const m of plan.activeMolsAbsent) absent.addRow([m.fullName]);
  const loaded = new Set(plan.uploads.map((u) => u.mol.id));
  for (const m of plan.matchedMols.filter((x) => !loaded.has(x.id))) {
    absent.addRow([
      `${m.fullName} — есть в файле, но все строки пропущены (см. «Пропущенные строки»)`,
    ]);
  }

  return Buffer.from(await wb.xlsx.writeBuffer());
}
