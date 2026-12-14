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

(Для движка `claude`.)

Сервер запускает Claude Code через Agent SDK, и тот берёт вход отсюда (по порядку):

1. `ANTHROPIC_API_KEY` в окружении — оплата по токенам API, отдельно от подписки. Официально рекомендованный способ для Agent SDK.
2. `CLAUDE_CODE_OAUTH_TOKEN` — долгоживущий токен из `claude setup-token`.
3. Обычный вход CLI: один раз запустить `claude` в терминале и выполнить `/login`.

Вход десктопного приложения Claude сюда **не** передаётся — это отдельный вход.

Какой способ сработал, видно в поле `apiKeySource` чата: `none` — вход claude.ai, `ANTHROPIC_API_KEY` — ключ.

Переменные `CLAUDE*` и `ANTHROPIC_BASE_URL`, доставшиеся от родительской сессии Claude, сервер дочернему процессу не передаёт (кроме `CLAUDE_CODE_OAUTH_TOKEN` и `CLAUDE_CONFIG_DIR`).

## Какие папки доступны

Чат можно открыть только в разрешённой папке. Список собирается из двух мест в `server/config.json`:

- **`autoProjectRoots`** — корни для автопоиска. Любая папка внутри корня, где вы хоть раз запускали Claude Code на ноутбуке (`claude` в терминале), появляется в приложении сама, через полминуты. По умолчанию корень — папка, в которой лежит RemoteLLM.
- **`projects`** — папки, добавленные вручную: для проектов вне корней или ещё без истории Claude Code.

Пример:

```json
{
  "autoProjectRoots": ["D:\\Code", "E:\\Games\\mods"],
  "projects": [
    { "id": "notes", "name": "Заметки", "path": "C:\\Notes" }
  ]
}
```

