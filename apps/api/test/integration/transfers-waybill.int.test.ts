/**
 * Печать накладной MatCheck: кому отдаётся, кому нет, и что в PDF — на настоящем PostgreSQL.
 * Содержание документа по видам перемещений — test/transfer-waybill.test.ts.
 *
 * Запуск: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5444/<база>
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PDFParse } from 'pdf-parse';
import type * as Events from '../../src/routes/events.js';
import type { AuthUser } from '../../src/plugins/auth.js';
import { sidesBench, type SidesBench } from '../helpers/transfer-sides.js';

vi.mock('../../src/routes/events.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Events>()),
  publishEvent: vi.fn(),
}));

const URL = process.env.TEST_DATABASE_URL;
const suite = URL ? describe : describe.skip;
type PdfReply = { statusCode: number; body: string; rawPayload: Buffer; headers: Record<string, string> };

suite('накладная на перемещение (реальный PostgreSQL)', { timeout: 180_000 }, () => {
  let b: SidesBench;
  beforeAll(async () => {
    b = await sidesBench(URL!);
  });
  afterAll(async () => {
    await b?.close();
  });
  const print = async (id: string) => (await b.req('GET', `/api/v1/transfers/${id}/print/waybill.pdf`)) as unknown as PdfReply;
  const textOf = async (r: PdfReply) => {
    expect(r.statusCode, r.body.slice(0, 200)).toBe(200);
    const parser = new PDFParse({ data: new Uint8Array(r.rawPayload) });
    try {
      return (await parser.getText()).text.replace(/\s+/g, ' ');
    } finally {
      await parser.destroy().catch(() => undefined);
    }
  };

  it('кто печатает: видящие заявку целиком — да, держатель одной строки и чужой — 404', async () => {
    const { ks, fx, mol1, mol3, kppA, kppB, siteA, siteB, admin } = b.ids;
    const [mine, other] = [b.P('Моё'), b.P('Чужое')];
    const t = await b.pass({
      from: b.side.central(),
      to: b.side.con(fx),
      items: [
        { nameRaw: mine, qty: '1', holder: { molId: mol1 } },
        { nameRaw: other, qty: '2', holder: { contractorId: ks }, fromStorage: false },
      ],
    });
    const allowed: [string, () => void][] = [
      ['менеджер', () => b.as(b.ids.mgrA)],
      ['админ', () => b.as(admin, 'admin')],
      ['КПП объекта', () => b.as(kppA, 'inspector_kpp', { siteId: siteA } as Partial<AuthUser>)],
      ['мониторинг', () => b.as(admin, 'monitor' as AuthUser['role'])],
      ['получатель-«Пользователь»', await b.user('member', { contractorId: fx })],
    ];
    for (const [who, login] of allowed) {
      login();
      const r = await print(t.id);
      expect(r.statusCode, `${who}: ${r.body.slice(0, 200)}`).toBe(200);
      expect(r.headers['content-type']).toBe('application/pdf');
      expect(r.headers['content-disposition']).toMatch(/^inline; .*filename\*=UTF-8''%D0/);
      expect(r.headers['cache-control']).toBe('private, no-store');
      const text = await textOf(r);
      expect(text, who).toContain(mine);
      expect(text, who).toContain(other);
      expect(text, who).toContain(`НАКЛАДНАЯ НА ПЕРЕМЕЩЕНИЕ № ${t.displayId} от `);
    }
    const denied: [string, () => void][] = [
      ['КПП другого объекта', () => b.as(kppB, 'inspector_kpp', { siteId: siteB } as Partial<AuthUser>)],
      ['держатель одной строки', await b.user('member', { molId: mol1 })],
      ['посторонний', await b.user('member', { molId: mol3 })],
    ];
    for (const [who, login] of denied) {
      login();
      const r = await print(t.id);
      expect(r.statusCode, who).toBe(404);
      expect(r.body, who).not.toContain(other);
    }
    b.as(b.ids.mgrA);
    expect((await print(randomUUID())).statusCode).toBe(404);
  });

  it('от заявки до отмены: предварительно → факт → исправленное количество → не печатается', async () => {
    const { ks, fx } = b.ids;
    const t = await b.created({ from: b.side.con(ks), to: b.side.con(fx), items: [{ nameRaw: b.P('Труба'), qty: '500' }] });
    expect(await textOf(await print(t.id))).toContain('ПРЕДВАРИТЕЛЬНО — заявка ещё не согласована');
    expect((await b.approve(t.id)).statusCode).toBe(200);
    expect(await textOf(await print(t.id))).toContain('ПРЕДВАРИТЕЛЬНО — передача ещё не подтверждена');
    expect((await b.receive(t.id, ['437'])).statusCode).toBe(200);
    const done = await textOf(await print(t.id));
    expect(done).toContain('437');
    expect(done).not.toContain('ПРЕДВАРИТЕЛЬНО');
    expect((await b.correct(t.id, ['419'])).statusCode).toBe(200);
    const fixed = await textOf(await print(t.id));
    expect(fixed).toContain('419');
    expect(fixed).not.toContain('437');
    expect((await b.act(t.id, 'revoke')).statusCode).toBe(200);
    const closed = await print(t.id);
    expect(closed.statusCode).toBe(409);
    expect(JSON.parse(closed.body)).toMatchObject({ error: 'transfer_closed' });
  });

  it('отклонённая заявка — 409; через склад — строка «Через», лишних подписей нет', async () => {
    const { ks, fx, siteA } = b.ids;
    const body = {
      from: b.side.con(ks),
      to: b.side.con(fx),
      viaCentral: true,
      viaSiteId: siteA,
      items: [{ nameRaw: b.P('Кожух'), qty: '3' }],
    };
    const text = await textOf(await print((await b.pass(body)).id));
    expect(text).toMatch(/Через\s*\|?\s*Центральный склад/);
    expect(text).not.toContain('Принял и выдал со склада');
    expect(text).not.toContain('МОЛ склада');
    expect(text).toContain(`Отпустил: ${b.P('ООО КС')}`);
    const t = await b.created(body);
    b.as(b.ids.mgrB);
    expect((await b.req('POST', `/api/v1/transfers/${t.id}/reject`, { reason: 'не нужно' })).statusCode).toBe(200);
    expect((await print(t.id)).statusCode).toBe(409);
  });
});
