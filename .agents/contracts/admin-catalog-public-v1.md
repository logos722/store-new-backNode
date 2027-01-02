# Публичный каталог: контракт v1

**1.1, 2026-12-31, AC-03/04/17/18/19/20 и правила неполных offers.**
[Решения, открытые вопросы и переход](../plans/admin-catalog.md).
Этот документ не описывает уже выпущенный API. Ни один endpoint не добавлен AC-01.

## Совместимость и видимость

Сохраняются `/api/product/:id`, `/api/catalog/:category`, `/api/search`, URL
`/product/{slug-or-externalId}` и `/catalog/PVC`. JSON имеет `contractVersion:1`
на верхнем уровне (исключение — legacy array `/api/product`, версия в headers);
неизвестные additive поля клиенты игнорируют. Нет `/api/v2`
только ради этого перехода. Breaking nullable price и новый справочник включаются
координированным rollout; отправить их текущему parseProduct нельзя.

Reader фиксирует `activeImportId` ровно один раз в начале запроса. Все строки,
counts, фильтры и страницы одного ответа используют этот ERP snapshot. Во время
switch предыдущий snapshot остаётся доступен завершавшимся запросам. Между
отдельными page requests snapshot может измениться: при отличии `catalogVersion`
клиент сбрасывает infinite pages и начинает с page=1. Это не cursor pagination.

Только `published` контент доступен публично. Draft-only product даёт тот же 404,
что неизвестный ID; не участвует в raw getAll, search, counts, filters, sitemap,
категориях и новом заказе. Опубликованный ERP-missing остаётся в выдачах, counts,
sitemap и по прямому URL как недоступный товар, если не исключён явным фильтром.
Скрытые поля, draft media, авторы, import job paths и `_id` не входят в DTO.
Публичный lookup по externalId имеет приоритет; slug/alias namespace не должен
коллидировать с ID другой карточки. Коллизии до миграции блокируют switch.

## Product DTO

Целевое расширение для [групповых товаров и вариантов](product-variants-v1.md)
описывает additive поля и отдельную семантику выдачи после включения групп.

Один и тот же DTO используется detail/catalog/search и будущей bounded all-products
выдачей. Поля явно присутствуют; `null` не заменяется 0/пустой строкой в числах.
`quantity` корзины не поле товара. Пример вымышленный:

```json
{
  "id": "erp-example-001",
  "slug": "primer-tovara",
  "name": "Пример товара",
  "fullName": "Пример товара",
  "description": "Обычный текст",
  "article": null,
  "price": 125.5,
  "currency": "RUB",
  "unit": "шт",
  "unitCode": "796",
  "stock": 0,
  "inStock": false,
  "availability": "on_request",
  "canPurchase": true,
  "reason": null,
  "groupId": "legacy-group-example",
  "category": "Соединения",
  "categoryId": "category-example-leaf",
  "categoryPath": ["category-example-root", "category-example-leaf"],
  "image": "https://shop.example.invalid/images/legacy.jpg",
  "gallery": [
    {"id": "asset-example-1", "url": "https://shop.example.invalid/images/legacy.jpg", "alt": "Пример товара"}
  ],
  "attributes": [
    {"definitionId": "diameter-example", "type": "number", "value": 20, "unit": "мм"}
  ],
  "characteristics": {"Диаметр": "20 мм"},
  "publishedRevision": 3
}
```

| Поле | Тип / смысл |
| --- | --- |
| id / slug | Непустые strings, id строго externalId; после миграции стабильны. В legacy DTO slug мог отсутствовать; новый parser поддерживает ID fallback |
| name / fullName / description | name непустое; fullName string или null, description string, default `""`; plain text, без HTML |
| article | ERP string или null; не генерировать из ID |
| price / currency | number >=0 либо null; в публичном v1 RUB. Missing не ноль; округление совместимо с order money snapshot |
| stock / unit / unitCode | number >=0 либо null; unit/unitCode string либо null. ERP missing даёт stock null; unit можно сохранить из последнего известного ERP, не принимать за актуальную доступность |
| inStock | Вычисляется как canPurchase && stock>0; boolean, не schema default |
| availability / canPurchase / reason | Enum и boolean из таблицы ниже; canPurchase означает возможность заявки менеджеру, не оплату/резерв |
| groupId / category | Legacy ERP group string или null и отображаемое имя выбранной категории string; новые связи только через categoryId |
| categoryId / categoryPath | Стабильный ID конечного узла, массив IDs от корня до него; без нескольких выбранных категорий |
| image / gallery | image = URL первого asset или null; gallery ordered array, пустой допустим; id/url/alt — strings. Только опубликованные assets, legacy `/images` сохраняется |
| attributes | Array типизированных значений; definitionId стабилен; type text/number/enum/bool, value string/finite number/enum option ID/boolean; unit только у number, берётся из определения |
| characteristics | Совместимая плоская map отображаемых string значений из published attributes; не источник типов и не передача raw XML |
| publishedRevision | Положительное целое, версия опубликованного контента, не номер ERP снимка и не admin revision |

