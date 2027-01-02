# Архитектура и связи

AC-24: [матрица приёмки и блокеры запуска](reports/ac24-acceptance.md) связывает
полное ТЗ со сценариями BE/FE/Docker и отдельно отмечает непроверенный внешний
VPS backup/restore. Локальный сквозной fixture использует настоящий 7z, HTTP,
Mongo и опционально собранный Next; его прохождение не включает production reader.

Проверено 2026-12-26 по backend `fbb4c20` и текущему frontend checkout.
Рабочий production и реальные данные не проверялись. Это карта реализации;
планируемые изменения находятся в [backlog](audit/backlog.md).

## Обзор

Один Express-процесс обслуживает API и статические изображения, MongoDB хранит
товары/пользователей/заказы, SMTP доставляет менеджеру письмо с XLSX.
Next.js — отдельный репозиторий/контейнер. Новой платформы документации,
микросервисов или графовой БД для этого масштаба не требуется.

```mermaid
flowchart LR
  Browser[Браузер] --> Nginx
  Nginx -->|страницы| Next[Next.js frontend]
  Nginx -->|API и images| Express
  Next -->|SSR / локальный proxy| Express
  Express --> Mongo[(MongoDB)]
  Express -->|XLSX + SMTP| Manager[Менеджер]
  XML[CommerceML + файлы] --> Import[validate / staging / rename]
  Import --> Mongo
  XML --> Images[public/images / bind mount]
  Express --> Images
```

## HTTP entrypoints

Все routes подключены в `app.js`. Express 5 обрабатывает rejected promises,
но единого JSON error middleware пока нет.

