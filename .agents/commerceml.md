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
(номер товара/offer с 1) и, когда известен, `externalId`. Для известного товара
issue дополнительно содержит sourceName (корректный текст до 300 символов), чтобы
отчёт мог показать имя даже при ошибке и пустом rows. Это позиция записи,
не номер строки исходного XML. Сырые XML и сообщения xml2js не возвращаются.
Это проверка входа; готовность immutable snapshot и switch — ответственность AC-09.

## ERP v1, правила неполных offers от 31.12.2026

- Оба XML обязательны. У `Каталог` и `ПакетПредложений` обязателен атрибут
  `СодержитТолькоИзменения="false"`. Пустой каталог запрещён.
- Singleton/array нормализуются для товаров, offers, цен и групп. ID товаров и
  offers непустые, уникальные и сопоставляются точно; ровно один offer на товар,
  offers без товара запрещены. Отсутствие всего offer остаётся ошибкой.
- Обязательны sourceName, одна базовая единица с текстом и `Код`.
  ID <=200 символов, sourceName <=300. По явному решению пользователя:
  отсутствующее/пустое количество становится 0 с `QUANTITY_MISSING`, конечное
  отрицательное decimal становится 0 с `QUANTITY_NEGATIVE`. Это warnings с
  externalId/позицией offer, не ручная запись в рабочую БД. При корректной цене
  опубликованный товар становится on_request; новый остаётся draft.
- Отсутствие блока цен/всех цен или суммы выбранной цены даёт `price:null` и
  warning `PRICE_MISSING`. Карточка и ERP row сохраняются, public/preview имеют
  canPurchase=false/reason=PRICE_MISSING, новый заказ запрещён. Следующий полный
  импорт с ценой восстанавливает доступность без перепубликации контента.
- Переданная цена — decimal >=0 и <=1e9; количество нормализуется в finite >=0.
  Точка и запятая поддерживаются. Exponent, мусор, NaN/Infinity и отрицательная
  цена запрещены. Настоящая цена 0 остаётся допустимой и отличается от null.
- `priceTypeId` задаётся явно серверным caller. CLI принимает
  `--price-type-id ID` либо `COMMERCE_ML_PRICE_TYPE_ID` (flag имеет приоритет).
  Даже единственный тип не выбирается автоматически. Несколько разных типов
  допустимы с явным выбором; повтор любого типа — `AMBIGUOUS_PRICE`.
  Если цены есть, но выбранного типа нет, это `PRICE_NOT_FOUND`, не выбор другой
  цены. Валюта обязательна при числовой цене: RUB/RUR/руб/руб./643 нормализуются в
  RUB, остальное запрещено. При null price отсутствующая валюта допустима; явно
  переданная неподдерживаемая валюта всё равно отклоняется. В ERP row currency=RUB
  обозначает валюту магазина, а не утверждение наличия цены.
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
Предупреждения неполных offers: `QUANTITY_MISSING`, `QUANTITY_NEGATIVE`,
`PRICE_MISSING`; `ARTICLE_MISSING` сохраняется. Они доступны в admin report.

## CLI и legacy replacement

```sh
node seed-from-xml.js --validate-only --price-type-id confirmed-price-type
```

Читает `data/import.xml` и `data/offers.xml`, печатает JSON summary/issues и
завершается с 1 при ошибке. Проверяет ERP без загрузки Mongoose/подключения Mongo,
без проверки файлов изображений. Module import не запускает CLI и не читает .env.
Два XML без фото достаточны. Unit fixtures — `test/fixtures/commerceml`, матрица
и проверки CLI — `test/commerceml.test.cjs`, `test/import.test.js`.

AC-22 полностью отключает `--replace-catalog` до чтения XML/БД; старый host wrapper
также отказывает до backup/maintenance. Validate-only не изменяет каталог. Новый
импорт и ERP rollback проходят через staff upload/report/review/apply; см.
[backup/maintenance](catalog-maintenance.md). Чистая legacy projection остаётся
модульной функцией для fixtures, но не имеет CLI-пути записи.

Ранее AC-05 отклонял missing quantity/price и negative quantity. Решение пользователя
31.12.2026 заменяет только эти правила. Цена выбранного типа по-прежнему задаётся
явно, ошибки ID/связей/валюты/неоднозначности не смягчены. Текущая реальная
проверка и ограничения запуска — [приёмка AC-24](reports/ac24-acceptance.md).
