# Единый вход su10 (Keycloak) — runbook

Веб-портал `mat.su10.ru` входит через единый вход контура `auth.su10.ru` (OIDC, code + PKCE, BFF: токены
Keycloak живут только на сервере). Планшет КПП («Матбаланс») по-прежнему входит по паролю matcheck, машинный
канал 1С и публичные ссылки не меняются.

Код: `apps/api/src/domain/sso/`, `apps/api/src/routes/sso.ts`, `apps/api/src/routes/admin/identity-requests.ts`,
миграция `0162_sso_identity`. Задание контура и правила — `temp/sso-prompt-template.md`, `temp/README.md`.

## Кто что делает

| Кто | Что |
|---|---|
| Администратор единого входа su10 | заводит портал (клиент `matcheck`, группа `matcheck-access`, служебный клиент `matcheck-access-sync`), передаёт два секрета, выдаёт людям доступ |
| Мы (hub) | nginx-блок, секреты в `api.env`, preflight, переключение режима, смоук |
| Администратор matcheck | разбирает «Заявки на доступ», назначает роли и объекты, заводит пользователей планшета |

## Режимы (`AUTH_MODE`)

| Режим | Офис (браузер) | Планшет | Сверка группы |
|---|---|---|---|
| `password` (по умолчанию) | пароль matcheck, как раньше | пароль | выключена |
| `mixed` | кнопка «Войти через su10» **и** пароль | пароль | включена |
| `keycloak` | только su10 (пароль → 410) | пароль у ролей `AUTH_PASSWORD_ROLES` | включена |

Ошибка в настройках (`/health` → `sso: misconfigured`) — портал ведёт себя как `password`: офис не запирается.

## Письмо администратору единого входа

> Просим подключить портал к единому входу su10.
> - Название: **Матбаланс**; описание: «Приёмка материалов на объектах».
> - Адрес портала: `https://mat.su10.ru` (вход и API на том же домене).
> - Redirect: `https://mat.su10.ru/api/auth/oidc/callback`; post-logout: `https://mat.su10.ru/login`.
> - Организация учётки (`su10_org_id`) не нужна.
> - Картинка левой части страницы входа: `https://mat.su10.ru/sso/login-side.svg`.
> - В access token клиента `matcheck` нужен `aud` с `matcheck` (маппер аудитории — Keycloak не добавляет клиента в
>   `aud` сам) и роль `access` в `resource_access.matcheck.roles` через группу `matcheck-access`.
> - У корпоративных учёток просим проставлять «Email verified»: по подтверждённой почте мы привязываем учётку к
>   пользователю портала автоматически, остальных — вручную.
> - Секреты `OIDC_CLIENT_SECRET` и `KC_ADMIN_CLIENT_SECRET` — по защищённому каналу, не в почте и не в чате.
> - Контакт разработчика: <кто>.

## Шаги

### 1. Деплой кода (режим `password`)

Обычный `./scripts/deploy.sh`. Миграция `0162` аддитивная. Пользователи ничего не замечают; у администратора
появляются вкладка «Заявки на доступ» (с плашкой «Единый вход выключен») и кнопка «Пользователь планшета».

### 2. nginx на hub

В vhost `mat.su10.ru` рядом с `location /api/v1/` добавить и выполнить `nginx -t && systemctl reload nginx`
(только reload, не restart — nginx общий):

```nginx
location /api/auth/oidc/ {
    proxy_pass http://127.0.0.1:13001;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Connection "";
    access_log off;   # в строке запроса — одноразовый code и state
}
```

Проверка: `curl -sI https://mat.su10.ru/api/auth/oidc/login` → `302` с `Location: /login?sso_error=oidc_disabled`.
До правки этот адрес отдаёт HTML портала.

Картинка: `curl -sI https://mat.su10.ru/sso/login-side.svg` → `200`, `content-type: image/svg+xml`,
`cache-control: public, max-age=86400`.

### 3. Секреты и переменные

Секция «Единый вход su10» из `infra/api.env.example` → `/srv/matcheck/secrets/api.env` (права 600), режим пока
`password`. Секреты проверять только маской:

```bash
grep -c '^OIDC_CLIENT_SECRET=.' /srv/matcheck/secrets/api.env      # 1
grep -c '^KC_ADMIN_CLIENT_SECRET=.' /srv/matcheck/secrets/api.env  # 1
```

Preflight (изнутри контейнера — заодно проверяется сеть до `auth.su10.ru`):

```bash
docker compose -f infra/docker-compose.prod.yml run --rm matcheck-api \
  tsx scripts/sso-preflight.ts --mode keycloak
```

Всё ✓: настройки, discovery (issuer совпадает), группа найдена, сколько участников с подтверждённой почтой и сколько
привяжутся автоматически.

### 4. `AUTH_MODE=mixed`

Пересоздать api, worker и mail-worker (env общий; `deploy.sh` замечает правку `api.env`). Пароль работает у всех,
вход su10 и сверка включены. Администратор matcheck разбирает «Заявки на доступ». Смоук п. 1–4 и 6–9.

### 5. Гейт перед `keycloak`

