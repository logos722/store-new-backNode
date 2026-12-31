# Gelion: установка и эксплуатация

AC-24: перед решением о запуске пройти [матрицу и checklist](../.agents/reports/ac24-acceptance.md).
Локальные Docker roundtrip и browser tests не подтверждают внешнюю restic-копию,
активность VPS backup timer или готовность настоящей XML-выгрузки. Устранить
перечисленные блокеры и приложить evidence до production cutover.

AC-06 добавляет закрытый multipart `/api/admin/imports`: [настройки и ограничения](../.agents/import-uploads.md).
В `.env.example` IMPORT_UPLOAD_ROOT/IMPORT_7Z_PATH пусты: endpoint отвечает 503 до
явной настройки приватного root и utility. AC-21 поставляет 7z, persistent mounts
и отдельные Nginx limits: [поставка и проверка](../.agents/upload-infrastructure.md).
AC-22 добавляет [backup/restore, host flock и offline cleanup](../.agents/catalog-maintenance.md).
AC-23 добавляет [offline миграцию и репетицию на копии](../.agents/catalog-migration.md),
read-only экспорт каталога и явный CATALOG_READER_MODE (default legacy). Production
cutover требует отдельного запроса и подтверждённого внешнего restore AC-22.
Датированный production-снимок после AC-21 не подтверждает выпуск этого кода.
Не направлять upload в public/images и не включать production импорт только настройкой env.

## Что подготовлено и что ещё требуется

Код рассчитан на один чистый Ubuntu 24.04 x86_64 VPS. Образы собираются на GitHub, а не на сервере. Требуются минимум 2 vCPU, 4 ГБ RAM, 60 ГБ SSD, публичный IPv4, доступ к GHCR/Docker Hub, исходящий SMTP. Рекомендуется 8 ГБ RAM и 80+ ГБ диска. Проверить отсутствие конфликта подсети `172.30.55.0/24`.

VPS ещё не приобретён, DNS и GitHub Secrets не настроены. Никаких реальных сертификатов, паролей, данных каталога или резервных копий в репозитории нет. Старые пользователи и заказы из XML не восстанавливаются.

## 1. Перед установкой

1. Создать VPS в РФ без панели управления. Включить MFA кабинета, автоплатёж, уведомления о балансе, резервный контакт и сохранить доступ к консоли провайдера. Аналогично включить автопродление домена.
2. Проверить `curl -I https://ghcr.io/v2/` (401 допустим), доступ к Docker Hub и SMTP-хосту на нужном порту. Не отключать проверку TLS для обхода сетевых проблем.
3. Посчитать размер изображений. Для временного согласованного снимка нужен свободный диск примерно вдвое больше объёма XML, изображений и дампа БД, плюс запас для ОС и двух версий образов. Проверить `df -h` и `du -sh` перед импортом.
4. Создать независимого администратора с ключом SSH и sudo. Проверить второе подключение и доступность консоли провайдера. Обычный SSH в этих скриптах использует порт 22.
5. Скопировать проверенную папку `deploy` на VPS. Запустить `sudo bash deploy/bin/bootstrap.sh`. Скрипт предназначен для чистого сервера: устанавливает Docker из официального apt-репозитория и Nginx из Ubuntu, открывает 22/80/443, убирает стандартный сайт Nginx. Конфигурация приложения остаётся в `/opt/gelion`, владелец root.

## 2. Секреты и MongoDB

`.env.example` и `deploy/*.env.example` — публичные шаблоны с заглушками,
не копии заполненных env-файлов. В них нельзя добавлять реальные пароли, JWT/SMTP
секреты или адреса с действующими учётными данными. CI использует эти шаблоны
только для проверки Compose. `.env` и `deploy/*.env` исключены из Git; заполненные
файлы создаются отдельно на нужной машине. В backend-шаблоне домены `.invalid`
заведомо вымышленные: заменить их перед запуском. Для production установить
`NODE_ENV=production`.

От root выполнить в `/opt/gelion`:

```bash
umask 077
cp /path/to/deploy/mongo.env.example mongo.env
cp /path/to/backend/.env.example backend.env
cp /path/to/deploy/images.env.example images.env
cp /path/to/deploy/backup.env.example backup.env
openssl rand -hex 32  # отдельное значение для КАЖДОГО пароля/JWT
```

