# AC-24: подготовка перехода каталога, 31.12.2026

Это дополнение к [исторической локальной приёмке](ac24-acceptance.md).
Production migration, persistent reader, import worker и публичный API включены
01.01.2027. Исторические этапы подготовки ниже сохраняются как evidence.
GitHub #67 уже closed/completed по решению владельца; статус не изменялся.

## Подтверждённое серверное состояние

Backup обновлён через проверенный upgrade-backup.sh. common/backup/prepare-storage
и Compose сверены по hashes после действий оператора. Backend пересоздан с тем же
image, реальный shared writer lock проверен. Новый backup включает всю gelion,
manifest и images/xml/uploads/media; первый snapshot 1058842a…256e46f.

После нового запуска backup-to-pc.sh скачан архив
`D:/GelionBackups/2026-12-31_20-29-15/gelion-backup.tar`, SHA-256
`210bac1d063a932fddd7d8003043a7d5f8f85dfd2ebf358f2c2975ee7c8577c0`.
Проверка именно скачанной копии выбрала snapshot
`62e4082c31daa12c891d8838743f243a8ecb7bbed0310f595983f3b3dbf25f58`.
Source manifest совпал; восстановленное приложение проверило 556 товаров,
521 HTTP image, 522 image files, 2 XML, 0 uploads/media, 2 orders, 0 users.
Saved backend digest:
`sha256:046cb1c8176363c2379e8b0cc75c4ee8b98aee4a3b857c6387f3aff1cbace616`.
Агент независимо прочитал drill.log, exit=0, production ready/site=200.

Timer enabled/active, следующий запуск 01.01.2027 03:01:06 MSK. Последняя
проверка текущей стадии подтвердила active, ready=200, admin/me=401,
catalog-tree=503: новый каталог пока не переключён. Доставка alert email
не проверялась. Restic repository на VPS локальный; скачанная PC-копия проверена,
автоматический off-site transport этим не настроен. Полный rebuild VPS/RTO не измерен.

## План и проверка перед изменениями

Используется прежний приватный plan.json AC-23 из
`C:/Users/Admin/AppData/Local/Temp/ac23-real-b30d9ac593e344d8b06d96f04c48dd18`.
SHA-256 **байтов файла**:
`23289a8e14764b2a692d2a29d541bd7ec02eda189ac266fc741d64744631697d`.
Semantic fingerprint, которым мигратор связывает journal с планом:
`2a3478fd2e2c16d540aad3dc28e1323bc5f1a1f4421636fbe564f9dc48ba8fb3`.
Это разные представления, не расхождение бизнес-плана.

План: 556 products, 20 category nodes (PVC + 18 leaves + «Без категории»),
price type `841092a8-e3d3-11e6-ab94-d017c2d57ada`, две фотографии образца сохранены
отдельными gallery entries. 35 исторических price=0/quantity=0 без валюты
мигрируют как ERP-missing, без оформления. Следующий XML import по новой политике
может вернуть явные rows с price=null/PRICE_MISSING; карточка остаётся недоступной
для оформления до корректной цены. План без нового бизнес-решения не меняется.

`deploy/bin/prepare-catalog-cutover.sh` копирует pinned plan/probe в новый root-only
каталог, берёт host lock, требует свежий backup и active/enabled timer, затем
выполняет read-only inspectMigration в текущем backend. Не вызывает migrateCatalog,
не меняет env/config/reader, не останавливает backend, не включает worker.
Проверяет неизменность products/indexes/списка коллекций и четырёх file roots
при чтении. При конкурентном изменении источник отклоняется, проверку повторить.

Вывод содержит counts, semantic hashes, текущий reader mode, worker boolean,
названия missing/different settings, доступность roots/7z и предложенные несекретные
значения. MONGO_URI/JWT/SMTP/документы не выводятся. Подробные ошибки остаются
в новом root-only private.log. На время подготовки импорт не включается.