```bash
docker compose -f infra/docker-compose.prod.yml run --rm matcheck-api \
  tsx scripts/sso-preflight.ts --mode keycloak --gate
```

Нужно:
- успешные входы через su10 и успешные перепроверки у офисных ролей;
- 0 отказов проверки токена (`aud`, `azp`, `sub`);
- связаны все офисные пользователи, работавшие за 30 дней (или осознанный остаток);
- 0 живых сессий со старой сборкой веба за 24 ч.

### 6. `AUTH_MODE=keycloak`

Пересоздать api/worker/mail-worker. Офисные парольные сессии закончатся на ближайшем продлении (≤ 15 мин) — люди
уйдут на вход su10. Планшеты работают. Смоук п. 5 и «пароль офиса → 410».

### 7. Сообщить администратору единого входа

Дату переключения, адрес картинки, результат смоука.

## Смоук

1. Учётке без входов выдать доступ к «Матбаланс» → в «Заявках» она с метками «доступ выдан» и «ещё не входил(а)» —
   сразу по «Проверить доступы» или ≤ 5 мин.
2. Учётке с корпоративной подтверждённой почтой, как у пользователя портала, выдать доступ → «Привязаны
   автоматически»; «Отвязать» работает и не возвращается после повторной выдачи доступа.
3. «Создать пользователя» по заявке → вход через общую страницу (слева картинка) → своя роль.
4. С витрины su10 открыть «Матбаланс» → вход без пароля.
5. Отозвать доступ → ≤ 5 мин «Нет доступа», сессия погашена.
6. Выдать и сразу отозвать доступ → после «Проверить доступы» заявка исчезла.
7. «Выйти» → `/login`, повторный вход просит пароль su10. «Выйти» при выключенной сети → «Выход не завершён», в su10
   не уходит.
8. В журнале API раз в 5 мин — строка «SSO: сверка группы» с числами.
9. Аварийный доступ: пользователю, созданному из заявки, задать пароль («Задать пароль», режим `mixed`) → вход по
   паролю.

Плюс: инспектор с планшета входит и синхронизируется; офисная учётка с планшета → «Не удалось войти» (410); 1С
получает токен; «Пользователь планшета» входит по ссылке на пароль.

## Откат

**Режима** — `AUTH_MODE=mixed` (или `password`) и пересоздание api/worker/mail-worker. Таблицы и привязки остаются.
В `password` SSO-сессии гасятся на продлении, люди входят паролем; у созданных из заявок пароля нет — сначала задать
им пароль (п. 9 смоука), поэтому основной откат — `mixed`.

**Кода API или миграции `0162`** — строго по порядку:
1. `AUTH_MODE=password`, пересоздание api/worker/mail-worker — вход su10 закрыт, начатые callback завершены.
2. Погасить SSO-сессии (иначе старый код продлевал бы их как парольные, без Keycloak):
   ```bash
   docker compose -f infra/docker-compose.prod.yml run --rm matcheck-api tsx scripts/sso-revoke-sessions.ts --yes
   ```
3. Убедиться, что живых SSO-сессий 0 (скрипт печатает «осталось живых SSO-сессий: 0»).
4. Сохранить привязки и решения:
   `pg_dump … -t identity_links -t identity_requests -t identity_autolink_blocks > /srv/matcheck/backups/sso-$(date +%F).sql`.
5. Только затем revert / `0162_down.sql`.

**Веба** — только если сломан сам веб. Старый веб читает лишь общую базу браузера `matcheck`; неотправленные правки в
базах пользователей (`matcheck:u:<id>`) не теряются, а ждут возврата нового веба.

## Аварийный доступ (su10 недоступен)

`AUTH_MODE=mixed` → офис входит паролем matcheck. Людям, созданным из заявок (случайный пароль), администратор задаёт
пароль кнопкой «Задать пароль» (в `mixed` разрешена для всех ролей). Проверяется на шаге 4.

## Частые ошибки

| Симптом | Что проверить |
|---|---|
| `/login?sso_error=oidc_disabled` | режим `password` |
| `/login?sso_error=config`, `/health` → `sso: misconfigured` | `docker compose … logs matcheck-api \| grep 'SSO:'` — причины без значений; preflight |
| `/login?sso_error=idp_unavailable` | доступ до `auth.su10.ru` изнутри контейнера (preflight, discovery) |
| `/login?sso_error=login_failed` | `auth_events` `sso_login_failed`, `meta.reason`: `token_invalid` (часто нет `aud` с `matcheck`), `azp_mismatch`, `sub_not_uuid`, `exchange_failed` |
| `/login?sso_error=state` | вход завершён в другой вкладке или устарел (> 10 мин) — «Войти» ещё раз |
| «Нет доступа» после входа | у учётки нет роли `access` (доступ не выдан или отозван) |
| Заявки не появляются | `KC_ADMIN_*`, имя группы `KC_ACCESS_GROUP`; кнопка «Проверить доступы» → 409/503 с текстом |
| `/health` → `sso: misconfigured` после работы | Keycloak отклонил секрет клиента (`invalid_client`) — перевыпущен секрет |
