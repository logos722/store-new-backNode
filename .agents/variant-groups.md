# Группы SKU: staff API и публичная выдача (#92–93)

Контракт — [product-variants-v1](contracts/product-variants-v1.md).
`routes/admin-variant-groups.routes.js` подключён после общей staff session/CSRF
границы. Список/detail/create/save/publish/unpublish используют private,no-store.
SKU подбираются существующим `GET /api/admin/products?q=…`. Public reader, поля
Product и version token описаны ниже; групповой режим по умолчанию выключен.

`variant_groups` содержит один документ на группу: string `_id`, полные `draft`
и `published`, общая `revision`, `claims`, `publicationRevision`, `invalidation`
и служебные created/updated At/By. Draft save заменяет весь draft и увеличивает
revision, сохраняя published, claims и publicationRevision. Publish/unpublish
одним CAS по `_id,revision` меняют published, claims, publicationRevision и
durable `invalidation:pending`. Unpublish сохраняет draft. PublicationRevision
сохраняется после снятия публикации; её точная decimal-сумма доступна через
`groupPublicationVersion()`, draft save/ack её не меняют. Mutation envelope
возвращает opaque token из текущего базового catalogVersion, этой суммы и режима
групповой выдачи, в том же формате, что public reader.

Снимки проверяются до IO: точные JSON types, неизвестные поля запрещены, пределы
строк после trim, до 32 участников, IDs уникальны побайтово, подписи — после
lowercase и схлопывания whitespace. Внешний ID SKU не обрезается автоматически:
пробелы по краям отклоняются. Ошибка участника содержит `error.fields` с путём.
Unit можно опустить, передать null или пустую строку; хранится null.

Все mutations используют существующий `withReferenceWrite`. Publish внутри gate
проверяет 2–32 опубликованных SKU одной активной конечной категории и готовность
unique partial multikey индекса `variant_member_unique` на claims. Partial filter
`{claims:{$type:'string'}}` исключает пустые claims. Duplicate key даёт 409
VARIANT_MEMBER_CONFLICT без изменения прежнего документа. `prepareCatalogStorage()`
явно создаёт коллекцию и индексы вместе с остальным storage, никогда при app import.
На существующей установке подготовка индекса — отдельный maintenance шаг по
[storage](catalog-storage.md), не автоматическая production миграция.

Публикация карточки проверяет claims в том же gate и запрещает менять опубликованную
категорию участника (409 VARIANT_MEMBER_CONFLICT). Новый categoryId разрешено
сохранить в draft. Сначала нужно исключить SKU из опубликованной группы, затем
публиковать перенос. Reference mutations уже запрещают превращать занятую SKU
категорию в промежуточную/неактивную. ERP импорт не изменяет группы и claims.

Gate не имеет expiry/TTL: после crash требуется offline recovery при остановленных
writers по [правилу справочников](catalog-references.md). При проверке исхода
прерванной операции учитывать также revision/claims документа группы. Не удалять
живую блокировку и не повторять mutation вслепую после потери ответа.

Общий invalidation worker подтверждает intent CAS по `_id,publicationRevision`,
включая unpublish; новое намерение переживает старый acknowledgement. Staff
freshness добавляет `pending.variantGroups`. Restart повторяет pending без новой
публикации. Это подтверждение серверной политики no-store, не обновление браузеров.

`test/variant-groups.integration.test.cjs` использует отдельный standalone mongod
через MONGOD_BINARY и одноразовую БД: доступ/CSRF, DTO, snapshot/CAS, unique индекс,
конкурентное членство и смену категории, reconnect, retry/stale ack. Боевые данные,
индексы и серверы тест не затрагивает.

## Публичный reader (#93)

`CATALOG_VARIANTS_ENABLED=false` по умолчанию. Значение `true` включает групповые
поля и выдачу только в persistent reader; другие значения отклоняются при старте.
Legacy сохраняет прежний DTO. Откат — `false` и restart процесса. Compose получает
параметр через существующий backend.env; Docker default не меняет режим.
Включение в production требует выпуска обеих frontend частей и перевода sitemap
с `/api/catalog/:category` на полный SKU feed `/api/product?page=…&limit=…`.
Текущий frontend ещё обходит catalog и при включении flag потеряет часть SKU URL.

При pin reader одним запросом читает published snapshots и publicationRevision
групп (включая снятые с публикации). Версия — точная сумма revision, token также
различает enabled/disabled. Draft save и invalidation acknowledgement её не меняют.
Публичный reader и ответ staff group publish/unpublish используют одну форму token.
Группы закреплены в памяти запроса; последующие aggregation не читают variant_groups.
Справочники/публикации карточек сохраняют прежнюю границу согласованности reader;
это не общий транзакционный snapshot Mongo. ERP всегда из одного activeImportId.

Detail возвращает запрошенный SKU, variantGroup и варианты в порядке редактора.
Draft-only участники исключаются; ERP-missing published остаётся unavailable.
Catalog/search сначала фильтруют SKU, затем выбирают представителя по availability
и порядку редактора, группируют и только потом сортируют/считают/делят на страницы.
Поиск включает normalized prefix имени группы; сортировка имени — по показываемому
имени группы. Tree/facets считают одну группу на узел/значение, диапазон цены —
по всем валидным SKU. Полный `/api/product` не группируется и не добавляет полей
группы; detail lookup и orderProducts сохраняют идентичность SKU.

`test/catalog-variants.integration.test.cjs` проверяет HTTP/reader на одноразовом
standalone mongod: detail, фильтры, поиск, сортировку, соседние страницы, tree/facets,
SKU feed, pin→publish/unpublish/ERP switch и durable invalidation после reconnect.
Состав групп передаётся в aggregation как доверенные literal expressions; стоимость
pin и размер pipeline растут с числом опубликованных групп. Production SLA и
нагрузка на реальном каталоге этой fixture не подтверждены.