Оператор выполнил preflight; агент самостоятельно прочитал серверный preflight.log.
Результат: planned, sourceUnchanged=true, Node v24.22.2, 556 products, 20 categories,
521 images/ERP rows, 35 ERP-missing, currencyFallbacks=0. Source fingerprint:
`7c7c73dfd042e5b51c92a79fb58406f95e3b267fcc7334267e39d77442f52e02`.
Этот fingerprint закреплён в production runner: иной source требует нового решения.
Текущий reader legacy, worker off; отсутствуют/отличаются IMPORT_UPLOAD_ROOT,
IMPORT_7Z_PATH, MEDIA_ROOT, COMMERCE_ML_PRICE_TYPE_ID. Все roots доступны, 7z работает.

## Подготовленная offline процедура (ещё не применена)

`deploy/bin/catalog-cutover.sh --apply` требует отдельного решения владельца.
Сначала проверяет pinned payload/существующие bin/Compose и точный текущий image,
сохраняет backend.env/images.env в новый root-only work, проверяет resolved Compose
delta из шести ключей. Импорт при этом целенаправленно остаётся выключенным.
Выполняет новый backup через systemd, повторно проверяет baseline под host lock,
новый snapshot/manifest. Затем maintenance → stop backend → exclusive writers.lock,
проверка отсутствия других catalog containers и Mongo fsyncLock → TTL monitor off.
Offline runner повторно сверяет план/source до записи, выполняет migrateCatalog и
verifyMigration; rehearsal CLI/его production URI guard остаются без изменений.

После переноса восстанавливается прежнее TTL setting. backend.env заменяется
атомарно: четыре import/media settings, persistent reader и **worker=false**.
Backend пересоздаётся с тем же image, проверяются ready, 556 ID/slug, 20 categories,
35 unavailable placeholder prices, media/legacy images через HTTP и hashes.
Дерево сверяется по точным публичным полям/порядку/productCount из плана.
Успех оставляет maintenance **включённым**, worker **выключенным** до отдельной
frontend приёмки/решения открыть API. Никаких production тестовых заказов/писем
процедура не создаёт; обычный notification worker backend при старте сохраняет
штатное поведение. Frontend cache reset/открытие/включение import worker — следующий шаг.

До marker migration-started ошибка допускает запуск прежнего backend, если TTL
восстановлен. После marker ошибка останавливает backend и сохраняет maintenance,
старый dump автоматически не возвращается. `--resume /opt/gelion-cutover.XXXXXX`
использует тот же root-owned work, исходный backup и pinned plan/source/image;
после stop/обоих locks может удалить orphan reference gate по owner CAS.
Чужой image/env, изменённый source/план, другой container или отказ TTL восстановления
блокируют продолжение. При SIGKILL оператор запускает resume только после диагностики;
старый helper удаляется по сохранённому имени и совпадающему work label.
Resume допускается и после SIGKILL до migration-started, если исходный backup уже
создан и maintenance остался. Любая ошибка resume сохраняет maintenance/backend stop;
автоматический возврат прежнего reader допустим только в первом apply до записи.
Полный restore после новых записей требует отдельного freeze/reconcile, не rollback image.

Публичный API при maintenance отвечает 503; до открытия нельзя оставлять этот этап
без наблюдения. Активный backup timer сохранён и тоже откажет при maintenance —
планировать короткое окно с последующей frontend приёмкой и открытием API.

## Проверки подготовленной процедуры

Node 24.22.2 validate: 206 pass, 0 fail/skip. Migration suite дополнительно
проверяет production adapter: отказ без offline/source approval, явный recovery
orphan reference gate после частичного переноса, ID/slug/media/legacy HTTP checks.
Python config suite: 3 pass; фактический Docker Compose preview подтвердил только
шесть разрешённых env изменений, без изменения secrets/network. Linux bash syntax,
shellcheck, cutover/maintenance/deploy fixtures прошли; проверены отказы backup,
source, migration, HTTP, TTL и продолжение того же work.

