# RemoteLLM server

Сервер на ноутбуке: держит чаты с Claude Code по проектам. Телефон (приложение) управляет ими через HTTP API и WebSocket.

## Запуск

Проще всего — двойной клик по `remotellm.cmd` в корне проекта. Батник:

- ничего не перезапускает, если сервер уже работает (проверяет `/api/health` на порту из `config.json`);
- ставит зависимости, если их нет;
- собирает приложение для телефона, если `app/dist` ещё нет; `remotellm.cmd --build` пересобирает его принудительно;
- запускает `npm start`. Остановить сервер — Ctrl+C в этом окне.

Вручную:

```powershell
cd RemoteLLM\server
npm install
npm start
```

`npm start` собирает TypeScript в `dist/` и запускает `node dist/src/index.js`. При первом запуске создаётся `config.json` с токеном доступа.

> `tsx` не используется: на Node 20.0 он зависает при загрузке SDK.

## Вход в Claude

Сервер запускает Claude Code через Agent SDK, и тот берёт вход отсюда (по порядку):

1. `ANTHROPIC_API_KEY` в окружении — оплата по токенам API, отдельно от подписки. Официально рекомендованный способ для Agent SDK.
2. `CLAUDE_CODE_OAUTH_TOKEN` — долгоживущий токен из `claude setup-token`.
3. Обычный вход CLI: один раз запустить `claude` в терминале и выполнить `/login`.

Вход десктопного приложения Claude сюда **не** передаётся — это отдельный вход.

Какой способ сработал, видно в поле `apiKeySource` чата: `none` — вход claude.ai, `ANTHROPIC_API_KEY` — ключ.

Переменные `CLAUDE*` и `ANTHROPIC_BASE_URL`, доставшиеся от родительской сессии Claude, сервер дочернему процессу не передаёт (кроме `CLAUDE_CODE_OAUTH_TOKEN` и `CLAUDE_CONFIG_DIR`).

## config.json

| Поле | По умолчанию | Что это |
|---|---|---|
| `host` | `127.0.0.1` | Слушать только этот компьютер. Наружу — через `tailscale serve`. |
| `port` | `8787` | |
| `token` | генерируется | Секрет для всех запросов. Не коммитить. |
| `projects` | сам RemoteLLM | Белый список папок. Чат можно открыть только в них (плюс найденные через `autoProjectRoots`). |
| `autoProjectRoots` | папка, где лежит RemoteLLM | Внутри неё проекты находятся сами: любая папка, где уже запускали Claude Code. `[]` — только `projects`. |
| `defaultPermissionMode` | `acceptEdits` | Режим новых чатов: `default`, `acceptEdits`, `plan`, `auto`, `dontAsk`. `bypassPermissions` запрещён. |
| `idleCloseMinutes` | `15` | Через сколько минут простоя закрыть процесс Claude у чата. История остаётся, следующее сообщение продолжит сессию. |
| `publicDir` | `../app/dist` | Сборка приложения, которую сервер раздаёт как сайт. |
| `dataDir` | `data` | `chats.json`, история `entries/<chatId>.jsonl` и картинки чатов `media/`. |
| `imageRoots` | `["~/.codex/generated_images"]` | Папки вне проектов, картинки из которых можно смотреть с телефона. Папки проектов открыты всегда. |

## API

Все запросы `/api/*`, кроме `/api/health`, — с заголовком `Authorization: Bearer <token>`.

| Метод | Путь | Тело | Ответ |
|---|---|---|---|
| GET | `/api/health` | | `{ok}` |
| GET | `/api/projects` | | проекты |
| GET | `/api/chats?archived=1` | | чаты, свежие сверху |
| POST | `/api/chats` | `{projectId, title?, permissionMode?}` | чат |
| GET | `/api/chats/:id` | | чат |
| PATCH | `/api/chats/:id` | `{title?, permissionMode?, model?, effort?, archived?, unread?: false}` (`model`/`effort` = `""` — по умолчанию) | чат |
| GET | `/api/chats/:id/entries?after=N` | | записи с `seq > N` |
| POST | `/api/chats/:id/messages` | `{text, images?: [{mediaType, data(base64)}]}` — до 6 картинок по 8 МБ | 202 |
| GET | `/api/chats/:id/context` | | заполненность контекста; у активного чата — по категориям, как `/context` |
| GET | `/api/chats/:id/image?path=…` | | картинка с диска (путь от папки проекта или абсолютный; только проекты и `imageRoots`) |
| GET | `/api/media/:id` | | картинка из сообщений чата |
| GET | `/api/models` | | модели этого входа Claude Code и их уровни усилия |
| GET | `/api/connect-info` | | состояние Tailscale и адрес `tailscale serve` для телефона |
| POST | `/api/chats/:id/interrupt` | | `{interrupted}` |
| POST | `/api/chats/:id/permissions/:requestId` | `{decision: "allow"\|"deny", always?, message?}` | `{ok}` |
| GET | `/api/projects/:id/sessions` | | сессии Claude Code в папке проекта (и из десктопа) |
| POST | `/api/projects/:id/import` | `{sessionId}` | чат с историей этой сессии |

Чат: `status` — `idle` (ждёт тебя), `working`, `waiting` (нужен ответ на запрос разрешения), `error`; `unread`; `pendingPermissions` — id открытых запросов; `costUsd` — оценка по ценам API (при подписке это не счёт).

Записи (`entries`): `user`, `assistant`, `tool_use`, `tool_result`, `permission`, `permission_answer`, `result`, `error`, `system`. У каждой `seq` и `at`.

### WebSocket `/ws`

Первым сообщением отправить `{"type":"auth","token":"..."}` (иначе соединение закроется через 5 с). Потом приходят события по всем чатам:

- `{type:"hello"}` — авторизация прошла;
- `{type:"chat", chat}` — чат изменился (статус, заголовок, непрочитанное);
- `{type:"entry", chatId, entry}` — новая запись;
- `{type:"delta", chatId, text}` — кусок ответа по мере набора (в историю не пишется — полный текст придёт записью `assistant`);
- `{type:"activity", chatId, status}` — например, `compacting`.

После переподключения клиент догоняет историю через `GET /entries?after=<последний seq>`.

## Проверка

```powershell
npm start        # в одном терминале
npm run smoke    # в другом: создаёт чат в RemoteLLM, выполняет echo, проверяет продолжение сессии, архивирует чат
```

## Безопасность

- Слушает только `127.0.0.1`. Телефон подключается через Tailscale (`tailscale serve`), порты в интернет не открываются.
- Токен на каждый запрос и на WebSocket; сравнение без утечки по времени.
- Чаты запускаются только в папках из `projects`.
- `bypassPermissions` с телефона выбрать нельзя.
- Импортированную сессию не используй одновременно здесь и в десктопном приложении.
