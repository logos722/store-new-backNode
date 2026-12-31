---
name: orders-notifications
description: Изменять создание заказа, его DTO и модель, расчёт суммы, Excel/SMTP, согласие и защиту повторов с проверкой контракта frontend.
---

# Заказ и уведомление

Читай [поток заказа](../../architecture.md) и актуальный
`C:/store-new/.agents/orders-contract.md`, затем реальные checkout callers.
Путь frontend локальный: при другой машине найди checkout по контексту среды.

## Текущие существенные условия

- Контракт v2: [orders-contract.md](../../orders-contract.md). Вход items id/quantity,
  общий catalog reader определяет snapshot и total одним pin на новый заказ.
  Default пока legacy; persistent требует published + валидный pinned ERP и
  canPurchase. Draft/unknown, ERP missing и invalid ERP дают 422 без частичной
  записи. Stock=0/превышение допускаются как on_request без обрезания quantity;
  PRICE_MISSING (явный ERP price=null) также запрещает новый заказ с 422
  PRODUCT_UNAVAILABLE; replay сохранённого заказа остаётся до catalog lookup.
  unknown stock сохраняется для legacy/истории. Резервирования/оплаты нет.
- Обязателен UUID v4 Idempotency-Key: partial unique index, fingerprint и pending
  notification сохраняются с заказом. Replay — 201, другой payload — 409.
- Lookup по заголовку ключа без контактов. 404 после timeout не разрешает новый ключ.
  Worker lease/retry отправляет сохранённый снимок без ожидания SMTP в HTTP.
  Доставка at least once: не обещай exactly once email.
- После пяти попыток на цикл — failed. Операторский CLI
  `scripts/order-notifications.cjs` показывает очередь без контактов и атомарно
  выдаёт failed-уведомлению новый бюджет; attempts сохраняет общее число попыток.
  Публичный endpoint повторной отправки не добавлять; порядок — в контракте.
- privacyConsent только true, сохраняются факт/серверное время. Полный процесс
  управления согласием/хранением контактов остаётся отдельной задачей B-16.
- Старый frontend marker без ключа требует ручной сверки. Rollout/rollback требуют
  согласования клиента и backend по контракту.

## Как менять

Валидируй структуру/числа/контакты до save/Excel, ограничивай ресурсы; дробность
количества зависит от товарной единицы, а не универсального предположения «только штуки».
Сумма, снимок товара, ответ и Excel должны соответствовать одной выбранной политике.
Для отсутствующего товара/остатка согласуй поведение frontend, не запрещай заявку
молчаливым побочным изменением.

Не встраивай клиентские строки в HTML без экранирования. XLSX и text используют
свои форматы; HTML escape не должен портить их текст. Не логируй контакты и payload.

Для надёжных уведомлений состояние должно переживать перезапуск после save.
Повтор уведомления не создаёт заказ заново. Выбирай минимальный механизм для
нагрузки; отдельный брокер не обязателен. Идемпотентность требует atomic uniqueness,
обработки другого payload, совместимого внедрения и безопасной сверки результата.

## Проверки

Мокируй Order.save и nodemailer до вызова controller; test/order-contract.test.js
проверяет сохранение и SMTP failure. Добавляй сценарии invalid nested input,
несогласованной суммы, отказа БД/Excel/SMTP и корректного 201 с notification status.
Конкуренцию/unique index/restart проверяй на изолированной Mongo, не только mock.
Реальные заказы и письма менеджеру не являются тестовыми fixtures.
AC-19: test/order-catalog.integration.test.cjs с MONGOD_BINARY проверяет HTTP
старой корзины, pinned switch, requested quantity, concurrency/lost response,
lookup/replay и delayed retry/Excel с production adapters. Проверяй replay и доставку
при недоступном каталоге без потери сохранённого снимка. SMTP только mock;
подробная граница frontend и общего cutover — в orders-contract.md.

Для B-05: пять автоматических попыток на цикл, затем failed. Операторский CLI
scripts/order-notifications.cjs показывает counts/stale без контактов и атомарно
выдаёт failed новый бюджет, сохраняя общее attempts. Порядок ручного восстановления
и согласованного rollout — в ../../order-notifications-operations.md.