Из старого проверенного каталожного экспорта создана **новая** isolated Docker БД
ac23_real с TTL off и четырьмя новыми volumes, без ports. Source hash совпал с текущим
VPS `7c7c73…52e02`. Выполнен production stdin runner с настоящим approved планом:
556 products, повтор unchanged=true, 20 categories, 521 legacy images и 521 media
через HTTP/hashes. Контейнеры/сеть/volumes удалены; private local evidence:
`C:/Users/Admin/AppData/Local/Temp/ac24-offline-real-mVWBxj`.
После исправлений ревью повтор через точный Compose run (явный `backend -`,
с сохранённой image CMD node/app.js) и актуальный runner также прошёл:
`C:/Users/Admin/AppData/Local/Temp/ac24-offline-real-bdRNMz`, те же 556/20/521/521.
Усилены ancestor/descendant mount guard и точное сравнение публичного дерева;
семь same-cardinality HTTP corruptions отклоняются. Поле active публичный DTO
не содержит: inactive узлы исключаются через ancestry, согласно public v1.
Это проверка adapter/image/данных, не запуск host wrapper на рабочем VPS.
На момент этой репетиции production migration и открытие ещё ожидали решения.

## Фактическое применение и frontend, 01.01.2027

По отдельному решению владельца выполнен --apply. Агент прочитал apply.log:
work `/opt/gelion-cutover.vpY2nU`, verified-under-maintenance, exit=0,
556 products, 20 categories, 521 legacy images и 521 media. Внутренние backend/tree
и frontend/catalog/sitemap=200, публичный API=503. Sitemap включает все 556 URL;
SSR без цены не содержит выдуманного Offer. Import worker оставлен false.

В браузере найден default price filter, скрывающий 35 unavailable rows. Исправлен
в frontend отдельной веткой, shared helper для SSR/client, validate+review пройдены.
После выпуска frontend sha256:65c56c6b474acf7b0e3f637d44c54870d61e49886ff94e33c3ac56a035fd349c
GitHub run 53132150120 check/publish/deploy success; агент повторно проверил
реальный frontend через приватный SSH tunnel: 556 товаров, запрос без min/maxPrice.
До release на локальной production-сборке проверены explicit max=500 (299 rows),
reset=556, mobile 390px без horizontal overflow, filters drawer, gallery 2 photos,
nullable-price no purchase и stock=0 on_request, cart add; реального заказа не было.
Maintenance-aware deploy helper установлен, hash a9aff0fc…c8248, предыдущая версия
сохранена в `/opt/gelion-deploy-maintenance.tDbkJL/deploy.sh.previous`.

Финальный open-catalog.sh подготовлен отдельно: worker activation + API opening,
пока не выполнялся. После его применения нужны независимый public smoke и
staff HTTPS приёмка; delivery реального alert/order email и full VPS RTO не объявлены.

## Открытие и внешняя проверка, 01.01.2027

Оператор выполнил проверенный open-catalog.sh. Агент независимо прочитал open.log:
exit=0, work `/opt/gelion-catalog-open.WH1dsf`, persistent reader/import worker
enabled. Maintenance отсутствует; public readiness/catalog-tree=200, anonymous
admin/me=401. Backup timer enabled/active, следующий запуск 02.01.2027 03:08:14 MSK.

Браузерная проверка проведена уже через публичный HTTPS origin, без SSH proxy
и без перехвата запросов: каталог отображает 556 товаров; API отдаёт 20 категорий,
556 карточек и 35 price=null/canPurchase=false. Все 556 URL найдены в public
sitemap, все 20 изображений первой страницы загрузились. Проверенная missing-price
карточка показывает «Товар недоступен» и не содержит кнопки добавления в корзину.
У контрольной карточки обе фотографии доступны и переключаются в галерее.
Реальный заказ, письмо, staff-вход и production import при этой проверке не выполнялись.

