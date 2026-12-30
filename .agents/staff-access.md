# AC-10: вход сотрудников и управление доступом

Реализация [#53](https://github.com/logos722/store-new-backNode/issues/53) по
[admin v1](contracts/admin-catalog-admin-v1.md). Buyer `/api/auth` и frontend flag
не включаются. Коллекции `staff_accounts` и `staff_sessions` отдельны от `users`;
совпадающий email не связывает учётные записи и не переносит роли.

## HTTP и расширение admin API

- POST `/api/admin/session`: только `{email,password}`, без query/roles/actor.
  Email — trim+lowercase без provider-specific преобразований, как B-13.
  Неизвестный/blocked сотрудник и неверный пароль получают одинаковый 401.
  Отдельный process-local limit: 10 попыток/IP/мин, 429 JSON + Retry-After.
- GET `/api/admin/me`: cookie → текущий staff → ограниченный DTO
  `{contractVersion:1,user:{id,name,role},expiresAt,csrfToken}`.
- DELETE `/api/admin/session`: cookie + Origin + X-CSRF-Token → удаление серверной
  сессии, удаление cookie с теми же Path/SameSite/Secure, 204.
- Все ответы private,no-store и noindex. Ошибки — `{error:{code,message}}`.
  Неверный JSON — 400, login body >4kb — 413, storage error — 503 без деталей БД.

Opaque cookie — 32 случайных байта, в Mongo только SHA-256 digest. CSRF token —
отдельные 32 случайных байта, привязан к session; GET me позволяет восстановить
его после reload. Сессия живёт ровно до expiresAt, максимум 8 часов без sliding.
TTL index очищает записи позже; middleware сам проверяет expiresAt до доступа.
Logout отзывает текущую сессию; CLI reset/block/unblock/revoke повышает
sessionVersion и отзывает все прежние сессии сотрудника. Unblock не оживляет старые.
Даже сессия, созданная конкурирующим login со старой версией, не проходит middleware.
Уже допущенная операция не отменяется блокировкой задним числом.

**Все будущие admin routers монтировать внутри `routes/admin.routes.js` после
`router.use(requireStaff, requireStaffCsrf)` и до fallback 404.** Не монтировать
их отдельно в app.js. Boundary каждый раз читает текущие active/role/sessionVersion
из БД; buyer Bearer JWT игнорируется. Общий JSON parser (256kb) стоит после
проверки сессии/CSRF, до будущих handlers; для multipart нужен отдельный parser
в профильном router. Staff и admin имеют одинаковые права каталога:
редактирование, публикация, apply, media. Управления пользователями по HTTP нет.
AC-04 подключает [categories/attribute-definitions](catalog-references.md) за этой
границей. Остальные catalog/media/import endpoints реализуются отдельными
AC-задачами; тесты AC-10 проверяют также общую границу будущих путей.

## Cookie, Origin и Nginx

`PUBLIC_URL` должен содержать один origin витрины (scheme + host + optional port),
без path/query/credentials. Отсутствующий/чужой/null Origin на login и mutations
отклоняется, как и Sec-Fetch-Site, отличный от same-origin. Origin сравнивается
с конфигурацией, а не с недоверенным Host/X-Forwarded-Host. CSRF передаётся только
заголовком `X-CSRF-Token`. CORS для admin не включён.

В `NODE_ENV=production` (также в неизвестном/неустановленном режиме) обязательны
HTTPS и cookie `__Secure-gelion-staff`, HttpOnly, Secure, SameSite=Lax,
Path=/api/admin, без Domain. Только явные development/test разрешают HTTP и
`gelion-staff` без Secure. `JWT_SECRET/JWT_EXPIRES_IN` staff API не использует.

Production `deploy/nginx/https.conf`: `/api/` идёт напрямую на Express без изменения
URI; Nginx по умолчанию передаёт Cookie/Origin/X-CSRF-Token и Set-Cookie обратно,
proxy cache не задан. `X-Forwarded-Proto=$scheme` перезаписывается; app доверяет
только loopback/фиксированному gateway. Менять trust proxy на true не требуется.
Maintenance 503 от Nginx находится вне JSON ошибок Express.

Локальный frontend proxy для AC-13 должен сохранять Cookie, Set-Cookie, Origin,
X-CSRF-Token, статусы и no-store; не переписывать Origin на серверный адрес.
Выставить backend PUBLIC_URL в browser origin (`http://localhost:3000`),
NODE_ENV=development. Не выдавать HTTP локальный режим за проверку Secure cookie.
Frontend checkout этой задачей не изменяется.

Перед выпуском на целевом HTTPS стенде через настоящий Nginx проверить в браузере:

1. Login с same-origin JSON → 200; Secure/HttpOnly/SameSite/Path у cookie;
   нет session secret в JSON/localStorage/URL; no-store.
2. Reload → GET me с cookie, тот же expiresAt и CSRF token.
3. Mutation без/с чужим CSRF или Origin → 403; правильная → доступ для staff/admin.
4. Logout → 204, cookie удалена; повтор старой cookie → 401.
5. CLI block/reset → старая cookie 401; customer JWT без cookie → 401.
6. После 8 часов → 401 независимо от фонового TTL cleanup. Проверить headers
   на редиректах и `www` (канонический origin — без www).

Это процедура приёмки, а не утверждение о проведённом production smoke.
Локальный HTTP-тест моделирует доверенный HTTPS proxy; Docker/VPS не затрагиваются.

## Контролируемая CLI

Требуется оператор с доступом к серверу/контейнеру и целевой Mongo-конфигурации.
Не исполнять эти команды на настоящей БД для проверки кода. Тесты поднимают свою
Mongo на случайном loopback порту, не используют реальный MONGO_URI.

Локально: `node scripts/staff-access.cjs --help`. На сервере из `/opt/gelion`:

```bash
docker compose --env-file images.env exec backend node scripts/staff-access.cjs bootstrap --email admin@example.invalid --name Admin --confirm
docker compose --env-file images.env exec backend node scripts/staff-access.cjs create --actor admin@example.invalid --email editor@example.invalid --name Editor --role staff --confirm
docker compose --env-file images.env exec backend node scripts/staff-access.cjs reset-password --actor admin@example.invalid --email editor@example.invalid --confirm
docker compose --env-file images.env exec backend node scripts/staff-access.cjs block --actor admin@example.invalid --email editor@example.invalid --confirm
docker compose --env-file images.env exec backend node scripts/staff-access.cjs unblock --actor admin@example.invalid --email editor@example.invalid --confirm
docker compose --env-file images.env exec backend node scripts/staff-access.cjs revoke --actor admin@example.invalid --email editor@example.invalid --confirm
```

Не использовать `exec -T`: пароли вводятся только в интерактивном TTY без echo,
не через flags/env/stdin pipe/файлы. CLI не генерирует и не печатает пароли/токены/
хеши/документы/URI. Пароль нового сотрудника вводится дважды, минимум 12 символов,
максимум 72 UTF-8 bytes (bcrypt cost12); передать сотруднику по отдельному
согласованному каналу. Login также ограничен 72 bytes без тихой bcrypt truncation.
Exit 0 — успех, 1 — неверные аргументы/отказ/ошибка доступа или хранилища.

Bootstrap — исключение для первого admin, разрешён только при пустом staff store,
требует --confirm; фиксированный _id не допускает двух первых admin при гонке.
Он создаёт индексы unique email/TTL перед первой записью. Повторный запуск не
перезаписывает admin. Для остальных действий CLI проверяет пароль действующего
active admin и ещё раз его роль/version перед изменением; staff отказывается.
Создание нового admin — `create --role admin`; public registration не участвует.
Нельзя заблокировать самого себя: использовать другого admin. Сброс собственного
пароля разрешён. Target updates используют CAS sessionVersion, конфликт требует
повторного запуска. Ошибка после неопределённого результата БД требует проверки
оператором, не слепого повторного bootstrap/создания.

Новый email не повышает buyer до staff, управление существующими ролями напрямую
через Mongo вне штатного процесса. Recovery при потере всех admin — отдельная
операторская процедура с проверкой доступа/backup; автоматического обхода нет.
