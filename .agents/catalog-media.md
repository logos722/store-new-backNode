# AC-11: постоянные media и галерея

Issue [#54](https://github.com/logos722/store-new-backNode/issues/54).
`media_assets` хранит string UUID `_id` (assetId), productExternalId, server storageKey,
mimeType, bytes, width/height и server createdAt/By. Автоматического DDL нет;
явно создать коллекцию и индексы модели при maintenance AC-21/23.

`MEDIA_ROOT` — явно заданный абсолютный приватный каталог вне checkout, без symlinks.
Без него upload/delivery дают 503. В production нужен persistent bind mount/volume
и согласованный backup вместе с Mongo; Docker/Nginx delivery —
[AC-21](upload-infrastructure.md), backup/restore drill — AC-22.
Файлы не входят в Git, Mongo или image. Корень доступен только доверенным процессам.

POST `/api/admin/media` после общей staff/CSRF boundary, до JSON parser:
ровно один `file` и `productExternalId`, порядок частей свободный; query/лишние поля
запрещены. Товар schemaVersion=2 должен существовать. Client filename не используется.
JPEG/PNG/WebP MIME сверяется с действительным decoder format; полный decode/re-encode
удаляет EXIF и trailing payload, сохраняет формат, учитывает orientation. Анимация
не поддерживается. Результат тоже ограничен 10 МиБ.

Бюджеты: input 10 МиБ, 16 млн pixels, 8000 по стороне, multipart 30 секунд,
child decoder hard deadline 10 секунд (Sharp processing timeout 8 секунд), одна
загрузка/decoder на Express процесс, reserve 512 МиБ плюс input/output. Размеры
подтверждены синтетическими fixtures, реальные samples/нагрузка/контейнерные лимиты
ещё требуют проверки AC-21. Sharp native binary должен быть установлен для target OS.
Не переносить Windows node_modules в Linux image.

Запись: новый UUID directory → input → нормализованный image → receipt.json → Mongo.
Уникальный ключ никогда не перезаписывается. До попытки insert ошибка удаляет свой
каталог; неоднозначный DB insert сохраняет image/receipt для reconciliation. Restart
не очищает файлы. Receipt и unused uploads не публикуются.

Upload не меняет draft/published. `saveProductDraft` проверяет до CAS уникальный
ordered gallery <=20, alt<=300, существование assets и принадлежность externalId;
первый элемент главный. [AC-12](catalog-editor.md) вызывает `validateGallery`
повторно перед publish внутри `withReferenceWrite`; HTTP edit/publish в AC-11 не добавляются.

GET `/api/admin/media/:id/preview` staff-only, private/no-store. GET `/api/media/:id`
проверяет published gallery товара-владельца и отдаёт только bytes с правильным MIME
и nosniff, без metadata. URL неизменяем по UUID, ответ пока no-store (без новых Nginx
cache rules). Непубличный/чужой/неизвестный asset даёт одинаковый 404. Публичный adapter
использует IMAGE_HOST + `/api/media/:id`, gallery только из published, с исходным порядком
и alt. Missing/foreign links оставляют unresolved gallery: product DTO 503.
Legacy `/images` и URL не меняются; default reader всё ещё legacy.

Delete/cleanup API и automatic GC отсутствуют. Все assets сохраняются, включая
draft-only, published, unused и неоднозначные receipts. Поэтому ERP import не может
удалить используемые media. AC-22 cleanup обязан учитывать оба снимка и незавершённые
операции под общим maintenance gate; проверка references с последующим unlink без
координации с draft/publish недопустима.

`test/media.integration.test.cjs`: реальный Sharp и отдельный временный mongod при
MONGOD_BINARY, без рабочего MONGO_URI. Проверяются upload/CSRF/preview/public access,
MIME/коррупция/пиксели/размер/лишние поля, ownership, reorder и неизменность published,
production aggregation adapter, reconnect persistence и ambiguous insert. Публикация
снимка в fixture выполняется напрямую: AC-12 HTTP publish не объявлен проверенным.