Основной переход каталога открыт. Следующие самостоятельные проверки: staff HTTPS
доступ/первый реальный импорт, доставка alerts/уведомлений и полный rebuild VPS RTO.
Этот результат не выдаётся за прохождение перечисленных непроверенных сценариев.

## Завершение перехода и production-проверка, 01.01.2027

После открытия пользователь создал staff-аккаунт и подтвердил вход в админку.
Первый реальный импорт f3b8d020-b606-4306-82a7-b10b58ee2679 дошёл до applied,
556/556 и invalidation complete по предоставленному пользователем отчёту.
После исправления upload/report UX оба release pipeline прошли check/publish/deploy:

- [Backend run 53149176006](https://github.com/logos722/store-new-backNode/actions/runs/53149176006),
  merge commit `44095df0802bb5427da1347423d0287886b678c6`.
- [Frontend run 53149857752](https://github.com/logos722/store-new/actions/runs/53149857752),
  merge commit `c7855c6b51c05615f7daeb1e3fea6a71900c64ba`.

Пользователь подтвердил применение визуальных исправлений и загрузку следующего
архива за 5 секунд. Это пользовательский замер upload, не всего import/apply.
Последний upload сам по себе не доказывает применение именно нового задания.

Агент выполнил независимый read-only HTTP smoke в 14:33 UTC / 17:33 MSK:

- /health/ready, /api/catalog-tree, /catalog/PVC, /sitemap.xml — 200;
  anonymous /api/admin/me — 401.
- 556 уникальных product IDs при последовательном чтении шести страниц
  /api/product с неизменной версией. Дерево содержит 20 категорий.
- Все 35 price=null имеют canPurchase=false. Все 556 URL найдены в sitemap.
- HEAD 20 изображений первых товаров успешен, внешние image origins не использовались.
- Публичная catalogVersion:
  `["cd5b7cbd-a03b-4d01-b868-e34175b273b5","migration-production-copy-20261231","publication:556"]`.
- gelion-backup.timer — active/enabled по независимой SSH-проверке.
  Новый backup-success marker недоступен операторскому пользователю; его время
  и новый post-import snapshot в этой сессии не подтверждены.

Безопасный аудит backend.env подтверждает compose_valid=true, runtime без
расхождений с resolved Compose, reader=persistent, worker=true и healthy backend;
секреты не выводились. Есть дубли шести SMTP/email переменных, пустых активных
значений нет. Чистка env пока не выполнялась. Фактические container digests
последней выкладки через root-inspect не сверялись.

Миграция каталога, открытие API и запуск staff import завершены. Перезапуск
initial migration или возврат старого dump не нужны. Старые разделы этого документа
сохраняют промежуточное состояние, а не текущие блокеры переключения.

Отдельно остаются эксплуатационные проверки: реальная доставка order/alert email,
полный rebuild VPS/RTO, длительное наблюдение и свежая внешняя копия после импорта.
Предыдущий downloaded-copy restore с source manifest остаётся подтверждённым
evidence; он не доказывает новый post-import snapshot. Production order, письмо,
restore поверх рабочей БД и дополнительный ERP apply здесь не запускались.
GitHub #67 уже closed/completed владельцем; агент его статус не менял.

Вопрос конфигурации аналитики отложен по решению пользователя. В текущих исходниках
frontend ANALYTICS_ENABLED/IDs передаются GitHub Variables через build args,
ANALYTICS_REQUIRE_CONSENT объявлен в Dockerfile, но не используется кодом;
WEB_VITALS_ENABLED=false не отключает enabled=true в production из-за условия OR.
GOOGLE_SITE_VERIFICATION/YANDEX_VERIFICATION не передаются ни build args, ни
Compose; соответствующих verification meta нет в проверенном catalog HTML.
Это отдельная задача конфигурации, не изменение потока миграции.
