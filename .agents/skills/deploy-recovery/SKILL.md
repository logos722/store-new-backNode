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
uploads/media; production writers не включать до AC-22. Изменения серверных файлов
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
- Backup/import/deploy используют один flock. Backup останавливает backend для
  согласованного снимка Mongo/images/xml, затем отправляет encrypted restic.
  Import делает backup до захвата своего lock, затем validate/maintenance/replace.
- Restore drill использует новый каталог и Mongo container --network none;
  не превращай drill в восстановление поверх production. Secrets/configuration
  имеют отдельную процедуру; counts в stdout не доказывают полноту восстановления.

## Проверка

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
