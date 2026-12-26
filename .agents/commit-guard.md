# Commit guard

Механизм перенесён из frontend `.githooks` и адаптирован к backend. Установка:
`npm run hooks:install`; `prepare` повторяет её после npm install/ci вне CI.
Без `.git` установка пропускается, в том числе в Docker dependency stage.
Существующий сторонний hooksPath/pre-commit не перезаписывается.

Hook запускает `scripts/pre-commit.mjs`, тот — `npm run validate` через тот же
Node runtime. На Windows допустим необязательный проектный `.tools` runtime;
иначе нужен Node 24.22.2 в PATH. Hook не обращается к соседнему frontend checkout.

`validate` сверяет точный Node с `.nvmrc`, manifest с lockfile, версии прямых
установленных зависимостей, проверяет синтаксис js/cjs/mjs и запускает node --test.
Docker, shellcheck, deploy tests и сетевой npm audit остаются отдельными CI шагами.
Нет автоматически добавленного форматтера/линтера или обращения к production.

Перед коммитом все изменения, включая новые файлы, должны быть staged. Guard
проверяет совпадение файлов с index через Git hashing с учётом attributes/CRLF,
включая assume-unchanged записи, и сравнивает index и содержимое рабочих файлов
до/после validate. Ошибка проверки, конфликт, появившийся файл или изменение
index/содержимого блокируют коммит. Автоматических stash, fix и staging нет.

Игнорируемые .env/node_modules/.tools не входят в гарантию содержимого коммита;
среда всё равно влияет на тесты. Проверка не является сканером секретов и не
заменяет CI/branch protection. Как любой локальный hook, её можно обойти Git.

Проверки guard выполняются в временных Git-репозиториях: успешный/неуспешный
настоящий commit, частичный staging, новые/скрытые изменения, изменение файлов/index
во время validate, конфликты установки и неверная среда. Реальный index проекта
не используется fixtures, даже если тест запущен из hook с GIT_INDEX_FILE.

Ручной `npm run validate` не требует staging. Аудитный файл с пользовательским
удалением .env.example не восстанавливается hook; перед коммитом автор сам выбирает
правильное итоговое изменение и добавляет его в index.
