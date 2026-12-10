# Пошаговое развёртывание на Yandex Cloud Functions и Google Cloud Functions gen2

Инструкция дополняет раздел [Deploy anywhere](../README.md#-deploy-anywhere-yandex-cloud--google-cloud) в README.
Все команды выполняются из корня репозитория. Каждая платформа получает собственное состояние токенов
(бакет), поэтому их можно разворачивать независимо.

---

# Шаг 0. Подготовка (одна на обе платформы)

## 0.1. Приложение Oura

[developer.ouraring.com](https://developer.ouraring.com) → войдите под аккаунтом кольца → **Create application** →
заполните Name/Description. На странице приложения появятся:

- **Client ID** и **Client Secret** — это `OURA_CLIENT_ID` и `OURA_CLIENT_SECRET`.
- Redirect URI добавляются позже (шаги 6 и 14). Одного приложения хватает для обеих платформ.

## 0.2. MCP_SECRET

Длинная случайная строка — первый сегмент пути в URL сервера. Сгенерируйте в PowerShell:

```powershell
-join ((48..57) + (97..122) | Get-Random -Count 32 | ForEach-Object {[char]$_})
```

Сохраните — она нужна на всех шагах.

---

# Часть 1. Yandex Cloud Functions

## 1. Бакет Object Storage

Консоль [console.yandex.cloud](https://console.yandex.cloud) → выберите каталог → **Object Storage** →
**Создать бакет**:

- Имя: любое уникальное (например `gk-oura-mcp-state`) → это `STATE_BUCKET`
- Класс хранения: Стандартный; размер: ограничить 1 ГБ; **Доступ: Ограниченный** → Создать.

## 2. Сервисный аккаунт

Каталог → **Сервисные аккаунты** → **Создать** → имя `oura-mcp` → Создать.
Затем **Object Storage → ваш бакет → вкладка «Права доступа»** → **Назначить роли** → найдите `oura-mcp` →
роль **storage.uploader**. ID аккаунта (строка вида `aje…`) — на его странице, это `SERVICE_ACCOUNT_ID`.

## 3. Соберите ZIP функции (PowerShell, из корня репозитория)

```powershell
$staging = "$env:TEMP\gk-oura-mcp-yc"
Remove-Item $staging -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory $staging | Out-Null
Copy-Item package.json -Destination $staging
Copy-Item src -Destination $staging -Recurse
Copy-Item src\yc.js -Destination "$staging\yc.js"
Compress-Archive -Path "$staging\*" -DestinationPath function.zip
```

Важно: `yc.js` должен лежать в корне ZIP, а `package.json` — обязательно внутри (иначе ESM не загрузится).

## 4. Создайте функцию

Консоль → **Cloud Functions** → **Создать функцию** → имя `gk-oura-mcp` → **Редактор**:

| Поле | Значение |
|---|---|
| Среда выполнения | Node.js 22 |
| Способ | ZIP-архив → загрузите `function.zip` |
| Точка входа | `yc.handler` |
| Память / Таймаут | 128 МБ / 30 с |
| Сервисный аккаунт | `oura-mcp` (из шага 2) |
| Одновременных запросов на экземпляр | **1** (критично для ротации токена) |
| Переменные окружения | таблица ниже |

| Переменная | Значение |
|---|---|
| `OURA_CLIENT_ID` | из шага 0.1 |
| `OURA_CLIENT_SECRET` | из шага 0.1 |
| `MCP_SECRET` | из шага 0.2 |
| `STATE_BUCKET` | имя бакета из шага 1 |
| `STATE_OBJECT` | `oura-mcp-state.json` (default, можно не задавать) |

→ **Создать версию**. Проверка: URL функции в строке функции должен отвечать (не 5xx).

## 5. API Gateway (даёт постоянный домен)

Каталог → **API Gateway** → **Создать API-шлюз** → имя `gk-oura-mcp` → в спецификацию вставьте содержимое
`deploy/yc/api-gateway.yaml`, заменив:

- `__FUNCTION_ID__` → ID функции (Cloud Functions → функция → «Обзор» → поле **ID**);
- `__SA_ID__` → ID сервисного аккаунта (из шага 2);
- блок `servers:` целиком **удалите** (он справочный).

→ Создать. На странице шлюза появится **Служебный домен** (`https://…gw.yandexcloud.net`) — публичный адрес сервера.

## 6. Redirect URI в Oura

developer.ouraring.com → ваше приложение → **Redirect URIs** → добавьте:

```
https://<служебный-домен>/callback
```

## 7. Подключите кольцо

Откройте в браузере и подтвердите доступ:

```
https://<служебный-домен>/<MCP_SECRET>/login
```

Должна появиться страница «Connected to Oura».

## 8. Подключите к Claude

claude.ai → **Settings → Connectors → Add custom connector** → URL:

```
https://<служебный-домен>/<MCP_SECRET>/mcp
```

→ No sign-in. Готово.

> Быстрая альтернатива шагам 3–5: установите YC CLI (`yc init`) и запустите
> `.\deploy\yc\deploy.ps1 -Bucket <бакет> -ServiceAccountId <id> -ClientId <id> -ClientSecret <secret> -McpSecret <строка>` —
> скрипт сам соберёт ZIP, создаст версию функции и шлюз.

---

# Часть 2. Google Cloud (Cloud Functions gen2)

## 9. Проект

[console.cloud.google.com](https://console.cloud.google.com) → селектор проектов → **New Project** → имя `oura-mcp` →
Create. Запомните **Project ID** (виден в списке проектов/на главной — он входит в URL функции).
Подключите биллинг: **Billing** → Link a billing account (gen2-функции требуют активный биллинг-аккаунт).

## 10. Бакет Cloud Storage

Меню ☰ → **Cloud Storage → Buckets → Create**:

- Имя: глобально уникальное (например `gk-oura-mcp-<проект>`) → это `GCS_BUCKET`
- Location: `europe-west1` (или любой близкий), класс Standard,
  **Enforce public access prevention**, Uniform access → Create.

## 11. Установите gcloud CLI и авторизуйтесь

Скачать: [cloud.google.com/sdk/docs/install](https://cloud.google.com/sdk/docs/install) (Windows installer). Затем:

```powershell
gcloud init          # войдите в Google-аккаунт, выберите проект из шага 9
```

## 12. Деплой

Из корня репозитория:

```powershell
.\deploy\gcp\deploy.ps1 -GcsBucket <имя-бакета> -ClientId <id> -ClientSecret <secret> -McpSecret <строка>
```

Или напрямую:

```powershell
gcloud functions deploy gk-oura-mcp --gen2 --runtime=nodejs22 --region=europe-west1 --source=. `
  --entry-point=gcpHandler --trigger-http --allow-unauthenticated `
  --set-build-env-vars="GOOGLE_FUNCTION_SOURCE=src/gcp.js" `
  --set-env-vars="OURA_CLIENT_ID=<id>,OURA_CLIENT_SECRET=<secret>,MCP_SECRET=<строка>,GCS_BUCKET=<бакет>,GCS_OBJECT=oura-mcp-state.json"
```

На вопрос «enable required APIs? (cloudbuild, artifactregistry, run, eventarc…)» отвечайте **Y**.
По завершении будет напечатан URL вида `https://europe-west1-<проект>.cloudfunctions.net/gk-oura-mcp`
(тот же URL: консоль → Cloud Functions → функция → вкладка **Триггер**).

## 13. Права сервис-аккаунта на бакет

Скрипт напечатает готовую команду вида:

```powershell
gcloud storage buckets add-iam-policy-binding gs://<бакет> `
  --member=serviceAccount:<адрес-из-вывода> --role=roles/storage.objectAdmin
```

`<адрес>` также виден в консоли: Cloud Functions → функция → **Details → Service account**.
Без этого шага функция не сможет читать/писать состояние.

## 14. Redirect URI в Oura

developer.ouraring.com → приложение → добавьте второй URI:

```
https://europe-west1-<проект>.cloudfunctions.net/gk-oura-mcp/callback
```

## 15. Подключите кольцо и Claude

```
https://europe-west1-<проект>.cloudfunctions.net/gk-oura-mcp/<MCP_SECRET>/login   ← открыть и подтвердить
```

Claude → **Settings → Connectors → Add custom connector** →

```
https://europe-west1-<проект>.cloudfunctions.net/gk-oura-mcp/<MCP_SECRET>/mcp
```

---

# Типичные проблемы

| Симптом | Причина / решение |
|---|---|
| «Not connected to Oura» | Не открыт `/login` после деплоя (шаг 7 / 15). |
| 502/500 в Yandex | Логи: Cloud Functions → функция → **Логи**. Проверьте `STATE_BUCKET`, сервисный аккаунт и роль `storage.uploader`. |
| GCP: Permission denied на bucket | Не выполнен шаг 13 (роль `roles/storage.objectAdmin`). |
| «Invalid or expired login» | Открыли `/callback` напрямую или задержка больше 10 минут — повторите `/login`. |
| Сломанное состояние токенов | Удалите объект `oura-mcp-state.json` из бакета и пройдите `/login` заново. |
| Секреты содержат `,` или `=` | Не используйте такие символы в `MCP_SECRET`/`OURA_CLIENT_SECRET` — они ломают `--set-env-vars`/`--environment`. |