Заполнить файлы редактором, не передавая секреты в командной строке или историю shell. Пароли MongoDB генерировать в hex, чтобы они не требовали URL-кодирования в `MONGO_URI`. Пароль `MONGO_APP_PASSWORD` должен совпадать с паролем в URI пользователя `gelion`; authSource — `gelion`. Root Mongo используется только инициализацией/резервированием, приложение получает readWrite только своей БД.

Инициализационный JS выполняется только на пустом `/opt/gelion/data/mongo`. Изменение env-файла не меняет уже созданные пароли; для ротации выполнить `db.updateUser` и затем изменить env. Не удалять каталог БД ради смены пароля.

Настроить SMTP и `PUBLIC_URL`/`IMAGE_HOST=https://gelionaqua.ru`. Проверить SPF, DKIM, DMARC у действующего почтового провайдера; записи MX сохраняются при изменении A-записей сайта. Для 587 установить `SMTP_SECURE=false` (STARTTLS), для 465 — true. Если хостер блокирует SMTP, согласовать разблокировку или поддерживаемый почтовым провайдером альтернативный порт до запуска.

Для приватных GHCR-пакетов выполнить от root `docker login ghcr.io` с отдельным токеном `read:packages`, вводя пароль через stdin. Пользователь деплоя этот токен не получает. Приложения и Mongo запускаются с лимитами памяти и ротацией логов. Mongo не имеет опубликованного порта.

## 3. Первый образ и первый запуск

1. Опубликовать изменения в ветках, проверить pull request CI, затем объединить в `master`. До готовности сервера deploy-job может завершаться ошибкой, но publish-job выдаст digest. Образы: `ghcr.io/logos722/store-new` и `ghcr.io/logos722/store-new-backnode`.
2. Скопировать **оба** digest из build-job в `images.env`: полное имя `ghcr.io/...@sha256:<64 hex>`. Теги `latest` не используются. `images.env` и вся инфраструктура доступны на запись только root.
3. Выполнить:

```bash
cd /opt/gelion
docker compose --env-file images.env config --quiet
docker compose --env-file images.env pull
docker compose --env-file images.env up -d --wait --wait-timeout 180
curl -f http://127.0.0.1:3000/health
curl -f http://127.0.0.1:5000/health/ready
systemctl enable gelion.service
```

Фронтенд собран с публичным доменом; внутренний URL API передаётся при запуске. `.next` создаёт только Next.js, контейнер запускает standalone `server.js`. Локальный `next start` предназначен для разработки/проверок.

## 4. HTTPS и DNS

Поставить A-записи `gelionaqua.ru` и `www` на IPv4 VPS, TTL 300. Удалить устаревшие AAAA, если IPv6 не настроен. Сохранить почтовые TXT/MX. Проверить разрешение обоих имён с внешней сети. HTTP-конфигурация уже обслуживает ACME challenge.

```bash
sudo bash deploy/bin/enable-tls.sh admin@example.com /absolute/path/to/deploy
```

Для получения публичного сертификата HTTP-01 домены уже должны разрешаться на VPS. Если DNS до приёмки менять нельзя, сначала проверить через hosts/`curl --resolve` с временным локальным сертификатом либо получить сертификат DNS-01 у своего DNS-провайдера; временные TLS-ключи не хранить в Git. Не запускать штатный deploy до действующего публичного HTTPS: он проверяет внешние маршруты.

Nginx проксирует API напрямую в Express, `/images/` в статические файлы Express, остальные страницы в Next.js. `/api/web-vitals` остаётся у Next.js. Входящие Forwarded-заголовки заменяются, общий доступ к API во время резервирования/импорта временно получает 503. Антиспам-лимиты работают и в Nginx, и в Express.

Staff API `/api/admin` использует отдельную Secure/HttpOnly cookie и CSRF, buyer
вход не включается. Первый admin и сотрудники создаются только операторской CLI:
[staff access: команды, cookie/Origin и HTTPS smoke](../.agents/staff-access.md).
Перед включением админки проверить этот smoke через целевой Nginx; наличие
конфигурации и локального proxy-теста не означает проведённую production приёмку.

## 5. SSH-деплой и GitHub

Сгенерировать новый отдельный ключ Ed25519; старый ключ считать раскрытым из-за прежнего debug-шага workflow. Удалить его из authorized_keys и обоих GitHub Secrets, проверить и удалить журналы с фрагментами ключа. Приватный ключ не хранить в репозиториях.

В root-owned `/etc/ssh/authorized_keys/gelion-deploy` добавить одну строку:

```text
restrict,command="/opt/gelion/bin/ssh-entry.sh" ssh-ed25519 PUBLIC_KEY
```

