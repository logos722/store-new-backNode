---
name: auth-access
description: Работать с регистрацией, login, JWT, пользовательскими ролями и серверной защитой маршрутов Store New Backend.
---

# Авторизация и доступ

Проследи routes/auth → auth.controller → User, auth.middleware и все маршруты,
которые требуют защиты. Текущая [карта](../../architecture.md) и B-01/B-13/B-18
описывают ограничения, но перед работой сверяй действующий код.

Register использует validationResult и bcrypt cost 12. Login имеет validators в
route, но пока не использует результат; User schema lowercase/trim не заменяет
единую нормализацию поиска и обработку unique race. JWT содержит userId/roles,
подписывается JWT_SECRET с JWT_EXPIRES_IN. Middleware проверяет Bearer и подпись,
выставляет req.user, применяется только к `/me`; роли сами ничего не запрещают.

## Изменения доступа

- Различай проверку токена и разрешение операции. Публичная регистрация выдаёт
  обычную роль; добавление JWT middleware к POST товара без role check недостаточно.
- CORS, лимиты запросов и frontend feature flag дополняют защиту, не заменяя её.
  IS_AUTH_ENABLED=false скрывает UI, но не закрывает backend endpoints.
- Возвращай ограниченный DTO без password/hash/секретов. Не добавляй логирование
  токенов, паролей или полных Authorization headers.
- Изменения JWT config/expiry и email normalization сверяй с frontend и env
  validation; не меняй нормализацию существующих пользователей без проверки коллизий.

Если задача о готовности личного кабинета, сначала зафиксируй полезный сценарий,
жизненный цикл сессии, восстановление доступа и права на заказы. Наличие трёх
endpoints не доказывает готовность кабинета. Обычная задача доступа не требует
автоматического включения frontend flag или внедрения новой auth платформы.

Проверяй anonymous/user/admin, invalid/expired token, invalid input до БД,
конкурентную регистрацию и отсутствие password в ответах. Используй тестовый
секрет и fixtures; не создавай реальные аккаунты. Политику публикации endpoints
и их границу Nginx учитывай вместе с Express routes.

## Запись каталога после B-01

POST /api/product не опубликован и возвращает 404 для любого JWT и без него.
Контроллер массового создания из req.body удалён; каталог обновляется явным
XML-импортом. Найденных frontend callers POST нет; внешние потребители и
production не проверены. Если потребуется ручное HTTP-создание, это отдельная
задача с подтверждённым сценарием, role check, ограниченным DTO и валидацией.
Регрессия: 	est/product-access.test.cjs; импорт: 	est/import.test.cjs.
