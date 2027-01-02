---
name: catalog-import
description: Изменять backend каталога, товара, поиска, изображений и CommerceML импорта с учётом Mongo индексов, производных полей и frontend DTO.
---

# Каталог и импорт

AC-24: [приёмка и checklist запуска](../../reports/ac24-acceptance.md).
Текущая [подготовка cutover](../../reports/ac24-cutover-preparation.md) отделена
от исторического evidence. Read-only prepare-catalog-cutover.sh сверяет утверждённый
план с production и показывает missing settings; migrateCatalog не вызывает.
Отдельный `catalog-cutover.sh --apply` по runbook выполняет offline перенос с
backup/обоими locks, фиксированными plan/source/image и HTTP verify, оставляя
maintenance и worker=false. `--resume WORK` продолжает тот же journal; production
применение и последующее открытие требуют отдельных решений владельца.
`test/catalog-acceptance.integration.test.cjs` при MONGOD_BINARY/TEST_7Z_PATH
проверяет полный HTTP import/edit/publish/repeat и 3000 rows/три staff sessions.
Опциональный AC24_BROWSER_FRONTEND_ROOT запускает собранный Next на одноразовой
БД; завершать созданием напечатанного stopFile. Реальный XML и внешний restore
остаются отдельными критериями, не заменять их synthetic fixture.

Начни с соответствующего потока в [архитектуре](../../architecture.md).
Для проектирования групповых товаров см. [расширение Product v1](../../contracts/product-variants-v1.md)
и [карту изменений соседних потоков](../../reports/product-variants-analysis.md).
Связь: XML → Product → controllers → frontend. У schema, импорта и API разные
обязанности; не изменяй один слой, предполагая автоматическую синхронизацию остальных.

Для задач AC-xx сначала прочитай [план AC-01](../../plans/admin-catalog.md) и
связанные public/admin v1 контракты. Это целевая спецификация, не реализованный
API: сверяй состояние зависимостей с GitHub и кодом. Вопросы типа цены 1С,
нулевой цены, mapping категорий и legacy slug нужно разрешить до затронутой
реализации. Миграция и production cutover требуют отдельного запроса; не запускай
старый replacement после появления постоянного редакторского контента.

AC-02: [storage schemaVersion=2 и порядок индексов](../../catalog-storage.md).
AC-12 подключает draft/publish к защищённому HTTP. AC-03 подключает
[общий reader](../../catalog-reader.md): default legacy исключает документы новой
схемы, raw getAll стал bounded DTO. Persistent режим проверен с fixture adapter;
Production references AC-04 реализованы: [registry/adapter/tree/filters](../../catalog-references.md),
media stages AC-11 подключены: [storage/upload/delivery](../../catalog-media.md).
Coordinated cutover ещё не выполнен. Не включай
draft writers/миграцию на рабочей БД до готовности всего перехода. Меняй composition
reader одновременно для public handlers и нового заказа; replay должен остаться до pin.
ProductCard обновляет ту же products на месте, ERP отдельно; повторный импорт
использует setOnInsert, а не replacement. Подготовка unique slug/registry требует
preflight и остановленных writers. Не запускай её автоматически при app import.

Категории/definitions и draft mutations используют `withReferenceWrite`; AC-12
публикует внутри этого же durable gate. Lock не истекает: crash recovery только
при остановленных writers по catalog-references.md. Reference mutations сохраняют
pending invalidation вместе с registry; [AC-20 backend](../../plans/ac-20-backend-handoff.md)
поглощает intent с CAS по version. Main-only consumer повторяет pending после сбоя;
staff GET `/api/admin/catalog-freshness` показывает counts. complete относится к
серверной no-store политике, а не к обновлению всех браузеров; FE refetch ещё нужен.
Не удаляй aliases/legacy mappings. Публичные media URLs формирует общий adapter
только из published gallery; preview остаётся staff-only. Перед AC-12 publish
вызывай validateGallery(externalId, draft.gallery) внутри withReferenceWrite.
Не удаляй media автоматически при ERP import/replacement; cleanup отдельно AC-22.