Права 0644, владелец root; домашний authorized_keys для этого пользователя не используется. Аккаунт не входит в группу docker. Sudo разрешает только root-owned `deploy.sh`, который принимает лишь frontend/backend и SHA256 digest из фиксированного GHCR namespace. Скрипт нельзя заменять файлом пользователя деплоя.

В **обоих** GitHub-репозиториях создать Environment `production` без ручного approval для автоматического выпуска и указать Secrets:

| Secret | Значение |
| --- | --- |
| SSH_HOST | IPv4 или DNS VPS без схемы |
| SSH_USER | gelion-deploy |
| SSH_PRIVATE_KEY | Новый приватный ключ CI |
| SSH_KNOWN_HOSTS | Проверенная строка host key сервера |

Получить fingerprint сервера через консоль провайдера (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`) и сверить с отдельно полученным known_hosts. Не использовать слепой `ssh-keyscan` внутри workflow.

После независимой проверки входа администратора выполнить `sudo bash deploy/bin/harden-ssh.sh --verified-admin-key-login`: пароли и root-вход отключатся. Защитить `master` обязательными CI-проверками. Изменения после merge автоматически собираются и выкатываются; workflow_dispatch также выпускает только master.

Оба workflow сериализуются серверным flock. Обновляется только нужный сервис, без `compose down`. При неуспехе readiness или внешнего HTTP-check возвращается прежний digest, workflow завершается ошибкой. Деплой не меняет схему/данные БД.

Ручной откат от root:

```bash
previous=$(cat /opt/gelion/state/backend.previous)
sudo /opt/gelion/bin/deploy.sh backend "${previous##*@}"
```

Не удалять предыдущие GHCR-образы. После проверки работающего выпуска можно удалять только явно устаревшие локальные образы, без volumes; автоматической очистки Docker volumes здесь нет.

## 6. Внешние копии и уведомления

Создать приватный S3 bucket у другого провайдера/в независимом аккаунте. Выдать отдельному ключу доступ только к bucket/prefix копий. Restic шифрует данные до отправки. Записать случайный пароль в `/opt/gelion/secrets/restic-password` (0600) и сохранить его и доступ к S3 **вне VPS**, иначе восстановление после потери сервера невозможно.

Заполнить root-owned `backup.env` с shell-кавычками (не Compose-синтаксис). Инициализировать **один раз**:

```bash
sudo -i
cd /opt/gelion
set -a; source backup.env; set +a
restic init
/opt/gelion/bin/backup.sh
restic snapshots
```

Скрипт закрывает запись и останавливает backend на время mongodump и архивации картинок/XML, затем возобновляет работу до отправки в S3. Большой архив увеличивает паузу: измерить её на реальном каталоге. Диск MongoDB напрямую не копируется. Plaintext-дампы удаляются после выполнения; при аварийном выключении проверить `/var/lib/gelion-backup*` и файл maintenance перед возвращением трафика. Копии удерживаются 14 ежедневных + 8 еженедельных, дедупликация restic включена. `restic check` выполняется после копирования, полный `restic check --read-data` — ежемесячно вручную.

Секреты не входят в автоматический backup: отдельно сохранить защищённую копию SMTP/JWT/Mongo env, инфраструктуры и GHCR-доступа в менеджере секретов. Ротация credentials инициализации Mongo потребует отдельной проверки восстановления.

Скопировать `msmtprc.example` в `/etc/msmtprc`, заполнить SMTP, права 0600; записать адрес получателя в `/opt/gelion/alert-email`. Протестировать `sudo /opt/gelion/bin/notify.sh test`. Затем:

```bash
systemctl enable --now gelion-backup.timer gelion-check.timer
systemctl list-timers 'gelion-*'
```

Копия выполняется около 03:00 по Москве; проверка каждые 5 минут проверяет HTTPS, готовность БД, свободный диск, сертификат и свежесть копии. Ошибки systemd отправляются через msmtp. Проверить получение письма, не только exit code.

В backend-репозитории отдельно включить внешнюю проверку: repository variable `MONITOR_ENABLED=true`, Secrets `MONITOR_SMTP_HOST`, `MONITOR_SMTP_PORT`, `MONITOR_SMTP_USER`, `MONITOR_SMTP_PASS`, `MONITOR_EMAIL_FROM`, `MONITOR_EMAIL_TO`. Эти секреты — repository-level: monitor не использует production environment. Запуск каждые 15 минут из GitHub, письмо при переходе в ошибку. GitHub schedules могут задерживаться или отключаться при неактивности репозитория; для строгого SLA подключить независимый uptime-сервис с теми же HTTPS endpoints.

## 7. Каталог и импорт

Скопировать `import.xml` и `offers.xml` в `/opt/gelion/data/xml`, изображения — в `/opt/gelion/data/images/import_files/...`, сохраняя пути из XML. Выдать чтение UID 1000 контейнера, без права записи: каталоги 0755, файлы 0644. XML и изображения не попадают в Docker build context.

```bash
docker compose --env-file images.env run --rm --no-deps backend node seed-from-xml.js --validate-only
```

В `backend.env` явно задать `COMMERCE_ML_PRICE_TYPE_ID` — подтверждённый владельцем
магазина ИдТипаЦены. Автовыбора даже единственной цены нет. Оба XML должны иметь
`СодержитТолькоИзменения="false"`. Неполные offers/цены/остатки и неоднозначность
блокируют импорт; missing не превращается в 0. [Правила AC-05](../.agents/commerceml.md).

Validate-only не обращается к Mongo/фото. `--replace-catalog` и import.sh полностью
отключены до IO: полная замена products недопустима после появления постоянного
контента. Обычный новый импорт — staff upload/report/review/apply; backend при нём
не останавливается. ERP rollback выполняется новой загрузкой исходного полного
архива через тот же review/apply, отдельно от rollback image. Старый applied job
возвращает прежний результат и не переключает каталог повторно.

## AC-22: rollout backup и offline cleanup

До нового Compose выполнить проверенный `prepare-storage.sh`: он создаёт shared
lock inode `/opt/gelion/coordination/writers.lock`, root:1000, 0660. Его нельзя
заменять при работающем backend. Новый Compose монтирует lock с create_host_path:false;
новый image запускает Node через shared flock до завершения worker/HTTP. Изменения
Compose и image доставлять согласованно, с сохранёнными предыдущими версиями и
выключенными новыми writers. Обновить bin scripts, сверить Compose config, затем
выпустить image по обычному разрешённому процессу с digest. Проверить 7z,
check-storage.cjs, UID/права, health и legacy images. Не включать roots/worker,
опираясь только на AC-21 mounts или успешный startup.

Повторить диагностику backup: `systemctl status gelion-backup.timer`,
`systemctl list-timers 'gelion-*'`, `journalctl -u gelion-backup.service`, timestamp
state/backup-success и доступность restic repository. После AC-21 был отмечен inactive
timer и backup-success 07.11.2026; это исторический снимок, а не текущий результат.
Зафиксировать причину inactive/failure. Выполнить новый backup и restore drill его
внешнего snapshot, затем включить/проверить timer и алерты. Изменения этого
репозитория сами по себе не подтверждают внешнюю копию или восстановление VPS.

Backup теперь делает fsyncLock Mongo (включая TTL writers), dump всей gelion,
manifest документов/индексов/files и images/xml/uploads/media. Доступ root к Mongo
нужен для fsyncLock/unlock. При отказе unlock/restart maintenance сохраняется:
оператор проверяет `db.currentOp().fsyncLock`, причину сбоя и здоровье приложения,
не снимает maintenance вслепую. Snapshot отправляется в restic после восстановления
сервиса; backup-success обновляется после всех backup/forget/check.

Отдельная очистка, по умолчанию retention 30 дней:

```bash
sudo /opt/gelion/bin/catalog-maintenance.sh cleanup --dry-run
sudo /opt/gelion/bin/catalog-maintenance.sh cleanup --execute
```

Оба прохода временно останавливают backend под maintenance/двумя locks.
Execute сначала требует свежую успешную внешнюю копию. Сохраняются active/previous,
незавершённые jobs, pinned snapshots/reports и draft/published assets. История jobs,
products/identifiers/references/fence sequence и заказы не удаляются.
Подробная политика и диагностика failed/expired/stale —
[catalog-maintenance](../.agents/catalog-maintenance.md). Это отдельная операция,
обычный импорт не вызывает cleanup и не останавливает backend.

## 8. Восстановление и приёмка

Проверить восстановление конкретного snapshot в изоляции:

```bash
sudo /opt/gelion/bin/restore-drill.sh SNAPSHOT_ID
```

Создаётся новый `/opt/gelion-restore.*` и private internal Docker network без
published ports. Mongo с TTL off и отдельное приложение без SMTP/workers проверяют
manifest всей БД, индексы, SHA-256 files, references, health и реальный reader.
Новый drill требует snapshot с manifest.json; старые counts-only копии не выдаются
за проверенные. Контейнеры/сеть удаляются, восстановленные файлы остаются.
Цель 4 часа проверяется измерением полного восстановления.

### Проверка скачанного на ПК restic repository

`deploy/bin/restore-downloaded-backup.sh` — отдельный drill для
`gelion-backup.tar` + `gelion-backup.tar.sha256`, доставленных в новый staging
`/home/gelion-admin/ac24-local-restore-*` (0700). Вместе нужны
`deploy/checks/safe-backup-extract.py`, `deploy/checks/downloaded-restore-probe.cjs`
и `scripts/restore-application.cjs`. Перед запуском сверить hashes кода/архива.
Скрипт запускается `sudo bash STAGE/restore-downloaded-backup.sh`, без аргументов;
пароль sudo вводит оператор, secrets в staging не копировать.

Используются credentials из существующего защищённого `/opt/gelion/backup.env`,
но restic repository всегда явно переопределён на извлечённую скачанную копию.
`restic check --read-data` и restore последнего по времени snapshot выполняются
с --no-lock только на этой приватной offline-копии, без изменения живого repository.
Новый `/opt/gelion-local-restore.*`, internal Docker network, отдельные Mongo/app
не публикуют ports и не используют production data mounts. Общий host flock
сериализует обслуживание; рабочий backend не останавливается. Mongo TTL off,
app без workers/SMTP, контейнеры ограничены 768/512 MiB и 1 CPU каждый.

Проверяются настоящий saved image, HTTP product ID/slug и images/media по hashes,
references и неизменность восстановленных документов/индексов/files при чтении.
При наличии source manifest требуется его точное совпадение. Старые копии без
manifest и uploads/media проверяются с явными ограничениями: пустые roots
создаются **только в drill**; это не подтверждает полноту нового AC-22 backup.
Backend env/SMTP/JWT/SSH не восстанавливаются; reader mode определяется по
восстановленной migration metadata. Частично мигрированная БД отклоняется.

После выхода удаляются только созданные drill containers/network и временный
app.env. Восстановленные файлы/private.log остаются в новом root-only каталоге;
оператор самостоятельно смотрит private.log при ошибке, не публикуя его целиком.
Внешний отчёт содержит фазы, snapshot ID, image digest и counts без документов.
Проверки: `python deploy/test/safe-backup-extract.py`, Linux
`bash deploy/test/downloaded-backup.sh`, `node deploy/checks/downloaded-restore-check.mjs IMAGE`.

При полной потере VPS: создать новый сервер, повторить bootstrap, восстановить доступ к S3/пароль restic и секреты, выполнить restore drill, перенести восстановленные изображения/XML и дамп в новый Compose, загрузить дамп через mongorestore с root auth, выставить сохранённые digest, запустить приложения, проверить и только затем направить DNS. Не запускать импорт XML поверх восстановленной БД. Перенос восстановленного Mongo data-dir между версиями не использовать; работать через logical dump.

Перед запуском проверить:

- Каталог, фильтры, поиск, карточки, изображения, SSR и sitemap, неизвестную категорию/товар (404).
- Регистрацию/вход и JWT, заказ с правильной суммой, сохранение заказа и получение письма с XLSX; сбой SMTP не должен терять сохранённый заказ.
- Независимые и одновременные push в оба репозитория, успешный деплой и намеренно неисправный образ с откатом. Автоматический rollback проверять только на контролируемом тестовом выпуске.
- Перезапуск контейнеров и VPS без потери БД/изображений и без запуска XML-импорта.
- Из внешней сети закрыты 3000, 5000, 27017; доступны только SSH/HTTP/HTTPS. Проверить `certbot renew --dry-run`.
- Действительную внешнюю копию, восстановление из неё, email-уведомления и настройки автоплатежей.

Первые сутки после DNS-переключения проверять ошибки и реальные заказы. Рабочие команды: `docker compose --env-file images.env ps`, `journalctl -u gelion-backup`, `journalctl -u gelion-check`, логи Nginx. Не публиковать логи с данными клиентов и секретами.

## Очередь уведомлений заказов (B-05)

Контроль pending/failed, CLI status --check, ручной retry, согласованный rollout
и приёмка описаны в [эксплуатации уведомлений](../.agents/order-notifications-operations.md).
Команду status --check подключить к выбранному расписанию мониторинга; коды 1 и 2
требуют внимания оператора. Расписание и доставка алертов не настроены этим изменением.
