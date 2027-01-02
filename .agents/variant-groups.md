# Группы SKU: хранилище и staff API (#92)

Контракт — [product-variants-v1](contracts/product-variants-v1.md).
`routes/admin-variant-groups.routes.js` подключён после общей staff session/CSRF
границы. Список/detail/create/save/publish/unpublish используют private,no-store.
SKU подбираются существующим `GET /api/admin/products?q=…`; группировка публичного
reader, поля Product и общий public version token остаются задачей #93.

`variant_groups` содержит один документ на группу: string `_id`, полные `draft`
и `published`, общая `revision`, `claims`, `publicationRevision`, `invalidation`
и служебные created/updated At/By. Draft save заменяет весь draft и увеличивает
revision, сохраняя published, claims и publicationRevision. Publish/unpublish
одним CAS по `_id,revision` меняют published, claims, publicationRevision и
durable `invalidation:pending`. Unpublish сохраняет draft. PublicationRevision
сохраняется после снятия публикации; её точная decimal-сумма доступна через
`groupPublicationVersion()`, draft save/ack её не меняют. Mutation envelope
возвращает opaque token из текущего базового catalogVersion и этой суммы;
public reader пока не использует этот вклад.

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