AC-12 подключает [editor API](../../catalog-editor.md) после staff/CSRF boundary.
Группы SKU #92 используют [отдельный документ и staff API](../../variant-groups.md):
snapshot/claims/intent меняются одним CAS; unique claims готовится явным storage
maintenance. Publish группы и перенос категории SKU проверяются в общем reference
gate; draft сохраняет прежний published. #93 добавляет public reader/DTO групп:
CATALOG_VARIANTS_ENABLED=true включает их только в persistent mode после выпуска
обеих частей frontend. Pin захватывает опубликованные группы и их version одним
чтением; ERP всех вариантов использует тот же activeImportId. Catalog/search/tree/
facets считают группы, а полный /api/product и orderProducts сохраняют SKU.
Текущий frontend sitemap ещё читает catalog: до включения flag перевести его на
полный SKU feed. Подробности и ограничения — в variant-groups.md.
Точные draft JSON types проверяются до IO, reference/media validity — внутри gate.
Publish сохраняет published и publicationInvalidation одной CAS; AC-20 подтверждает
intent по published.revision, оставляя поле complete, без повторного publish.
Public token включает точную сумму этих published revisions; save его не меняет.
Preview допускает неполный draft и использует только защищённые media URLs.

## Идентификаторы и DTO

- externalId — публичный ID товара; Mongo `_id` — внутренний. getById принимает
  также slug; коллизии slug пока возможны. Изменение генерации URL требует миграции
  и сверки frontend SSR/ссылок, а не только нового slug для следующих импортов.
- `/api/catalog/:category` принимает groupId UUID. Product.category — текстовая
  категория для дополнительных фильтров. Frontend slug раздела — третья сущность.
- product/catalog возвращают stock из quantity, поиск stock не выдаёт. Не используй
  default inStock=true как доказательство наличия. При изменении полей сверяй
  actual callers `C:/store-new/src`, а не только исторический frontend backlog.
- Image URLs различаются между endpoints; IMAGE_HOST и PUBLIC_URL имеют разные
  пути использования. Главная раздача — `/images`, helper API сейчас несовместим
  со своим route. Не вводи ещё одну политику URL без сверки потребителей.

## Запросы и данные

Проверяй query scalar/array, границы page/limit, числовые диапазоны и стабильную
сортировку. Для новых query shapes измеряй explain на изолированной тестовой БД.
Обновляй schema indexes и индексирование staging вместе. Не объявляй улучшение
производительности без измерений; отсутствие groupId index — повод измерить, не
доказательство конкретной production latency.

`normalizeRu` поддерживает name_search/fullName_search. Save/findOneAndUpdate hooks
не покрывают все update формы и bulk операции. Native staging.insertMany обходит
Mongoose hooks: импорт заполняет производные поля явно; rebuild script тоже пишет их явно.

## Изменение импорта

AC-05: [общий CommerceML parser и строгий ERP v1](../../commerceml.md).
CLI и будущий admin worker используют `services/commerceml.js`; не дублируй правила.
`--validate-only` проверяет оба полных XML без Mongo и без image files; явный
priceTypeId обязателен. Для fixtures используй временный cwd с data/import.xml,
offers.xml; public/images нужен только legacy replacement. Покрой singleton/array,
optional fields, duplicate IDs, missing/zero/ambiguous price, offers и partial export.
XML Картинка не входит в ERP rows и не управляет gallery.
Upload/worker извлекают только XML, проверяя весь manifest и общий expanded budget;
общий extractor сохраняет полный default-режим. Не возвращай пофайловую распаковку
всех изображений solid-архива в путь ERP: она повторно декомпрессирует одни блоки.
Legacy replacement отключён AC-22, включая проверку schema/image paths этого CLI-пути.
Решение 31.12.2026: отсутствующее/пустое или отрицательное количество → 0 с
QUANTITY_MISSING/QUANTITY_NEGATIVE; отсутствующая цена → null с PRICE_MISSING.
Не пропускай такую ERP row и не подставляй старую цену: published карточка остаётся,
но canPurchase=false до появления цены. Явно переданные неверные price/type/currency
и malformed quantity остаются errors. Storage/apply допускают только явный null
price, quantity на этих границах уже finite >=0.

