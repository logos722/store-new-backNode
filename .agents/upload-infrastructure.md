# AC-21: поставка загрузок и постоянных файлов

Issue [#64](https://github.com/logos722/store-new-backNode/issues/64).
Production image содержит Alpine `7zip`, executable `/usr/bin/7z`; build выполняет
`7z i`. Архивы обрабатывает общий extractor с фиксированными аргументами без shell.
Версия пакета определяется Alpine repository базового digest и видна в build log;
digest итогового образа фиксирует фактическую поставку.

## Хранилище и конфигурация экземпляра

| Host | Container | Доступ |
| --- | --- | --- |
| `/opt/gelion/data/images` | `/app/public/images` | legacy, read-only |
| `/opt/gelion/data/xml` | `/app/data` | legacy, read-only |
| `/opt/gelion/data/uploads` | `/var/lib/gelion/uploads` | private, node read/write |
| `/opt/gelion/data/media` | `/var/lib/gelion/media` | private, node read/write |

Новые binds используют `create_host_path:false`: Compose не создаёт root-owned
каталоги молча. На существующем VPS установить проверенные `common.sh` и
`prepare-storage.sh` в root-owned `/opt/gelion/bin`, затем выполнить от root
`/opt/gelion/bin/prepare-storage.sh`. Bootstrap вызывает его сам. Скрипт берёт общий
host flock, отвергает symlinks и создаёт два корня 0700 с UID/GID 1000; содержимое
не меняет. Не делать рекурсивный chown или cleanup существующих файлов.

После готовности backup/maintenance AC-22 и согласованного rollout задать в
root-owned `/opt/gelion/backend.env` следующие **несекретные** настройки:

```dotenv
IMPORT_UPLOAD_ROOT=/var/lib/gelion/uploads
IMPORT_7Z_PATH=/usr/bin/7z
MEDIA_ROOT=/var/lib/gelion/media
IMPORT_WORKER_ENABLED=false
```

Остальные квоты из `.env.example` сохраняются. PUBLIC_URL — фактический HTTPS
origin, IMAGE_HOST — публичный origin изображений, MONGO_URI — внутреннее
соединение экземпляра. Они остаются настройками backend.env, без второго магазина.
Не выводить backend.env или полный `docker inspect`/Compose config с env values.
Worker включать отдельно только с подтверждённым COMMERCE_ML_PRICE_TYPE_ID и
координацией maintenance; AC-21 не включает apply, reader switch или миграцию.

Main до listen/DB/worker вызывает `checkStorage`: включённые roots должны уже
существовать, быть вне checkout, без symlinks и вложения друг в друга. Проверяются
реальная запись/удаление маленького probe, свободный диск, запуск `7z i` с timeout.
При ошибке процесс завершается с безопасным code, без путей/секретов. Не заданные
roots сохраняют старое поведение: соответствующие возможности отключены.
Ручная повторная проверка от node внутри контейнера:

```bash
cd /opt/gelion
docker compose --env-file images.env exec -T backend node scripts/check-storage.cjs
```

Проверка не подключает Mongo и не создаёт задания/товары; временный probe удаляется.
Это startup/операторская проверка, не постоянное резервирование диска. Upload/media
и worker сохраняют проверки перед IO. Для imports startup budget:
archive + 2 × extracted + 20 МиБ media scratch + reserve (по умолчанию 1182 МиБ
свободно); media отдельно требует 20 + 512 МиБ. Сохранённые jobs/assets расходуют
место до согласованной retention AC-22. На разных FS проверяются оба корня;
бюджет не гарантирует ёмкость для неограниченного числа jobs или сторонних writers.

## HTTP и ресурсы

Nginx сохраняет общий лимит 256 KiB и точные locations:

| Endpoint | Всё multipart body | Таймауты |
| --- | --- | --- |
| `/api/admin/imports` | 50 МиБ + 64 KiB | body/send inactivity 120s, upstream read 660s |
| `/api/admin/media` | 10 МиБ + 64 KiB | body/send inactivity 30s, upstream read 60s |

`proxy_request_buffering off` передаёт поток в staff/CSRF boundary до большого
тела; private uploads не попадают в Nginx static alias. File limits и полный
deadline проверяет Express: import по умолчанию 120s, максимум 600s;
media multipart 30s + decode до 10s. Node requestTimeout 660s не прерывает
максимальный допустимый import раньше его собственного deadline. Соседние URL,
cancel/preview и trailing slash не получают повышенный Nginx body limit.
Production `/api/` идёт напрямую в Express; legacy `/images/` сохраняется.

Backend остаётся USER node, cap_drop ALL, no-new-privileges, loopback ports и
прежний trust proxy/gateway. `init:true` передаёт сигналы/reaps child processes;
Compose ждёт 30s против app deadline 15s. Shutdown AC-07 abort/ожидание 7z/thread,
requeue и disconnect сохраняется. Лимит backend увеличен с 640 до 1536 МиБ для
parser heap 512 МиБ, HTTP/XML buffers и native decode. На VPS 4 ГБ это потолок,
не резерв; одновременно Mongo 1400m и frontend 900m могут исчерпать RAM вместе
с ОС. Измерять реальную загрузку/пиковую RAM, не считать максимум 300 МиБ XML SLA.
Лимиты реального ERP архива и 16 млн пикселей требуют замера перед cutover AC-23.

## Проверки и применение

`node deploy/checks/upload-infrastructure.mjs IMAGE` использует собранный Linux
production image, отдельную internal network, Mongo и Nginx по digest и disposable
volumes. Порты хоста не публикуются, production env/данные не используются.
Проверяет real 7z, preflight от UID1000, media/archive >256 KiB через Nginx,
anonymous/buyer/CSRF, общий и маршрутные лимиты, private files, public/preview,
legacy image, пересоздание контейнера без потери файлов и exit0 после SIGTERM.
Также включает worker и ждёт реальную подготовку сохранённого архива.
TLS termination в fixture имитируется forwarding header, реальный сертификат VPS
этим тестом не проверяется. Проверка не входит в offline `node --test`; CI запускает
её отдельно после build/liveness. Активный worker/lease проверяет Mongo suite AC-07.

Для сервера: сохранить предыдущие Compose/Nginx, подготовить roots, проверить
`compose config --quiet` и `nginx -t`, установить конфигурацию, reload Nginx.
Изменения mounts/init/memory применяются только при пересоздании backend с тем же
или отдельно разрешённым новым immutable image; frontend/Mongo не пересоздавать.
Проверить health и legacy images после операции. Не включать roots/worker на
старом образе без utility и не включать новые записи до backup AC-22.
Откат: предыдущие Compose/Nginx и прежний backend digest, без удаления новых dirs.

`audit-upload-storage.sh` собирает root-диагностику без env values. Для подготовки
существующего VPS `configure-upload-storage.sh STAGE` принимает проверенные
compose.yml, https.conf, prepare-storage.sh и server-before.sha256 с SHA-256
действующих `/opt/gelion/compose.yml` и `/etc/nginx/sites-available/gelion-https`.
Под lock проверяется неизменность baseline; настроенные writers/maintenance
блокируют подготовку. Скрипт сохраняет конфигурацию в state/ac21-before.*, проверяет
Compose/Nginx, пересоздаёт только backend на текущем image/env, reload/checks;
при ошибке возвращает конфигурацию и backend. При неполном rollback оставляет
maintenance. Это подготовка инфраструктуры без выпуска нового приложения.
`sudo bash deploy/test/upload-storage.sh` проверяет её на временных файлах с mocks;
не направлять этот тест в production paths.

AC-22 добавляет [согласованный backup/restore и host maintenance gate](catalog-maintenance.md)
для Mongo + images/xml/uploads/media. Это изменение кода не доказывает его выпуск
на VPS: до включения production writers подтвердить новый digest, lock mount,
работающий timer, успешную внешнюю копию и restore drill. Наличие bind mounts само
по себе не доказывает восстановление файлов вместе с metadata Mongo.
