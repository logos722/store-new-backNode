# AC-24: сквозная приёмка MVP, 31.12.2026

Задача [#67](https://github.com/logos722/store-new-backNode/issues/67), эпик #43.
Миграция production-каталога и запуск нового импорта завершены 01.01.2027.
Текущие результаты после выкладки и оставшиеся эксплуатационные проверки — в
[итоговом дополнении](ac24-cutover-preparation.md#завершение-перехода-и-production-проверка-01012027).
Исправления первого реального импорта и их поставка — в
[отчёте обратной связи](ac24-import-feedback.md#production-выкладка-01012027).
GitHub #67 уже closed/completed по решению владельца; этот статус не означает,
что все перечисленные ниже локальные сценарии повторены в production.

## Историческое решение первой локальной приёмки, 31.12.2026

Локальная приёмка BE/FE и Docker пройдена. **Production запуск не принят**:
полный внешний restore и production-конфигурация остаются блокерами.
Новые правила неполных offers и повтор реальных XML описаны в
[дополнении](ac24-offers-policy.md); поддерживаются корень архива и папка `1cbitrix/`.
Карточка остаётся In progress; этот отчёт не разрешает cutover.

Исторический статус выше не отражает последующие действия владельца/сервера.
Подтверждённые обновление backup, restore скачанной полной копии, timer и текущая
подготовка миграции — в [дополнении AC-24](ac24-cutover-preparation.md).

## Исходная точка и первоисточник

- Backend: чистый `master` `6977387a6ffe2e489417255bb12bd4791084e4c9`,
  отдельная ветка `acceptance/ac-24-mvp`.
- Frontend: чистый `2606ab5e4b07e5c682678cd80d5f220ed59b6e8c`, `C:/store-new`.
  Выполнялись сборка/проверки и браузерные сценарии; исходники FE не менялись.
- Baseline HEAD/status/staged/unstaged сохранён до первой правки в private temp
  `ac24-baseline-ef759669d9f44b289aef85bf0841992f`.
- Полный первоисточник прочитан по предоставленному пользователем пути
  `C:/Users/Admin/Downloads/План реализации каталога и админки текущего сайта.md`.
  SHA-256: `d5c4ef306c412ccb35feda0ad41e25e887996fdc614d1fb7482180a85de13586`.
  Матрица ниже относится к этой версии; документ не копируется в репозиторий.
- Прямые зависимости AC-14/15/16/18/19/20/23 в GitHub закрыты с completed;
  наличие закрытого Issue отдельно от прохождения сценария.

## Матрица требований ТЗ

«Пройдено» ниже относится к указанному локальному окружению. Для исторических
реальных данных используется датированное evidence AC-23, без нового объявления
его результатов текущим production-состоянием. Номера AC соответствуют #44–#67
по [реестру](../plans/admin-catalog.md#соответствие-требований-задачам-и-приёмке).

| Раздел/требование ТЗ | Issue | Сценарий и доказательство | Результат/граница |
| --- | --- | --- | --- |
| §1, постоянные `_id`/externalId/slug, контент отдельно от ERP | AC-02/03/23 | `catalog-storage`, `catalog-reader`, `catalog-migration` integration; AC-24 повтор сравнивает ID/URL/content | Пройдено на standalone Mongo |
| §1, save отдельно от publish; обязательны название и конечная категория, optional поля пустые | AC-12/15 | `admin-products.integration`, браузер save → private preview → publish → публичная карточка | Пройдено; save не меняет публичное название |
| §1, два редактора/revision | AC-12/15 | `admin-products.integration`; AC-24 три настоящие staff sessions, stale PATCH второго получает 409 | Пройдено |
| §1/8, дерево/одна категория/предки/aliases/PVC/typed attributes/filters | AC-04/16/18 | `catalog-references.integration`; FE `admin-references.test`, `catalog-tree.test`, `smoke-catalog-tree.mjs` | Пройдено на fixtures, включая создание без rebuild, rename/move/циклы и API failure |
| §2/8, общий pinned ERP reader для detail/catalog/search/order | AC-03/19 | `catalog-reader.integration`, `order-catalog.integration` | Пройдено, включая switch между чтениями |
| §2/8/12, draft не виден в API/counts/search/filters/sitemap/direct URL/новом заказе | AC-03/12/17/18/19 | reader/editor/order suites; AC-24 проверяет 404 и неизменный count до publish | Пройдено; preview anonymous 401 |
| §2/8, missing ≠ 0, старый URL и контент сохраняются | AC-03/17/19/23 | AC-24 disappear/return; браузер missing карточка/корзина/JSON-LD | Пройдено: price=null, canPurchase=false, URL 200, без Offer; checkout disabled |
| §2/8, quantity=0/выше остатка допускает заявку | AC-19 | `order-catalog.integration`; браузер quantity=3 при stock=0 → POST 201 | Пройдено, синтетический заказ, SMTP mock |
| §3, общий CommerceML parser, singleton/array, полная выгрузка, offer/ID/price/currency/quantity | AC-05/24 | `commerceml.test`, `import.test`, archive/preparation suites; новые правила неполных offers | Реальные XML приняты с warnings; layout 1cbitrix поддержан, см. дополнение |
| §3, артикул optional, не выдумывается | AC-05/08/14/15 | `commerceml.test`, `import-report.test`, FE contracts | Пройдено: предупреждение при отсутствии; sourceName/article видны отдельно |
| §3/7, только два XML, без import_files; Картинка не управляет gallery | AC-05/06/09/11 | Новый AC-24 test создаёт настоящий 7z только с XML и `Картинка=missing.jpg`; manual gallery переживает повтор/missing/return | Пройдено |
| §3, upload/report/review/apply/history/reload | AC-06/07/08/09/14 | Новый AC-24 HTTP slice; браузер настоящий upload 3000 → reload по job ID → все 60 страниц → review → apply | Пройдено, 202/applied, history в Mongo |
| §3/12, stale report, два jobs, повтор apply/потерянный ответ | AC-07/08/09/14 | `import-worker.integration`, `import-apply.integration`, FE admin imports smoke; AC-24 stale apply 409/replay 200 | Пройдено |
| §3/9/12, restart до/после switch, durable lease/fencing | AC-07/09/21/22 | worker suite с убитым процессом; apply fault injection; настоящий Docker graceful stop | Пройдено в изоляции |
| §4, отдельные staff, актуальные роли, CSRF, revoke/expiry, cookie до 8 часов, CLI | AC-10/13 | `staff-access.integration`, staff-session/access tests, FE session suite; браузер login/Enter/reload/logout/401 | Пройдено HTTP/fixtures; реальный VPS HTTPS staff rollout отдельно |
| §4/5, admin shell/private/noindex, без storefront trackers | AC-13/14/15/16 | FE `smoke:admin`, реальные страницы admin с Express; preview staff-only | Пройдено локально |
| §5/6, dashboard/list/search/report/editor/categories API | AC-04/08/12/14/15/16 | Все admin API suites и FE contract/proxy suites; браузер dashboard/list/search/editor/report | Пройдено; прототипные пути ТЗ уточнены admin v1 |
| §7, JPEG/PNG/WebP, decode/квоты/path traversal/links/timeouts/disk, immutable keys | AC-06/11/21 | archive/media suites и реальный Linux image/Nginx checker | Пройдено; вредоносные/повреждённые fixtures не переключают каталог |
| §7/дополнения, manual media отдельно, draft/published gallery, ownership/cleanup | AC-11/12/22/23 | media/editor/maintenance integration; AC-24 gallery + загруженное в браузере изображение | Пройдено; cleanup сохраняет обе версии |
| §8, parser/metadata/SEO/sitemap, old cart/favorites, все quantity callers | AC-17/18/19 | FE validate + product/catalog/sitemap/checkout smoke; actual FE modules на мигрированной HTTP копии | Пройдено fixtures/modules; браузер cart/missing дополнительно |
| §8, freshness после apply/publish/category save, recovery invalidation | AC-20 | `catalog-invalidation` suites, FE freshness tests/smoke; browser workers работают | Пройдено, без повторного business mutation |
| §9/12, Compose/Nginx/лимиты/постоянные mounts/перезапуск | AC-21 | Compose config на временных env-примерах; `upload-infrastructure.mjs` с production image | Пройдено локально; фактический VPS rollout не объявлен |
| §9, общий host lock, backup/deploy/cleanup, legacy replacement off | AC-22 | Linux deploy/maintenance/upload-storage suites; `catalog-maintenance.mjs` | Пройдено fixtures/реальными Docker locks |
| §9/10/12, полный внешний backup/restore, запуск восстановленного приложения | AC-22/23/24 | Local Docker fsyncLock/dump/files → restore/reader/hash/corruption rejection; реальные данные — AC-23 report | Локальный roundtrip пройден; **внешний restic/VPS drill не подтверждён** |
| §10, существующие published, обе фотографии, категории, повтор миграции | AC-23 | [Репетиция реальных 556 товаров](ac23-production-inventory.md); текущая migration suite + реальный FE sitemap XML route | Evidence приложено; production migration не выполнялась |
| §10, cutover/rollback по моменту появления новых записей | AC-22/23 | `catalog-migration.md`, runbook и checklist ниже | Процедура есть; cutover требует отдельного решения |
| §11, первый vertical slice → 3000 позиций/3 сотрудника | AC-24 | `catalog-acceptance.integration.test.cjs` | Пройдено; scale extra cards опубликованы fixture bulk update, не 2998 кликами |
| §12, прежние orders/idempotency/lookup/notification history | AC-19 и #6/7/8/9/32 | `order-mongo.test`, `order-catalog.integration`, order contract/notification suites; FE checkout smoke | Пройдено с mock SMTP; доставка настоящего email не проверялась |
| §13, первый магазин, конфигурация экземпляра и отложенный второй магазин | AC-01/21 | Существующие env/Compose, отдельные catalog/media modules, независимый frontend | Второй экземпляр/мультитенантность не входят в приёмку MVP |

## Выполненные проверки и замеры

Node **24.22.2** из `.nvmrc`, установленный в `C:/store-new/.tools`.
Установленные прямые зависимости совпали с lockfiles обоих checkout.

- Backend `npm run validate`: **203 pass, 0 fail, 0 skip**; заданы
  MONGOD_BINARY, MONGOD_TEST_BINARY, TEST_7Z_PATH и AC23_FRONTEND_ROOT.
  Каждая integration suite владеет отдельным dbpath/loopback mongod, не рабочей БД.
- Исправлен устаревший AC-23 frontend helper: текущий FE имеет
  `src/app/sitemap.xml/route.ts`, а не `src/app/sitemap.ts`. Проверяются GET status,
  no-store/XML и URL из разобранного XML настоящего route.
- Frontend `node scripts/validate.mjs`: environment/format/lint/build/types и все
  штатные contract/proxy/smoke шаги прошли. Дополнительно `smoke-catalog-tree.mjs`
  и `smoke-sitemap.mjs` прошли (включая >5000 products, aliases, ошибки и recovery).
- Backend production audit: 0. Frontend production audit: 0; full audit: 6 moderate, 0 high/critical,
  цепочка dev tooling `@typescript-eslint/*` → minimatch. Автоматический fix
  предлагает major 8.x; обновление зависимостей этой задачей не выполнялось.
- WSL Ubuntu: deploy, maintenance и upload-storage suites; shellcheck и bash -n
  всех deploy/bin/*.sh прошли. Сообщения о rollback/maintenance в этих suites —
  ожидаемые negative fixtures, не изменения VPS.
- Docker image `gelion-ac24-check` собран локально из проверяемого кода;
  `upload-infrastructure.mjs` и `catalog-maintenance.mjs` прошли. Временные
  containers/networks/volumes удаляются самими checker scripts. Image не публиковался.
- Compose config прошёл с копиями env-примеров в новом temp-каталоге.

Локальный исходный замер нового AC-24 slice (Windows, standalone Mongo;
не production SLA и не длительный нагрузочный тест):

| Операция | Объём | Время |
| --- | --- | --- |
| Создать 7z → HTTP upload → worker parser/report → review | 3000 rows | 1048 ms |
| Apply + reconcile invalidation | 3000 rows | 12338 ms |
| Три параллельных staff list + одна public page, limit=100 | 3000 published | 1811 ms |

Измерение включает fixture archive без image files; размеры/квоты реальных фото
проверены AC-23 отдельно. Три staff list — короткий concurrent sample, не доказательство
длительной работы трёх активных редакторов на ресурсах VPS.

## Браузер: реальный Next + Express + одноразовая Mongo

Playwright MCP, production build frontend, runtime API_BASE_URL на локальный
Express. Три синтетических staff; настоящий session/CSRF, API и media; import и
invalidation workers запущены. SMTP заменён, notification worker не запускался.
Данные текущего магазина/production accounts не использовались.

Проверены anonymous redirect, login/Enter/reload, dashboard, list/search,
save/preview/publish и публичное обновление названия. Дополнительно:

- настоящий 3000-row 7z upload, reload с тем же job ID, чтение всех 60 страниц
  отчёта, явный review, apply 202/applied;
- публичная gallery загрузилась (naturalWidth>0), stock=0 допускает quantity=3;
  checkout с example.invalid контактом получил 201 и очистил корзину;
- второй UI import без товара сохранил его URL/content/gallery, убрал price и
  Offer JSON-LD; persisted cart обновился и заблокировал checkout;
- mobile 390×844: корзина просмотрена на screenshot, horizontal overflow=false;
- logout вернул login; прежний доступ к private products получил 401.

Первый browser стенд обнаружил именно настройку fixture: IMAGE_HOST наследовал
localhost:5000, где процесса нет. В новом стенде image origin закреплён за его
случайным локальным API-портом, Next запускается с NODE_ENV=production.
Браузерные обращения к внешней аналитике блокировались; соответствующие
ERR_FAILED ожидаемы. Production аналитика/HTTPS этим не проверялись.
Тестовые вкладки и network restriction сняты, Next/Mongo/workers остановлены.

## Блокеры и чек-лист запуска

1. **Выгрузка**: пользователь разрешил quantity missing/negative → 0 и price
   missing → null. Прежний XML-блокер снят; общий extractor теперь поддерживает
   `1cbitrix/` и корень архива. Текущая проверка исходного 7z — в дополнении.
2. **Внешний backup/restore**: read-only SSH 31.12.2026 подтвердил
   `gelion-backup.timer=inactive`, `gelion-check.timer=active`. `sudo -n true`
   потребовал пароль оператора. Затем оператор выполнил подготовленный sanitized
   audit; агент самостоятельно прочитал серверный audit.log. Backup-success:
   **07.11.2026 00:00:46 +0300**. Наличие backup.env/restic-password подтверждено
   только как признак; свежий внешний snapshot и его restore не подтверждены.
3. **VPS release/configuration evidence**: нужны текущие BE/FE digests, включение
   utility/roots/locks/price type по runbook и backup новых данных до новых writers.
   Audit подтвердил доставленные 7z/storage check, mounts uploads/media 0700
   UID1000 и исправный Nginx; IMPORT_UPLOAD_ROOT/IMPORT_7Z_PATH/MEDIA_ROOT/
   COMMERCE_ML_PRICE_TYPE_ID не настроены, worker выключен. Конфигурацию нового
   потока нельзя считать запущенной. Локальный image не заменяет проверку VPS.
4. **Ресурсы и сроки**: подтвердить время/пик памяти/диск на целевом окружении,
   RTO полного внешнего restore и freshness в принятом окне. Локальные замеры выше
   не задают SLA для VPS. Штатные квоты проверены, длительный soak не выполнялся.
5. **Frontend dev audit**: отдельное решение об обновлении TypeScript ESLint и
   повторе lint/build; 6 moderate не скрываются за успешным validate.

Перед решением о запуске:

- [x] Согласованы оба layout: XML в корне или внутри `1cbitrix/`.
- [x] Оператор выполнил sanitized audit; агент независимо прочитал серверный лог.
- [ ] Проверены точные release digests и свежий внешний snapshot (audit их не доказывает).
- [ ] Полный snapshot нового формата восстановлен `restore-drill.sh ID` в изоляции;
  manifest/индексы/байты/reader/health и время восстановления приложены.
- [ ] Целевые ресурсы, media/архив quotas и сроки свежести подтверждены замерами.
- [ ] Подготовлены согласованные digests, migration plan, host wrapper с обоими
  locks, maintenance/checkout freeze, cache reset и rollback по `catalog-migration.md`.
- [ ] Получено отдельное решение о production cutover; production тестовый заказ
  и реальное письмо также требуют отдельного согласованного действия.

Для оставшейся read-only диагностики можно использовать уже проверенный
`deploy/bin/audit-upload-storage.sh`. Не передавать пароль sudo агенту.
Скрипт подготовлен в `/home/gelion-admin/ac24-acceptance/audit-upload-storage.sh`
с mode 0600, staging 0700. Локальный и серверный SHA-256 совпали:
`bb68a0b6f1b03d2e649830b0beee9c088cad52d84cfd3808e9f6884c0ec97177`.
Оператор выполнил команду в своём PowerShell, пароль введён только в SSH terminal:

```powershell
ssh -t -i C:/Users/Admin/.ssh/gelion_admin_ed25519 gelion-admin@141.133.179.201 "set -o pipefail; sudo bash /home/gelion-admin/ac24-acceptance/audit-upload-storage.sh 2>&1 | tee /home/gelion-admin/ac24-acceptance/audit.log"
```

Агент независимо прочитал audit.log, SHA-256:
`d6e09b40406a1eea51f22c940bd12d28404bcb7c19550b9d9c13d473b4a8e467`.
Последний JSON и успешный Nginx syntax check присутствуют; отдельный сохранённый
exit-status файл не создавался. Независимый HTTPS smoke: ready=200, admin/me=401.
BE/FE/Mongo healthy; текущая память 57.24/88.94/468.7 MiB, свободно 49 GiB диска.
Это idle snapshot, а не нагрузочный budget. Точные registry digests audit не выводит:
короткие Docker image IDs не подменяют release evidence.
Запуск backup с остановкой writers, настройка timer и внешний drill требуют
конкретного подготовленного rollout; не выполнять их как побочный smoke.

## Повтор локальной приёмки

Указать пути к Node 24.22.2, mongod и 7z текущей машины; для штатного validate:
MONGOD_BINARY и MONGOD_TEST_BINARY — один и тот же локальный mongod,
TEST_7Z_PATH — utility, AC23_FRONTEND_ROOT — frontend checkout. Затем
`npm run validate`. Без этих opt-in переменных suites пропускаются явно.

Для браузера после frontend build задать AC24_BROWSER_FRONTEND_ROOT и выполнить
`node --test test/catalog-acceptance.integration.test.cjs`. Fixture печатает
browserFixture/backend/stopFile/productSlug; login `ac24-0@example.invalid`,
password `Fixture-only-24!` существует только в одноразовой БД.
Создать напечатанный stopFile для штатного завершения; не завершать shell так,
чтобы оставить дочерние процессы. Browser mode ограничен 30 минутами.

## Ревью и завершение локальных процессов

`code_reviewer`, gpt-6-luna/high: два раунда, замечаний нет. Во втором проверены
abort guards браузерного fixture и уточнение исторического текста AC-01.
Ревьюер не перезапускал tests/VPS/browser проверки. Финальное дополнение выше
о выполненном оператором VPS audit получено после этого ревью; отдельного
независимого ревью этого фактического дополнения не проводилось.

Дополнительно финальный fixture запущен с timeout=25 секунд только заменой
параметра в памяти, без изменения исходника. Он дошёл до Next hold и штатно
завершился с ожидаемыми timeout/cancelled (exit 1), освободив listeners и temporary
directory. Это отдельная проверка teardown, не failed результат обычного validate.
Карточка остаётся In progress из-за блокеров запуска; commit/push/deploy отсутствуют.