AC-06: [приватный upload 7z, конфигурация и cleanup](../../import-uploads.md).
POST `/api/admin/imports` подключён после staff/CSRF, до JSON parser; только один
multipart file, без query. Используй общий import-archive для listing/extraction,
не разрешай 7z самому создавать paths/links. Допускаются XML в корне или в одной
папке 1cbitrix; import_files optional внутри того же root. Смешанные roots запрещены.
Не добавляй отдельный поиск XML в worker: используй root, возвращённый extractor.
Файлы/checksum/server actor сохраняются
до uploaded job; HTTP DTO без storage keys. При неоднозначном DB insert квитанция
и файлы остаются для reconciliation, не удаляй их как обычную ошибку upload.
TEST_7Z_PATH включает реальные fixtures. AC-07: [lifecycle worker](../../import-jobs.md),
GET/history/cancel, main-only opt-in IMPORT_WORKER_ENABLED, global Mongo lease и
fencing job writes; archive checksum/re-extraction per attempt, parser thread с abort.
AC-08: durable report items/prepared rows, base/version, actor review и recalculate —
в том же [потоке](../../import-jobs.md). canApply — динамическое предусловие для actor,
не разрешение обходить AC-09. AC-09 реализует POST apply: под общим executor lease
повторяет assertReviewedReport/checksum, проверяет rows/count/unique indexes и CAS
switch по baseImportId. catalog_state recovery выполняется до нового switch;
монотонный import_leases.fence закреплён в самом switch document с server-time
deadline. Не удалять/reset lease sequence при живых writers. Новый importId каждой
попытки, majority ERP и draft-only setOnInsert сохраняют контент/URL. Повтор applied
читает job result даже после следующих switches. Не применять rows orphan/старой
reportVersion, не включать persistent reader автоматически. Invalidation остаётся
pending (AC-20), старые snapshots/placeholder cards сохраняются для AC-22/23.
Не удаляй файлы cancelled/orphan jobs автоматически: retention/host lock — AC-22,
production delivery — [AC-21](../../upload-infrastructure.md). Перед внешними
maintenance writers останови все workers. Production writers не включать до
согласованного backup uploads/media и maintenance AC-22.

AC-22 полностью отключает `--replace-catalog` и старый wrapper до IO; validate-only
остаётся без Mongo. [Maintenance](../../catalog-maintenance.md) описывает shared
host flock lifetime backend, согласованный backup/drill и offline cleanup. Внешние
CLI обязаны соблюдать оба host locks. Обычная проверка не разрешает rebuild/restore
на реальной БД. ERP rollback — новая загрузка/review/apply исходного полного архива,
release rollback не переключает ERP. См. [deploy-recovery](../deploy-recovery/SKILL.md).

## Query после B-08

AC-23: [initial migration/rehearsal](../../catalog-migration.md) требует явный план
категорий/фото и isolated loopback ac23_* БД. Не угадывать mapping 18 категорий или
тип цены; сохранить оба фото реального образца и legacy weight с явной единицей.
Журнал хранит исходные карточки/asset IDs для retry. CATALOG_READER_MODE=persistent
переключает public и новые orders вместе, требует complete migration; default legacy.
Наличие CLI/tests не подтверждает реальную репетицию или production cutover.

Catalog/search валидируют scalar query до БД; repeated categories — ограниченный
список, остальные повторы дают 400. Лимиты и пустые страницы:
[контракт query](../../query-contract.md). Сортировка всегда содержит externalId
и _id как tie-breaker. Не повышать лимиты под нового потребителя без проверки
нагрузки; сохранён лимит sitemap 5000. HTTP fixtures и отдельная Mongo suite
проверяют rejects до БД и соседние страницы без дублей.
