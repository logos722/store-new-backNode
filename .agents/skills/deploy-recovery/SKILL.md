---
name: deploy-recovery
description: Подключаться к VPS Store New по SSH/sudo, диагностировать и изменять Docker/Compose, Nginx, CI/CD, мониторинг и backup/restore с сохранением изоляции и отката.
---

# Деплой и восстановление

Начни с `deploy/RUNBOOK.md`, фактических Compose/Nginx/workflow и
[архитектуры](../../architecture.md). Наличие runbook не подтверждает применение
конфигурации на VPS. Не запускай production scripts для проверки синтаксиса.

## Доступ к production VPS

Для SSH, sudo, диагностики и применения настроек сначала прочитай
[правило серверных операций](../../rules/server-operations.md) и
[Production VPS](references/production-vps.md): там адрес/ключ этой машины,
разблокировка SSH-agent, порядок действий при запросе sudo, staging/отчёты и
последнее проверенное состояние сервера. Для чисто локальной правки Docker/CI
подключение к VPS не требуется.

AC-21: [поставка uploads/media](../../upload-infrastructure.md). Перед Compose up
подготовить private roots через prepare-storage.sh (0700, UID1000, без symlinks).
Mounts не создают host paths; storage preflight main требует доступный 7z/запись/диск.
Проверять отдельные точные Nginx locations и Docker recreation через
`node deploy/checks/upload-infrastructure.mjs IMAGE`. Старый backup не покрывает
uploads/media; AC-22 добавляет [полный backup/maintenance](../../catalog-maintenance.md),
но production writers требуют подтверждённого rollout и внешнего restore. Изменения серверных файлов
и фактическое пересоздание контейнера — разные шаги, фиксировать оба.

## Связанные условия

- Frontend/backend публикуются на loopback 3000/5000, Mongo — только во внутренней
  сети. Gateway 172.30.55.1 согласована с trust proxy; Nginx перезаписывает
  X-Forwarded-For. При изменении сети проверяй все три источника.
- Nginx ведёт `/api/` напрямую в Express; `/api/web-vitals` — в Next. Локальные
  Next proxy handlers не являются production границей API.
- Образы закреплены digest. deploy разрешает frontend/backend + SHA256,
  forced SSH command не eval-ит ввод. CI PR проверяет, master публикует/деплоит.
  Сохраняй rollback отдельно выбранного сервиса и проверки health/categories.
- Backup/deploy/cleanup используют общий host flock; backend весь lifetime держит
  shared writers.lock. После stop backup/cleanup получают exclusive writers lock;
  inode не заменять. prepare-storage.sh должен подготовить его до нового Compose.
  Backup использует Mongo fsyncLock, копирует всю БД/images/xml/uploads/media с
  manifest, затем encrypted restic. Legacy replacement и wrapper отключены.
- Restore drill использует новый каталог и private internal Docker network без
  published ports; отдельный Mongo с TTL off и app без workers/SMTP сверяют hashes,
  индексы, files/references/reader/health. Не превращай drill в восстановление поверх
  production. Secrets/configuration имеют отдельную процедуру.

## Проверка

Финальное открытие после frontend acceptance: open-catalog.sh по runbook включает
worker через атомарный env patch под host/writer locks и снимает maintenance только
после runtime/HTTP проверок. Ошибка возвращает worker=false и закрытый API,
данные/reader не откатываются. Оператор вводит sudo пароль только в терминале.

При maintenance разрешён только frontend deploy: internal health/readiness/categories
и ожидаемый public API 503; frontend rollback не снимает maintenance. Backend deploy
в maintenance запрещён. Установщик configure-maintenance-deploy.sh по runbook
обновляет только deploy helper, после чего повторяется failed deploy job.

Production migration: `catalog-cutover.sh --apply`/`--resume WORK` по AC-24 runbook,
только после отдельного решения. Полный backup, host/writer locks, TTL recovery,
env delta, pinned image/plan/source и fail-closed maintenance; после успеха API
остаётся закрытым, import worker off до frontend приёмки/открытия.

Существующий VPS без writer lock: [upgrade-backup.sh](../../../deploy/bin/upgrade-backup.sh)
по разделу AC-22 runbook проверяет baseline/Compose delta, сохраняет старые версии,
пересоздаёт backend с тем же image и запускает первый полный backup. Нужен sudo
оператора. Timer не включается до проверки восстановления скачанной новой копии;
старый установленный restore-drill этим установщиком не обновляется.

Скачанную на ПК копию проверяет отдельный `deploy/bin/restore-downloaded-backup.sh`
по [runbook](../../../deploy/RUNBOOK.md#проверка-скачанного-на-пк-restic-repository).
Сначала сверить SHA-256 и staging hashes, затем sudo в терминале оператора.
Repository всегда локальный из uploaded tar; пароль берётся из существующей
защищённой конфигурации и не передаётся агенту. Без source manifest и roots новых
данных успешный legacy drill не объявлять полной приёмкой backup AC-22.

AC-23: [каталожная копия и миграционная репетиция](../../catalog-migration.md).
export-catalog-rehearsal.sh под host lock читает только products/images/XML из
текущего backend, не останавливая production. Это не полный backup. CLI миграции
принимает только isolated loopback ac23_* БД; production cutover требует отдельного
запроса, offline host wrapper с обоими locks и подтверждённого внешнего restore.

Для shell-изменений: `bash -n`, shellcheck и `bash deploy/test/deploy.sh` в Linux
с flock и нужными утилитами. Тест подменяет docker/curl/logger, но не все Linux
утилиты. Git Bash без flock не подтверждает прохождение теста. Проверяй Compose
с безопасными временными env-примерами и Docker build/liveness, когда daemon доступен.

Обычный `npm run validate` — offline Node проверки, не доказательство готовности
инфраструктуры. Указывай явно, какие Linux/Docker/restore проверки недоступны.
Мониторинг проверяй HTTP/TLS/SMTP mocks; не запускай monitor.cjs как локальный
smoke, поскольку он обращается к production и может отправить настоящее письмо.

Изменение файлов, локальные проверки, публикация образа и deploy — разные действия.
Запрос исправить конфигурацию сам по себе не разрешает выполнять bootstrap,
менять SSH/DNS/TLS на VPS или восстанавливать настоящие данные.
