# AC-24: замечания первого production-импорта, 01.01.2027

Пользователь подтвердил applied задания f3b8d020-b606-4306-82a7-b10b58ee2679:
556/556, invalidation complete. Это evidence пользователя; повторный импорт в
production в рамках исправлений не запускался. Исправления находятся в ветках
`fix/ac24-import-feedback` backend и frontend. На момент локальной проверки
выкладка ожидалась; её последующее подтверждение приведено в конце отчёта.

## Изменения

- Во время POST upload рядом с формой видны indeterminate progress, время ожидания
  и «Загрузка архива…»; повторный клик заблокирован. После потери ответа сохраняется
  прежняя защита через маркер и сверку истории. Процент передачи не имитируется.
- Upload и prepare используют XML-only extractor. Весь manifest по-прежнему
  проверяется на пути, links, layout, число entries и expanded budget; извлекаются
  только два XML. Общий extractor сохраняет полный default-режим. ERP import не
  обновляет gallery, фотографии остаются в сохранённом исходном архиве.
- Items отчёта содержат name рядом с externalId, включая missing и validation
  при доступном имени. Старые отчёты получают имя из stored row/sourceName diff.
- Пагинация переносит фокус и прокрутку к заголовку отчёта.
- Красная «Пропуск просмотра отчёта» после confirm вызывает существующий review
  текущей версии; статус становится «Просмотрен». Apply выполняется отдельной
  кнопкой; version/base/actor/error/CAS guards сохранены.
- GET job/list добавляет createdByName/history.actorName одним projected staff
  query на страницу. ID сохраняются; удалённый автор остаётся с ID. Старые DTO
  поддерживаются frontend, для своего ID можно использовать имя текущей сессии.

## Локальные проверки

Node 24.22.2, Windows MongoDB 8.0, настоящий 7z. Backend `npm run validate`:
210 passed, 0 failed, 0 skipped. После добавления дополнительного regression-test
для sourceName при ошибочном ERP: targeted CommerceML/report — 40 passed.
Frontend `npm run validate` прошёл, включая lint, production build, types,
контрактные тесты и локальные HTTP fixtures. После исправления CSS specificity
полный frontend validate повторён успешно.

Один и тот же локальный 1cbitrix.7z (2 334 617 байт, 523 файла, expanded
13 869 233 байта): full extraction 33 879 мс; XML-only 146 мс. Это разовые локальные
замеры listing+extraction, не SLA и не время полного production-импорта.
Windows real-7z integration покрывает XML-only с фотографиями, wrapper, полный
expanded budget и запрет неожиданного файла. Linux-ветка symlink tests дополнена,
но в этой сессии не запускалась: в WSL доступен Node 20.11.0 и отсутствует 7z;
подмена требуемого Node 24 не выполнялась.

Playwright MCP, изолированный контекст, production Next + локальная staff/API
fixture без настоящих аккаунтов, заказов и изменений production:

- Задержанный POST: индикатор/disabled button сразу видны, upload отправлен один
  раз, uncertainty warning во время активной попытки скрыт.
- Видны название+ID товара и имя автора. Переход на страницу 2 дал top=24 px,
  focus на заголовке отчёта.
- Отмена confirm не отправляет review; согласие отправляет review и разрешает
  отдельный apply, но apply requests остаются 0 и job остаётся ready.
- Stale report блокирует skip/apply. При искусственно заданном errors=1 обе
  кнопки тоже отключены; серверные проверки ошибок покрывает backend suite.
- После повторной сборки подтверждён красный background rgb(180,35,24) с белым
  текстом. На 390 px scrollWidth=390; мобильный screenshot просмотрен.

Известные ограничения fixture: anonymous /me ожидаемо даёт 401;
catalog-freshness fixture не реализован и отвечает 404, что видно в console.
Проверки не подтверждают production HTTPS/Nginx, Linux-specific symlink execution
или фактическую задержку после будущей выкладки. Секреты staff-сессии не используются
и не сохраняются в артефактах.

## Production-выкладка, 01.01.2027

Пользователь подтвердил установку frontend, применение исправлений и загрузку
следующего архива примерно за 5 секунд. Это время upload по наблюдению пользователя,
не полный цикл подготовки/review/apply и не независимый серверный benchmark.

Агент проверил через GitHub connector успешные check/publish/deploy:

- Backend merge commit `44095df0802bb5427da1347423d0287886b678c6`,
  [run 53149176006](https://github.com/logos722/store-new-backNode/actions/runs/53149176006).
- Frontend merge commit `c7855c6b51c05615f7daeb1e3fea6a71900c64ba`,
  [run 53149857752](https://github.com/logos722/store-new/actions/runs/53149857752).

Независимые read-only production проверки на 14:33 UTC (17:33 MSK): health/ready,
catalog-tree, catalog page и sitemap = 200; anonymous admin/me = 401.
556 уникальных товаров, 20 категорий, у всех 35 price=null canPurchase=false;
все товарные URL есть в sitemap, 20/20 проверенных изображений доступны.
Текущие container digests в этой сессии root-inspect не проверялись; успешные
CI deploy jobs и публичный HTTP evidence не подменяют такую сверку.
