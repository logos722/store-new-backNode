# AC-06: закрытая загрузка 7z

POST `/api/admin/imports` принимает multipart с единственным `file` (.7z).
Router подключён после общей staff/CSRF boundary, до JSON parser. Query,
дополнительные поля/файлы и другие форматы отклоняются. Anonymous/customer не
создают файлы/jobs и не читают будущие reports: вся ветка `/api/admin` защищена.
Успех 202 `{contractVersion:1,job}` с state=uploaded и canApply=false, private,no-store.
DTO не содержит storageKey, checksum, XML или абсолютных путей.
[AC-07](import-jobs.md) добавляет GET job/list, cancel/recovery и opt-in worker.
Report — AC-08, apply — AC-09. ERP validation worker использует общий
`services/commerceml.js` из AC-05.

## Хранилище и конфигурация

`IMPORT_UPLOAD_ROOT` и `IMPORT_7Z_PATH` обязательны и абсолютны. До настройки
upload отвечает 503 IMPORT_CONFIGURATION. Root должен быть приватным каталогом
вне public/, без symlink в пути и доступным только приложению/оператору. Имя
клиентского файла не сохраняется и не участвует в пути. Каждый запрос получает
случайный UUID directory: archive.7z, extracted/, upload.json. Файлы создаются
exclusive с mode 0600, каталоги с 0700 (POSIX). Существующие root/родители и ACL
обязан подготовить оператор; Node не исправляет чужие права.

Начальные потолки (env может уменьшать, но не увеличивать первые три):

| Переменная | Default / предел |
| --- | --- |
| IMPORT_ARCHIVE_MAX_BYTES | 52428800 (50 МиБ) |
| IMPORT_EXTRACTED_MAX_BYTES | 314572800 (300 МиБ) |
| IMPORT_MAX_FILES | 10000 entries, включая каталоги |
| IMPORT_TIMEOUT_MS | 120000, максимум 600000; upload+listing+extraction |
| IMPORT_DISK_RESERVE_BYTES | 536870912 (512 МиБ), положительное safe integer |

Перед upload проверяется место для максимального архива, распакованных данных
и reserve; перед распаковкой и каждой записью — для фактического объёма+reserve.
Один upload на Express процесс, второй получает 409 IMPORT_BUSY до чтения тела.
Это ограничение приёма, не durable worker lease и не общий host lock. Для нескольких
процессов/посторонних writers нужна координация AC-07/22; statfs не резервирует
место ОС. Ошибка диска останавливает операцию, не допускает job.

## Распаковка и ошибки

`services/import-archive.js` проверяет 7z signature, запускает executable через
spawn без shell с фиксированными flags, закрытым stdin, принудительным `-t7z`,
без запроса пароля. Оглавление `l -slt -ba` ограничено 16 МиБ (и 2048 bytes/entry).
Отказ при links/special entries, encryption, неизвестных/повторных metadata,
traversal/absolute/drive/ADS paths, case collisions, file-directory conflicts,
wildcards и неожиданных файлах. Разрешены два взаимоисключающих layout:
import.xml, offers.xml и необязательная import_files в корне либо та же структура
в единственной папке `1cbitrix/`. Имена регистрозависимы. Корень выбирается по
проверенному manifest до записи файлов; смешанные layout/XML/media отклоняются
с IMPORT_AMBIGUOUS_ROOT, произвольные другие папки не просматриваются.
Явная запись directory `1cbitrix` в 7z необязательна; файл с таким именем запрещён.
Разделители Windows
нормализуются до `/` перед проверкой. Оба XML обязательны; корректность содержимого
проверяет AC-05 на стадии worker, upload сам не делает ERP ready.

Upload и worker используют XML-only режим extractor: после проверки всего manifest
извлекаются только import.xml/offers.xml. import_files не входит в ERP и не меняет
gallery; файлы изображений остаются внутри сохранённого архива. Лимиты количества
и суммарного expanded size по-прежнему учитывают весь manifest, включая изображения.
Для произвольного вызова extractor полный режим остаётся default.
Для каждого выбранного файла `7z x -so -spd -mmt=1` отдаёт байты в stdout.
7z не пишет файлов и не создаёт links: Node пишет в собственный путь с wx,
жёстко ограничивает поток заявленным размером и проверяет точное совпадение.
После распаковки lstat сверяет фактическое дерево/размеры и запрещает links.
Общий deadline/обрыв клиента завершает процесс SIGKILL; cleanup ждёт закрытия
процесса и потоков. Solid archives перечитываются для каждого member; при высокой
стоимости они могут не уложиться в timeout. Бюджет 300 МиБ не означает SLA для
любого solid архива; формат/лимиты подтвердить реальными выгрузками до AC-21/23.

Только после успешной распаковки сохраняется квитанция upload.json (metadata
с SHA-256 и server actor/time) и ImportJob в Mongo. Storage schemaVersion=2
дополнена archiveBytes/extractedBytes/extractedFiles; старые jobs совместимы.
Ошибки/обрыв до попытки DB insert удаляют весь job directory. После начала insert
ошибка Mongo может означать потерю ответа уже выполненной записи: файлы и квитанция
остаются закрытыми для сверки AC-22. Удалять их вслепую нельзя. Crash до insert
также может оставить orphan; автоматического startup cleanup нет. После успешного
insert disconnect не удаляет файлы существующего job. Очистка после cancel и
retention — AC-22, HTTP cancel AC-07 не удаляет файлы.

Основные errors: 400 INVALID_BODY/INVALID_QUERY/IMPORT_CANCELLED,
409 IMPORT_BUSY, 413 UPLOAD_TOO_LARGE/IMPORT_LIMIT_EXCEEDED,
415 UNSUPPORTED_FORMAT, 422 IMPORT_INVALID/IMPORT_UNSAFE_PATH/IMPORT_UNSAFE_ENTRY/
IMPORT_DUPLICATE_PATH/IMPORT_UNEXPECTED_FILE/IMPORT_AMBIGUOUS_ROOT/IMPORT_XML_REQUIRED/IMPORT_TIMEOUT,
503 IMPORT_CONFIGURATION/IMPORT_DISK_FULL/IMPORT_ARCHIVER_UNAVAILABLE/STORAGE_UNAVAILABLE.
Ответы не включают stderr архиватора, имена entries, пути или ошибки Mongo.

## Проверки и доставка

Node unit/HTTP тесты проверяют multipart, checksum/server metadata, доступ/CSRF,
квоты, cleanup/disconnect, timeout и неоднозначный DB insert. Реальная utility
suite включается `TEST_7Z_PATH=/absolute/path/to/7zz node --test test/import-archive.integration.test.cjs test/admin-imports.test.cjs`;
без env архивная integration suite явно skipped. Linux suite создаёт настоящие
7z с XML без фото, вложенными фото, symlink/absolute paths, encryption и повреждениями.
Mongo insert в HTTP тесте замокирован, документ валидируется настоящей schema.
CI устанавливает 7zip для этих тестов отдельно от production image.

Docker/Nginx utility, volume, ACL, upload body/timeouts и durability mounts —
[AC-21](upload-infrastructure.md); backup/host lock — AC-22.
По умолчанию .env.example оставляет root/executable пустыми;
существующая поставка не становится production upload автоматически. Локальный
Linux 7zz использован из [официальной поставки 7-Zip](https://www.7-zip.org/download.html),
не добавлен в зависимости приложения. Cutover/миграция/ERP apply не выполняются.
