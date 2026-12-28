# Backend dependency audit B-07

Проверено 2026-12-27 на Node 24.22.2, Windows, отдельном временном mongod 8.0.
Снимки `.agents/audit/npm-audit-*.json` оставлены историческими. Текущий feed
после чистого npm ci: полный audit и production audit — 0 vulnerabilities.
Действующий CI `npm audit --omit=dev --audit-level=high` не изменён; исключений нет.

## Версии и совместимость

ExcelJS 1.7.0 → фиксированный 4.4.0: JSZip 3.10.2, fast-csv 4.3.6.
Сохранён scoped uuid 11.1.1; добавлен scoped unzipper 0.12.5. Это целевые
межмажорные overrides внутри ExcelJS, а не утверждение общей совместимости API:
проверен фактически используемый writer, сформированное заказом вложение,
его ordinary XLSX load, содержимое ячеек/сумм и patched ZIP buffer parser.
Приложение не импортирует загруженные XLSX/CSV/ZIP и не вызывает Extract.
Не добавлять такой endpoint без самостоятельного анализа и тестов.

Расширенная проба ExcelJS stream.xlsx.WorkbookReader не прочитала архив writer
из-за порядка ZIP entries до workbook model; этот неиспользуемый сценарий здесь
не поддерживается и не является проверкой контракта приложения. Генерация/ordinary
load реального вложения подтверждены отдельным тестом. Миграция всех ExcelJS API
не заявляется.

Mongoose 9.13.6, MongoDB driver 7.9.1 и semver 7.8.6 уже были в актуальной базе,
а исходный Issue описывал старый снимок. Реальная интеграция обнаружила старые
Product pre(save/findOneAndUpdate) callbacks next(), несовместимые с Mongoose 9.
Они заменены синхронными hooks с той же нормализацией. Проверены create/update,
поисковые поля, unique externalId и сохранение Order snapshot после reconnect.
Возможности sanitization и бизнес-валидация этим не заменяются (B-04/B-08).
Во время целевого npm install lockfile также разрешил express-validator 7.3.2
в уже существующем диапазоне ^7.2.1; schema/HTTP suites выполнены.

## Advisory paths и достижимость

| Advisory / цепочка | Оценка использования и итог |
| --- | --- |
| Mongo SRV domain validation GHSA-qmhq-mh7j-xr7c | Compose использует обычный mongodb hostname, не SRV; текущий driver 7.9.1 вне старого диапазона. Это не доказательство безопасности произвольного SRV config. |
| Mongo timeout response mixup GHSA-77w5-j825-v4qm | Mongo-запросы используются; старая затронутая ветка <6.22.0 отсутствует. |
| Mongo OIDC callback GHSA-c5cf-gf4q-92vj | OIDC callback в приложении не настроен; driver 7.9.1 вне старого диапазона <7.9.0. |
| Mongoose sanitizeFilter GHSA-25v4-hrwm-qj9f | sanitizeFilter не используется как защита; текущая 9.13.6 вне диапазона старого снимка. Нормализация query остаётся B-08. |
| Mongoose sanitizeProjection GHSA-xfcm-rmv3-crmq / GHSA-5554-xpxf-j3jr | Проекция не принимается от клиента; текущая версия вне старых диапазонов. Это не общий аудит доступа к данным. |
| semver GHSA-rfgr-cjwv-66j6 | Версии зависимостей задаёт разработчик; 7.8.6 соответствует исправлению. |
| JSZip GHSA-jg8v-48h5-wgxg / GHSA-36fh-84j7-cv5h | Приложение пишет XLSX; внешние ZIP не читает. Старый JSZip заменён на 3.10.2, flagged path удалён. |
| fast-csv GHSA-8cv5-p934-3hwp | CSV не используется; транзитив обновлён на 4.3.6. |
| unzipper GHSA-2756-j7rr-9464 | Extract на внешних архивах не вызывается; pinned 0.12.5 вместо уязвимого диапазона <=0.12.4. |
| uuid GHSA-w5hq-g745-h8pq | ExcelJS использует v4, не v3/v5/v6 с caller buffer; scoped 11.1.1 оставлен исправленным. |

Оценка путей основана на коде и локальных fixtures; production exploit не проверялся.
Advisory severity не равно доказанной достижимости. При изменении feed повторить
npm audit и пересмотреть scoped overrides, не запускать force-fix вслепую.

## Проверки и источники

`npm ci`, `npm ls --depth=0`, `npm run validate`: 18/18 без skipped при заданном
MONGOD_BINARY; оба audit — 0. SMTP замокирован, реальных писем/заказов нет.
Mongo suite без MONGOD_BINARY или NOTIFICATIONS_TEST_MONGO_URI явно skipped;
CI может использовать loopback Mongo service из B-05 после его слияния.
Модели/controllers/workflow/test files открытого B-05 не изменялись, кроме
независимого Product model. Docker daemon локально недоступен; Linux/Docker — CI.

Источники: [Mongoose 9 migration](https://mongoosejs.com/docs/migrating_to_9.html),
[ExcelJS](https://github.com/exceljs/exceljs),
[unzipper advisory](https://github.com/advisories/GHSA-2756-j7rr-9464),
[uuid advisory](https://github.com/advisories/GHSA-w5hq-g745-h8pq),
[JSZip advisory](https://github.com/advisories/GHSA-36fh-84j7-cv5h).
