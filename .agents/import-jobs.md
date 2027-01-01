# AC-07/08/09: задания, отчёты и применение импорта

`import_jobs` хранит lifecycle независимо от вкладки: автор/время upload, revision,
history переходов, heartbeatAt, attempts, закреплённый server priceTypeId,
validation counts, безопасный errorCode и result. HTTP 202 upload означает наличие
durable job, а не готовность/применение. После потери ответа можно найти job в истории;
автоматический повтор upload создаст другое задание.

## HTTP и состояния

Все routes находятся после общей staff/session/CSRF boundary `/api/admin`.
GET `/imports` принимает только page/limit по admin v1 (1..10000 / 1..100,
defaults 1/20), sort `createdAt desc,_id asc`. GET `/imports/:id` возвращает job.
DTO содержит историю и heartbeat, но не storage keys, checksum, XML и lease tokens.
POST `/imports/:id/cancel` с `{revision}` — atomic CAS; 202 cancelled только из
uploaded/ready без активного lease. Validating/applying/terminal не отменяются;
неверная revision — 409 REVISION_CONFLICT, неверное состояние — 409 INVALID_STATE.
Ошибки query/body — 400 до job IO, отсутствующий job — 404 IMPORT_NOT_FOUND.
Ответы private,no-store. File retention после cancel — AC-22, файлы не удаляются.

Переходы подготовки: uploaded → validating → ready либо failed. При штатном stop
validating → uploaded с history code IMPORT_SHUTDOWN. Failed/cancelled терминальны.
Ready означает успешную строгую ERP-валидацию и сохранённый отчёт AC-08.
Apply реализован AC-09 (ниже). Старые ready jobs без reportVersion требуют
recalculate; canApply у них false.

## Отчёт и подтверждение AC-08

GET `/imports/:id/report` принимает только page/limit с общими лимитами.
Возвращает envelope admin v1 с summary new/changed/missing/unchanged/errors/warnings,
items `{externalId,name,change,fields:[{name,before,after}],issues}` и metadata:
reportVersion, baseImportId, stale, canApply, previousCount, preparedCount,
reductionPercent. Сравниваются sourceName/article/price/priceTypeId/currency/
quantity/unit/unitCode/groupId. Нулевые price/quantity остаются 0; отсутствующие
значения — null. Ошибочная выгрузка даёт validation items без ложного mass missing.
В issue только severity/code/field/file/index, без raw XML/parser messages.
name берётся из входящего sourceName либо из предыдущего ERP для отсутствующего
товара; старые отчёты используют сохранённую row или diff sourceName. GET job/list
добавляет createdByName и history.actorName одним запросом `_id name` к staff_accounts;
исходные ID сохраняются, отсутствующие аккаунты дают null вместо имени.
Report доступен также у failed job с ERP validation errors. До отчёта — 409 INVALID_STATE.

Worker под общим executor lease читает pinned activeImportId и immutable ProductErp.
Каждая попытка создаёт случайный reportVersion. `import_report_items` хранит отдельные
позиции с prepared row для AC-09; `import_jobs.report` — только summary/counts/checksum.
Перед ready/failed все позиции записываются с majority, а job публикует версию
одним fenced update. Старый executor может оставить orphan version, но не публикует
её в job. Индекс `{reportVersion,position}` создаётся явным prepareCatalogStorage,
как остальные storage indexes; автоматического maintenance при app import нет.
Очистка старых/orphan версий — AC-22, сохранять версии незавершённых jobs.

POST `/imports/:id/review` с `{reportVersion}` сохраняет server reviewId и reviewedBy,
привязанные к job/version/base, и увеличивает revision. Успех возвращает
`{contractVersion,reviewId,reportVersion,baseImportId}`. canApply=true только для
этого actor, ready job без errors с review и совпадающим текущим activeImportId.
Apply повторяет эти проверки под lease. Чужой review не подходит;
после перезагрузки UI может явно подтвердить просмотр ещё раз (новый reviewId).
Review не обещает прочтения каждой строки. UI обязан показать summary/warnings.

После другого switch GET выдаёт stale=true/canApply=false, review — 409 REPORT_STALE.
POST `/imports/:id/recalculate` с `{revision}` CAS переводит ready→validating без lease,
очищает report/review/base и attempts; worker подбирает очередь тем же claimJob.
202 job ещё не означает готовность нового отчёта. Повторно проверяются archive checksum,
XML и pinned priceTypeId, создаются новая base/version и новое подтверждение.
Гонки revision дают 409 REVISION_CONFLICT, неверное состояние — INVALID_STATE.
Cancelled/failed jobs не пересчитываются. Cancel validating по-прежнему запрещён.

Порог `IMPORT_SHRINK_WARNING_PERCENT` пуст по умолчанию; после проверки образцов
допускается decimal >0..100. При reductionPercent>=порога добавляется CATALOG_SHRINK
warning, без бизнес-запрета. Counts/percent показываются даже без порога.
Некорректная конфигурация не запускает worker tick.

