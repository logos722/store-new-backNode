---
name: deploy-recovery
description: Изменять Docker/Compose, Nginx, GitHub CI/CD, импорт, мониторинг и backup/restore Store New с сохранением изоляции и процедуры отката.
---

# Деплой и восстановление

Начни с `deploy/RUNBOOK.md`, фактических Compose/Nginx/workflow и
[архитектуры](../../architecture.md). Наличие runbook не подтверждает применение
конфигурации на VPS. Не запускай production scripts для проверки синтаксиса.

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
При изменении workflow сверяй [monitoring.md](../../monitoring.md): имена шагов
образуют контракт истории переходов, а maintenance не подтверждает доставку.

Изменение файлов, локальные проверки, публикация образа и deploy — разные действия.
Запрос исправить конфигурацию сам по себе не разрешает выполнять bootstrap,
менять SSH/DNS/TLS на VPS или восстанавливать настоящие данные.
