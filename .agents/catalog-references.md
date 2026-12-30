# AC-04: категории, определения и публичные фильтры

Реализация [#47](https://github.com/logos722/store-new-backNode/issues/47).
Зависимость AC-10 уже реализована: все admin handlers подключены внутри
`routes/admin.routes.js` после staff/CSRF и JSON parser. Buyer JWT доступа не даёт.
Миграция, публикация карточек, media storage и production cutover не выполнялись.

## Хранилище и конкурентные изменения

`catalog_references`, `_id:catalog` — один документ с categories/definitions,
общей revision, version и durable `invalidation:pending`. Ограничения MVP:
1000 категорий, 1000 определений и 4 МиБ BSON всего документа. Превышение —
409 REFERENCE_LIMIT, дерево не обрезается. Коллекции/индексы не создаются при
импорте app. Первая разрешённая mutation создаёт registry; отдельный seed или
автоматический перенос production данных отсутствует.

Один CAS всего registry обеспечивает согласованность parentId, пространства
ID/slug/aliases/legacyGroupIds и определений на standalone Mongo. Изменяемый узел
имеет свою revision; stale PATCH/DELETE — 409 REVISION_CONFLICT. IDs UUID стабильны.
Slug lookup регистрозависим; `PVC` и `pvc` различаются. Старый slug автоматически
остаётся alias того же узла; aliases не редактируются и не переиспользуются.
`legacyGroupIds` — явный append-only mapping, до 100 strings, без угадывания по
названиям/ERP. Перед миграцией создать корень со slug `PVC` и mapping
`936a16d1-79a7-11e6-ab15-d017c2d57ada`, подтверждённым текущим frontend
`src/constants/catalogs.ts`. Реальное дерево/подкатегории проверяет AC-23.

Каждая mutation проверяет оба снимка всех schemaVersion=2 карточек. Пути и lookup
maps вычисляются один раз на registry и переиспользуются для всех снимков;
валидация не пересчитывает дерево на каждой карточке. Нельзя создать
ребёнка под выбранной категорией, удалить используемый узел/определение, допустить
цикл, сменить используемые type/unit, удалить используемую enum option или сузить
область определения так, что значение станет невалидным. Move также проверяет
область определений у потомков. Деактивация ветки с published товарами отклоняется;
draft-only ссылки допускают inactive узел, но публикация требует активный путь.
Удаление категории дополнительно запрещено при наличии детей, aliases, legacy
mapping или categoryIds определения. Перенос товаров — будущий редактор AC-12.

`withReferenceWrite` сериализует reference mutations и `saveProductDraft` через
`catalog_reference_write_lock`, `_id:catalog`, уникальный owner. При конкуренции
короткое ожидание до 100 повторов с паузой 10 мс, затем 409 REFERENCE_BUSY.
AC-12 обязан выполнять проверку draft и CAS публикации **внутри того же gate**;
отдельная проверка версий в форме недостаточна. Импорт создаёт только draft с
categoryId=null и пустыми attributes, поэтому не вводит ссылок в обход gate.

У lock намеренно нет TTL/автоматического перехвата: остановленный writer не должен
продолжить после потери владения. При падении процесса gate остаётся закрытым.
Recovery — операторская процедура: остановить все backend/CLI writers, подтвердить
завершение прежнего процесса и исход mutation по registry revision/карточке,
сохранить backup, удалить единственную запись `catalog_reference_write_lock`
с проверенным owner, затем запустить writers. Не удалять lock при живом writer
и не повторять mutation вслепую после потерянного ответа. Availability при crash
ограничена этой ручной процедурой; correctness не зависит от часов/lease timeout.

## Admin API

Все ответы private,no-store; contractVersion=1 и стандартные JSON ошибки.
POST/PATCH успех: `{contractVersion,category|definition,catalogVersion,invalidation}`.
catalogVersion в admin reference ответе — version registry; public reader включает
её вместе с ERP/public version в непрозрачный составной token. Не разбирать token
на frontend. DELETE — 204; после потери ответа перечитать list.

- GET `/api/admin/categories` без query → `{contractVersion,catalogVersion,categories}`,
  включая inactive. Sort sortOrder,id. Поля узла: id,name,slug,aliases,parentId,
  sortOrder,active,legacyGroupIds,revision,updatedAt,updatedBy.
- POST `/categories`: `{name,slug,parentId,sortOrder,active,legacyGroupIds?}` →201.
  PATCH `/categories/:id`: `{revision,...changedFields}` →200.
  DELETE `/categories/:id`: `{revision}` →204, только пустой узел без ссылок.
- GET `/attribute-definitions`: page/limit по общему admin v1, sort id,
  `{contractVersion,catalogVersion,items,page,limit,total,totalPages}`.
  POST: `{name,type,unit,options,categoryIds,filterable}` →201.
  PATCH/DELETE `/attribute-definitions/:id`: аналогичные revision правила.
  Поля определения: id и входные поля плюс revision,updatedAt,updatedBy.

Лимиты и типы из [admin v1](contracts/admin-catalog-admin-v1.md) проверяются без
преобразования строк в number/bool. Unknown fields/query и неправильная форма —
400 до reference IO. Cross-field constraints — 422 INVALID_DEFINITION;
нарушение существующих ссылок — 409 REFERENCE_IN_USE/DEFINITION_IN_USE,
занятый registry namespace — 409 CATEGORY_IDENTIFIER_CONFLICT,
цикл — 409 CATEGORY_CYCLE. Storage failure — 503 без деталей БД.

`validateContent` экспортирован для AC-12: одна конечная categoryId, типы значений
text/finite number/enum option ID/strict boolean, scope через предков. Unit берётся
только из definition. Draft может иметь null categoryId, но scoped attributes
требуют подходящую категорию. Публикация дополнительно проверяет name/active path.

## Public reader и media boundary

Persistent `createCatalogReader({mode:'persistent'})` по умолчанию использует
production `catalog-reference-reader`. App по-прежнему экспортирует legacy mode;
нет env/query/header activation. GET `/api/catalog-tree` и
`/api/catalog-filters/:categoryId` используют тот же экспортированный reader, что
product/catalog/search/orders. До coordinated cutover возвращают 503
CATALOG_UNAVAILABLE вместо второго независимо включённого каталога.

Pin читает catalog_state один раз и registry один раз. В память фиксируются
активное дерево, определения и token `[state.catalogVersion,registry.version]`
(JSON string, opaque). Последующая mutation не меняет уже pinned справочник.
Это не обещание общего snapshot между несколькими HTTP запросами или карточками,
изменяемыми параллельной публикацией AC-12. Categories/definitions без кэша;
ERP visibility и lookup остаются в общем reader.

Adapter строит categoryPath, category, attributes.unit и characteristics из
published.content и registry; enum показывает label, bool — «Да»/«Нет».
В aggregation пути кодируются индексами категорий и раскрываются в IDs после
выбора узла: глубокое дерево из 1000 узлов не раздувает команду выше BSON limit.
Tree содержит активные пустые узлы; counts включают published потомков и ERP-missing.
Filters считают тот же набор через общий pipeline и один facet: price min/max без
null, конечные categories/count и distinct filterable attributes/count. Неизвестный
или неактивный identifier —404; известный пустой —200. Filters принимает только
path identifier, без query; ID/slug/alias/явный ERP mapping разрешаются в canonical ID.

AC-11 ещё не предоставляет asset model/publication API. Поэтому default adapter
разрешает пустую published gallery, а непустую оставляет unresolved: product DTO
даёт 503, не выдумывает публичные URL. Tree/filters не раскрывают assets. AC-11
подключает `createReferenceReader({media})`: `media.pin().stages` — доверенные
read-only стадии, добавляющие gallery только из published.content и опубликованных
assets. Проверка с настоящей media schema остаётся зависимостью AC-11; production
cutover до неё запрещён. Fixture AC-03 для production не используется.

Mutation атомарно оставляет durable pending intent вместе с новым registry token.
AC-20 должен поглощать его с CAS по version и повторять invalidation после restart,
не повторяя бизнес-mutation. Здесь worker invalidation/Next cache refresh не добавлен;
pending честно остаётся pending, no-store не отключает старые frontend кэши.

## Проверки и frontend fixtures

`test/catalog-references.integration.test.cjs` запускает отдельный mongod на
случайном loopback port и временном dbpath через MONGOD_BINARY, без рабочего
MONGO_URI. Проверяются HTTP матрица/CSRF, реальные CRUD/CAS/ссылки/типы/lock,
published-only counts, aliases/PVC, ERP-missing и настоящий production adapter.
`test/fixtures/catalog-v1-references.json` — проверяемые fixtures для AC-17…20:
полный product получается объединением productBase с productCases[i]. ID справочника
и version нормализованы для стабильности; есть numeric/zero/null price,
available/on_request/ERP_MISSING, четыре типа attributes и пустая категория.
Frontend checkout не изменялся, fixtures не объявлены интегрированными в FE.

На 3000 опубликованных карточках integration explain подтверждает detail lookup:
1 examined product; ERP join использует importId_1_externalId_1, collectionScans=0.
Catalog с computed price sort по-прежнему просматривает карточки; тест выводит
локальное page+explain время (порядка секунды на этой машине), без production SLA.
Media integration, реальные mapping/данные, HTTPS/Nginx и cutover здесь не проверены.
