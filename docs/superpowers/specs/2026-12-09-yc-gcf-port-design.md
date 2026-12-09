# Порт gk-oura-mcp на Yandex Cloud Functions и Google Cloud Functions gen2

Дата: 2026-12-09 · Статус: черновик на утверждение

## Зачем

MCP-сервер Oura сейчас работает только на Cloudflare Workers. Нужно, чтобы тот же
сервис разворачивался на Yandex Cloud Functions и Google Cloud Functions gen2,
не ломая существующий Cloudflare-деплой.

## Цели

- Те же маршруты и семантика на всех трёх платформах: `POST /<секрет>/mcp`
  (stateless JSON-RPC), `GET /<секрет>/login`, `GET /callback`, `GET /health`.
- Те же инструменты (`oura_data`, `sleep_summary`, `weekly_comparison`, `hrv_trend`,
  `readiness_drivers`) без изменения поведения.
- OAuth-флоу Oura с `/login`, авто-ротацией токенов и защитой от гонки
  (refresh-токен одноразовый).
- Ноль runtime-зависимостей (только Node.js stdlib и Web API).
- Инструкции и скрипты деплоя для обеих новых платформ (Windows PowerShell).

## Не-цели

- Не менять протокол: без SSE/сессий, остаёмся на stateless JSON.
- Не делать мультитенантность (один пользователь на деплой).
- Не менять Cloudflare-путь деплоя; поведение Worker'а не меняется.

## Ограничения

- Рантаймы: Yandex `nodejs22` (Node 22.15), Google Cloud Functions gen2 Node 20/22 —
  Web API (`fetch`, `Request`, `Response`, `crypto.randomUUID`) доступны везде.
- Oura refresh-токен одноразовый → сериализация ротации обязательна.
- Секреты: `OURA_CLIENT_ID`, `OURA_CLIENT_SECRET`, `MCP_SECRET` (переменные окружения
  платформы), плюс параметры хранилища состояния.

## Рассмотренные подходы

- **A (выбран). Состояние в бакете, API подписываем сами.** Yandex: Object Storage
  (S3 REST, SigV4 на `node:crypto`, ~50 строк); Google: GCS JSON API через `fetch`
  с bearer-токеном сервис-аккаунта из metadata-сервера. Условная запись
  (S3 `If-Match` ETag / GCS `ifGenerationMatch`) защищает от гонки ротации.
  Минус: нужен бакет и сервис-аккаунт/ключи.
- **B. Штатные SDK** (`@aws-sdk/client-s3`, Firestore). Тот же функционал, но
  +30–50 МБ в zip функции и больше обвязки.
- **C. Personal Access Token вместо OAuth.** Без хранилища, но ручная замена
  токена и нет `/login`; отвергнуто как потеря автоматизации.

## Дизайн

```
src/core.js     ← общий код: маршрутизация, login/callback, makeApi, JSON-RPC диспетчер
                  handleRequest(webRequest, env, store) → webResponse
src/index.js    ← Cloudflare: Durable Object TokenStore + fetch → core (поведение прежнее)
src/yc.js       ← Yandex: handler(event, context); event→Request, Response→{statusCode,headers,body}
src/gcp.js      ← GCF gen2: (req, res); (req,res)→Request, Response→res
src/stores/
  yc-store.js   ← Object Storage: SigV4-подпись, чтение/условная запись JSON-объекта
  gcs-store.js  ← GCS: JSON API, metadata-сервер, ifGenerationMatch
```

- `store` — интерфейс текущего Durable Object: `saveState`, `consumeState`,
  `saveTokens`, `isConnected`, `accessToken`. Все реализации сохраняют данные
  одним JSON-объектом (state-заглушки + токены) в объекте бакета.
- Ротация: promise-lock внутри процесса + условная запись с повтором; для Yandex
  в инструкции — `concurrency = 1` на функцию. Фолбэк `OURA_TOKENS_B64` сохраняется.
- Новые переменные окружения:
  - Yandex: `STATE_BUCKET`, `STATE_OBJECT` (по умолчанию `oura-mcp-state.json`),
    `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_ENDPOINT` (по умолчанию
    `https://storage.yandexcloud.net`).
  - Google: `GCS_BUCKET`, `GCS_OBJECT` (по умолчанию `oura-mcp-state.json`).
- Redirect URI, которые надо зарегистрировать в приложении Oura:
  `https://<gateway-домен>/callback` и
  `https://<регион>-<проект>.cloudfunctions.net/<имя-функции>/callback`.
- Деплой: `deploy/yc/api-gateway.yaml` (спека API Gateway, `/{proxy+}` → функция),
  `deploy/yc/deploy.ps1` (zip → версия функции → API Gateway),
  `deploy/gcp/deploy.ps1` (`gcloud functions deploy` + env). Обновление README.

## Что остаётся сборщику на усмотрение

- Точные поля события Yandex (`requestContext`, path-параметры `/{proxy+}`) —
  сверить с документацией при реализации; URL реконструировать из них.
- Конвертация `(req,res)` ↔ `Request`/`Response` в GCF (учёт `req.originalUrl`,
  302-редиректов, пустого тела 202).
- Юнит-тесты конвертеров (чистые функции) в стиле существующих `node --test`.