Стабильный ID категории не обязан быть UUID ERP. Parent categoryPath и отображаемые
labels вычисляются по справочнику. Смена/удаление используемого определения не
должна делать опубликованные значения невалидными: AC-04 требует проверки/переноса.

| Условие | price / stock | availability | canPurchase / reason |
| --- | --- | --- | --- |
| Published, ERP present, валидная цена, stock>0 | актуальные числа | available | true / null |
| Published, ERP present, валидная цена, stock=0 | цена / 0 | on_request | true / null |
| Published, отсутствует в полном активном ERP | null / null | unavailable | false / ERP_MISSING |
| Published, ERP present, цена отсутствует | null / null | unavailable | false / PRICE_MISSING |
| Published, неожиданно повреждены обязательные ERP-поля | null / null | unavailable | false / INVALID_ERP_DATA; сигнал эксплуатации |
| Draft-only / неизвестный ID | DTO отсутствует | — | 404 PRODUCT_NOT_FOUND |

Количество missing/negative нормализуется в 0 с warning до применения; при
корректной цене это on_request. Отсутствующая цена допускается в ERP как null
с PRICE_MISSING: товар остаётся опубликованным, цена скрыта, оформление запрещено.
С появлением цены следующий импорт восстанавливает доступность. Повреждённые
данные по-прежнему дают INVALID_ERP_DATA; настоящий price=0 не равен missing.

## Endpoints и пагинация

| GET | Ответ v1 / назначение |
| --- | --- |
| `/api/product/:id` | Product DTO с additive `contractVersion:1, catalogVersion:string`; externalId либо canonical slug/сохранённый alias |
| `/api/catalog/:category` | `{contractVersion:1,catalogVersion,category,products:Product[],page,limit,totalPages,total}`. Legacy groupId разрешается mapping, новый category ID — напрямую; category сохраняет запрошенный идентификатор |
| `/api/search` | `{contractVersion:1,catalogVersion,query,page,limit,results:Product[]}`; прежние outer keys сохранены, без обязательных totals |
| `/api/product` | Legacy array `Product[]`, теперь bounded: page default1, limit default20/max100, те же page/offset bounds; только page/limit. Sort name asc,externalId asc,_id asc; metadata в headers ниже |
| `/api/catalog-tree` | `{contractVersion:1,catalogVersion,categories:Category[]}`; активное дерево и aliases, включая пустые активные узлы, без private metadata |
| `/api/catalog-filters/:categoryId` | `{contractVersion:1,catalogVersion,categoryId,price:{min:number|null,max:number|null},categories:[{id,name,count}],attributes:[{definitionId,type,values:[{value,count}]}]}`. Counts только published совпадений узла/потомков; null цены исключены из min/max |

Category: `{id,slug,aliases:string[],name,parentId:string|null,sortOrder:number,
productCount:number}`. Возвращается плоский массив, дерево собирается по parentId;
productCount включает published потомков и ERP-missing. Root имеет parentId null.
Публичный Category DTO не содержит active=false узлы. Неизвестный/неактивный
узел — 404 CATEGORY_NOT_FOUND. В filters `categories` — конечные узлы выбранной
ветки; `attributes.values` — distinct значения с counts, number включает unit
из определения (additive поле `unit:string|null`). Текстовые значения имеют
тот же лимит, что определения, и не являются произвольным поисковым query.
В MVP filters принимает только categoryId, без faceted self-exclusion и свободной
передачи Mongo operators; расширенные attribute query требуют отдельной версии.

Новый Category registry позволяет отличить неизвестный узел от пустого. Для
**известного** пустого узла v1: 200 products:[], total=0,totalPages=0. Страница
за концом тоже 200 []. Это намеренное изменение текущего 404 при total=0;
AC-17/18 и sitemap parser должны быть готовы до switch. Никакой 200 [] при отказе БД.

Catalog/search scalar validation, page 1..10000, offset<=1e6 и sorts сохраняют
[query contract](../query-contract.md): catalog default10/max5000,
search default20/max50; stable externalId/_id tie-breaker, search prefix 2..60.
Catalog price filters исключают null (включая minPrice=0); отсутствие price filter
показывает missing. Price sort кладёт null последними в обоих направлениях.
inStock=true означает stock>0; не означает canPurchase. Дополнительные legacy
`category/categories` сохраняются как фильтр по отображаемому имени конечной
категории в legacy mapping, не как categoryId. Не использовать их для новых ID.
`category` и `categories` одновременно по-прежнему 400.

`GET /api/categories` сохраняет `categories:string[]` как адаптер имён конечных
категорий published товаров; draft не добавляет distinct значения. Новые callers
переходят на catalog-tree/filters. Persistent ответ также содержит additive
`contractVersion:1,catalogVersion`; legacy shape остаётся `{categories}`.
Raw `/api/product` до первого draft обязан
использовать bounded reader и public DTO. Для сохранения array shape metadata
передаётся headers `X-Catalog-Contract-Version:1`, `X-Catalog-Version`, `X-Page`,
`X-Limit`, `X-Total`, `X-Total-Pages`; при cross-origin чтении expose этих headers
задаётся явно. Изменение неограниченной выдачи на bounded — часть rollout AC-03:
проверить внешних callers до включения. Пустая страница — 200 [], отказ БД — 5xx.

