# AC-24: неполные offers, решение пользователя 31.12.2026

Пользователь явно изменил прежние строгие правила ERP: если количество отсутствует
или отрицательное, принимать 0; если цена отсутствует, сохранить карточку, запретив
оформление до корректной цены. [Общая приёмка](ac24-acceptance.md) и серверные
блокеры остаются отдельными от этой правки. Production не изменялся.

## Новое поведение

| Вход | ERP snapshot | Опубликованная карточка/заказ |
| --- | --- | --- |
| Количество отсутствует/пустое | quantity=0, warning QUANTITY_MISSING | С корректной ценой on_request, заявка разрешена |
| Конечное отрицательное decimal quantity | quantity=0, warning QUANTITY_NEGATIVE | С корректной ценой on_request |
| Цены отсутствуют или сумма выбранной цены отсутствует | price=null, warning PRICE_MISSING | Карточка/URL/content сохранены, price скрыта, canPurchase=false, новый заказ 422 PRODUCT_UNAVAILABLE |
| В следующем импорте появилась корректная цена | Новая цена | Покупка снова доступна, без перепубликации контента |
| Действительная цена 0 | price=0 | Прежнее правило настоящей нулевой цены сохраняется |
| Товар отсутствует в полном XML | ERP row отсутствует | ERP_MISSING; это другое состояние |

Malformed quantity, NaN/Infinity, отрицательная/неправильная цена, неверная валюта,
неоднозначность типов, дубликаты ID и отсутствующее целиком offer остаются errors.
Если есть цены других типов, но нет настроенного типа — PRICE_NOT_FOUND; parser
не выбирает другую цену. Отсутствие валюты допустимо только при отсутствующей цене,
явно переданная чужая валюта остаётся ошибкой. Currency=RUB для price=null — валюта
магазина, не выдуманная цена.

Parser общий для CLI/admin worker; warnings имеют externalId/позицию offers.xml
и сохраняются в отчёте. Storage и apply допускают **явный** price=null, но требуют
числовой quantity>=0. Missing price не заменяется 0/прошлой ценой и не исключает
ERP row из снимка. Public/preview используют reason=PRICE_MISSING; admin detail
показывает presence=present, null price и нормализованный quantity. Frontend parser
уже принимает nullable price и строковую reason, изменения FE исходников не нужны.
Replay ранее сохранённого заказа работает до чтения нового каталога.

## Границы изменений

Ветка `acceptance/ac-24-mvp`, HEAD `6977387a6ffe2e489417255bb12bd4791084e4c9`.
Исходные изменения приёмки сохранены отдельно от этой задачи: baseline
`C:/Users/Admin/AppData/Local/Temp/ac24-offers-baseline-JU7OXH` содержит HEAD/status/
diffs и исходное содержимое tracked/untracked файлов. Ревью этой правки сравнивает
их с результатом; предыдущие тесты/evidence не выдаются за новую работу.

## Реальные данные и ограничение архива

Проверен локальный пользовательский `C:/Users/Admin/Downloads/1cbitrix.7z`,
SHA-256 `4a28f09d3c9e5a2e9c69b0c54c422e96304cb1439cb7d8125234c2ce42c43354`.
Исходный архив не изменялся. Parser получил его настоящие XML:

- 556 rows, valid=true, 0 errors;
- 115 QUANTITY_MISSING, 35 PRICE_MISSING, 556 ARTICLE_MISSING;
- 115 quantity=0, 35 price=null; всего 706 warnings, остальные цены/остатки сохранены.

Первоначальная проверка правил offers требовала перепаковки двух XML в корень:
upload ещё не поддерживал внешнюю папку. По следующему запросу пользователя
добавлен layout `1cbitrix/` вместе с прежним корневым; теперь исходный архив
используется целиком, без изменения bytes и структуры. Исторические фотографии
не управляют будущим ERP импортом.

Opt-in `AC24_REAL_ARCHIVE` + `AC24_REAL_PRICE_TYPE_ID` в integration suite проверяет
два полных upload → worker → report → review → apply исходного `1cbitrix.7z`
на одноразовой Mongo. Проверяются 556 ERP rows, 115 нулевых
остатков, 35 null prices; публикация двух выбранных карточек (priced on_request и
PRICE_MISSING), сохранение ID/slug/контента/публикации после повторного импорта.
Это не миграция и не import на production. Общий extractor определяет единственный
root по оглавлению; worker читает XML из выбранного root при каждой попытке.
Смешанные roots, traversal, links и произвольная вложенность остаются запрещены.

Baseline дополнения о папке: `C:/Users/Admin/AppData/Local/Temp/ac24-wrapper-baseline-GmYT81`,
с исходными tracked/untracked файлами, HEAD/status и diffs до первой правки.

## Проверки

Node 24.22.2, локальные mongod и 7z. `commerceml.test.cjs` покрывает отсутствующие/
пустые/отрицательные quantities, malformed значения, nullable/zero price и сохранение
ошибок currency/type/duplicates. Storage test различает null и пропущенный price.
Сквозной HTTP test проверяет report warnings, on_request, запрет нового заказа,
replay старого заказа при null price, preview/search и возврат корректной цены.
Старые defensive fixtures invalid ERP используют отрицательную цену: null теперь
явно допустимое состояние, а не повреждение.

`npm run validate` с MONGOD_BINARY, MONGOD_TEST_BINARY, TEST_7Z_PATH,
AC23_FRONTEND_ROOT, AC24_REAL_ARCHIVE и AC24_REAL_PRICE_TYPE_ID:
Первый прогон правил offers: **203 pass, 0 fail, 0 skip**,
temp/ac24-offers-validate.log. После поддержки папки `1cbitrix/`:
**206 pass, 0 fail, 0 skip**, temp/ac24-wrapper-validate.log. Включены два полных
импорта исходного архива без перепаковки; весь validate занял около 167 секунд
на Windows. Штатные timeout/квоты upload/worker не увеличивались; только opt-in
real-archive test имеет общий бюджет 10 минут для двух upload/worker/apply циклов.
Дополнительно Linux Node 24.22.2 + 7z в одноразовом контейнере с текущими archive/
preparation/test файлами: **10 pass, 0 fail**, включая symlink/absolute paths и
повторную подготовку обоих layout (temp/ac24-wrapper-linux.log). Контейнер удалён.
Первый раунд ревью обнаружил потерю IMPORT_AMBIGUOUS_ROOT в whitelist ошибок
worker. Код сохранён в terminal job без private message; добавлен regression case.
После исправления повторный validate без opt-in большого реального архива:
**205 pass, 0 fail, 0 skip**, temp/ac24-wrapper-final.log. Повторять два уже
пройденных реальных upload для изменения только error mapping не потребовалось.
Frontend
product/saved-products/order/admin-products/admin-imports tests: **45 pass, 0 fail**,
лог temp/ac24-offers-frontend.log. Исходники frontend не менялись.
Реальный priceTypeId для этого образца подтверждён ранее:
`841092a8-e3d3-11e6-ab94-d017c2d57ada`; он передаётся явно через
AC24_REAL_PRICE_TYPE_ID, а не выбирается по первому XML элементу.
Server backup/timer/configuration и внешний restore этой правкой не исправлялись;
AC-24 остаётся In progress до их приёмки.
