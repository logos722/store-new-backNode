# HTTP errors B-14

requestContext стоит перед JSON parser. Каждый запрос получает сгенерированный
UUID в X-Request-ID; присланный клиентом ID не используется. Заголовок доступен
разрешённому CORS origin. При HTTP status>=400 журналируется JSON только с
event, requestId, status, method; без URL/query/body/headers/exception text.

Инфраструктурные ошибки имеют `{error: string, code: string, requestId: string}`:
malformed JSON 400 INVALID_JSON, неверный URI/request 400 INVALID_REQUEST,
неизвестный route 404 NOT_FOUND, body>256kb 413 PAYLOAD_TOO_LARGE,
rate limit 429 RATE_LIMITED, необработанная ошибка Mongo connection 503
SERVICE_UNAVAILABLE, прочее 500 INTERNAL_ERROR. Клиенту не возвращаются
исходные exception message, stack или присланные данные.

Существующие бизнес-DTO контроллеров (включая order error codes и lookup 404)
не переписываются: correlation ID всегда в заголовке. Их локальные 400/404/500/503
сохраняют свой статус/смысл и дают дополнительную безопасную строку журнала.
Не смешивать отсутствие данных с отказом БД. Readiness 503 также сохраняет
свой прежний `{status: unavailable}`. Уже начатый streaming response нельзя
заменить JSON: ошибка делегируется Express с общей безопасной причиной.

test/http-errors.test.cjs проверяет parser/body size/not found, уникальность и
игнорирование входного ID, exception/DB/rate-limit и корреляцию пойманного
controller failure. Fixtures с частными значениями не попадают в ответ/журнал.
Тесты не создают реальных пользователей, заказов или SMTP-запросов.

Это не аудит всех существующих бизнес-DTO и не сбор HTTP access logs. Не добавлять
в журнал error.message/URL/headers для диагностики: использовать requestId и
безопасный код. Уровень Nginx и его ошибки остаются отдельной границей.
