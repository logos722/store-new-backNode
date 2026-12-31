# AC-22: согласованный снимок и offline cleanup

Это реализованный локальный поток. Он не подтверждает выпуск образа, настройку
timer, внешнюю restic-копию или production restore. Дополнение #65 после AC-21
остаётся обязательным для rollout; датированный серверный снимок — в
[deploy-recovery](skills/deploy-recovery/references/production-vps.md).

## Координация

Host backup/deploy/cleanup используют `/run/lock/gelion.lock`. Дополнительно
`prepare-storage.sh` создаёт `/opt/gelion/coordination/writers.lock`, root:1000,
0660. Его inode нельзя заменять/удалять при работающих контейнерах. Compose
монтирует именно этот файл с create_host_path:false. Image ENTRYPOINT запускает
Node через `flock --shared --no-fork`, поэтому lock действует весь lifetime backend,
включая upload, apply, worker, опубликованные HTTP-чтения и graceful shutdown.
Самостоятельные реплики/CLI обязаны соблюдать тот же протокол; отдельный Mongo
lease по-прежнему защищает конкурирующие apply и fencing, но не заменяет host lock.

Backup/cleanup под host lock создают maintenance, останавливают backend и получают
exclusive writers lock. Если осталась другая реплика/reader, exclusive lock не будет
получен. Обычный staff import не останавливает backend. Deployment сериализуется
основным host lock, остановку старого процесса выполняет Compose; стартующий Node
также не сможет пройти чужой exclusive lock. Не использовать прямой compose up
или CLI в обход этих правил.

## Backup и восстановление

`backup.sh` под maintenance останавливает всех writers, делает Mongo fsyncLock
(TTL сессий тоже является writer), logical dump **всей gelion**, manifest документов/
индексов и SHA-256 всех файлов images/xml/uploads/media. Файлы с symlink/спецтипами
отклоняются. Mongo unlock и освобождение writer lock предшествуют здоровому старту
backend. Затем копия отправляется в restic; backup-success обновляется только после
backup/retention/check. При отказе Mongo unlock или restart maintenance остаётся.
Secrets/backend.env не включаются в копию: восстанавливать отдельно по runbook.

`restore-drill.sh ID` требует новый формат с manifest. Старый snapshot без manifest
не объявляется проверенным этим drill. Создаются новый каталог, private internal
Docker network без published ports, отдельная Mongo с выключенным TTL и backend
ровно сохранённого digest. App entrypoint drill отключает autoCreate/autoIndex и
не запускает workers/SMTP. Проверяются точные документы, индексы, байты файлов,
active/previous ERP, category/definition/gallery references, health и реальный
catalog reader для published/draft/ERP-missing/legacy. Результат не печатает данные
заказов, пароли или raw documents. Контейнеры/сеть удаляются, данные остаются в
новом каталоге. Восстановление поверх production не является частью drill.

## Cleanup и диагностика

`catalog-maintenance.sh cleanup --dry-run` останавливает backend для точного плана;
`--execute` сначала требует успешную новую внешнюю копию. Выполнять отдельно от
обычного импорта; расписание cleanup не включено автоматически. Весь destructive
проход происходит offline под обоими locks, поэтому pinned readers уже завершены.
Минимальная retention — 30 дней, в CLI используется 30 дней.

- Сохраняются active/previous, active job и все незавершённые jobs, их base/result
  snapshots и upload roots; молодые terminal jobs тоже защищены. Сохраняются jobs
  с недавним lease. Job history/result и все referenced report versions остаются.
- ERP orphan/старые snapshots удаляются только при надёжной дате ObjectId всех
  строк и отсутствии pins. Старые reports без createdAt остаются; новые orphan
  versions имеют дату и очищаются после retention.
- Draft **и** published gallery сохраняют asset и файлы независимо от ERP availability.
  Молодые unused assets остаются; старые unused metadata и orphan dirs очищаются.
  После прерывания остаются безопасные file orphans для следующего прохода.
- Upload dirs terminal/отсутствующих jobs и storage-check scratch удаляются только
  после retention всех вложенных файлов. Неизвестные имена и даты сохраняются.
  Products, references/identifiers, leases/fence sequence и order snapshots не удаляются.

`compose exec -T backend node scripts/catalog-maintenance.cjs diagnose` возвращает
только counts failed/expired/stale. Expired applying не повторять напрямую:
worker сначала восстанавливает результат по catalog_state. Stale ready требует
recalculate/review; failed требует разбора кода ошибки и новой загрузки.

## Старый импорт и откаты

`seed-from-xml.js` поддерживает только validate-only без загрузки Mongo.
`--replace-catalog` отклоняется до чтения XML/БД; wrapper import.sh всегда отказывает
до backup/stop/write. Обратного rename/dropTarget пути больше нет.

Rollback image через deploy.sh не меняет ERP pointer/контент. Для ERP rollback
получить исходный полный архив нужной выгрузки из защищённого источника/backup,
загрузить как **новый** job и пройти обычные report/review/apply; это новый snapshot,
новая catalogVersion, без перезаписи draft/published/ID/URL. Прямой ручной CAS
catalog_state, повтор старого applied job и legacy replacement не являются rollback.
При необходимости восстановления всей БД/файлов — отдельная разрешённая операция
после drill, с остановленными writers. Не откатывать image к binary с replacement.

## Проверки

`test/catalog-maintenance.integration.test.cjs` использует собственную временную
Mongo при MONGOD_BINARY: dry-run/idempotent cleanup, pins, references, bytes/hash,
диагностика, сохранение истории. `deploy/test/maintenance.sh` проверяет реальные
flock/SIGTERM и mock-адаптеры Docker/restic: drain, backup/deploy и failure maintenance.
`node deploy/checks/catalog-maintenance.mjs IMAGE` — реальные image/Mongo 8.0.34,
worker graceful stop, shared/exclusive flock, fsyncLock, dump/files roundtrip,
изолированный app/reader и отклонение повреждённого файла. CI запускает его после build.
Этот fixture не подтверждает внешнюю S3/restic-копию и текущий VPS timer.
