# AC-12: редактор карточек

Issue [#55](https://github.com/logos722/store-new-backNode/issues/55).
Реализован раздел products [admin v1](contracts/admin-catalog-admin-v1.md):
GET list/detail/preview, PATCH draft и POST publish. Все routes подключены только
после общей staff/CSRF boundary. Ответы private,no-store; preview также noindex.
Существующий public reader остаётся legacy до согласованного cutover.

GET `/api/admin/products` принимает page/limit, q, categoryId, publication, erp.
Поиск — буквальная подстрока по draft.name, externalId и артикулу активного ERP;
trim/lowercase/ё→е, включая кириллицу; regex/selectors от клиента не используются.
categoryId фильтрует выбранную категорию draft точно, без потомков.
publication=draft означает отсутствие published; изменённый draft опубликованной
карточки остаётся publication=published. hasUnpublishedChanges сравнивает содержимое
снимков, а не только revision (no-op save может не менять содержимое).
Sort updatedAt desc,externalId asc; общие пределы admin pagination. Summary/detail
строятся явной проекцией; Mongo IDs, legacy поля и storage metadata не возвращаются.
ERP pointer читается один раз на запрос; missing не получает старые price/quantity.

PATCH принимает только `{revision,draft:{...changedFields}}`. Точные JSON types,
лимиты и неизвестные/nested поля проверяются до catalog IO, без Mongoose casting.
Пустые name/description/arrays и null categoryId допустимы в draft.
Несуществующие category/definition, неверный scope/type/enum и чужие assets
отклоняются. Даже при ещё пустом registry нельзя сохранить неизвестные ссылки.
Строки являются обычным текстом: JSON не интерпретирует HTML; UI должен выводить
их как текст, без innerHTML. Rich text и HTML renderer отсутствуют.

Save и publish сериализуются с reference mutations через `withReferenceWrite`.
Revision проверяется до семантической валидации и повторно в CAS.
Save увеличивает revision даже для no-op, сохраняет updatedBy/At сервера и не
меняет published. Publish внутри gate повторно проверяет весь draft, активный
конечный путь категории и принадлежность всей gallery. Одна CAS запись копирует
draft в published, увеличивает revision, ставит published.revision равной новой
revision, пишет publishedAt/By и `publicationInvalidation:pending`.
ERP missing не запрещает publish и сохраняет unavailable/ERP_MISSING.
После потерянного ответа сначала GET detail; автоматического повторного publish нет.

GET preview разрешает неполный draft и использует текущий ERP, категории,
определения и упорядоченные draft assets. Media URL относительный
`/api/admin/media/:id/preview`, всегда за staff boundary; public media по-прежнему
проверяет только published. Preview не проходит public parser и не публикуется
через public product route. Категория может быть null, publishedRevision — null.

## Версия и invalidation

`publicationInvalidation` — durable intent в той же карточке, что published CAS;
ошибка до CAS не оставляет ложную публикацию. AC-20 должен поглощать intent с CAS
по externalId + published.revision, не повторяя бизнес-операцию; переводить в
complete, сохраняя поле. В этой задаче invalidation worker/Next refresh не добавлен.
Сохранение draft не создаёт intent и не меняет public token.

Persistent pin добавляет к непрозрачному token ERP/registry сумму published.revision
карточек с publicationInvalidation. Mongo Decimal сохраняет точную сумму; каждая
публикация увеличивает её, включая первый publish и publish без изменения контента.
Это read-only aggregate с одним результатом, без второго неатомарного обновления
глобального singleton после CAS. Поле нельзя удалять при acknowledgement/cleanup;
unpublish/delete published в MVP отсутствуют. Исходные мигрированные снимки без
intent не меняют прежний token до первой редакторской публикации.

Есть явные maintenance indexes для admin sort и publication aggregate, без DDL
при импорте app. Подготовка — prepareCatalogStorage при остановленных writers.
Подсчёт версии и поиск всё ещё просматривают набор карточек; для масштаба 3000
проверяется explain обоих запросов. Локально publication aggregate+explain занял
около 20 мс на 3004 карточках (3004 documents/keys examined); production SLA этим
не подтверждён. Pin фиксирует ERP и
справочник, но не создаёт multi-document snapshot карточек при параллельном publish;
token — сигнал обновления, не обещание воспроизводимого снимка нескольких запросов.

## Проверки

`test/admin-products.test.cjs` проверяет типы/лимиты и HTTP rejects до catalog IO.
`test/admin-products.integration.test.cjs` при MONGOD_BINARY запускает отдельный
standalone mongod со случайным loopback port и новым временным dbpath, без рабочего
MONGO_URI. Проверяются real HTTP/CAS, access/CSRF, поиск/пагинация, draft/public
изоляция, preview, stale save/publish и два редактора, optional/invalid content,
ERP missing, media upload/ownership/revalidation/delivery, reference race,
сохранение published/intent после reconnect, неизменность при отказе CAS,
проверка сохранённого draft до casting, bounded facet и explain на 3004 карточках.
Frontend checkout не менялся; production/HTTPS/Nginx/cutover здесь не проверяются.
