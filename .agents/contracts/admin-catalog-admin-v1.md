# Admin API: контракт v1

**1.2, 2026-12-31, AC-04…16/20/21, неполные offers и layout 1cbitrix.**
[Решения и границы MVP](../plans/admin-catalog.md),
[public DTO/ошибки/свежесть](admin-catalog-public-v1.md).
Endpoints ниже предлагаются к реализации зависимыми задачами. AC-10 реализует
session/me/logout и общую границу доступа: [состояние и эксплуатация](../staff-access.md).
AC-04 реализует categories/attribute-definitions: [фактический API и ограничения](../catalog-references.md).
AC-06/07 реализуют upload/GET imports/cancel и подготовку worker:
[lifecycle и ограничения](../import-jobs.md). AC-08 реализует report/review/recalculate
и динамический canApply для actor; AC-09 реализует apply/recovery. AC-11 реализует
[media](../catalog-media.md), AC-12 — [products/save/preview/publish](../catalog-editor.md).
Остальные endpoints ещё не реализованы этим контрактом.

## Общие правила и доступ

Base path `/api/admin`, JSON `contractVersion:1` в каждом успешном envelope.
Все ответы, включая errors/preview, `Cache-Control:private,no-store`, без public
CDN кэша; preview noindex и не входит в sitemap. Время — UTC ISO8601, внутренние
IDs и revision — opaque ID strings и положительные safe integers соответственно.
ID не означает путь файла. Public ID товара всегда externalId, job/asset IDs отдельны.

| Actor | Public API | Session/me | Products/categories/media/imports |
| --- | --- | --- | --- |
| anonymous | Да | Login; me без сессии 401 | 401 |
| customer JWT | Да | Не staff session | 401, buyer JWT не заменяет cookie |
| active staff | Да | Собственная session | Read/edit/preview/publish/upload/report/apply |
| active admin | Да | Собственная session | То же + управление доступом через CLI, HTTP users UI вне MVP |
| blocked/revoked/expired | Да | 401 | 401 |

Каждый admin handler до БД операции проверяет cookie session, актуальные
active/role/sessionVersion, затем CSRF для mutations. Недостаточная роль — 403.
Роли/body author/client actor игнорировать либо reject как неизвестное поле;
сервер сам пишет userId и время. Нет разрешения staff через public registration.
Auth-реализацию согласовать с текущим PR #41, не дублировать buyer auth.

| Метод / path | Вход | Успех |
| --- | --- | --- |
| POST `/session` | `{email,password}` | 200 `{contractVersion,user:{id,name,role},expiresAt,csrfToken}` и cookie |
| GET `/me` | Cookie | 200 тот же session DTO без password/session secret |
| DELETE `/session` | Cookie, CSRF | 204, cookie удалена и серверная session отозвана |

Session максимум 8 часов, без бесконечного sliding refresh; cookie HttpOnly,
Secure в production, SameSite=Lax, Path=/api/admin, без Domain, при HTTPS имя
`__Secure-gelion-staff`. Для локального HTTP отдельное имя `gelion-staff`, Secure=false
только development; backend выбирает режим, не query. Local proxy сохраняет
Set-Cookie/Cookie/CSRF. CSRF token привязан к session, заголовок `X-CSRF-Token`
на mutations; проверяются Origin и разрешённый same-origin. Login проверяет Origin
до создания сессии, имеет отдельный rate limit и одинаковую ошибку неверных
credentials. Запретить cross-origin login; CSRF для входа не полагается на ещё
несуществующую session. Logout/CLI block/password reset отзывают прежние sessions.
Ни токены, ни passwords, ни reset secrets не попадают в URL/логи.

## Errors, validation и списки

Новые admin endpoints используют error object из public v1, например:

```json
{"error":{"code":"REVISION_CONFLICT","message":"Карточка изменена другим сотрудником","fields":[{"path":"revision","code":"STALE"}]}}
```

400 INVALID_BODY/INVALID_QUERY; 401 AUTH_REQUIRED/SESSION_EXPIRED;
403 FORBIDDEN/CSRF_INVALID; 404 PRODUCT_NOT_FOUND/IMPORT_NOT_FOUND/ASSET_NOT_FOUND;
409 REVISION_CONFLICT/REPORT_STALE/IMPORT_BUSY/INVALID_STATE/CATEGORY_IN_USE;
413 UPLOAD_TOO_LARGE; 415 UNSUPPORTED_FORMAT;
422 VALIDATION_FAILED/IMPORT_INVALID/PUBLISH_INVALID;
429 RATE_LIMITED с Retry-After; 500 INTERNAL_ERROR; 503 STORAGE_UNAVAILABLE.
Проверять nested/scalar/repeated/unknown query/body fields до дорогостоящего IO.
Сырые XML, Mongo ошибки, абсолютные пути и контакты не возвращать.