| Mount / route | Обработчик / данные | Потребитель и особенности |
| --- | --- | --- |
| GET /api/categories | category controller → общий catalog reader | `{categories}`; текстовые категории, не UUID групп |
| GET /api/catalog-tree, /api/catalog-filters/:categoryId | Общий pinned reader | [AC-04](catalog-references.md); до persistent cutover 503 |
| /api/admin/categories, /api/admin/attribute-definitions | Staff/CSRF → reference service → CAS registry | [AC-04](catalog-references.md); reference/draft write gate |
| /api/admin/products, /:externalId, /:externalId/preview, /:externalId/publish | Staff/CSRF → editor/storage → draft/published CAS | [AC-12](catalog-editor.md); общий reference gate, protected preview и durable publication intent |
| /api/admin/variant-groups, /:id, /:id/publish, /:id/unpublish | Staff/CSRF → group service → snapshot/claims/intent CAS | [Группы SKU](variant-groups.md); общий reference gate и unique claims; public reader #93 под отдельным flag |
| POST/GET /api/admin/imports, GET /:id, /:id/report, POST /:id/cancel, /:id/review, /:id/recalculate, /:id/apply | Staff/CSRF → private upload/ImportJob/report items → общий executor lease | [Upload](import-uploads.md), [AC-07/08/09 lifecycle, отчёт и apply/recovery](import-jobs.md) |
| GET /api/catalog/:category | catalog controller → общий catalog reader | Legacy `:category` = groupId; page/limit, цены, quantity, categories, sort; `{category,products,page,limit,totalPages,total}` |
| GET /api/product | product.getAll → общий catalog reader | Bounded public array, page/limit и metadata headers; использование frontend не найдено |
| GET /api/product/:id | product.getById | externalId **или** slug; stock=quantity, characteristics частично отсутствуют в схеме |
| POST /api/product | Не опубликован (404) | Запись каталога только через явный XML import; B-01 |
| GET /api/search | search controller → общий catalog reader, normalized prefix | q/query, page/limit; `{query,page,limit,results}`; общий DTO включает stock |
| GET /api/images/image/:path | images controller / filesystem | Controller читает query.path вместо params; B-20 |
| GET /images/* | express.static(public/images) | Основная раздача файлов; Nginx cache 1d |
| POST /api/orders | order controller → Order, ExcelJS, nodemailer | Сохранение предшествует уведомлению |
| POST /api/auth/register, /login | auth controller → User, bcrypt, JWT | Публичные; rate limit; frontend login скрыт flag |
| GET /api/auth/me | JWT middleware → User select(-password) | Проверка токена; роли не применяются к записи товаров |
| POST/DELETE /api/admin/session, GET /api/admin/me | Staff/StaffSession → общая staff/CSRF boundary | Отдельная cookie session, актуальные роли/version; [AC-10](staff-access.md) |
| GET /health/live, /health/ready | process / mongoose ping | Live не требует БД, ready требует |

API auth/orders имеют process-local rate limits 20/10 в минуту; Nginx добавляет
10/5 в минуту для своих location. Это не распределённый limiter. JSON body — 256kb.
Nginx `/api/web-vitals` направляет в Next отдельно от общего `/api/`.

## Каталог, поиск и импорт

Планируемый переход к постоянному редакторскому каталогу: [AC-01](plans/admin-catalog.md),
[public contract v1](contracts/admin-catalog-public-v1.md),
[admin contract v1](contracts/admin-catalog-admin-v1.md). Это спецификация для
AC-02…24, а не описание работающих endpoints/миграции. Текущий поток ниже остаётся
действующим до согласованного BE/FE cutover; production в AC-01 не проверялся.

AC-02 добавляет отключённое от HTTP [постоянное хранилище](catalog-storage.md):
ProductCard — второй view products с draft/published/revision, product_erp,
catalog_state, import_jobs и registry общего пространства ID/slug. Индексы создаются
только явным maintenance шагом после collision preflight; legacy поля и URL
не мигрируются автоматически. Старый replacement отказывает при schemaVersion>=2.
AC-04 добавляет [справочники, adapter и tree/filters](catalog-references.md):
атомарный registry, строгие значения и общий durable write gate с draft writer.
AC-12 добавляет [редактор](catalog-editor.md): save/publish используют тот же gate,
publish сохраняет content/revision/invalidation одной CAS. AC-11 добавляет [media](catalog-media.md);
новый публичный режим не включён.
AC-03 подключает [общий reader](catalog-reader.md) ко всем public handlers и новому
заказу. Default остаётся legacy, но bounded DTO и visibility исключают документы
новой схемы из legacy выдач. Persistent reader с pinned activeImportId реализован
и проверен изолированно; reference/media adapters AC-04/11 готовы, включение нового
контракта до готовности FE/AC-09/23 закрыты. Миграция и ERP switch не выполнялись.

После B-08 catalog/search используют utils/queryParameters.js: query validation
до БД, bounded pagination и стабильные tie-breaker externalId/_id.
Лимиты и сохранённая семантика пустой категории: [query contract](query-contract.md).

Product хранит externalId(unique), name/fullName, slug(index), groupId, category,
price/currency/unit/unitCode, quantity/inStock, weight/description/image и поля
name_search/fullName_search. `normalizeRu` обрезает пробелы, приводит к нижнему
регистру и заменяет ё на е. Поиск — prefix по двум полям; это не полнотекстовый поиск.

`pre(save)` и `pre(findOneAndUpdate)` поддерживают поисковые поля лишь для своих
операций; update hook смотрит `$set`. Bulk-пути сами отвечают за производные поля.
Индекс `{category,inStock,price}` не совпадает с основным фильтром groupId/quantity;
его полезность требует explain на репрезентативной тестовой БД.

AC-05: `seed-from-xml.js` читает data/import.xml и offers.xml целиком через общий
`services/commerceml.js`: [строгая ERP-проверка и интерфейс для admin worker](commerceml.md).
`--validate-only` требует явный priceTypeId, проверяет оба полных XML и связи offers,
не загружает Mongo и не требует фото. AC-22 полностью отключает `--replace-catalog`
и старый host wrapper до IO; изменения ERP выполняются через staff job/review/apply.
По решению пользователя 31.12.2026 missing/negative quantity нормализуется в 0,
missing price — в null, с warnings отчёта. ERP row без цены остаётся в снимке;
public/preview возвращают PRICE_MISSING и запрещают новый заказ до следующей
корректной цены. Реальные нули, ERP disappearance и invalid data различаются.

AC-06 добавляет [приватный upload 7z](import-uploads.md): оглавление и фактические
квоты, cleanup до DB insert, checksum и uploaded job. Общий extractor поддерживает
два XML в корне либо внутри `1cbitrix/`, выбирая единственный root по manifest.
upload и worker извлекают только XML после проверки всех entries и общих квот.
Это исключает повторную распаковку каждого фото solid-архива; gallery импорт ERP не меняет.
Worker использует тот же root при каждой повторной подготовке. AC-07 добавляет
[устойчивую подготовку](import-jobs.md): opt-in main worker, global Mongo lease,
heartbeat/fencing, parser thread, restart/shutdown и post-switch recovery primitive,
историю/GET/cancel. AC-08 сохраняет построчный diff/prepared rows, base/version,
review actor и stale/recalculate, не меняя публичный каталог. AC-09 добавляет apply:
проверенный immutable ERP snapshot → новые draft-only карточки → fenced CAS указателя
по baseImportId → durable job result. Общий lease и монотонный fence защищают switch,
recovery завершается до следующего применения; старый applied повторяется по job.
Контент и прежние ERP snapshots сохраняются; [AC-20 backend](plans/ac-20-backend-handoff.md)
подтверждает durable invalidation при политике no-store и повторяет после restart.
Main-only consumer не меняет бизнес-операции; staff GET `/api/admin/catalog-freshness`
показывает pending counts. Frontend refetch/отключение кэшей и сквозная приёмка ещё нужны.
[AC-21](upload-infrastructure.md) поставляет utility/mounts/Nginx и preflight.
До настройки upload закрыт 503; production writers ждут backup AC-22,
worker по умолчанию выключен.

[AC-22](catalog-maintenance.md): backend удерживает shared host flock весь lifetime;
backup/cleanup под maintenance останавливают его и получают exclusive lock, включая
завершение pinned readers. Backup замораживает Mongo writes через fsyncLock,
сохраняет всю БД и images/xml/uploads/media с manifest; drill запускает isolated app,
сверяет хеши, индексы и ссылки. Offline retention сохраняет active/previous, jobs и
draft/published assets. Выпуск image/timer/внешняя production копия не подтверждены.

[AC-23](catalog-migration.md): offline initial migration обновляет legacy products
на месте по явному category/media плану, сохраняет ID/URL/поля и публикует существующие
товары. Durable журнал обеспечивает retry, initial ERP выбирается после полной сверки.
CLI принимает только отдельную loopback ac23_* БД. Runtime CATALOG_READER_MODE
по умолчанию legacy; explicit persistent требует completed migration и одновременно
переключает public handlers и новые orders. Реальная каталожная репетиция и restore
выполнены; production cutover не запускался. Результаты/порядок/откат — в AC-23.

`rebuild-search-fields.js` обходит текущие товары cursor/bulkWrite партиями 1000;
это изменяющая БД миграция, не диагностика. Перед запуском нужна конкретная среда
и процедура восстановления. `deploy/bin/import.sh` делает off-site backup,
validate-only, maintenance, остановку backend и replacement.

## Заказ и уведомление

```mermaid
sequenceDiagram
  participant C as Клиент
  participant E as Express
  participant M as MongoDB
  participant S as SMTP
  C->>E: Idempotency-Key + items id/quantity + customerInfo
  E->>E: validate / replay lookup / pinned catalog snapshot / server total
  E->>M: Order.save + pending notification (unique key)
  M-->>E: orderId
  E-->>C: 201 + orderId + server items/total + notification status
  E->>M: Worker: atomic lease / retry
  E->>S: письмо менеджеру + XLSX из сохранённого снимка
```

Вход items id/quantity, общий catalog reader определяет сохранённый snapshot и сумму
в RUB. Новый заказ использует один pin для всех позиций; default пока legacy,
persistent выбирает published + зафиксированный ERP importId. Draft/unknown,
ERP missing и некорректные ERP данные отклоняются до сохранения всего заказа;
явный canPurchase=false запрещает новую заявку. Replay/lookup не читают каталог.
Согласие принимается только как true, сохраняются факт и серверное время.
Недостаточный/неизвестный stock допускается с явным статусом как заявка менеджеру;
неизвестный товар отклоняется. Резервирования и оплаты нет.
В persistent режиме stock=0/превышение дают on_request без обрезания requested
quantity; неизвестный stock — только совместимость legacy/исторических заказов.

Обязательный Idempotency-Key UUID v4: partial unique index и fingerprint запроса.
Replay возвращает прежний заказ, другой payload — 409. GET /api/orders/result
с ключом в заголовке возвращает результат без контактов. Worker запускается только
в main, отправляет pending/retry с lease и восстанавливает expired sending.
Пять попыток на цикл, затем failed. CLI scripts/order-notifications.cjs показывает counts/stale и выдаёт failed новый бюджет без нового заказа. Доставка SMTP at least once; повтор письма не создаёт заказ. Исторические заказы
без notification state не рассылаются автоматически. Подробный DTO, округление,
rollout/rollback и проверки — [orders-contract.md](orders-contract.md).
Frontend checkout — C:/store-new, ветка fix/a-03-a-04; путь не runtime зависимость.

## Авторизация и неиспользуемые возможности

User хранит normalized email(unique), bcrypt password, name, roles(default user).
Register/login проверяют validationResult до IO (B-13). JWT middleware
проверяет Bearer и подпись, записывает payload в req.user; применяется только к me. Публичный POST товара удалён;
HTTP-создание не поддерживается независимо от роли JWT.
JWT_SECRET/JWT_EXPIRES_IN читаются из env, сессии/refresh/recovery отсутствуют.
Frontend IS_AUTH_ENABLED=false скрывает вход; backend endpoints остаются доступны.

AC-10 добавляет отдельные staff_accounts/staff_sessions и cookie API `/api/admin`:
сессии до 8 часов, CSRF/Origin, актуальные active/role/sessionVersion. Buyer auth
не меняется. Admin CLI создаёт сотрудников/сбрасывает пароль/блокирует и отзывает
сессии; [поток, CLI и Nginx-проверка](staff-access.md). Все будущие admin routers
подключаются после общей защиты в routes/admin.routes.js; HTTP users UI отсутствует.

Мультивыбор categories уже поддержан `$in`, но frontend flag выключен. Это кандидат
на полезное применение после сквозной проверки, не автоматически готовая фича.
`getPublicUrl`/`stripQueryParams` экспортированы без найденных callers;
image helper endpoint не используется найденным frontend-кодом. Текущие сведения
не исключают сторонних клиентов — перед удалением проверить их отдельно.

## Инфраструктура и эксплуатация

Compose: frontend:3000 и backend:5000 опубликованы только на loopback; Mongo
доступна в internal database network. Backend состоит в application+database.
Nginx на хосте перезаписывает X-Forwarded-For; gateway 172.30.55.1 и loopback
доверены в Express. Менять subnet/trust proxy нужно согласованно.
Контейнер backend — непривилегированный node, cap_drop ALL, read-only bind mounts
images/xml и приватные read/write uploads/media с UID1000. Есть storage preflight,
init, shutdown grace 30s, лимит backend 1536m, healthchecks и rotation container logs.

CI: npm ci → production audit → validate → mocked deploy tests → shellcheck/bash -n
→ Compose config → Docker build/liveness → изолированные Nginx upload/persistence
checks AC-21. Push master публикует GHCR digest и
деплоит через verified SSH forced command; PR публикацию/деплой не запускает.
`deploy.sh` разрешает только frontend/backend + digest, использует общий flock,
проверяет health/categories и откатывает image env при неуспехе. Изменение кода
не означает деплой; отдельная инфраструктура копируется на VPS по runbook.

Backup: maintenance + stop backend + exclusive writer flock + Mongo fsyncLock →
mongodump + images/xml/uploads/media + manifest + images.env → unlock/start backend →
encrypted restic, retention/check. Общий lock согласует backup/cleanup/deploy.
Restore drill поднимает изолированные Mongo/app в internal network без host ports,
проверяет hashes/indexes/files/references и catalog reader. Конфигурация/секреты требуют
отдельного источника восстановления. systemd проверяет disk/TLS/backup age и health;
GitHub monitor — опциональный внешний health/TLS check с переходом к failure.
Для скачанного restic tar есть отдельный `restore-downloaded-backup.sh`: проверка
извлечённого offline repository, новый Mongo/app и HTTP/hash drill; source manifest
обязателен для заявления исходной полноты AC-22, legacy копии имеют явные ограничения.
Обновление старого VPS выполняет `upgrade-backup.sh` по runbook: проверка baseline,
добавление writer lock без смены image, откат конфигурации при ошибке установки и
первый полный backup. Timer остаётся выключенным до restore скачанной новой копии.
Перед production migration `prepare-catalog-cutover.sh` выполняет read-only plan/config
preflight на текущем backend; offline apply wrapper и reader switch — отдельный этап.
Этот этап выполняет `catalog-cutover.sh`: fresh backup, оба locks, offline migrate/
verify, persistent reader и HTTP smoke. Успех сохраняет maintenance/worker=false;
продолжение journal допускается только через явный resume того же private work.

## Карта влияния изменений

После frontend acceptance open-catalog.sh активирует import worker и открывает API
с сохранением current persistent reader/data. Неудачное открытие восстанавливает
только worker configuration и maintenance; DB/files не возвращаются из старого dump.

Frontend release во время maintenance проверяется по loopback health и ожидаемому
публичному API 503. Backend release в maintenance блокируется; публичные внешние
проверки сохраняются для обычного deploy. Helpers/rollback описаны в runbook.

| Изменение | Что сверять вместе |
| --- | --- |
| Product schema / indexes | XML staging, rebuild script, controllers DTO, frontend product/catalog/search |
| slug / groupId / category | Import, lookup, SSR URLs/breadcrumbs, фильтры, старые ссылки |
| Order DTO / totals / retry | Order model, Excel/SMTP, frontend checkout и orders-contract |
| JWT / roles | Auth routes/controllers/middleware, запись товаров, frontend flag |
| Public image URL | IMAGE_HOST/PUBLIC_URL, static mount, Next image config, поисковый DTO |
| Сеть / rate limits | Compose gateway, Nginx forwarding/location, trust proxy |
| Env / Node / dependencies | .nvmrc, package-lock, Docker, workflow, runbook, validate |
| Backup / replacement | Shared lock, maintenance, mounts, индексы, restore drill |

## Auth input B-13

Register/login применяют единый trim+lowercase email и validators до IO.
Duplicate key контролируется независимо от precheck; login проверяет JWT config
до User.findOne. Ограничения/ошибки/совместимость описаны в auth-access skill.
