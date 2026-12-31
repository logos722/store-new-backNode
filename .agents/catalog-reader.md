# AC-03: общий публичный reader

Реализация [#46](https://github.com/logos722/store-new-backNode/issues/46).
Согласованный объём: reader и его HTTP/order integration; включение нового
контракта закрыто до AC-04 и подготовки frontend. Production cutover, миграция,
новые справочники, media delivery и публикация в эту задачу не входят.

## Два режима и включение

Все product/catalog/search/categories handlers и чтение **нового** заказа используют
`services/catalog-reader.js`. По умолчанию экспортирован `createCatalogReader()`
в режиме **legacy**. Нет env/query/header переключателя, startup migration или
автоматического включения по наличию catalog_state. Импорт app не читает БД.

Legacy читает только документы без schemaVersion. Документы новой схемы исключены
целиком, даже если у них сохранились старые name/price/category/image. DTO собирается
по разрешённым полям, raw documents больше не выдаются. GET `/api/product` сохраняет
array shape, но принимает только page/limit, default20/max100, name/externalId/_id
sort и metadata X-Page/X-Limit/X-Total/X-Total-Pages. Пустая страница — 200 [].
Заголовки pagination/version открыты через CORS. Неизвестные/повторные параметры
отклоняются до БД. Frontend callers raw all-products не найдены в локальном
`C:/store-new/src`; наличие внешних клиентов этим не исключается, их нужно проверить
до выпуска bounded изменения. Legacy пустая category по-прежнему 404.

Все catalog HTTP ответы, включая errors, получают `Cache-Control:no-store`.
Формы error/error message сохранены, добавлены стабильные code. API не очищает
старые Next/Query caches: согласованное изменение всех callers остаётся AC-20.
Sitemap в текущем frontend читает catalog pages, поэтому отдельного BE sitemap
маршрута нет. Лимит catalog=5000 сохранён.

Persistent reader создаётся явно:

```js
const reader = createCatalogReader({mode: 'persistent', references});
const requestReader = await reader.pin();
```

AC-04 реализует [production references adapter](catalog-references.md), используемый
по умолчанию при явном создании persistent reader. [Media stages AC-11](catalog-media.md)
разрешают только assets владельца из published gallery, сохраняя порядок и alt.
После AC-09,
AC-17…20/23 и проверки mapping заменить default composition **одновременно для
всех handlers и order**, отдельным согласованным релизом. AC-23 добавляет явную
настройку CATALOG_READER_MODE (default legacy); persistent требует completed migration
и не включается автоматически по наличию state. См. [миграцию](catalog-migration.md). Fixture adapter
в тестах не является готовым справочником и не переносится в production.
Без registry/state/activeImportId/catalogVersion persistent pin завершается
CATALOG_UNAVAILABLE, без fallback на legacy цену.

## Граница references для AC-04/11

`references.pin({activeImportId,catalogVersion})` возвращает request-scoped объект:

- `stages`: только доверенные read-only Mongo aggregation stages. Вход уже содержит
  `_id/externalId/slug`, `published.revision/content`, текущую `erp`, производные
  name/price/quantity/canPurchase/reason. Draft, авторы, legacy контент и пути jobs
  удалены до этих стадий. Не менять ERP/visibility или расширять набор карточек.
  По **published.content** разрешить category/definitions/assets и добавить
  `category:string`, `categoryPath:string[]` с выбранной categoryId последней,
  `gallery:[{id,url,alt}]`, `attributes:[{definitionId,type,value,unit?}]`,
  `characteristics:Record<string,string>`. Gallery только из опубликованных asset
  references, никаких draft media; URI/permissions гарантирует media adapter.
  Unit и отображение enum/bool/number берутся из определений AC-04.
- `categoryMatch(identifier)`: фильтр по исходным полям карточек для выбранного узла
  и потомков либо null для неизвестного/неактивного узла. Разрешить стабильный ID
  и **явный** legacy group mapping. Фильтр не должен ссылаться на поля, вычисляемые
  последующими stages. Известный пустой узел возвращает обычный фильтр, не null.

Объект не должен читать catalog_state повторно. Adapter отвечает за согласованное
чтение справочника и reference validation. AC-04 endpoints tree/filters используют
тот же published/pinned reader; AC-04 добавляет их без самостоятельного включения.
Входящие HTTP параметры никогда не превращаются в stages/Mongo selectors.

## Снимок, DTO и заказ

Persistent pin читает catalog_state ровно один раз; все subsequent detail/page/count/
search/category/order queries используют захваченный activeImportId. ERP join
ограничен importId+externalId, counts и строки страницы находятся в одном `$facet`.
AC-09 обязан переключать указатель только на полностью проверенный immutable
снимок и сохранять предыдущий до завершения readers. Reader доверяет этому
инварианту указателя, не объявляет произвольные import_jobs готовыми и не читает
их повторно. Между page requests снимок может измениться.

Public DTO и правила доступности — [public v1](contracts/admin-catalog-public-v1.md).
Только published, externalId раньше slug. ERP-missing сохраняет ID/URL и counts,
имеет price/stock=null, canPurchase=false, ERP_MISSING. Некорректные обязательные
ERP-поля дают INVALID_ERP_DATA и диагностический лог без данных пользователя.
Явный ERP price=null после принятого импорта — PRICE_MISSING без error-лога:
карточка/URL/counts сохраняются, price/stock=null, canPurchase=false. В preview
то же правило, а admin ERP detail сохраняет нормализованный quantity. Missing
price не подменяется последней известной ценой; следующий импорт восстанавливает
доступность без изменения published. С новым заказом — 422 PRODUCT_UNAVAILABLE.
Нулевая настоящая цена допускается по текущей order policy; stock0 — on_request.
Price округляется существующей money-функцией заказа. Price filters исключают null,
price sort ставит null последними в обоих направлениях. Search нормализует
published name и ERP sourceName, включая кириллицу/ё; draft/legacy search поля
в persistent режиме не используются.

Order replay/lookup выполняется до pin, по-прежнему возвращает прежний snapshot.
Новый заказ читает один reader для всех items; draft/unknown — UNKNOWN_PRODUCT,
missing — PRODUCT_UNAVAILABLE, invalid ERP — INVALID_PRODUCT_PRICE. При одной
плохой строке заказ не сохраняется. Резервирования/оплаты не добавлено.

## Проверки и измерения

`test/catalog-reader.integration.test.cjs` использует только отдельный mongod,
случайный loopback port и новый временный dbpath при `MONGOD_BINARY`.
Никакой MONGO_URI из .env не используется. HTTP legacy/persistent, direct URL,
raw pages, catalog/sitemap pages, search, categories/counts, zero/missing/invalid,
неактивный снимок, pin→switch→rows/count/order, replay и полный отказ записи при
одной плохой строке проверены на настоящей MongoDB 8.0.11.

Explain на 3000 published + draft + legacy, fixture references, локальная Windows:

| Запрос | products docs examined | ERP docs examined | ERP index |
| --- | ---: | ---: | --- |
| externalId detail | 1 | 1 | importId_1_externalId_1 |
| category + price sort | 3002 | 2999 | importId_1_externalId_1 |
| normalized prefix search | 3002 | 2999 | importId_1_externalId_1 |

Во всех ERP joins collectionScans=0. Detail использует существующий unique
externalId; slug — подготовленный AC-02 индекс. Derived ERP price/stock sort и
вычисляемый поиск сканируют карточки; индекс legacy name_search их не ускоряет.
Новых неподтверждённых индексов нет. Замеры порядка 0.65–0.8 s для двух полных
aggregation на этой fixture не являются SLA или production baseline. После
настоящего AC-04 adapter повторить explain/latency на копии и оценить сохранённые
published search поля/материализованную проекцию, прежде чем заявлять ускорение.

Node 24.22.2, npm ci и hooks install выполнены, npm audit при ci: 0 vulnerabilities.
Финальный `npm run validate` с MONGOD_BINARY и MONGOD_TEST_BINARY прошёл:
environment/syntax, **45 pass, 0 fail, 0 skip**, включая существующую order suite.
`git diff --check` прошёл. GitHub Issue прочитан; Project №2 не изменён:
connector не поддерживает Projects, gh credentials вернули 401, browser access
host недоступен. Статус In review на доске не подтверждён.
Staging/commit/push/deploy/production migration не выполняются этой задачей.