GET lists: page=1..10000 (default1), limit=1..100 (default20), offset<=1e6;
все целые decimal strings. Пустая/вышедшая страница — 200 items:[],
totalPages=ceil(total/limit), для total0 — 0. Envelope:
`{contractVersion:1,items:[],page,limit,total,totalPages}`.
Unknown query/scalar arrays =>400. Sort фиксирован сервером со стабильным ID
tie-breaker. Не передавать JSON/Mongo selectors в query.

## Карточки, revision и публикация — AC-12/15

Предлагаемые staff endpoints для [групповых товаров](product-variants-v1.md)
используют тот же процесс draft/revision/publish.

GET `/products` query: page/limit, `q` непустая строка <=200 для name/ID/article,
`categoryId` <=200, `publication=draft|published`, `erp=present|missing`.
Поиск буквальный по нормализованному тексту (не пользовательский regex).
Фильтр publication=draft означает отсутствие published снимка, а не наличие
несохранённой формы у клиента. Published с изменённым draft остаётся published.
Sort `updatedAt desc, externalId asc`; items — ограниченные admin summaries:
`{id,slug,name,article,publication,hasUnpublishedChanges,revision,updatedAt,
updatedBy,erpPresence}`. name из draft, source ERP name отдельно в detail.

GET `/products/:externalId`:

```json
{
  "contractVersion": 1,
  "id": "erp-example-001",
  "slug": "primer-tovara",
  "revision": 4,
  "publication": "published",
  "hasUnpublishedChanges": true,
  "draft": {
    "name": "Новое имя",
    "description": "",
    "categoryId": "category-example-leaf",
    "attributes": [],
    "gallery": [{"assetId": "asset-example-1", "alt": "Пример"}]
  },
  "published": {
    "revision": 3,
    "content": {
      "name": "Прежнее имя",
      "description": "",
      "categoryId": "category-example-leaf",
      "attributes": [],
      "gallery": []
    },
    "publishedAt": "2026-12-29T20:00:00.000Z",
    "publishedBy": "staff-example"
  },
  "erp": {
    "importId": "import-example",
    "presence": "present",
    "sourceName": "Имя 1С",
    "article": null,
    "price": 125.5,
    "priceTypeId": "price-type-example",
    "currency": "RUB",
    "quantity": 0,
    "unit": "шт",
    "unitCode": "796",
    "groupId": "legacy-group-example"
  },
  "updatedAt": "2026-12-29T20:01:00.000Z",
  "updatedBy": "staff-example"
}
```

Draft-only: published=null. ERP present может иметь price=null (PRICE_MISSING);
quantity остаётся нормализованным числом, отчёт показывает предупреждения.
ERP missing: presence=missing, price/quantity=null;
не возвращать старую цену как текущую. Исходные last-known поля можно добавить
отдельным объектом с явным importId. Admin DTO не используется как public DTO.

PATCH `/products/:externalId`: `{revision,draft:{...changedFields}}`.
Разрешены только name,description,categoryId,attributes,gallery. Null categoryId
допустим в draft; пустое name допустимо до publish. Пропущенное поле сохраняется,
`attributes:[]`/`gallery:[]` явно очищают; массив заменяется целиком. Null вместо
массивов/string запрещён. Лимиты v1: name<=300, description<=20000 characters,
до 100 уникальных definitionId, до 20 уникальных assets; alt<=300.
Конкретные числовые/enum constraints проверяются по definitions. Asset должен
принадлежать этой карточке; category/definition ID обязан существовать.
Переданные externalId, slug, ERP price/stock/importId/author/published =>400.

Save одним условным update по id+revision записывает draft, updatedBy/At,
revision+1. No-op тоже увеличивает revision; старый повтор PATCH получает 409.
200 возвращает полный AdminProduct, без изменения published/public кэшей.
При 409 клиент перечитывает текущую карточку, сохраняет локальную форму и предлагает
сравнить; автоматическое overwrite/merge запрещено.

