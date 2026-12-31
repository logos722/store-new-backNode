# Контракт заказа v2 (A-04 / backend #32)

Заказ — заявка менеджеру, без оплаты и резервирования. Серверный снимок цены
фиксируется при первом сохранении; менеджер подтверждает исполнение/наличие.

## HTTP

Публичные POST `/api/orders` и GET `/api/orders/result` ограничены orders rate
limiter. Оба требуют `Idempotency-Key`: случайный UUID v4 из crypto.randomUUID().
Это bearer capability: не помещать в URL, логи или аналитику. В БД хранится SHA-256
ключа. Lookup не принимает orderId и не возвращает контакты. Ответы — no-store.

```json
{"items":[{"id":"externalId","quantity":1.5}],"customerInfo":{"email":"test@example.com","name":"Тест","phone":"79990000000","city":"Москва","comment":"","privacyConsent":true}}
```

id — externalId, не slug/Mongo _id. До 200 различных позиций; дубликаты запрещены.
Количество >0, до 1 000 000, до трёх десятичных знаков: единица берётся из каталога,
универсального запрета дробных единиц нет. Контакты ограничены по длине; согласие
только boolean true. Хранится факт принятия и серверное время, без заявления
о полном юридическом аудите согласия. Лишние name/price/total/image игнорируются.
Fingerprint — нормализованные id/quantity и контакты, позиции отсортированы.

Для нового заказа общий catalog reader один раз вызывает pin, затем читает все
externalId через orderProducts. Default composition пока legacy; persistent
включается одновременно с публичными handlers при общем переходе каталога,
см. [reader](catalog-reader.md). Наличие catalog_state само по себе его не включает.

В persistent режиме читаются только published карточки и один pinned ERP importId.
Неизвестный/удалённый ID, slug вместо externalId и draft-only — 422 UNKNOWN_PRODUCT.
Опубликованный товар без ERP строки или с PRICE_MISSING (цена null) —
422 PRODUCT_UNAVAILABLE; некорректные ERP
данные — 422 INVALID_PRODUCT_PRICE. Явный canPurchase=false запрещает новую заявку,
даже если в объекте остались числовые цена/остаток. Одна плохая строка отклоняет
весь заказ без частичного сохранения. Клиентские поля доступности игнорируются.

stock=0 или requested quantity>stock допускаются как on_request; исходное
запрошенное количество сохраняется без обрезания, включая дробные единицы.
Достаточный stock даёт available. Legacy stock без числового значения даёт unknown;
в persistent режиме повреждённый ERP stock отклоняется. Это снимок остатка,
не гарантия наличия и не списание. Исторический unknown остаётся читаемым.
inStock не заменяет stock. Цена — RUB (пустая валюта исторического каталога
означает RUB; принимаются RUB/RUR/643/руб/руб.). Неподдерживаемая валюта,
нечисловая/отрицательная цена — 422 INVALID_PRODUCT_PRICE. Цена округляется до
копеек; каждая строка — целочисленным расчётом с округлением половины вверх,
total — сумма строк. Изменение цены фиксируется сервером без доверия клиенту.
Replay существующего заказа и lookup не читают каталог: прежние items/total
возвращаются и после изменения цены, исчезновения ERP строки/публикации либо
отказа каталога. Изменение нормализованного payload с прежним ключом остаётся 409.

POST возвращает 201 для сохранённого заказа, включая replay; GET — 200:

```json
{"success":true,"orderId":"507f1f77bcf86cd799439011","total":18.53,"currency":"RUB","items":[{"id":"externalId","name":"Товар","price":12.35,"quantity":1.5,"lineTotal":18.53,"image":"https://example.com/image.jpg","unit":"м","stock":0,"availability":"on_request"}],"notification":{"status":"pending"}}
```

Уведомление: pending/sending/retry/sent/failed. Не отменяет сохранение. Снимок при replay
тот же, статус уведомления может обновиться. Клиент использует server items/total.
400 — неверный DTO/ключ; 409 IDEMPOTENCY_CONFLICT — другой нормализованный payload
с тем же ключом; 422 — ошибка товара; 429 — rate limit; 503 ORDER_UNAVAILABLE —
неопределённый исход, сохранить ключ. GET 404 — пока не найден, исходный POST ещё
может сохраниться. После timeout/невалидного ответа: lookup; при 404 повторять тот
же DTO с тем же ключом. Новый ключ из-за timeout/5xx/404/возраста запрещён.