## Ошибки и заказ

Новые catalog/admin endpoints: `{error:{code:string,message:string,
fields?:[{path:string,code:string}]}}`, без stack/сырых документов/путей/секретов.
400 INVALID_QUERY, 404 PRODUCT_NOT_FOUND/CATEGORY_NOT_FOUND,
500 INTERNAL_ERROR, 503 CATALOG_UNAVAILABLE. Сообщение не используется как enum.
Существующие public маршруты сохраняют legacy error keys на переходе:
`{code,error:string}` либо search `{code,message}`; новые стабильные коды
добавляются без превращения `error` из string в object. Текущий order envelope
`{error:"CODE"}` остаётся самостоятельным контрактом. Общий error middleware
не должен молча менять эти три формы. 429 требует Retry-After.

Новый POST order читает published + один pinned ERP snapshot. Draft/unknown —
422 UNKNOWN_PRODUCT, ERP missing — 422 PRODUCT_UNAVAILABLE, повреждённая цена —
422 INVALID_PRODUCT_PRICE. Не сохранять частичный заказ при одной плохой строке.
stock=0 или requested quantity>stock допускаются, строка on_request, requested
quantity не обрезается. Replay/lookup уже сохранённого заказа исполняются **до**
catalog validation и возвращают прежние items/total, даже после исчезновения товара.
Исторический availability=unknown в order v2 остаётся читаемым; новый catalog v1
не меняет его задним числом. Idempotency, money rounding, SMTP worker и privacy
сохраняются по [orders-contract](../orders-contract.md).

Persisted carts/favorites переполучают товары по externalId при открытии и перед
новой заявкой. Не удалять недоступные строки молча: показать состояние и дать
удаление; запретить checkout с ними. Не применять nullable price к умножению и
не использовать 0 как fallback. Не менять pending order fingerprint/key ради
обновления цены; неопределённый исход сначала разрешать lookup/replay.

Карточка/metadata сохраняют canonical URL опубликованного ERP-missing товара.
JSON-LD не содержит Offer при price=null или canPurchase=false: не выдумывать
нулевую цену/доступное предложение. Для валидной цены availability=available
отображается как InStock, on_request как BackOrder; отсутствие оплаты/резерва
явно объясняется в UI. Gallery и description могут быть пустыми без 404.

## Свежесть и кэширование, AC-20

Базовый механизм MVP: все public catalog/tree/filters/search/detail/sitemap fetch
в Next и ответы Express — `Cache-Control:no-store`, без Next ISR `revalidate:3600`.
SSR/metadata/sitemap читают текущие опубликованные данные; preview/admin/session
всегда private no-store. Proxy передаёт status/version/cache headers.
Nginx не должен кэшировать API. Media URLs immutable, legacy `/images` остаются
с прежним cache TTL; новые фото не подменяют файл по старому ключу.

Backend реализация и оставшаяся FE приёмка: [AC-20 handoff](../plans/ac-20-backend-handoff.md).
Серверный consumer подтверждает durable intents при политике no-store; complete
не означает доставку обновлений всем браузерам. Диагностика staff описана в handoff.

`catalogVersion` — непрозрачный token публичной версии, меняется после ERP switch,
publish, category/definition mutations; draft save его не меняет. AC-20 реализует
durable invalidation intent рядом с авторитетной записью, повтор/восстановление
после restart, не fire-and-forget HTTP в Next. Mutation ответ содержит token и
`invalidation:pending|complete`; потеря invalidation не требует повторять publish/apply.
Существующие response DTO отдают version того состояния, которое реально читали;
не маркировать старый ответ новой версией. До готовности durable version propagation
кэши остаются выключенными, version не используется как единственная гарантия свежести.

Активные клиентские Query обновляются после локальной успешной mutation, при focus
и не реже раза в 30 секунд (staleTime=0, refetchInterval<=30000). Refetch включает
tree/catalog/search/filters, а не только открытый товар. Изменение catalogVersion
сбрасывает accumulated pages. После пробуждения background tab обновляется до
новых действий; нельзя обещать фоновый 30s SLA при browser throttling/offline.
При сетевой ошибке показывать ошибку/устаревшее состояние, новую заявку проверяет
сервер. Для активного online UI цель — <=30 секунд плюс время запроса; приёмка
измеряет её на AC-20. SSR следующий запрос видит commit без ожидания TTL.

Для AC-20 нужны сценарии apply/publish/category save→все callers, failed invalidation
→restart/retry без повторной бизнес-операции. Возвращать ISR/public response cache
можно только отдельным решением с доказанной инвалидизацией и тем же freshness budget.