POST `/products/:externalId/publish`: `{revision}`. Непустое trimmed name и одна
существующая активная конечная категория обязательны, optional content пустым
допустим. Validate всех draft значений перед CAS; атомарно скопировать draft в
published, увеличить revision, записать publishedRevision равным новой revision,
автора/время. ERP presence не условие publish: missing останется unavailable,
UI предупреждает о недоступности. 200 `{contractVersion,product:AdminProduct,
catalogVersion,invalidation:"pending"|"complete"}`. Повтор с прежней revision =>409;
после потери ответа GET detail показывает committed revision/content, слепого
повторного publish с новой revision нет. Категория/definitions не должны становиться
невалидными между проверкой и publish: AC-04/12 сериализуют такие mutations или
проверяют их версии; проверка только в форме недостаточна.

GET `/products/:externalId/preview` возвращает `{contractVersion,revision,
catalogVersion,product:ProductDTO}` с draft+текущим ERP и draft assets через
защищённые URL. Неполный draft допустим в preview (например name пустое,
categoryId null); это preview-проекция, не результат public parseProduct.
Нельзя отдавать preview через public product route или разрешать анонимный asset URL.
Unpublish/delete published/manual slug edit endpoints отсутствуют в MVP.

## Категории и definitions — AC-04/16

GET `/categories`: все узлы, включая inactive, плюс revision каждого.
POST `/categories`: `{name,slug,parentId,sortOrder,active,legacyGroupIds?}`.
PATCH `/categories/:id`: `{revision,...changedFields}`.
DELETE `/categories/:id`: `{revision}`; удаление допустимо лишь для пустого узла
без детей, draft/published references и legacy aliases, иначе 409 CATEGORY_IN_USE.
Успех create 201, patch 200 с узлом/новой revision и invalidation status; delete 204.
Node fields: id,name,slug,aliases,parentId,sortOrder,active,revision,updatedAt/By.
Additive legacyGroupIds — явный append-only ERP mapping (до 100 IDs), общий
namespace с ID/slug/aliases. GET categories возвращает `{contractVersion,catalogVersion,categories}`.
name 1..200, slug 1..100 `[A-Za-z0-9-]+`, sortOrder целое 0..1e6,
parentId string|null, active boolean; запрещены циклы/несуществующий parent.
Slug/aliases уникальны в своём registry; case handling legacy PVC подтверждается
до migration и одинаково применяется lookup/index. При rename slug старый
сохраняется alias, перенос меняет parentId, ID остаётся. Нельзя создать ребёнка
под узлом с товарами без их переноса. Деактивация ветки с published descendants
отклоняется до переноса; не скрывает опубликованные товары неожиданно.

GET/POST `/attribute-definitions`, PATCH/DELETE `/attribute-definitions/:id`:
list/create/update/delete по тем же revision/CAS правилам. Definition:
`{id,name,type,unit,options,categoryIds,filterable,revision}`;
type text/number/enum/bool. text value<=1000, number finite (unit строка<=30,
не свободная клиентская единица), enum option `{id,label}` со стабильным ID,
bool строго boolean. name<=200, options<=100, label<=200; categoryIds<=100
существующих ID. unit=null для остальных типов, options=[] для не-enum.
categoryIds=[] означает определение для всех категорий; иначе применяется к
узлам списка и потомкам. Нельзя менять type/unit, удалять used option/definition
или сужать область без проверки всех draft/published references/переноса (409).
Не создавать невалидные published значения. Read list definitions имеет общую
пагинацию; categories ограничены максимум 1000 узлов MVP, при превышении явная
ошибка вместо тихого обрезания дерева. Конкретный размер подтверждает AC-04.

## Media — AC-11

POST `/media`: multipart `file` + `productExternalId`, cookie/CSRF проверяются
до приёма большого тела. 201 `{contractVersion,asset:{id,productExternalId,
mimeType,bytes,width,height,previewUrl,createdAt,createdBy}}`.
Только декодируемые однокадровые JPEG/PNG/WebP; upload limit 10 МиБ,
не более 16 млн пикселей и 8000 по каждой стороне. Decode/re-encode в отдельном
процессе: hard timeout 10 секунд, приём multipart 30 секунд; одна загрузка на процесс.
Лимиты проверены синтетическими fixtures; production budget подтверждает AC-21.
storageKey серверный, имя файла клиента не путь. Создание asset не
меняет gallery: отдельный PATCH draft, первый элемент gallery главный.
GET `/media/:id/preview` staff-only; публичный immutable URL появляется только
для published asset. Метаданные/unused uploads не доступны публично.
Cleanup отдельно, учитывает оба снимка контента и незавершённые jobs.

## Import jobs, review и apply — AC-06…09/14