AC-09 обязан под тем же executor lease вызвать `assertReviewedReport` с актуальным
activeImportId, проверить archive checksum и prepared rows версии, затем сделать
CAS switch по expected baseImportId. Предварительный HTTP canApply не заменяет
эти проверки: другой switch может произойти после любого GET/review.
Подготовка, GET/review/recalculate пишут только private report/job collections,
не меняют catalog_state, product_erp, products, draft/published или публичные кэши.

## Исполнитель, lease и restart

`startImportWorker` вызывается только из main `app.js`, с opt-in
`IMPORT_WORKER_ENABLED=true`. Нужны абсолютные private IMPORT_UPLOAD_ROOT и
IMPORT_7Z_PATH, подтверждённый COMMERCE_ML_PRICE_TYPE_ID; остальные квоты AC-06
действуют и при повторной подготовке. Без opt-in worker не стартует, uploaded jobs
сохраняются. Импорт app не подключает Mongo и не создаёт таймеров/threads.
Worker ждёт ready Mongo, опрашивает раз в 2 секунды, process-local tick не накладывается.

Singleton `import_leases._id=import-worker` даёт один атомарный executor для всех
jobs/процессов. Unique `_id` существует независимо от maintenance secondary indexes.
Lease 60 секунд, продление каждые 20 секунд, случайный owner на каждый claim.
Сначала CAS global lease, затем job lease; deadline job не превышает global.
Все terminal writes проверяют state+owner+неистёкший lease. Потеря продления/БД
или локальный deadline прерывает подготовку. Stale executor не может сохранить итог
или освободить lease преемника. Для нескольких хостов нужны согласованные часы;
это application lease с fencing, а не гарантия отсутствия краткого перекрытия
вычислений при паузе ОС. У каждой попытки отдельный scratch, общих ERP writes нет.

Expired validating продолжает тот же job с новым owner; server priceTypeId
закрепляется при первой попытке. После пяти попыток следующая recovery завершает
job failed/IMPORT_ATTEMPTS_EXHAUSTED. Новые uploads не вытесняют старые.
Архив заново проверяется SHA-256 и распаковывается общим безопасным extractor
в `prepare-<random>/extracted` под job directory. Extractor возвращает проверенный
root (`""` или `"1cbitrix"`); worker читает оба XML только из этого root, без chdir
процесса и без рекурсивного поиска. Существующий extracted не считается
доказательством целостности. После повторной сверки checksum два XML разбирает
отдельный worker thread с heap limit 512 МиБ; основной event loop обслуживает
HTTP/heartbeat. Полный timeout подготовки — IMPORT_TIMEOUT_MS, включая IO/parse.
Большая выгрузка может не уложиться в память/время: это failed, не partial ready.

7z запускается основным потоком с AbortSignal: при stop/lease loss сначала kill
и ожидание close, затем cleanup. Parser thread terminate ожидается до освобождения
lease. Scratch удаляется после обычного выхода/отмены; SIGKILL/crash может оставить
scratch, его не подбирает другой attempt и не удаляет startup cleanup. Orphan upload
receipts и retention остаются AC-22; upload.json сам по себе не создаёт job повторно.

SIGTERM/SIGINT прекращает HTTP admission, abort подготовки, ждёт остановку thread/
7z, requeue при ещё действующем lease, затем disconnect Mongo. Общий shutdown
deadline 15 секунд: при недоступной БД возможен forced exit; expired recovery
подберёт job. Пока не истёк lease, новый executor не забирает validating job.

Applying восстанавливается **раньше новых uploads**: если catalog_state.activeJobId
совпадает с job и есть activeImportId/switchedAt, job → applied с сохранённым итогом.
Иначе → failed/IMPORT_APPLY_INTERRUPTED; автоматического повторного switch нет.
Apply берёт тот же executor lease и завершает recovery всех applying перед новым
switch; пока хотя бы один applying имеет действующий job lease, новый apply получает
409 IMPORT_BUSY. Поэтому итог предыдущего switch сохраняется в job до следующего,
а повтор старого applied возвращает сохранённый результат даже после новых импортов.

## Применение ERP — AC-09

POST `/imports/:id/apply` принимает только `{reportVersion,reviewId}` без query.
Проверяются тот же staff actor, ready/errors/base, checksum приватного archive.7z,
полнота и типы prepared rows выбранной версии и обязательные unique indexes.
Отсутствующие индексы дают 503 IMPORT_INDEXES_REQUIRED; apply не создаёт их.
Нет catalog_state schemaVersion=2 — 503 CATALOG_NOT_INITIALIZED. Подготовка storage
и согласованный cutover остаются отдельными maintenance шагами AC-23.

