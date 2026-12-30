# AC-07: устойчивые задания импорта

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
Ready здесь означает только успешную строгую ERP-валидацию: отчёт сравнения,
review и apply endpoints остаются AC-08/09. `canApply=false`, reportVersion=null;
готовые ERP rows/сравнение пока не сохраняются. AC-08 должен повторно использовать
общий parser и checksum, записать durable report до разрешения apply.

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
в `prepare-<random>/extracted` под job directory. Существующий extracted не считается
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
Это recovery primitive для AC-09, не реализация apply. AC-09 обязан брать тот же
executor lease и завершать recovery перед следующим switch; иначе одного текущего
catalog_state недостаточно для доказательства истории нескольких switches.

## Диагностика и эксплуатация

Начинать с GET job/history: validating без свежего heartbeat подберётся после
expiry; uploaded при выключенном worker останется uploaded. `Import worker unavailable`
означает ошибку polling/config/БД, без путей и сырых ошибок в логе. Проверить имена
настроек, доступность Mongo, private volume и executable. Не удалять lease вручную
при живом executor и не заменять checksum для обхода ошибки.

Основные terminal codes: IMPORT_INVALID (ошибки ERP), IMPORT_INPUT_INVALID,
IMPORT_CHECKSUM_MISMATCH, IMPORT_LIMIT_EXCEEDED, IMPORT_DISK_FULL,
IMPORT_ARCHIVER_UNAVAILABLE, IMPORT_TIMEOUT, IMPORT_PREPARATION_FAILED,
IMPORT_ATTEMPTS_EXHAUSTED, IMPORT_APPLY_INTERRUPTED. Детальный ERP report — AC-08;
сырой parser/OS/Mongo error не входит в job DTO. Ошибка конфигурации после claim —
IMPORT_CONFIGURATION; исправление настроек требует нового upload для failed job.

Доставка utility/mounts/Nginx — [AC-21](upload-infrastructure.md);
общий host maintenance lock/retention и backup новых файлов — AC-22.
До этой интеграции production worker выключен. Для существующих backup/restore/
replacement wrappers требуется maintenance и остановка **всех** backend workers;
Mongo lease не координирует внешние CLI writers и не является lock для backup.
Не включать worker рядом с ручным import/restore/очисткой файлов. Production,
миграция, реальные квоты и исходная выгрузка этим изменением не проверены.

## Проверки

`test/import-jobs.test.cjs`: bounded validation/DTO, реальный parser thread/abort.
`test/admin-import-jobs.test.cjs`: staff/CSRF, GET/cancel и приватность ошибок.
`test/import-worker.integration.test.cjs`: только отдельный временный standalone
mongod при MONGOD_BINARY, без .env/MONGO_URI; два executor, heartbeat, fencing,
expired recovery, shutdown, timeout, CAS cancel, post-switch recovery и reconnect.
`test/import-preparation.integration.test.cjs` при TEST_7Z_PATH создаёт собственный
7z fixture: повторная подготовка/checksum/scratch cleanup. Без binaries integration
tests явно skipped. Linux/Docker delivery и host lock здесь не проверяются.