POST `/imports`: multipart единственный `file` (.7z), 202
`{contractVersion,job:ImportJob}`. Upload не применяет ERP и не публикует новые
карточки. До большого тела auth/CSRF и лимиты; не расширять общий JSON 256kb.
Начальные бюджеты: 50 МиБ archive, 300 МиБ extracted, 10000 files; timeout,
disk reserve и фактическую доступность 7z подтверждает AC-06/21. Links/traversal
и неожиданные файлы отклоняются. import_files optional, два XML обязательны.
Оба XML находятся либо в корне архива, либо внутри единственной `1cbitrix/`;
import_files находится в том же root. Смешанные layout — IMPORT_AMBIGUOUS_ROOT.

GET `/imports` — paginated list, sort createdAt desc,id asc; GET `/imports/:id` —
`{contractVersion,job}`. ImportJob:
`{id,state,revision,createdAt,createdBy,updatedAt,progress:{phase,processed,total},
baseImportId,reportVersion,canApply,error:{code,message}|null,result:null|{activeImportId,appliedAt}}`.
total может быть null до подсчёта; прогресс не обещает готовности и не основание
apply. Нет абсолютных путей, XML/секретов; archive checksum хранится metadata,
скачивание исходника/полного отчёта только защищённым admin route.

Состояния: uploaded→validating→ready→applying→applied; validating/applying могут
завершиться failed. Cancel разрешён лишь uploaded/ready при успешном atomic
claim и без active lease, POST `/imports/:id/cancel` с `{revision}`;
202 job, state=cancelled. В validating/applying — 409 INVALID_STATE. Failed и
cancelled терминальны, новый upload — новый job; автоматическая recovery
просроченного lease остаётся тем же job. Ready с validation errors не существует.
App import в тесте не запускает worker; worker только main, heartbeat/lease/restart
и координация с host lock обязательны, а не состояние UI.

GET `/imports/:id/report`: `{contractVersion,jobId,reportVersion,baseImportId,
summary:{new,changed,missing,unchanged,errors,warnings},canApply,
items:[{externalId,change,fields:[{name,before,after}],issues:[{severity,code,field}]}],
page,limit,total,totalPages}`. items paginated теми же лимитами; полный отчёт хранится
durably и не меняет catalogue. before/after — ограниченные скалярные ERP поля,
не raw XML. errors/warnings — counts, severity=error|warning. Missing product
не равен stock0. Порог warning резкого сокращения конфигурируется после образцов;
errors блокируют, warnings требуют видимого подтверждения.

POST `/imports/:id/review`: `{reportVersion}` →200
`{contractVersion,reviewId,reportVersion,baseImportId}`. Запись server-side привязана
к staff actor+job+reportVersion+baseImportId. UI показывает summary/warnings и
запрашивает явное подтверждение до review; это фиксирует подтверждение сотрудника,
не доказывает прочтение каждой строки. Review не меняет ERP и не создаёт apply job.

POST `/imports/:id/apply`: `{reportVersion,reviewId}` →202
`{contractVersion,job}` (текущая реализация завершает apply в запросе, первое
успешное обращение уже возвращает applied). Сервер проверяет ready, тот же actor review, отсутствие
errors, файлы/checksum, актуальность baseImportId и lease. Конкурентный apply
другого job =>409 IMPORT_BUSY либо REPORT_STALE после завершения конкурента.
Stale report пересчитывается POST `/imports/:id/recalculate` с `{revision}` →202:
ready→validating, новый reportVersion/baseImportId и новое подтверждение review.
Прежний reviewId после пересчёта недействителен; применять старые totals нельзя.

Apply полностью пишет/проверяет immutable ERP snapshot, создаёт только новые
products draft, затем CAS переключает catalog_state по expected baseImportId
и сохраняет previousImportId/jobId. Ошибка до switch не меняет активный ERP;
созданные draft-only placeholders не видны публично. После switch исход
восстанавливается по state даже при падении до записи job applied.
Повтор того же apply при matching report и прежнем авторизованном reviewId:
202 applying, 200 applied с прежним result; не запускает второй switch. Если
HTTP потерян, сначала GET job, не повторять upload. Итог applied содержит
catalogVersion/invalidation status; invalidation retry не повторяет apply.

AC-09 обязан проверить старую job history при последующих switches, а не
считать applied только пока job совпадает с текущим catalog_state. Retention
не удаляет evidence незавершённых jobs; active/previous и pinned snapshots
охраняются до безопасной очистки AC-22. ERP rollback и release rollback имеют
разные последствия, описанные в плане перехода.
