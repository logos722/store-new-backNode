# AC-23: начальная миграция и репетиция

Issue [#66](https://github.com/logos722/store-new-backNode/issues/66).
Реализованы offline мигратор, перенос legacy изображений, экспорт каталога без
заказов/секретов и проверки на fixtures. Получена и проверена
[реальная каталожная копия](reports/ac23-production-inventory.md): два миграционных
прохода, HTTP/FE module smoke и mongodump/mongorestore с отдельным приложением
выполнены. Решения по категориям и отсутствующим ценам подтверждены владельцем.
Production cutover и внешний restic restore не выполнялись.

## Границы

`scripts/catalog-migration.cjs` не загружает dotenv и не использует `MONGO_URI`.
Единственный адрес — `AC23_MONGO_URI=mongodb://127.0.0.1:PORT/ac23_NAME`, без credentials,
query, DNS и нескольких hosts. Это отдельный локальный mongod без рабочих данных,
с выключенным TTL; не SSH tunnel в production. CLI не выполняет cutover рабочей БД.
`apply` дополнительно требует `AC23_OFFLINE=true`: приложение, workers и любые CLI
этой копии должны быть остановлены. Mongo reference gate сериализует миграторы;
после hard kill его recovery допустим только при подтверждённо остановленных writers.

Все roots — отдельные реальные каталоги без symlinks. `media` должен находиться
вне checkout для HTTP delivery. Отчёт создаётся через `wx`/0600: новый путь для
каждой команды, существующее доказательство не перезаписывается. Подробный inventory,
исходный экспорт, план и данные хранятся приватно вне Git; в stdout только итог/counts.
Не публиковать реальные dumps, URI и контакты из заказов.

## Получение реальных исходных данных

Production exporter — самостоятельный `scripts/export-catalog-rehearsal.cjs`,
совместимый с прежним backend image. Он читает **только products**, их индексы,
версии Node/Mongo и images/XML. Не читает orders, staff, env-файлы. В NDJSON сохраняются
точные BSON `_id`/Date и bytes файлов, SHA-256 и обязательный завершающий manifest.
Пределы: 3000 товаров, 10000 файлов, 10 МиБ на файл, 1 ГиБ суммарно. Symlinks,
спецфайлы и уже переключённый каталог отклоняются. Ошибка означает неполный экспорт.

`deploy/bin/export-catalog-rehearsal.sh EXPORTER TARGET` запускается оператором
через sudo из проверенного staging. Target обязан быть `catalog.ndjson` рядом с
exporter и отсутствовать. Скрипт берёт `/run/lock/gelion.lock`, отказывает при
maintenance и через текущий backend выполняет read-only Node exporter. Приложение
не останавливается, конфигурация/БД не меняются. Hash products сверяется повторно
в конце; для гарантированного cutover снимка всё равно нужен offline backup AC-22.
Скрипт передаёт ownership экспорта вызывающему sudo пользователю; файл остаётся 0600.
Проверять SHA-256 staging перед sudo, затем экспорта после scp. Дополнительно wrapper
копирует exporter в root-only temporary file и сравнивает его с закреплённым SHA-256;
в контейнер передаётся только проверенная копия. При изменении exporter необходимо
обновить закреплённый hash после ревью; произвольный JS wrapper не принимает.

Экспорт — **каталожная копия для репетиции**, а не backup всей БД и не доказательство
внешнего restore. Согласованный backup/restic/restore приложения — процедура AC-22.

## Репетиция на копии

Создать пустую `ac23_NAME` в отдельном mongod и три пустых private roots images/media/xml.
На Windows использовать Node из `.nvmrc`; `.env` не подключать. Ниже POSIX примеры:

```sh
export AC23_MONGO_URI=mongodb://127.0.0.1:27019/ac23_rehearsal
node scripts/catalog-migration.cjs restore-source --source /private/catalog.ndjson \
  --images /private/copy/images --media /private/copy/media --xml /private/copy/xml \
  --report /private/reports/source.json
node scripts/catalog-migration.cjs inventory --images /private/copy/images \
  --media /private/copy/media --report /private/reports/inventory.json
```

Restore-source требует пустую БД/roots, проверяет terminator и все hashes до insert
products, восстанавливает BSON/индексы и отказывает при повторе в занятый target.
Неполный файл оставляет только частичные файлы, без вставки products; для повторной
попытки нужен новый пустой target. Не удалять старые доказательства автоматически.

На основе inventory/XML и подтверждённого бизнесом дерева подготовить приватный JSON
план. Поля версии 1:

- `id`: стабильный `[a-z0-9-]`, до 60 символов; один initial migration на БД.
- `priceTypeId`: подтверждённый тип цены исходного каталога. Не выбирать первый из XML.
- `allowEmptyCurrencyRUB:true`: только явное подтверждение historical fallback;
  отчёт отдельно считает такие товары. Новые выгрузки подчиняются AC-05.
- `expectedCategoryCount`: подтверждённое число категорий; сверить требование 18
  с реальным деревом. Тестовые 2 категории не являются этой сверкой.
- `categories`: `{id,name,slug,parentId,sortOrder,active,aliases,legacyGroupIds}`.
  Stable ID, case-sensitive slug/alias; `PVC` должен разрешаться в узел с mapping
  `936a16d1-79a7-11e6-ab15-d017c2d57ada`. Для каждого товара ERP group должен быть
  явно сопоставлен его конечному узлу или предку. Mapping не выводится из имени.
- `definitions`: `{id,name,type,unit,options,categoryIds,filterable}` по AC-04.
  Если есть legacy weight, `legacyWeightDefinitionId` указывает number definition
  с подтверждённой единицей; мигратор сохраняет значения, включая 0.
- `products`: ровно все исходные товары, каждый `{externalId,categoryId,attributes,images}`.
  `images` — упорядоченные `{path,sha256,mimeType}` относительно images root.
  Каждое legacy image обязательно присутствует. Дополнительные исторические фото
  из XML включаются явно; они не будут управляться будущим импортом 1С.
- `products[].erpPresent:false`: явное решение не включать историческую позицию
  с неподтверждённой ценой в initial ERP, сохранив published карточку и URL.
  Допустимо только при legacy price=0, quantity=0 и пустой валюте; без этого поля
  сохраняется обычная миграция ERP. Такой товар получает ERP_MISSING, price=null
  и canPurchase=false. Это не правило приёма новых XML: AC-05 по-прежнему отклоняет
  неполную выгрузку. Отчёт считает erpRows/erpMissing отдельно от products.
- `sample:{externalId,images:[PATH_1,PATH_2]}`: реальный контрольный образец с двумя
  разными файлами. Мигратор требует их наличия в gallery и проверяет hashes.

```sh
node scripts/catalog-migration.cjs preflight --plan /private/plan.json \
  --images /private/copy/images --media /private/copy/media --report /private/reports/preflight.json
export AC23_OFFLINE=true
node scripts/catalog-migration.cjs apply --plan /private/plan.json \
  --images /private/copy/images --media /private/copy/media --report /private/reports/run-1.json
node scripts/catalog-migration.cjs apply --plan /private/plan.json \
  --images /private/copy/images --media /private/copy/media --report /private/reports/run-2.json
node scripts/catalog-migration.cjs verify --plan /private/plan.json \
  --images /private/copy/images --media /private/copy/media --report /private/reports/verify.json
```

Preflight читает только данные: коллизии ID/slug, точное покрытие mapping, свойства
ERP, контент/категории/attributes, ссылки/тип MIME/bytes/hash источников. Ошибка
останавливает запись. Полный decode выполняется в отдельном процессе при переносе;
неподдерживаемый/повреждённый файл оставляет миграцию незавершённой и reader закрытым.

## Идемпотентность и переключение

Перед in-place updates создаются `catalog_migrations` и `catalog_migration_items`:
hash плана, исходные product documents, фиксированные asset IDs, actor/time.
Полный backup AC-22 сохраняет их вместе с остальной БД. Они не являются API или
командой автоматического отката и не очищаются обычным retention.

`prepareCatalogStorage` сохраняет старые индексы/ID/slug registry. Каждый legacy
документ обновляется **на месте**, без rename/drop/replace: `_id`, externalId,
slug (включая отсутствие), прежние поля и createdAt сохраняются. Все исходные
видимые legacy товары получают одинаковые draft/published с revision=1.
Строки ERP immutable, initial importId стабилен. Фото нормализуются существующим
decoder AC-11, legacy файлы/URL остаются; новые UUID assets содержат source/output
hashes. Журнал предотвращает создание новых UUID при retry после crash.

Только после всех карточек/assets и точной сверки ERP строк выполняется один CAS
activeImportId. Crash до CAS оставляет указатель null; после CAS до отметки complete
повтор сверяет данные и завершает журнал. Изменённый план или legacy source блокирует
retry. После complete повтор проверяет identity/URL/files и не переписывает новые
draft/published/ERP: последующие редакторские изменения и импорты сохраняются.

`CATALOG_READER_MODE=legacy` — default в `.env.example`. `persistent` явно выбирает
один общий reader для public/catalog/tree/search и новых заказов. Runtime требует
completed migration, корректный state/registry; fallback на legacy отсутствует.
Query/header не переключают режим. Replay сохранённого заказа остаётся до catalog pin.
Изменение переменной требует пересоздания процесса; наличие нового state не включает её.

## Production cutover — только отдельный запрос

Перед подготовкой offline apply wrapper выполнить read-only проверку
`deploy/bin/prepare-catalog-cutover.sh` по разделу AC-24 runbook. Она использует
тот же service inspectMigration и утверждённый приватный план, не ослабляя guard
rehearsal CLI и не выполняя миграцию. Текущие backup/restore evidence и ограничения:
[подготовка AC-24](reports/ac24-cutover-preparation.md).

1. Зафиксировать реальные digests BE/FE, версии Mongo/Node, индексы, counts/hashes,
   категории/aliases, контрольные URL/обе фотографии. Перепроверить версии непосредственно
   перед переходом. AC-21/22: новый image с 7z/preflight, roots, host locks, свежий
   успешный внешний backup и restore drill его snapshot, timer/alerts.
2. Убедиться, что FE AC-17…20 готов. Под общим host flock выставить maintenance,
   закрыть checkout и admin writes, остановить backend/workers и дождаться exclusive
   writers.lock. Проверить отсутствие сторонних CLI/реплик. Legacy replacement
   уже отключён AC-22; не откатывать image к binary с этим путём.
3. Новый согласованный backup и финальный preflight по утверждённому плану.
   Вызов service миграции на рабочей БД требует отдельно подготовленного и
   отревьюенного host wrapper с обоими locks: rehearsal CLI намеренно не принимает
   production URI. Не обходить guard переименованием БД или SSH tunnel.
4. После сверки и complete выбрать `CATALOG_READER_MODE=persistent` одновременно
   для public и новых заказов, открыть процесс с сохранённым digest. Проверить
   product ID/slug, search, PVC/подкатегории/filters, cart refresh, order/replay/lookup,
   обе media и настоящий FE sitemap. Сбросить прежние FE caches. Только затем снять
   maintenance и открыть checkout/staff. Production тестовый заказ — отдельное
   согласованное действие, без настоящего письма клиенту.

## Откат

Подготовленный host wrapper: [catalog-cutover.sh](../deploy/bin/catalog-cutover.sh)
по AC-24 runbook. Он сохраняет maintenance и worker=false даже после успешного
переноса/HTTP verify; не открывает магазин автоматически. `--resume WORK` допустим
только с исходным приватным work и подтверждённо остановленными writers. Recovery
orphan reference gate выполняется после обоих locks и повторного plan/source preflight.
Rehearsal CLI не менялся, команды production API в него не добавлены.

- **До записей миграции:** прежний reader/образы; сохранить additive коллекции и
  отчёты. После частичного обновления products оставаться в maintenance и продолжить
  тот же план либо выполнить разрешённое полное восстановление согласованной копии.
  Legacy reader исключает schemaVersion=2 и не является откатом частичной миграции.
- **После switch, до новых writes/orders:** freeze и проверить отсутствие новых
  записей; восстановить согласованные БД/файлы/конфигурацию, выбрать соответствующие
  BE/FE digests. Одного `CATALOG_READER_MODE=legacy` или rollback image недостаточно.
- **После новых content/media/ERP/orders:** freeze, новый backup и дельта; предпочесть
  forward fix. Старый dump не накатывать поверх новых заказов. Возврат на legacy
  требует отдельной reverse migration/reconcile. ERP rollback — новая загрузка
  исходного полного архива → report/review/apply по AC-22, без ручного pointer CAS.

## Проверки и незавершённая приёмка

`test/catalog-migration.integration.test.cjs` запускает отдельный mongod через
MONGOD_BINARY, без рабочего MONGO_URI: exporter/importer BSON+files, preflight без
записи, crash до/после switch, два прохода с точным сравнением manifest, сохранение
редакторских изменений/нового ERP, HTTP product/search/category/order/media и restore
в другую БД/roots с точными документами/индексами/bytes. SMTP подменён.

При `AC23_FRONTEND_ROOT=C:/store-new` тест читает реальные TS модули frontend и
транспилирует их в памяти через его установленный TypeScript: parseProduct,
Zustand hydration старой корзины/refetch и настоящая функция sitemap работают
с HTTP мигрированной копии. Подменены origin API, localStorage и React request cache;
это проверка модулей, **не браузерный UI/Next deployment**. Другой checkout не меняется.

Результаты реальной репетиции и её ограничения — в
[отчёте](reports/ac23-production-inventory.md). Полный внешний restore/restic и
состояние timer AC-22 остаются обязательной отдельной проверкой **перед production
cutover**, а не результатом каталожного экспорта. Browser UI/Next deployment
в этой репетиции не запускались; проверены настоящие FE модули и HTTP на копии.
