# AC-23: код и репетиция на реальной копии, 31.12.2026

**Статус: код и реальная каталожная репетиция прошли независимое ревью.**
Ветка `feat/ac-23-catalog-migration`, исходный backend HEAD
`14a4e28e4d199e17c2a02d7c386976eb0016b4e0`, исходное дерево чистое.
Frontend читался без изменения: `1ace638f5c5799d6ede5dea07430262fd79fd931`.
Commit/push/deploy/cutover не выполнялись.

## Реализовано

См. [порядок репетиции/cutover/rollback](../catalog-migration.md).
Миграция сохраняет продукты на месте, legacy поля/URL и gallery, создаёт initial
ERP, фиксирует journal и выдерживает повтор до/после snapshot switch. CLI разрешает
только отдельную loopback ac23_* БД. Runtime настройка reader остаётся legacy по
умолчанию; persistent включает public/new orders вместе после completed migration.
Для реальной репетиции подготовлен read-only catalog exporter и точный BSON/files
source restore с сохранением индексов, включая TTL/hidden/wildcard/text options.

## Выполненные проверки

- Node **24.22.2**: `npm ci`, `npm run hooks:install` успешны; audit при установке — 0.
- Финальный `npm run validate` с локальными MONGOD_BINARY, MONGOD_TEST_BINARY,
  TEST_7Z_PATH, AC23_FRONTEND_ROOT: **199 pass / 0 fail / 0 skip**.
- После исправлений целевая migration suite: **14 pass / 0 fail / 0 skip**.
  Два прохода сравнивают точные manifests документов/индексов/files; проверены crash
  recovery, BSON source export/restore, сохранение editor/new ERP, HTTP product,
  search/category/order/media и восстановление во вторую БД/roots. Проверены
  совпадения исходных TTL/hidden/wildcard/text index definitions.
- Реальные frontend-модули TS загружаются с другого checkout в память: парсинг DTO,
  hydration старой Zustand корзины, refetch и sitemap используют HTTP fixture copy.
  UI в браузере/Next deployment этим не подтверждены.
- Новый Bash exporter: `bash -n` и shellcheck через WSL успешны.
- Локальный Linux Docker image собран. Одноразовые Mongo **8.0.34**/volumes:
  stdin exporter → source restore → preflight → apply → apply → verify успешно.
  Отдельный `deploy/checks/catalog-maintenance.mjs` прошёл worker graceful stop,
  lock exclusion, Mongo/files roundtrip, app/reader/links и corruption rejection.
  Внешний restic snapshot этими проверками не создавался.

Независимое ревью завершено отдельным code_reviewer (gpt-6-luna/high).
Первое замечание P2: source restore терял index options. Исправлено сохранением
index specs и восстановлением исходных text keys; добавлено точное сравнение
definitions. Повторное ревью: остаточных замечаний нет. Ревьюер не выполнял
серверные операции и не подтверждал реальную приёмку.

## Реальные данные и границы результата

После первоначального отказа auto-review пользователь подтвердил владение VPS.
Три проверенных файла доставлены в приватный staging, hashes совпали; оператор
сам выполнил sudo exporter. Агент прочитал отчёт, независимо проверил SHA-256
и восстановил каталожную копию. Подробные доказательства и согласованные решения:
[реальная репетиция](ac23-production-inventory.md).

Два apply на 556 товарах совпали по точным manifests, проверены настоящие HTTP/FE
модули, synthetic order/replay/lookup и mongodump/mongorestore в другую Mongo с
изолированным приложением. 35 исторических позиций без цены по решению владельца
сохраняют published URL, но получают ERP_MISSING; три товара размещены в техническом
листе внутри PVC. «Розничная» явно подтверждена. Все 18 прежних категорий сохранены.

Ограничения: не запускался browser UI/Next deployment; export не содержит реальных
orders/staff, а restore проверяет каталог и один synthetic order. Полный внешний
restic backup, timer и проверка актуальных production versions AC-22 обязательны
перед cutover. Реальная исходная XML-выгрузка имеет 115 missing quantity и будет
отклонена новым импортом; исправлять исходные данные 1С отдельно от initial migration.

Финальное независимое ревью этапа реальных данных: gpt-6-luna/high, после повторного
раунда замечаний нет. Wrapper дополнительно закрепляет SHA-256 exporter и выполняет
проверенную root-only копию; bash -n/shellcheck и проверка отказа от другого JS до
Docker прошли. Эта версия wrapper на VPS не применялась: ранее оператор выполнил
точный отревьюенный exporter после ручной сверки staging.

После экспорта production health/product/legacy image независимо ответили HTTP 200.
Локальная rehearsal Mongo штатно остановлена, временные Docker ресурсы удалены,
private доказательства сохранены. Карточка готова к In review; Issue не закрывается.
Production миграция и переключение reader требуют отдельного запроса.
