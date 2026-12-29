# AC-04: передача результатов AC-03

Сохранённое описание [GitHub Issue #47](https://github.com/logos722/store-new-backNode/issues/47), обновлено 2026-12-30. Дополнение опубликовано через существующую браузерную сессию; GitHub connector имеет доступ к чтению, но отклонил запись с 403. Статус задачи не менялся.

Эпик #43. Backend. Зависимость AC-02. Admin endpoints включаются только с защитой AC-10.

## Объём
- categories: стабильный ID, slug/алиасы, parentId, sortOrder, active; одна categoryId товара и вычисляемые предки.
- CRUD admin/categories, публичные catalog-tree и filters; text/number+unit/enum/bool определения и проверка значений.
- Запрет циклов; занятой узел удалять после переноса либо деактивировать. Изменение используемого определения проверяет существующие значения.
- Родитель и filters учитывают published товары потомков. Сохранить /catalog/PVC и legacy group mapping. Предусмотреть invalidation.

## Приёмка
- [ ] Create/rename/move сохраняют ID и связи, цикл отклоняется.
- [ ] Draft не участвует в filters; родитель показывает дочерние товары.
- [ ] API справочника и алиасов описан, CRUD недоступен покупателям.

Связано #23.

## Передача результатов AC-03 для AC-04 и frontend — 2026-12-30

AC-03: #46. Связанные frontend задачи: AC-17 #60, AC-18 #61, AC-19 #62, AC-20 #63; реализация frontend — logos722/store-new. AC-04 остаётся backend задачей.

### Что подготовлено в AC-03

Результат пока локальный: ветка `feat/ac-03-public-catalog-reader`, без commit/push/deploy. Дополнение не означает доступность кода в default branch или production. Документация: `.agents/catalog-reader.md`; реализация: `services/catalog-reader.js`; проверки: `test/catalog-reader.integration.test.cjs`; целевой API: `.agents/contracts/admin-catalog-public-v1.md`.

- Product/detail, catalog, search, categories и чтение нового заказа переведены на общий reader. Sitemap frontend использует catalog pages; отдельный BE sitemap endpoint не добавлялся.
- Default остаётся legacy. Из него полностью исключены schemaVersion=2 карточки, включая сохранённые legacy поля. DTO собирается по разрешённым полям.
- GET `/api/product` сохраняет array shape, стал bounded: только page/limit, default limit=20, max=100, стабильный name/externalId/_id sort; metadata — X-Page/X-Limit/X-Total/X-Total-Pages. Локальных frontend callers raw endpoint не найдено; внешних клиентов ещё нужно проверить перед выпуском.
- Каталожные HTTP ответы получают Cache-Control:no-store; CORS открывает pagination/version headers. Это само по себе не отключает существующие Next/Query caches.
- Persistent reader реализован отдельно: один activeImportId и catalogVersion фиксируются на запрос; ERP join использует только этот снимок, rows/counts страницы вычисляются одним $facet. Draft не участвует в detail/search/categories/counts/order.
- **Новый persistent HTTP-контракт не включён.** Нет env/query/header переключателя и автоматического включения по catalog_state. Production references adapter, tree/filters endpoints и миграция ещё отсутствуют. Пользователь согласовал закрытое включение до готовности зависимостей.

ERP-снимок — полный набор данных одной выгрузки 1С: цена, остаток, артикул, единицы и исходная группа. Он хранится отдельно от редакторского draft/published контента. Выбор только готового immutable снимка и хранение предыдущего для незавершённых запросов обеспечивает AC-09.

### Что AC-04 должна подключить к reader

Реализовать production references adapter; media-часть согласовать с AC-11. Не создавать независимый путь публичного чтения с собственной видимостью или ERP lookup.

`references.pin({activeImportId, catalogVersion})` возвращает request-scoped объект:

1. `stages` — доверенные read-only aggregation stages. Вход уже очищен от draft, авторов и legacy контента; доступны externalId/slug, published.revision/content, выбранная ERP-строка и производные поля доступности. По published.content разрешить категории/определения/опубликованные assets и заполнить:
   - category:string, categoryPath:string[] от корня с выбранной categoryId последней;
   - gallery:[{id,url,alt}] только из опубликованных asset references;
   - attributes:[{definitionId,type,value,unit?}] и characteristics:Record<string,string>; unit и отображаемые enum/bool/number значения — из определений.
2. `categoryMatch(identifier)` — предикат по исходным полям карточек для выбранного узла и потомков либо null для неизвестного/неактивного узла. Применяется **до** stages и не может ссылаться на вычисленные ими поля. Поддержать стабильный ID и явный legacy group mapping. Известный пустой узел возвращает обычный предикат, не null.

Adapter не перечитывает catalog_state, не меняет ERP/visibility и не добавляет карточки в pipeline. Fixture adapter из тестов AC-03 не является production справочником или допустимым автоматическим mapping.

Tree/filters должны использовать ту же границу published/pinned чтения, учитывать потомков и ERP-missing, исключать draft. Сохранить /catalog/PVC через явные aliases/mapping. Admin CRUD остаётся закрытым до AC-10.

### Передача frontend: поведение после согласованного включения

- Общий Product DTO: id строго externalId, slug с ID fallback, name/fullName/description, article, price/currency, stock/unit/unitCode, groupId/category/categoryId/categoryPath, image/gallery, attributes/characteristics, publishedRevision, canPurchase/availability/reason. Не использовать Mongo _id или quantity корзины как поле товара.
- ERP-missing сохраняет карточку, URL, counts и sitemap: price=null, stock=null, canPurchase=false, availability=unavailable, reason=ERP_MISSING. Не подставлять нулевую цену, не удалять cart/favorite строки молча, не создавать JSON-LD Offer.
- Некорректные обязательные ERP-поля: unavailable/INVALID_ERP_DATA. Настоящая цена 0 отличается от неизвестной и пока допускается текущей политикой; stock=0 у валидной ERP-строки означает on_request и возможность заявки менеджеру.
- Detail/catalog/search в persistent режиме возвращают contractVersion=1 и catalogVersion; array /api/product передаёт их в X-Catalog-Contract-Version/X-Catalog-Version. При смене catalogVersion сбрасывать накопленные infinite pages и начинать с page=1.
- Будущие AC-04 endpoints: GET /api/catalog-tree и GET /api/catalog-filters/:categoryId по public v1; они ещё не реализованы AC-03. Дерево заменяет constants/catalogs.ts как источник разделов; aliases сохраняют старые URL.
- Известная пустая категория после включения v1: 200, products:[], total=0,totalPages=0; unknown/inactive — 404 CATEGORY_NOT_FOUND. В default legacy пока сохранён 404 при total=0. Подготовить parser sitemap к новой семантике.
- Price filter исключает null, включая minPrice=0; price sort ставит null последними в обоих направлениях. Legacy category/categories — фильтр по отображаемому имени, а не новый categoryId.
- Обновить parseProduct и nullable UI/SEO до включения v1: текущий frontend parser требует числовую price. Согласовать SSR, metadata, desktop/mobile search, breadcrumbs, filters, sitemap, proxy headers/status и persisted carts/favorites. Отключение ISR/Query caches и freshness budget — AC-20.
- Order replay/lookup выполняется до чтения каталога и возвращает прежний результат. Для нового заказа: draft/unknown → 422 UNKNOWN_PRODUCT, ERP-missing → 422 PRODUCT_UNAVAILABLE, invalid ERP → 422 INVALID_PRODUCT_PRICE. Одна плохая строка исключает сохранение всего заказа. Idempotency key нельзя менять только ради обновления цен.

### Дополнительная приёмка интеграции AC-04

- [ ] Production adapter подключён к общему reader и проверен на настоящих category/definition/media schemas; fixture AC-03 не используется в production.
- [ ] Tree/filters/catalog потомков согласованы по published visibility; draft не добавляет категории, значения, counts или media.
- [ ] Явный legacy mapping и aliases сохраняют PVC/старые ссылки; известный пустой и неизвестный узлы различаются.
- [ ] Frontend задачи получили проверяемые DTO fixtures для numeric/null/zero price, on_request/missing, версии и пустой категории.
- [ ] Explain/latency повторены с настоящим adapter. В AC-03 на 3000 published карточках detail читает 1 документ; ERP join использует importId_1_externalId_1 без collection scan, но catalog price sort и computed prefix search сканируют карточки. Production SLA этим не подтверждён.
- [ ] Включение persistent режима выполняется отдельным согласованным релизом после AC-04/11, AC-09, AC-17…20/23; composition меняется одновременно для public handlers и нового заказа.

Локальные проверки AC-03: Node 24.22.2, изолированная MongoDB 8.0.11, npm ci/hooks install, validate **45 pass / 0 fail / 0 skip**; draft/inactive snapshot isolation, pin→switch, nullable/zero/invalid ERP и order replay проверены. Это не production приёмка AC-04.

<!-- admin-catalog:AC-04 -->

