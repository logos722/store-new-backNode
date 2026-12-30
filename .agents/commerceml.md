# AC-05: полная CommerceML-выгрузка

`services/commerceml.js` — общий parser/validator без Mongo, моделей, файлового IO
или фоновых процессов. `parseCommerceMl(importXml, offersXml, {priceTypeId})`
принимает два XML-текста. `parseXml` + `validateCommerceMl` дают ту же проверку
для уже разобранных документов; этим путём пользуется CLI. Будущий admin worker
AC-06…09 должен вызывать этот модуль, а не создавать отдельный parser.
HTTP imports/jobs пока не реализованы этой задачей.

Результат `{valid, rows, issues}`. `rows` содержат только ERP поля, совместимые
с `insertErpRow` после добавления server importId/schemaVersion. При любой ошибке
`rows=[]`: частичный набор нельзя принять за готовый snapshot. В `issues`:
`severity`, `code`, `file`, `field`, безопасный `message`, а для строк — `index`
(номер товара/offer с 1) и, когда известен, `externalId`. Это позиция записи,
не номер строки исходного XML. Сырые XML и сообщения xml2js не возвращаются.
Это проверка входа; готовность immutable snapshot и switch — ответственность AC-09.

## Строгий ERP v1

- Оба XML обязательны. У `Каталог` и `ПакетПредложений` обязателен атрибут
  `СодержитТолькоИзменения="false"`. Пустой каталог запрещён.
- Singleton/array нормализуются для товаров, offers, цен и групп. ID товаров и
  offers непустые, уникальные и сопоставляются точно; ровно один offer на товар,
  offers без товара запрещены. Нет fallback missing→0.
- Обязательны sourceName, одна базовая единица с текстом и `Код`, quantity,
  выбранная цена с типом и валютой. ID <=200 символов, sourceName <=300.
  Цена — decimal >=0 и <=1e9, quantity — finite decimal >=0; точка и запятая
  поддерживаются. Exponent, числовые префиксы/мусор, NaN, Infinity, negative запрещены.
  Настоящие нули допустимы, как в существующем order contract; missing — ошибка.
- `priceTypeId` задаётся явно серверным caller. CLI принимает
  `--price-type-id ID` либо `COMMERCE_ML_PRICE_TYPE_ID` (flag имеет приоритет).
  Даже единственный тип не выбирается автоматически. Несколько разных типов
  допустимы с явным выбором; повтор любого типа — `AMBIGUOUS_PRICE`.
  Валюта обязательна: RUB/RUR/руб/руб./643 нормализуются в RUB, остальное запрещено.
  Если заданы `Единица`/`Коэффициент` цены, они должны совпадать с базовой единицей/1;
  пересчёт цены упаковки без бизнес-правила не производится.
- Article optional: null и `ARTICLE_MISSING` warning вместо выдуманного значения.
  Группы optional, сохраняется первая группа (legacy правило). Classifier,
  реквизиты/описание/вес и XML `Картинка` не нужны для ERP. Image/gallery/editorial
  поля не входят в rows; отсутствие import_files не блокирует проверку.
- DTD/custom entities запрещены. Archive/file/size/time limits — AC-06/21,
  этот модуль не распаковывает и не принимает HTTP upload.

Основные коды: `XML_REQUIRED`, `INVALID_XML`, `UNSUPPORTED_XML`,
`FULL_EXPORT_REQUIRED`, `EMPTY_CATALOG`, `DUPLICATE_ID`, `MISSING_OFFER`,
`UNMATCHED_OFFER`, `PRICE_NOT_FOUND`, `AMBIGUOUS_PRICE`, `MISSING_FIELD`,
`INVALID_NODE`, `INVALID_TEXT`, `INVALID_NUMBER`, `UNSUPPORTED_CURRENCY`,
`UNSUPPORTED_PRICE_UNIT`. Поля configuration указывают на неверный priceTypeId.

## CLI и legacy replacement

```sh
node seed-from-xml.js --validate-only --price-type-id confirmed-price-type
```

Читает `data/import.xml` и `data/offers.xml`, печатает JSON summary/issues и
завершается с 1 при ошибке. Проверяет ERP без загрузки Mongoose/подключения Mongo,
без проверки файлов изображений. Module import не запускает CLI и не читает .env.
Два XML без фото достаточны. Unit fixtures — `test/fixtures/commerceml`, матрица
и проверки CLI — `test/commerceml.test.cjs`, `test/import.test.js`.

`--replace-catalog` остаётся отдельной **legacy maintenance** операцией через
production wrapper с backup/lock. После общей ERP-проверки строит legacy projection
description/category/weight/image, проверяет Mongoose schema и указанные image paths,
потом staging/indexes/rename. Поэтому успешная ERP validate-only ещё не подтверждает
готовность legacy фотографий/metadata к replacement. Защита от replacement
schemaVersion>=2 сохранена. Этот путь нельзя использовать для admin ERP apply;
редакторские данные постоянного каталога через него не обновляются.

Проверены синтетические fixtures, не фактическая выгрузка 1С. Конкретный priceTypeId,
формат единиц/кратности, политика negative/missing offer и нулевой цены требуют
подтверждения владельцем перед production AC-09/23. Текущий валидатор применяет
строгий v1 из AC-01, не подбирает настройки по реальным данным автоматически.
