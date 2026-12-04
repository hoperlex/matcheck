/**
 * Чтение группы matcheck-access через Admin API (domain/sso/kc-admin.ts).
 *
 * Keycloak — фейк (test/helpers/fake-keycloak.ts): client_credentials и Admin
 * API по-настоящему проходят через openid-client и fetchImpl. Ответы Admin API
 * несут персональные данные — в тексте ошибок их быть не должно.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { createOidcClient } from '../src/domain/sso/oidc-client.js';
import {
  createKcAdminClient,
  KcAdminUnavailableError,
  KC_MEMBERS_PAGE,
  type KcAdminClient,
} from '../src/domain/sso/kc-admin.js';
import {
  createFakeKeycloak,
  kcAdminSettings,
  KC_GROUP,
  oidcSettings,
  type FakeKeycloak,
} from './helpers/fake-keycloak.js';

let kc: FakeKeycloak;
let clock: number;

const silent = { info() {}, warn() {}, error() {} };

function makeAdmin(): KcAdminClient {
  const login = createOidcClient({ settings: () => oidcSettings(), log: silent, fetchImpl: kc.fetch });
  return createKcAdminClient({
    settings: kcAdminSettings(),
    oidc: oidcSettings(),
    configuration: () => login.ensureReady(),
    fetchImpl: kc.fetch,
    now: () => clock,
  });
}

const uuid = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
const people = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: uuid(i + 1),
    username: `user${i + 1}`,
    email: `user${i + 1}@su10.ru`,
    emailVerified: i % 2 === 0,
    firstName: 'Имя',
    lastName: 'Фамилия',
    enabled: true,
  }));

async function failureOf(p: Promise<unknown>): Promise<KcAdminUnavailableError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(KcAdminUnavailableError);
    return err as KcAdminUnavailableError;
  }
  throw new Error('ожидалась ошибка Admin API');
}

beforeEach(async () => {
  kc = await createFakeKeycloak();
  clock = 1_000_000;
});

describe('kc-admin: участники группы', () => {
  it('больше 100 участников — читается страницами по 100 до короткой страницы', async () => {
    kc.members = people(250);
    const members = await makeAdmin().groupMembers(KC_GROUP);
    expect(members).toHaveLength(250);
    expect(new Set(members.map((m) => m.id)).size).toBe(250);
    expect(kc.calls.members).toEqual([0, 100, 200]);
    expect(KC_MEMBERS_PAGE).toBe(100);
  });

  it('ровно 100 — читается и пустая вторая страница (иначе конец списка не доказан)', async () => {
    kc.members = people(100);
    const members = await makeAdmin().groupMembers(KC_GROUP);
    expect(members).toHaveLength(100);
    expect(kc.calls.members).toEqual([0, 100]);
  });

  it('поля: только нужные; emailVerified — только true из ответа; запись без id отброшена', async () => {
    kc.members = [
      { id: uuid(1), username: 'a', email: 'a@su10.ru', emailVerified: true, enabled: true, attributes: { x: 1 } },
      { id: uuid(2), username: 'b', email: '', emailVerified: 'true', enabled: false },
      { username: 'без id', email: 'c@su10.ru', enabled: true },
    ];
    const members = await makeAdmin().groupMembers(KC_GROUP);
    expect(members).toEqual([
      { id: uuid(1), username: 'a', email: 'a@su10.ru', emailVerified: true, firstName: null, lastName: null, enabled: true },
      { id: uuid(2), username: 'b', email: null, emailVerified: false, firstName: null, lastName: null, enabled: false },
    ]);
  });

  it('не-UUID id kc-admin отдаёт как есть: отсев и счётчик skipped — забота сверки', async () => {
    kc.members = [{ id: 'f:ldap:ivanov', username: 'ivanov', enabled: true }];
    const members = await makeAdmin().groupMembers(KC_GROUP);
    expect(members.map((m) => m.id)).toEqual(['f:ldap:ivanov']);
  });

  it('группа ищется по ТОЧНОМУ имени: частичное совпадение — «группа не найдена»', async () => {
    kc.faults.groups = 'partial_only';
    const err = await failureOf(makeAdmin().groupMembers(KC_GROUP));
    expect(err.message).toContain('группа не найдена');
    expect(kc.calls.members).toEqual([]);
  });

  it('группы нет вовсе → ошибка, участники не запрашиваются', async () => {
    kc.faults.groups = 'missing';
    const err = await failureOf(makeAdmin().groupMembers(KC_GROUP));
    expect(err.message).toContain('группа не найдена');
    expect(kc.calls.members).toEqual([]);
  });

  it('403 (у сервис-аккаунта нет view-users) → ошибка с кодом, без тела ответа', async () => {
    kc.members = people(3);
    kc.faults.members = '403';
    const err = await failureOf(makeAdmin().groupMembers(KC_GROUP));
    expect(err.status).toBe(403);
    expect(err.message).not.toContain('Forbidden');
  });

  it('сбой на второй странице → ошибка целиком, а не половина списка', async () => {
    kc.members = people(150);
    const admin = makeAdmin();
    await admin.groupMembers(KC_GROUP);
    kc.calls.members = [];
    kc.faults.members = '500';
    const err = await failureOf(admin.groupMembers(KC_GROUP));
    expect(err.status).toBe(500);
  });

  it('таймаут (группы и участников) → KcAdminUnavailableError без кода; запрос шёл с signal', async () => {
    kc.faults.groups = 'timeout';
    const e1 = await failureOf(makeAdmin().groupMembers(KC_GROUP));
    expect(e1.status).toBeNull();
    expect(e1.message).toContain('TimeoutError');
    kc.faults.groups = 'ok';
    kc.faults.members = 'timeout';
    const e2 = await failureOf(makeAdmin().groupMembers(KC_GROUP));
    expect(e2.status).toBeNull();
    expect(kc.calls.withoutSignal).toEqual([]);
  });
});

describe('kc-admin: токен служебного клиента', () => {
  it('кэшируется: две сверки подряд — один client_credentials', async () => {
    kc.members = people(2);
    const admin = makeAdmin();
    await admin.groupMembers(KC_GROUP);
    await admin.groupMembers(KC_GROUP);
    expect(kc.calls.clientCredentials).toBe(1);
  });

  it('за 30 с до exp берётся новый (exp 300 с)', async () => {
    kc.members = people(1);
    const admin = makeAdmin();
    await admin.groupMembers(KC_GROUP);
    clock += 269_000;
    await admin.groupMembers(KC_GROUP);
    expect(kc.calls.clientCredentials).toBe(1);
    clock += 2_000; // 271 с > 300 − 30
    await admin.groupMembers(KC_GROUP);
    expect(kc.calls.clientCredentials).toBe(2);
  });

  it('401 по токену из кэша (истёк раньше срока) → ровно один повтор с новым, сверка проходит', async () => {
    kc.members = people(2);
    const admin = makeAdmin();
    await admin.groupMembers(KC_GROUP);
    kc.expireAdminTokens();
    const members = await admin.groupMembers(KC_GROUP);
    expect(members).toHaveLength(2);
    expect(kc.calls.adminUnauthorized).toBe(1);
    expect(kc.calls.clientCredentials).toBe(2);
  });

  it('401 и на новом токене → ошибка 401 после одного повтора, без бесконечного цикла', async () => {
    kc.faults.adminAuth = 'reject_all';
    const err = await failureOf(makeAdmin().groupMembers(KC_GROUP));
    expect(err.status).toBe(401);
    expect(kc.calls.clientCredentials).toBe(2);
    expect(kc.calls.adminUnauthorized).toBe(2);
  });

  it('client_credentials отклонён (invalid_client) → ошибка шага «токен», Admin API не трогается', async () => {
    kc.faults.client_credentials = 'invalid_client';
    const err = await failureOf(makeAdmin().groupMembers(KC_GROUP));
    expect(err.step).toBe('токен служебного клиента');
    expect(err.status).toBe(401);
    expect(kc.calls.groups).toBe(0);
  });

  it('текст ошибки — без почт и тел ответов Admin API', async () => {
    kc.members = people(120);
    kc.faults.members = '403';
    const err = await failureOf(makeAdmin().groupMembers(KC_GROUP));
    expect(err.message).not.toMatch(/@su10\.ru|user\d|Фамилия/);
    expect(err.message).not.toContain('https://');
  });
});