## Хранение и доставка

Уникальный partial index `{idempotencyKeyHash:1}` — только для строковых ключей.
Старые заказы без ключа остаются и не получают автоматического уведомления.
POST ждёт успешного Order.createIndexes() до записи; ошибка индекса — 503.
Операция additive, без удаления чужих индексов. Single-document save атомарно
содержит заказ, fingerprint и pending notification; write concern majority.
Конкуренцию разрешает unique index, проигравший читает победителя. Ключи без TTL:
удаление ключа отдельно от заказа снова разрешит дубли.

Worker запускается только при node app.js, не при импорте app в тест.
Раз в 5 секунд берёт одну due-запись через атомарный lease 120 секунд,
продлевает lease каждые 40 секунд, проверяет token при завершении. Ошибки
конфигурации/Excel/SMTP дают retry с задержками 30/60/120/240 секунд до пяти попыток без потери
заявки. Затем failed. Просроченный sending подхватывается с оставшимся бюджетом; исчерпанный lease становится failed без новой отправки. Email и Excel
используют сохранённый снимок, HTML экранирован, Message-ID стабилен по orderId.
Доставка at least once: сбой после принятия SMTP до записи sent может дать повторное
письмо; Message-ID не гарантирует дедупликацию получателем. Заказ остаётся одним.
Контролировать backlog pending/retry и возраст записей; исправление SMTP не требует
повторного POST. Исторические заказы автоматически не рассылаются.

## Внедрение и frontend

Изменение клиента и backend согласованное. Старый клиент без ключа получает 400
до записи; legacy fallback нет. На время перехода закрыть checkout, выкатить
backend (проверить индекс), затем клиент и открыть checkout. Rollback на старый
backend после открытия retry-клиента небезопасен: снова закрыть checkout, сначала
вернуть совместимый клиент. Production deploy/индексы здесь не запускались.

Frontend fix/a-03-a-04 хранит UUID и SHA-256 нормализованного запроса в
pending-order-submission без контактов. Web Lock ограничивает вкладки; lookup и
retry после reload разрешены для прежнего fingerprint. Изменённый payload,
повреждённый или старый marker `{startedAt}` требует ручной сверки. Старый marker
нельзя превратить в новый ключ: заказ мог сохраниться старым API. Не очищать
изменённую корзину по результату другого payload. Очистка/purchase — после проверки
полного подтверждения и совпадения ids/quantities. Клиентские storage/locks не
заменяют серверной гарантии; новая попытка с новым ключом — отдельный заказ.

## Проверки

Node 24.22.2: npm ci, npm run validate, npm run hooks:install.
test/order-contract.test.js — fixtures/SMTP mock. Для реального индекса и
lease/restart задать MONGOD_TEST_BINARY путём к mongod и выполнить
`node --test test/order-mongo.test.js`: отдельный процесс на случайном loopback-порту
и временная БД, без MONGO_URI. Без бинарника этот тест явно skipped в offline
validate. В сессии проверен на локальной MongoDB 8.0: 20 параллельных POST,
replay после reconnect, сохранение перед потерей ответа, partial index со старыми
заказами, конфликт, неизвестный товар, два worker, expired lease/retry/sent.
Production не проверен, реальные письма не отправлялись.

AC-19: `test/order-catalog.integration.test.cjs` при MONGOD_BINARY проверяет
новый каталог с рабочими reference/media adapters на отдельной временной MongoDB.
Прямой HTTP POST старой корзины, отсутствие частичной записи, stock=0/превышение
с дробным requested quantity, switch между pin и order query, параллельные повторы,
потерянный ответ, reconnect, HTTP lookup/replay при недоступном каталоге и доставка
сохранённого снимка через retry/Excel. SMTP замокирован; MONGO_URI не используется.
Конкурентные запросы идут через controller с реальной БД, без обхода HTTP limiter
в приложении. Без бинарника suite явно skipped. Это серверная приёмка; обновление
persisted cart/favorites и всех quantity/checkout callers остаётся frontend AC-19.

Операторские команды, лимиты попыток, переход на failed и приёмка B-02/B-03/B-05 —
[эксплуатация уведомлений](order-notifications-operations.md).
