# AC-01: контракты и переход каталога

Версия решения: **1.0, 2026-12-29**. Задача [AC-01 / #44](https://github.com/logos722/store-new-backNode/issues/44),
эпик [#43](https://github.com/logos722/store-new-backNode/issues/43).
Статус: спецификация для review; API, модели, миграции и production здесь не изменены.
Все требования ниже описывают будущую реализацию, если прямо не названы текущим фактом.

Контракты: [public v1](../contracts/admin-catalog-public-v1.md),
[admin v1](../contracts/admin-catalog-admin-v1.md).
Изменения совместимых полей уточняют minor документа; изменение типов, смыслов или
обязательности требует новой major и согласованного BE/FE rollout. Номер этого
контракта независим от [заказа v2](../orders-contract.md) и schemaVersion хранилища.

## Проверенная исходная точка

| Источник | Наблюдение этой сессии |
| --- | --- |
| Backend | Чистый master `71aca52655d1466c598827322afae569ba8381a8`; работа в `docs/ac-01-catalog-contracts` |
| Frontend, только чтение | Чистый master `7e8509b5f6062ce33ccd5e7495f40edc8121990f`, `C:/store-new` |
| Runtime | В обоих `.nvmrc` — 24.22.2, engines — Node 24, Docker — 24.22.2-alpine с digest |
| Зависимости | BE: Express 5/CommonJS/Mongoose 9; FE: Next 15.5.29/React 18.3.1, TanStack Query 5/Zustand 5; точные установленные версии проверяет validate по lockfile |
| GitHub | #44 открыт, без назначений и комментариев; прочитаны эпик и связанные AC Issues |
| Локальный план из IDE | `.agents/plans/admin-catalog.md` и `admin-catalog-github.json` отсутствовали до этой работы |

Первоисточник «План реализации каталога и админки текущего сайта.md» в ходе
AC-01 не предоставлен и не прочитан. Область восстановлена по #43–#67, а не объявлена
полной сверкой исходного ТЗ. Упоминания 18 категорий, двух фото образца, до 3000
позиций/трёх сотрудников и оценки 40–70 часов — требования/входные утверждения
Issues, не результаты осмотра архива, замеров или production.

В AC-24 первоисточник предоставлен и прочитан; его hash, актуальная матрица
сценариев и ограничения запуска — в [отчёте приёмки](../reports/ac24-acceptance.md).
Исторический baseline AC-01 выше не является текущим состоянием реализации.

Production SHA/digests, Mongo-версия, реальные индексы/коллизии/число товаров,
исходный 7z/XML, backup и SMTP не проверены. `.env` не читался. Перед AC-23 нужны
безопасная изолированная копия БД и медиа, исходная полная выгрузка и согласованный
доступ к metadata production-релиза; заказные контакты в fixtures/репозиторий не переносить.

## Фактические потоки и потребители

Пути FE ниже относительно `C:/store-new`, BE — корня этого репозитория.
`app/api/products.ts` и `app/api/catalog.ts` в FE содержат mock-примеры и не являются
App Router `route.ts`; они не доказательство живого контракта.

| Поток | Проверенные файлы | Что необходимо сохранить/изменить |
| --- | --- | --- |
| Product detail / SSR | BE `controllers/product.controller.js`; FE `src/app/product/[id]/page.tsx`, `src/shared/api/parseProduct.ts` | Lookup externalId или slug; SSR redirect ID→slug. Parser сейчас требует finite price >=0; nullable требует AC-17 до включения нового reader |
| Catalog, SSR и infinite query | BE `controllers/catalog.controller.js`, `utils/queryParameters.js`; FE `src/app/catalog/[category]/page.tsx`, `hooks/useCategoryProducts.ts` | API path — groupId, frontend path — slug через enum. `totalPages`, сортировка и limit 5000 используются реально; Query staleTime 5 минут |
| Главная/витрины | FE `src/shared/api/fetchCatalogShowcases.ts` | `revalidate:3600`, категории из `CatalogId/CatalogInfo`; переключить на общее дерево и механизм свежести |
| Search desktop/mobile | BE `controllers/search.controller.js`; FE `src/app/api/search/route.ts`, `src/types/search.ts`, `src/components/header/components/HeaderSearchField/HeaderSearchField.tsx`, `MobileHeaderSearchField/MobileHeaderSearchField.tsx` | Текущая выдача не содержит stock, image относительный; переход на общий Product DTO и проверка обоих UI |
| Дерево и filters | BE `controllers/category.controller.js`; FE `src/constants/catalogs.ts`, `src/shared/api/fetchCategories.ts`, `src/shared/components/filters/ProductFilters.tsx`, `src/shared/components/sidebar/Sidebar.tsx` | Сейчас distinct текстовых category и статический group→slug; новый справочник не равен этим двум сущностям |
| Sitemap / SEO | FE `src/app/sitemap.ts`, `src/shared/utils/structuredDataUtils.ts` | Sitemap обходит enum, pages/limit, вызывает parseProduct; JSON-LD делает price.toString(). Нет Offer с выдуманной нулевой ценой |
| Cart / favorites | FE `src/stores/useCartStore.ts`, `useFavoritesStore.ts` | Persisted полные товары по externalId, ключи `cart-storage`/`favorites-storage`; сумма считает price*quantity. Переполучать по ID, не доверять сохранённой цене/stock |
| Order | BE `controllers/order.controller.js`, `services/order-contract.js`; FE `src/shared/api/submitOrder.ts`, `orderContract.ts` | До Product lookup уже есть idempotency replay. Сохранить этот порядок, server money snapshot и уведомления; заменить только чтение нового заказа |
| Images / proxy | BE `constants/url.js`, product/catalog/search controllers, `app.js`; FE `src/app/api/product/[id]/route.ts`, `catalog/[category]/route.ts` | Legacy `/images` и URL сохраняются; Next proxy нужен локально, production `/api` приходит в Express |
| Import | `seed-from-xml.js`, `models/product.model.js` | Сейчас полная staging/rename замена products, производные поля явно; цена/количество missing превращаются в 0. Этот путь несовместим с постоянным контентом |

Карта описывает локальные callers, не наличие внешних клиентов. Публичный raw
GET `/api/product` сейчас выдаёт Mongoose документы без ограничения; до первого
draft его требуется перевести на bounded public projection с сохранением array
shape и metadata headers по public v1, проверив внешних callers (AC-03).
POST `/api/product` уже снят, не возвращать.
Текущие ошибки/пагинация подробно зафиксированы в [query contract](../query-contract.md).

## Решения для реализации

- `products` хранит постоянные `_id`, externalId, slug, draft, опубликованный
  снимок контента и revision. ERP-сведения отдельно в `product_erp` по
  `(importId, externalId)`. `catalog_state` атомарно выбирает полностью готовый
  ERP-снимок; standalone Mongo, многообъектные транзакции не требуются.
- Редактор владеет названием витрины, описанием, categoryId, attributes и gallery.
  ERP владеет externalId, исходным названием, article, price/currency/priceTypeId,
  quantity/unit/unitCode и исходной группой. После первоначального заполнения
  новый импорт не переписывает редакторские поля, slug и публикацию.
- Новые ID создаются draft. Уже видимые при миграции товары получают одинаковый
  initial draft/published контент. Сохранение draft не меняет published;
  публикация копирует проверенный draft и увеличивает revision атомарно.
- Снятие публикации, удаление опубликованного товара и ручная смена product slug
  **вне MVP**. ERP missing — доступность, а не снятие публикации. Срочную модерацию
  после запуска нужно отдельно согласовать до появления такой операции.
- Product slug после миграции неизменяемый. Не переименовывать существующий slug
  при rename товара/повторном ERP. Новый slug получает детерминированный suffix
  при коллизии; AC-02 фиксирует конкретный алгоритм и unique index. Старые
  коллизии сначала инвентаризировать: один URL не может однозначно вести к двум
  товарам, автоматического безопасного исправления без mapping нет.
- У товара одна выбранная активная конечная категория (`categoryId`), предки
  вычисляются сервером. Ветка не выбирается дополнительно. Draft допускает null;
  publish требует существующую активную конечную категорию и непустое название.
  Создание потомка под занятой конечной категорией требует переноса товаров;
  иначе 409. Нельзя отключить используемую категорию с опубликованными товарами
  без предварительного переноса. Это сохраняет инвариант публикации.
- Category IDs стабильны при rename/move. Slug — самостоятельное уникальное
  пространство имён; старый slug при смене становится alias. Alias нельзя
  переиспользовать у другого узла. `/catalog/PVC` должен продолжать разрешаться.
  groupId ERP и текстовая legacy category сохраняются отдельно от categoryId.

## Вопросы, блокирующие затронутую реализацию

| Вопрос / владелец решения | До какой задачи | Безопасная граница до решения |
| --- | --- | --- |
| Какой `priceTypeId` выгружает 1С и какой нужен магазину? Владелец 1С/магазина | AC-05, AC-09 | Не брать первый элемент/минимальную цену; единственный тип допускается только как явно подтверждённая конфигурация |
| Допустима ли заявка с настоящей ценой 0? Владелец магазина | AC-05, AC-19 | Отличать 0 от missing; ошибку missing блокировать. Текущий order допускает 0, новое правило не вводить молча |
| Отрицательный/непереданный остаток и отсутствие цены | AC-05/24 | Решение пользователя 31.12.2026: quantity missing/negative → 0; price missing → null, покупка запрещена; warnings в отчёте. Отсутствие всего offer остаётся error |
| Полная выгрузка и поля единицы/кратности действительно присутствуют? Владелец 1С + разработчик | AC-05 | Проверить оба XML и примеры; не объявлять текущий parser достаточным |
| Mapping 18 категорий/ERP групп в одну конечную categoryId; товары без категории | AC-04, AC-23 | Не угадывать по имени. Отчёт unmapped, старый reader до разрешения; существующие visible не теряют публикацию |
| Коллизии slug, алиасы, case sensitivity legacy PVC и две фотографии образца | AC-02, AC-23 | Сверить реальные URL/файлы на копии, подготовить явный mapping и контрольные примеры |
| Лимиты архива/пикселей/диска и warning о сокращении каталога | AC-06, AC-11, AC-21 | Начальные лимиты Issues — гипотеза; измерить на копии, не выдавать за production budget |
| Сверка полного первоисточника ТЗ с этим реестром | До AC-24 и cutover | Покрытие ниже относится к опубликованным Issues; неизвестные требования не считаются принятыми |

Предложенный строгий ERP v1: оба XML, полная выгрузка с признаком изменений false;
непустые уникальные product externalId и исходное имя, одна учётная единица с кодом,
ровно один связанный offer на product и выбранный priceTypeId; price
конечная >=0 (до 1e9, совместимо с order), currency приводится к RUB по текущему
order whitelist, quantity конечная >=0. По решению пользователя 31.12.2026 quantity
missing/negative → 0, missing price → null, с warnings и запретом покупки без цены.
Duplicate/unmatched offer, malformed numbers, неверный тип/валюта и неоднозначность
остаются блокирующими ошибками, а не исчезнувшей позицией.
Отсутствие product в полной выгрузке = ERP missing; отсутствие offer у присутствующего
product = ошибка выгрузки. article/group/weight/source description optional,
отсутствие article даёт warning. XML image не обязателен и не управляет gallery.
Пустая валюта исторического каталога допускается только в initial migration как
явно отмеченный RUB fallback; новая числовая цена должна содержать валюту.
Кратность количества заказа остаётся до 3 знаков по текущему order contract,
без нового универсального запрета дробных единиц. Подтвердить правила на AC-05.

## Rollout и rollback

Это проект процедуры для AC-23/24; команды миграции здесь не запускаются.

1. **Инвентаризация**: SHA/digests BE+FE, Mongo version/indexes, counts, IDs/slug,
   категории/алиасы, persisted carts, images и XML. Получить согласованный backup
   БД+XML+media+конфигурации; выполнить restore в изолированном приложении.
2. **Совместимое расширение** AC-02/04: добавить хранилище/индексы и отключённый
   новый reader. Не удалять legacy поля, не делать unique slug index до отчёта
   коллизий. Новые admin mutations/import apply пока закрыты.
3. **Репетиция** AC-23: два идемпотентных прогона initial migration на копии.
   Сверить каждый externalId/slug, публикацию существующих товаров, category mapping,
   null/0, все исторические фото и URL. Измерить запросы/explain, validate лимитов,
   fault injection до/после snapshot switch. Новый reader можно сравнивать в shadow,
   но не отдавать draft или nullable price старому frontend.
4. **FE подготовка** AC-17/18/19/20: tolerant parsers старого допустимого и нового
   DTO, динамическое дерево, nullable UI/SEO, cart/favorites refresh, все локальные
   proxy routes. Чтение через совместимый BE до switch; version metadata additive.
   Новые endpoints справочника доступны до включения использующего их FE.
5. **Cutover, только отдельный запрос**: lock/maintenance по AC-22, запретить старые
   import/rebuild CLI, остановить in-flight worker/admin writes и новый checkout,
   дождаться операций. Финальный backup и повторная сверка, initial snapshot,
   активировать новый reader только при готовых FE и order reader. Сбросить старые
   публичные кэши; проверить URL/search/tree/sitemap/cart/order/replay/media. Затем
   открыть checkout и staff mutations, снять maintenance. Хранить предыдущий
   снимок и согласованный backup до завершения окна наблюдения.
6. **После запуска**: pending/failed imports и notifications, invalidation retries,
   stale clients, ошибки parser, доля missing/unmapped. Приёмка AC-24 включает
   первый vertical slice, до 3000 товаров/трёх редакторов и полный restore drill.

| Момент отката | Действия и ограничения |
| --- | --- |
| До switch и без новых записей | Отключить новую функциональность/вернуть совместимые образы. Additive коллекции можно оставить; legacy каталог остаётся источником |
| После switch, до новых staff writes/orders | Freeze, проверить фактическое отсутствие новых записей, вернуть согласованный reader+FE/состояние; очистить кэши, выполнить smoke. Один rollback image не доказывает совместимость |
| После новых ERP/content/media/order записей | Freeze, сохранить новый backup и дельту. Предпочитать forward fix или откат ERP pointer на сохранённый готовый snapshot через новый reader; контент/новые заказы не стирать. Возврат на legacy требует отдельного reverse migration/reconcile; не восстанавливать весь старый dump поверх новых заказов |

ERP rollback — условный switch на сохранённый валидный snapshot с обновлением
версий/кэшей; не откатывает published контент, ID, jobs и историю заказов.
Удалять новые коллекции/медиа и запускать прежний `--replace-catalog` для отката
запрещено проектом перехода. Cleanup сохраняет active/previous и снимки, ещё
используемые pinned requests/jobs; публикация новых media не перезаписывает legacy files.

## Соответствие требований задачам и приёмке

Номера AC явно сопоставлены URL; номер Issue не выводить арифметикой.

| Требование / проверяемый сценарий | Реализация |
| --- | --- |
| Контракты, неизвестные правила, порядок перехода | [AC-01 #44](https://github.com/logos722/store-new-backNode/issues/44), этот документ и два v1 контракта |
| Постоянные ID/контент, initial migration и повтор без дубликатов | [AC-02 #45](https://github.com/logos722/store-new-backNode/issues/45), [AC-23 #66](https://github.com/logos722/store-new-backNode/issues/66) |
| Единый pinned reader, draft отсутствует во всех выдачах/counts/raw/direct URL | [AC-03 #46](https://github.com/logos722/store-new-backNode/issues/46) |
| Одна категория/предки, aliases/PVC, типизированные attributes/filters | [AC-04 #47](https://github.com/logos722/store-new-backNode/issues/47), [AC-16 #59](https://github.com/logos722/store-new-backNode/issues/59), [AC-18 #61](https://github.com/logos722/store-new-backNode/issues/61) |
| Два полных XML, missing≠0, тип цены и понятные ошибки; фото optional | [AC-05 #48](https://github.com/logos722/store-new-backNode/issues/48); учесть PR #40/B-10 до реализации |
| 7z без traversal/links, квоты/timeouts, закрытый upload | [AC-06 #49](https://github.com/logos722/store-new-backNode/issues/49), [AC-21 #64](https://github.com/logos722/store-new-backNode/issues/64) |
| Durable jobs/lease/restart, просмотр отчёта, stale/double apply, switch без частичных данных | [AC-07 #50](https://github.com/logos722/store-new-backNode/issues/50), [AC-08 #51](https://github.com/logos722/store-new-backNode/issues/51), [AC-09 #52](https://github.com/logos722/store-new-backNode/issues/52) |
| Staff session, CSRF/revoke/CLI, anonymous/customer не получают admin | [AC-10 #53](https://github.com/logos722/store-new-backNode/issues/53), [AC-13 #56](https://github.com/logos722/store-new-backNode/issues/56); учесть PR #41/B-13 |
| Галерея, persistent media, draft preview без публичной утечки | [AC-11 #54](https://github.com/logos722/store-new-backNode/issues/54), [AC-21 #64](https://github.com/logos722/store-new-backNode/issues/64) |
| Save/publish отдельно, stale revision, optional content | [AC-12 #55](https://github.com/logos722/store-new-backNode/issues/55), [AC-15 #58](https://github.com/logos722/store-new-backNode/issues/58) |
| Admin import/report/history/reload и понятный recovery UI | [AC-14 #57](https://github.com/logos722/store-new-backNode/issues/57) |
| Nullable price, disappear/return, публичная карточка/поиск/SEO | [AC-17 #60](https://github.com/logos722/store-new-backNode/issues/60) |
| Старая корзина/favorites, on_request без stock cap, order replay/lookup/notifications | [AC-19 #62](https://github.com/logos722/store-new-backNode/issues/62), сохранить текущие #6/#7/#8/#9/#32 |
| Freshness SSR/Query/tree/search/sitemap после apply/publish/category save | [AC-20 #63](https://github.com/logos722/store-new-backNode/issues/63) |
| Общий backup lock, безопасные CLI/cleanup, restore с запуском приложения | [AC-22 #65](https://github.com/logos722/store-new-backNode/issues/65), [AC-23 #66](https://github.com/logos722/store-new-backNode/issues/66) |
| Сквозной existing+new→import→report→apply→draft→publish→repeat, полная матрица | [AC-24 #67](https://github.com/logos722/store-new-backNode/issues/67) |

Первый вертикальный результат проверять на двух товарах до переноса всего каталога.
После AC-02/03 переоценить работы: отдельно BE, FE, безопасную обработку файлов,
миграцию/репетицию, инфраструктуру и приёмку. Использовать фактическое время slice
и найденные риски; 40–70 часов пока не обязательство. Зависимость AC-03 от AC-04
означает, что переоценка происходит после готовности минимального справочника.

## Проверка AC-01

Критерии #44 адресованы контрактами v1, таблицей неизвестных правил, evidence и
rollout/rollback выше. Review должен проверить совместимость с FE и подтвердить
вопросы владельца 1С до зависимой реализации. Наличие этого плана не означает
готовность MVP, одобрение миграции, обновление Project или закрытие Issue.

Проверки этой ветки, Node 24.22.2:

- `npm ci`: успешно, audit 0 vulnerabilities; manifest/lockfile не изменялись.
- `npm run validate`: environment/syntax успешно, 22 pass, 0 fail, 3 skip.
  Mongo integration suites пропущены без явно настроенной изолированной тестовой
  Mongo/бинарника; новые модели/API этим прогоном не проверялись, они ещё не реализованы.
- `npm run hooks:install`: успешно. Коммит/staging/push/deploy не выполнялись.
- Проверка пяти Markdown файлов: локальные ссылки существуют, три JSON-примера
  разбираются; whitespace/конечные переводы строк проверены отдельно.

Project №2 в этой сессии не обновлён: connector не имеет Projects операций,
`gh` вернул rate limit неавторизованного API, browser access host недоступен.
Текущий статус карточки не подтверждён; локальный результат подготовлен для review,
Issue #44 оставлен открытым. Не записывать локальный статус как подтверждение доски.
