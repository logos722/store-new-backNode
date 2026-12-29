# Catalog/search query после B-08

Проверено по HTTP fixtures и отдельной Mongo 2026-12-27. Это контракт backend,
не заявление о применении на production.

## Общие правила

Все скалярные параметры — одиночные строки, окружающие пробелы обрезаются.
Повтор scalar, nested query, неизвестный ключ, abc/NaN/Infinity, пустое числовое
значение и недопустимый диапазон → 400 `{code: INVALID_QUERY, error}` до БД.
Search сохраняет прежние EMPTY_QUERY/QUERY_TOO_SHORT/QUERY_TOO_LONG для текста.
Mongo ошибки остаются 500 без деталей, не преобразуются в пустую выборку.

page — десятичное целое 1..10000, default 1. limit — целое >=1:
catalog default 10 / max 5000, search default 20 / max 50.
Offset `(page-1)*limit` не больше 1 000 000, иначе 400.
Limit 5000 сохранён для имеющегося frontend sitemap; UI обычно использует 20.
Это конечная граница совместимости, не измеренный оптимум нагрузки.

## Catalog /api/catalog/:groupId

groupId — непустой path до 200 символов. Query:

- minPrice/maxPrice: конечные неотрицательные десятичные числа <=1e12,
  min<=max. Ноль учитывается, а не теряется из-за truthiness.
- inStock: 0/1/false/true; true/1 означает quantity>0. Default 0.
- category: одна непустая текстовая категория до 200 символов.
- categories: один или повторяемый параметр (до 50 строк по 200 символов),
  без пустых значений/объектов. Дубликаты удаляются; `$in` сохраняет multiselect.
  Одновременные category и categories отклоняются как неоднозначные.
- sort: name-asc (default), name-desc, price-asc, price-desc.

Каждый sort дополнен externalId:1, _id:1. Поиск сортирует name:1,
externalId:1, _id:1. Это обеспечивает определённый порядок при равных значениях
на неизменных данных; изменения ассортимента между запросами всё ещё могут
сдвинуть offset pagination. Snapshot/cursor pagination здесь не вводится.

Ответ catalog сохраняет `{category,products,page,totalPages,total}`.
totalPages = ceil(total/нормализованный limit), всегда конечен.
При total=0 сохраняется прежний 404 Category not found (включая отсутствие
совпадений фильтра). При total>0 и странице за концом — 200 products:[],
с действительными total/totalPages. Frontend next-page опирается на totalPages;
форма DTO не меняется. Отличать неизвестную группу от пустой без отдельной
модели групп нельзя; это изменение не придумывает такую модель.

## Search /api/search

Допустим ровно один из q/query, а также page/limit. Текст нормализуется
normalizeRu и проходит прежние ограничения 2..60 символов/наличие букв или цифр.
До нормализации ограничен raw size 200. Regex metacharacters экранируются;
запрос — prefix по name_search/fullName_search. Пустой результат — прежний
200 `{query,page,limit,results:[]}`. Stock и totalPages в search DTO не добавляются.

## Проверки

`test/query-parameters.test.cjs`: HTTP-invalid queries до Product.find/count,
реальные route/Express parsing, нулевые цены, stock, categories, bounded limit,
finite metadata, пустая страница/категория и literal regex.
`test/query-pagination.integration.test.cjs`: временная Mongo, 7 товаров с
одинаковыми name/price, три соседние страницы и повтор страницы без дублей.
Fixture вставляется напрямую в отдельную коллекцию; save hooks не предмет B-08.

Mongo suite включается MONGOD_BINARY либо NOTIFICATIONS_TEST_MONGO_URI с
loopback URI. Без них явно skipped; локально выполнена без skips. CI может
использовать Mongo service B-05 после слияния. Реальные БД/заказы не использованы.
Новые индексы/обещания ускорения не добавлялись; нагрузочные измерения — B-15.