HTTP выполняет apply под lease с heartbeat и IMPORT_TIMEOUT_MS; первое успешное
применение возвращает 202 `{contractVersion:1,job}` уже с state=applied.
Повтор с тем же actor/report/review во время работы — 202 applying, после — 200
applied с прежним result. Чужой review — 409 INVALID_STATE; другая версия/база —
409 REPORT_STALE. Истёкший applying повтор сначала восстанавливает, даже если
polling worker выключен. Invalidations/cleanup не запускаются этим endpoint.

Все executors увеличивают монотонный `import_leases.fence` и до recovery закрепляют
его в `catalog_state.applyFence/applyOwner/applyUntil`. Не удалять/reset lease
collection во время работы: sequence участвует в fencing. Продление apply сначала
обновляет global lease, затем state и job. CAS switch проверяет fence/owner,
expected baseImportId и applyUntil через серверный `$$NOW` в том же документе.
Запоздалый executor не переключает каталог после истечения срока или recovery.

Каждый apply создаёт случайный новый importId, пишет ERP с majority, перечитывает
и сравнивает весь snapshot. Затем ensureProductCard с majority создаёт только
новые draft-only карточки; существующие ID/slug/content/category/media/revision
не меняются. После повторной проверки индексов/checksum одна CAS сохраняет
activeImportId/previousImportId/activeJobId/switchedAt/catalogVersion и pending
invalidation. Job result сохраняет activeImportId/appliedAt/catalogVersion/invalidation.
Исчезнувшие товары остаются карточками, ERP presence определяется новым snapshot;
возврат использует прежние ID/URL. Старые snapshots не удаляются.

Ошибка до switch оставляет прежний активный ERP; возможны неактивные ERP rows,
identifier reservations и невидимые публике draft placeholders. Ошибка/неоднозначный
ответ во время switch либо после него оставляет applying для recovery, без слепого
повтора и преждевременного failed. SIGKILL до switch даёт IMPORT_APPLY_INTERRUPTED;
после switch recovery восстанавливает applied по state. Это не ERP rollback:
отдельного rollback endpoint здесь нет; контент ни в apply, ни в recovery не откатывается.

## Диагностика и эксплуатация

Начинать с GET job/history: validating без свежего heartbeat подберётся после
expiry; uploaded при выключенном worker останется uploaded. `Import worker unavailable`
означает ошибку polling/config/БД, без путей и сырых ошибок в логе. Проверить имена
настроек, доступность Mongo, private volume и executable. Не удалять lease вручную
при живом executor и не заменять checksum для обхода ошибки.

Основные terminal codes: IMPORT_INVALID (ошибки ERP), IMPORT_INPUT_INVALID,
IMPORT_CHECKSUM_MISMATCH, IMPORT_LIMIT_EXCEEDED, IMPORT_DISK_FULL,
IMPORT_ARCHIVER_UNAVAILABLE, IMPORT_TIMEOUT, IMPORT_PREPARATION_FAILED,
IMPORT_ATTEMPTS_EXHAUSTED, IMPORT_APPLY_INTERRUPTED. Детальный ERP report — GET report;
сырой parser/OS/Mongo error не входит в job DTO. Ошибка конфигурации после claim —
IMPORT_CONFIGURATION; исправление настроек требует нового upload для failed job.

Доставка utility/mounts/Nginx — [AC-21](upload-infrastructure.md);
общий host maintenance lock/retention и backup новых файлов — [AC-22](catalog-maintenance.md).
До этой интеграции production worker выключен. Для существующих backup/restore/
replacement wrappers требуется maintenance и остановка **всех** backend workers;
Mongo lease не координирует внешние CLI writers и не является lock для backup.
Не включать worker рядом с ручным import/restore/очисткой файлов. Production,
миграция, реальные квоты и исходная выгрузка этим изменением не проверены.

## Проверки

`test/import-jobs.test.cjs`: bounded validation/DTO, реальный parser thread/abort.
`test/import-report.test.cjs`: fixture diff, missing/zero, shrink warning, apply guard.
`test/import-apply.integration.test.cjs`: отдельный standalone Mongo, два jobs и
double click, три snapshot/disappear/return, неизменность ручного контента и URL,
checksum/count/schema/index guards, heartbeat/fencing, fault injection и реальный
SIGKILL до/после switch, ambiguous DB response и replay старого результата.
`test/admin-import-jobs.test.cjs`: staff/CSRF, GET/report/review/cancel и приватность ошибок.
`test/import-worker.integration.test.cjs`: только отдельный временный standalone
mongod при MONGOD_BINARY, без .env/MONGO_URI; два executor, heartbeat, fencing,
expired recovery, shutdown, timeout, CAS cancel, post-switch recovery и reconnect.
Также durable report/review, actor, stale/recalculate и неизменность ERP/cards.
`test/import-preparation.integration.test.cjs` при TEST_7Z_PATH создаёт собственный
7z fixture: повторная подготовка/checksum/scratch cleanup. Без binaries integration
tests явно skipped. Linux/Docker delivery и host lock здесь не проверяются.
