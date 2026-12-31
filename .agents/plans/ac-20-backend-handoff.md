# AC-20: backend и передача frontend

Задача [#63](https://github.com/logos722/store-new-backNode/issues/63) остаётся
BE+FE. Здесь реализована серверная часть. Frontend checkout не изменялся;
сквозная приёмка и coordinated persistent cutover остаются отдельными шагами.

## Серверный механизм

MVP использует `no-store`, без серверного public response cache и без HTTP вызова
в Next для очистки ISR. `app.js` выставляет Cache-Control до JSON parser для
product/catalog/search/categories/tree/filters, включая ошибки и неизвестные
подмаршруты. Express ETag генерация отключена; условный запрос к API получает
актуальное тело. Staff/preview/session сохраняют private no-store.
Media delivery остаётся отдельной политикой: immutable asset URLs AC-11,
legacy `/images` с прежним TTL. В репозиторных Nginx конфигурациях API proxy cache
не включён; фактическая production конфигурация в этой задаче не проверялась.

`services/catalog-invalidation.js` запускается только из main после запуска
подключения Mongo, ждёт connected state и выполняет проход раз в 2 секунды,
без перекрывающихся проходов. Shutdown запрещает новые acknowledgements и ждёт
текущий проход до disconnect. Импорт app сам по себе worker/DDL не запускает.
Новых env flags, коллекций и миграций нет; persistent reader не включается.

Источники durable intent и условия подтверждения:

| Источник | CAS и acknowledgement |
| --- | --- |
| `catalog_state` | pending + catalogVersion + activeImportId → invalidation=complete |
| `catalog_references` | pending + version → invalidation=complete |
| `products` | pending + _id + published.revision → publicationInvalidation=complete |
| `import_jobs` | applied + pending + _id + result.catalogVersion + result.activeImportId → result.invalidation=complete |

Все acknowledgements majority; pending остаётся при ошибке/падении и повторяется
после restart. Новый publish/reference mutation/switch не поглощается старым CAS.
За проход берётся до 100 карточек и 100 applied jobs. Import job result проверяется
независимо от текущего activeJobId: старые applied jobs тоже завершаются, а recovery
может записать applied/pending после acknowledgement catalog_state. revision,
история, контент и ERP pointers обработчиком не изменяются.
`publicationInvalidation` остаётся в документе и при complete: удаление поля
сломало бы public token, использующий точную сумму published revisions.

**complete означает завершение серверной обработки при политике no-store.**
Это не квитанция обновления каждого браузера, старого ISR или React Query cache.
Существующие старые FE caches должен отключить frontend до общей приёмки.
Повторять apply/publish ради pending нельзя. Включение ISR/public caches потребует
отдельного решения и реальной durable доставки invalidation вместо этого consumer.

## Диагностика

GET `/api/admin/catalog-freshness` доступен staff/admin через общую session boundary,
без query; ответ private no-store:

```json
{
  "contractVersion": 1,
  "policy": "no-store",
  "scope": "backend",
  "invalidation": "pending",
  "pending": {"erp": 0, "references": 0, "publications": 1, "imports": 0}
}
```

Counts — диагностические чтения, не атомарный снимок всех источников. complete
значит, что в этих чтениях pending не найден; последующая mutation создаст новый
intent. Ошибка БД даёт 503 CATALOG_UNAVAILABLE без деталей. Worker пишет
обезличенный error log и повторяет проход. Растущий/неисчезающий pending требует
проверки worker/БД; не надо перепубликовывать товар или применять импорт заново.
GET job продолжает отдавать `result.invalidation` для конкретного импорта.
Для изменения категории/publish состояние mutation первоначально pending;
общий endpoint показывает оставшиеся серверные intents.

## Что должен сделать frontend

1. Проверить все fetch/route/SSR/metadata/sitemap и Next route handlers: no-store,
   без ISR revalidate=3600 и public response caching. Передавать upstream status,
   cache и version headers. Production `/api/` идёт прямо в Express.
2. Инвалидировать tree/catalog/search/filters/detail после успешной локальной
   apply/publish/category/definition mutation, даже при invalidation=pending.
   Сохранённая бизнес-операция уже действует; complete не нужно ждать для refetch.
3. Активным online Query поставить staleTime=0, refetchInterval<=30000 и refetch
   при focus/пробуждении до новых действий. При смене public catalogVersion
   сбрасывать accumulated pages и начинать с page=1. Ошибку refetch показывать
   как ошибку/устаревшие данные. Browser background/offline не имеет 30s SLA.
4. Не разбирать catalogVersion. Public product/catalog/search/tree/filters и
   categories возвращают token в JSON; raw product array — X-Catalog-Version
   и X-Catalog-Contract-Version. Legacy categories остаётся {categories}; в
   persistent режиме additive contractVersion/catalogVersion. Для sitemap
   отдельного BE endpoint нет: действуют версии/страницы catalog.
5. Не сравнивать компонентный token reference mutation с полным public token:
   существующий reference API возвращает registry.version; publish возвращает
   составной public token, import result — ERP component. Любая успешная mutation
   запускает refetch; версии для Query берутся из публичных ответов. Разные ответы
   могут отражать разные моменты при concurrent mutations. Version — сигнал
   обновления, не идентификатор multi-document snapshot карточек.
6. Не кэшировать draft preview/session публично и не менять media TTL вместо
   переключения immutable URL. Для новой фотографии используется новый asset URL.

## Приёмка

Backend проверки: реальные reference save/publish и ERP apply, CAS race с новым
switch/reference version/published revision, failure→pending→retry, consumer kill
и restart, applied history/replay без второго switch, неизменная версия после
acknowledgement, draft isolation, private diagnostics/access/errors и cache
headers, public detail/catalog/search/categories/tree/filters/raw callers.
Mongo suites используют отдельный mongod с временной БД, без рабочего MONGO_URI.

Оставшаяся FE/сквозная приёмка: apply/publish/category save → карточка, поиск,
меню, filters, SSR metadata и sitemap, следующий SSR без TTL, активный online UI
<=30 секунд плюс запрос; focus/reconnect, смена версии и сброс страниц, ошибки
refetch и immutable media. Только после этого можно закрывать общую AC-20.