`id` — латиница, цифры, `.`, `_`, `-`; по нему чаты помнят проект, поэтому после создания чатов его лучше не менять. `"autoProjectRoots": []` выключает автопоиск. Не делайте корнем весь диск (`C:\`) или домашнюю папку: в разрешённой папке Claude может читать и менять файлы.

После правки перезапустите сервер. Текущий список виден в приложении: «Ещё → Папки».

## config.json

| Поле | По умолчанию | Что это |
|---|---|---|
| `host` | `127.0.0.1` | Слушать только этот компьютер. Наружу — через `tailscale serve`. |
| `port` | `8787` | |
| `token` | генерируется | Секрет для всех запросов. Не коммитить. |
| `projects` | сам RemoteLLM | Белый список папок. Чат можно открыть только в них (плюс найденные через `autoProjectRoots`). |
| `autoProjectRoots` | папка, где лежит RemoteLLM | Внутри неё проекты находятся сами: любая папка, где уже запускали Claude Code. `[]` — только `projects`. |
| `engine` | `claude` | Движок новых чатов (см. «Движки»). Уже созданные чаты остаются на своём движке. |
| `defaultPermissionMode` | `acceptEdits` | Режим новых чатов: `default`, `acceptEdits`, `plan`, `auto`, `dontAsk`. `bypassPermissions` запрещён. |
| `idleCloseMinutes` | `15` | Через сколько минут простоя закрыть процесс Claude у чата. История остаётся, следующее сообщение продолжит сессию. |
| `publicDir` | `../app/dist` | Сборка приложения, которую сервер раздаёт как сайт. |
| `dataDir` | `data` | `chats.json`, история `entries/<chatId>.jsonl` и картинки чатов `media/`. |
| `imageRoots` | `["~/.codex/generated_images"]` | Папки вне проектов, картинки из которых можно смотреть с телефона. Папки проектов открыты всегда. |

## Движки

RemoteLLM — обёртка: чаты, история, телефон, запросы разрешений, «Стоп», закрытие по простою, картинки, поиск проектов. С самим агентом говорит **движок**. Сейчас подключён один — Claude Code (`src/engines/claude/`), но можно добавить любой другой агент с программным интерфейсом (например, Codex через `codex app-server`).

Где что лежит:

| Файл | Что там |
|---|---|
| `src/engine.ts` | Контракт: `Engine`, `EngineSession`, `SessionEvents` и общие типы. Начинать читать отсюда. |
| `src/engines/claude/` | Образец реализации: Claude Agent SDK, разбор его сообщений в ленту, модели, контекст, импорт сессий. |
| `src/engines/index.ts` | Реестр: `id` движка → как его создать. |
| `src/runtime.ts` | Общая логика. Движков не знает, трогать её для нового движка не нужно. |

### Как подключить свой движок

1. Создать `src/engines/<id>/index.ts` с классом, который реализует `Engine`:
   - `start(options)` — запустить или продолжить сессию (`options.resume`) в папке `options.cwd` и вернуть `EngineSession`;
   - `agentName` и `displayName` — как называть агента в приложении («Codex» в «Codex работает…») и сам продукт («Codex CLI»);
   - `models()` — список моделей (и какие уровни усилия у каждой);
   - `permissionModes` — какие из общих режимов разрешений движок поддерживает;
   - по желанию: `listSessions` и `loadSession` (кнопка «Продолжить сессию с ноутбука»), `recentDirs` (автопоиск проектов).
2. В `EngineSession` реализовать `send`, `interrupt`, `setPermissionMode`, `setModel`, `setEffort`, `close`, `done` и по желанию `contextUsage`.
3. Всё, что делает агент, сообщать через `options.events` (`SessionEvents`):
   - `started` — id сессии (по нему чат продолжится после перезапуска);
   - `delta` — кусок ответа, пока он пишется;
   - `entry` — запись в ленту: ответ (`assistant`), вызов инструмента (`tool_use`), его результат (`tool_result`), системное сообщение;
   - `ask` — запрос разрешения: вернёт решение человека (`allow`/`deny`, «всегда»);
   - `turnEnd` — ход закончен (успех, стоимость, длительность).
4. Добавить строку в `src/engines/index.ts`: `codex: (ctx) => new CodexEngine(ctx)`.
5. В `config.json` поставить `"engine": "codex"` и перезапустить сервер. Новые чаты пойдут через новый движок, старые останутся на своём.

Телефон и HTTP API менять не нужно: приложение показывает только общие записи ленты (`Entry` в `src/store.ts`) и не знает, какой агент их прислал.

Режимы разрешений общие (`default`, `acceptEdits`, `plan`, `auto`, `dontAsk` — описаны в `engine.ts`); движок сам переводит их в свои настройки. Режима «разрешить всё без вопросов» нет намеренно.

## API

Все запросы `/api/*`, кроме `/api/health`, — с заголовком `Authorization: Bearer <token>`.

| Метод | Путь | Тело | Ответ |
|---|---|---|---|
| GET | `/api/health` | | `{ok}` |
| GET | `/api/projects` | | проекты |
| GET | `/api/agent` | | `{id, name, product}` — движок новых чатов: «Claude», «Claude Code» |
| GET | `/api/folders` | | `{configFile, roots, projects[{name, path, auto}]}` — откуда взялись разрешённые папки |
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

Проверить изменения, не останавливая рабочий сервер: пробный сервер со своим файлом настроек (другой `port`, свой `dataDir`, новый `token`) и смоук против него:

```powershell
$env:REMOTELLM_CONFIG = "C:\temp\rllm-test\config.json"
node dist/src/index.js   # в одном терминале
npm run smoke            # в другом, с той же переменной
```

## Безопасность

- Слушает только `127.0.0.1`. Телефон подключается через Tailscale (`tailscale serve`), порты в интернет не открываются.
- Токен на каждый запрос и на WebSocket; сравнение без утечки по времени.
- Чаты запускаются только в папках из `projects`.
- `bypassPermissions` с телефона выбрать нельзя.
- Импортированную сессию не используй одновременно здесь и в десктопном приложении.
