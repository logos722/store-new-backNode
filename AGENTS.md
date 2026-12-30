# Разработка Store New Backend

Backend магазина «Гелион»: Node.js 24, Express 5, CommonJS, Mongoose/MongoDB.
Вход — `app.js`; здесь нет `src/`, TypeScript, сборки приложения или отдельного
service framework. Сохраняй простую структуру, пока конкретная задача не требует другого.

## Перед изменениями

- Прочитай [проектные правила](.agents/rules/project.md).
- Перед работой с VPS прочитай [правило серверных операций](.agents/rules/server-operations.md)
  и раздел доступа в [deploy-recovery](.agents/skills/deploy-recovery/SKILL.md).
- Перед первой правкой прочитай [порядок код-ревью](.agents/rules/code-review.md)
  и зафиксируй исходное состояние изменений для ревью текущей задачи.
- Для потоков между подсистемами используй [архитектуру](.agents/architecture.md).
- Известные проблемы и доказательства: [аудит](.agents/audit/report.md),
  [приоритетный backlog](.agents/audit/backlog.md). Это снимок на дату аудита;
  перед исправлением проверяй текущий код и GitHub Issue.
- Версии сверяй с `.nvmrc`, manifest/lockfile и Dockerfile; инфраструктуру —
  с `deploy/RUNBOOK.md`, Compose и Nginx. README пока неполон.
- Не читай и не выводи значения `.env` ради обзора проекта. Для конфигурации
  достаточно имён переменных и примеров без секретов.

## Skills по сценарию

| Skill | Когда открывать |
| --- | --- |
| [work-backlog-task](.agents/skills/work-backlog-task/SKILL.md) | Взять B-xx, Issue или задачу из Project №2 |
| [catalog-import](.agents/skills/catalog-import/SKILL.md) | Каталог, поиск, товар, изображения, CommerceML и индексы |
| [orders-notifications](.agents/skills/orders-notifications/SKILL.md) | Заказ, DTO, Excel, SMTP, повторы и согласие |
| [auth-access](.agents/skills/auth-access/SKILL.md) | Регистрация, login, JWT, роли и защита маршрутов |
| [deploy-recovery](.agents/skills/deploy-recovery/SKILL.md) | SSH/sudo на VPS, Docker, Nginx, CI/CD, мониторинг, backup и восстановление |

Корневой `AGENTS.md` — точка подключения: `.agents/rules/` не загружается
автоматически всеми клиентами. Новые поддерживаемые инструкции размещай в
`.agents/`, поскольку `docs/` исключён из Git. Обновляй архитектуру и подходящий
skill при изменении потока, не дублируя одни факты во всех файлах.

## Код-ревью перед завершением

После изменений файлов проекта и доступных проверок запусти отдельного агента
`code_reviewer` по [порядку код-ревью](.agents/rules/code-review.md), дождись его
отчёта и обработай замечания перед итоговым ответом и переводом задачи в `In review`.
Это явное поручение делегировать ревью; оно действует и для изменений инструкций
и конфигурации. Сам ревьюер не запускает других ревьюеров. Ответы без изменений
файлов не требуют этого шага.

Модель и reasoning ревьюера задаются в
[конфиге агента](.codex/agents/code_reviewer.toml). Не подменяй недоступную модель
другой молча и не объявляй непроведённое ревью успешным.

## Проверки и коммит

Используй Node точно из `.nvmrc` (24.22.2). В этой машине для проверки найден
`C:/store-new/.tools/node-v24.22.2-win-x64/node.exe`; это локальный ресурс,
не переносимая зависимость backend. Для обычной работы выбери Node 24 в PATH.

```sh
npm ci
npm run validate
npm run hooks:install
```

`validate` проверяет среду, синтаксис и все `node --test` suites. Отдельно доступны
`npm run check`, `npm test`, `npm audit --omit=dev` и `npm audit`.
В Linux/CI: `bash deploy/test/deploy.sh`, shellcheck, `bash -n`, Compose config,
Docker build/liveness согласно workflow. Они не входят в offline commit guard.

[Commit guard](.agents/commit-guard.md) требует полностью подготовленного index
и не выполняет stash/staging. Не обходи его ради зелёного коммита: исправь причину
либо сообщи ограничение. Не коммить, не пушь и не деплой только потому, что проверки прошли.

## Связанный frontend

Локальный checkout — `C:/store-new`, репозиторий `logos722/store-new`.
Читайте реальные callers и `.agents/orders-contract.md`: frontend уже имеет
защиту подтверждения/повторов заказа, но серверной идемпотентности пока нет.
Чтение frontend не означает разрешение менять другой checkout.
В production `/api/` и `/images/` идут через Nginx в Express; Next route handlers
служат локальному proxy и сами по себе не меняют production API.
