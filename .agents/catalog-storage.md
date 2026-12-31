# AC-02: постоянное хранилище каталога

Реализация [#45](https://github.com/logos722/store-new-backNode/issues/45), schemaVersion **2**.
Это расширение хранилища. На этапе AC-02 routes/DTO/reader не переключались;
AC-03 добавляет [общий reader с закрытым persistent cutover](catalog-reader.md).
Новые модели автоматически не создают коллекции
или индексы. Начальная миграция, публикация, ERP apply/worker и rollout — AC-03/09/12/23.
Новых HTTP endpoints в AC-02 нет. Номер схемы независим от contractVersion API.

## Коллекции и операции

`models/catalog-storage.model.js` задаёт отдельный строгий Mongoose view
`ProductCard` той же коллекции **products**. Существующий `Product` остаётся
legacy view. Обновления нового view используют `$set` отдельных полей: неизвестные
ему legacy name/price/category/image/search и остальные поля не удаляются.
Загрузка старого документа не делает его мигрированным; повторное создание по
legacy externalId завершается `LEGACY_PRODUCT_NOT_MIGRATED`.

| Коллекция | Авторитетные поля / индексы |
| --- | --- |
| products | Постоянные `_id`, externalId, slug; schemaVersion=2, draft, published или null, revision>=1, createdAt/By, updatedAt/By. unique externalId (существующий индекс), explicit unique slug для строк |
| product_erp | Immutable строки полного снимка: importId/externalId, sourceName/article, price/priceTypeId/currency, quantity/unit/unitCode/groupId, schemaVersion=2. unique `(importId,externalId)` |
| catalog_state | Singleton `_id=catalog`, schemaVersion=2, activeImportId/previousImportId, activeJobId, catalogVersion, switchedAt. Переключение active snapshot реализует AC-09 |
| import_jobs | String `_id`, schemaVersion=2, state/revision, автор/время, baseImportId/reportVersion/reviewId, checksum/storageKey, leaseOwner/leaseUntil/heartbeatAt, result. Индекс state+leaseUntil; переходы state и recovery — AC-06…09 |
| catalog_identifiers | String `_id` — ID либо slug; externalId — владелец. Unique `_id` резервирует общее пространство ID/slug при конкурентном создании |

`services/catalog-storage.js` содержит внутренние операции, без HTTP и фонового
процесса. `ensureProductCard` требует singleton schemaVersion=2, резервирует ID/slug
и делает upsert **только через $setOnInsert**. Конкурентный вызов/повтор возвращает
тот же `_id`, slug и содержимое. Новая карточка draft-only, revision=1. Изменение
имени 1С не переписывает draft/slug; initial draft получает только sourceName,
без выдуманной категории/фото. Существующая карточка не меняет авторов/время.

`saveProductDraft` принимает только name/description/categoryId/attributes/gallery
и делает один CAS по externalId+schemaVersion+revision. Пропущенные поля сохраняются,
массивы заменяются целиком, no-op увеличивает revision. Обновляются updatedAt/By,
published, legacy поля, ERP и catalogVersion остаются прежними. Stale revision —
`REVISION_CONFLICT`, неизвестный ID — `PRODUCT_NOT_FOUND`. Автор передаётся только
доверенным серверным caller. [AC-12](catalog-editor.md) подключает операцию к HTTP
после staff/CSRF, с точной проверкой JSON types, ссылок на категории/definitions/
assets и типизированных значений; одна schema validation не заменяет эти проверки.

`insertErpRow` вставляет отдельную строку. Повтор идентичного содержимого возвращает
прежнюю строку; другая строка с тем же importId+externalId — `ERP_SNAPSHOT_CONFLICT`.
Новый importId не меняет прежний снимок, карточку или активный указатель. Нулевые
price/quantity сохраняются как 0. Явный price=null допустим для отсутствующей
цены (canPurchase=false); пропущенный price, NaN/Infinity/negative отклоняются.
Quantity в storage обязательно finite >=0: missing/negative нормализует только
CommerceML parser с предупреждением до записи снимка.
Это storage primitive для **ещё не активного** снимка. AC-05 валидирует полный XML,
выбранный priceTypeId и бизнес-правила; AC-09 запрещает дописывать активный/готовый
snapshot и переключает указатель только после полной проверки. AC-02 не объявляет
произвольный набор строк готовым импортом. Native Mongo доступ в обход этих
операций не защищён от произвольной перезаписи; production mutations должны иметь
единственного координируемого writer.

## Slug и индексы

Существующие slug не транслитерируются и не переназначаются. Сравнение ID/slug
побайтовое, case sensitive (`simple` collation), без lowercasing legacy URL.
Registry ID/slug не включает будущие category aliases: у них отдельный registry AC-04.

Для **нового** товара: NFKD имени → lower-case → ASCII a-z/0-9, остальные серии
символов в `-`, края удаляются, максимум 60 символов; пустая основа = `product`.
Далее `--` и первые 24 hex символа SHA-256 от точного externalId. Суффикс есть
всегда: одноимённые товары не зависят от порядка вставки. При занятом candidate
следующие — с `-1`…`-9`; все короче 100 символов. Хеш не считается доказательством
уникальности: registry и unique индекс обязательны. После 10 конфликтов явная
`SLUG_CONFLICT`, без бесконечного retry. Rename не вычисляет slug заново.

`inspectCatalogIdentifiers()` — read-only preflight старых и новых документов:
duplicate externalId/slug, slug одного товара равен externalId другого, неверные
типы ID/slug. Отсутствующий/null legacy slug допускает прежний fallback по ID;
строковый пустой slug сохраняется и участвует в unique проверке.
Отчёт не изменяет данные и сам по себе не подтверждает работоспособность старых
ссылок. Case sensitivity реальных category URL/файлов, неоднозначные старые URL
и alias mapping подтверждаются на копии в AC-23. Если один старый URL принадлежит
двум товарам, автоматического безопасного исправления нет: preflight блокирует
индексы, нужен явный согласованный mapping до включения reader.

`prepareCatalogStorage()` — **явный maintenance шаг**, не startup hook и не команда,
автоматически запускаемая validate. Сначала preflight; при конфликте
`LEGACY_IDENTIFIER_CONFLICT` до создания новых индексов. Затем createCollection/
createIndexes и идемпотентное заполнение registry всеми существующими ID/slug.
Индексы не удаляются через syncIndexes. Slug index называется `catalog_slug_unique`,
unique, partial `{slug:{$type:'string'}}`, collation simple. Существующий неуникальный
`slug_1` остаётся до отдельной измеренной очистки; отсутствие slug не получает
новую выдуманную строку. Остальные legacy индексы сохраняются.

Все writers должны быть остановлены общим maintenance lock на время preflight,
индексов и заполнения registry; AC-02 не реализует распределённый lock AC-22.
Ошибка после части DDL/reservations допускает повтор. Резервации после прерванного
создания сохраняются за владельцем, повтор с тем же ID восстанавливает операцию.
Лишняя резервация после конкурирующих initial names безопасна; не удалять её
автоматически и не передавать другому товару.

## Порядок перехода и отката

1. Выпустить расширение без новых mutations, сохранить действующий reader. Проверить
   backup/restore на изолированной копии, ID/URL, коллизии и реальные индексы.
2. Bounded public projection AC-03 реализована **до первой записи draft**:
   GET `/api/product` отдаёт DTO, legacy режим исключает schemaVersion документы.
   Persistent reader ещё не включён, поэтому не вызывать storage mutations на
   рабочей БД до согласованного cutover и готовности зависимостей.
3. AC-23 под maintenance lock останавливает все старые writers, повторяет preflight,
   выполняет prepareCatalogStorage. Затем **до записи контента** создаёт singleton
   schemaVersion=2 (catalogVersion — непрозрачный token, activeImportId пока null).
4. Миграция обновляет каждый legacy документ на месте, сохраняя `_id`, externalId,
   slug и legacy поля. Заполняет одинаковые draft/published для видимых товаров,
   revision/авторов/время; explicit category/media mapping обязателен. Прогон дважды
   не дублирует данные. Initial ERP snapshot строится отдельно и проверяется целиком.
   Сам initial migrator и заполнение контента не входят в AC-02.
5. Только после AC-09/17…20/23 включить новый reader/apply. Один CAS catalog_state
   выбирает полностью записанный снимок на standalone Mongo, без многообъектной
   транзакции. Предыдущий снимок хранится для pinned readers/recovery/rollback.

AC-22 полностью отключает `seed-from-xml --replace-catalog` и host wrapper до IO.
`--validate-only` по-прежнему не обращается к Mongo. Сохранённый storage guard
дополнительно защищает старых модульных callers; host lock описан в
[maintenance](catalog-maintenance.md). Нельзя откатывать backend на старый
binary и запускать replacement, обходя guard. После появления редакторского контента
rollback релиза не означает rollback ERP/данных; сохранить marker и registry,
при необходимости оставить maintenance. Проверенный restore — отдельная операция.

## Проверки

`test/catalog-storage.test.cjs` проверяет slug/валидацию без БД.
`test/catalog-storage.integration.test.cjs` запускает отдельный standalone mongod
на случайном loopback порту и пустом временном dbpath только при `MONGOD_BINARY`.
Никакой MONGO_URI из .env не используется. Покрыты preflight/indexes, повтор
preparation, legacy `_id`/URL, concurrent creation и ID/slug namespace, CAS/no-op,
изоляция published/ERP, immutable retry, job persistence и replacement guard.
Без MONGOD_BINARY эта suite явно skipped; для приёмки AC-02 запуск с бинарником
обязателен. Production Mongo/коллизии/миграция этим не проверяются.
