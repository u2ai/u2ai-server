# План перехода: Universal-AI (монолит 0.2.xx) → @u2ai/server (0.3.xx)

> Актуальный статус: **все 19 шагов плана выполнены**, пакет готов к релизу (каркас, конфиг, OpenAI-слой, протокол, WebSocket-сервер, хаб шины, инструменты файловой системы, терминал, контекст и сканирование workspace, MCP-сервер, MCP-клиент, роли и серверный агент, Tab-autocomplete с HTTP- и WebSocket-мостом, обработка инструментов в шине, HTTP-API для расширений, внешние AI-сервисы и утилиты, мост из монолита, тесты, README и релиз-чеклист). После релиза добавлен шаг 20 — транспорты stdio в отдельных модулях.
> Рабочий дом переносимого кода: `submodules/u2ai-server/`.
> Репозиторий: <https://github.com/u2re-space/u2ai-server> (remote настроен, пуш не делаем).
>
> Наследники предыдущих шагов: `submodules/u2ai-decomposer/` (`@u2ai/decomposer`),
> `submodules/u2ai-images/` (`@u2ai/images`), `submodules/u2ai-measurer/` (`@u2ai/measurer`) —
> из них берутся каркас CLI, конфиг-система, openai-слой и агентный слой, чтобы четыре
> пакета не расходились по стилю.
> Клиентская сторона: `C:\Projects\VSCodeExtension` (`https://github.com/u2re-space/VSCodeExtension`),
> спека протокола — `docs/superpowers/specs/2026-10-15-agent-websocket-design.md`.

---

## 0. Цели и рамки

**Цель:** выделить из монолитного CLI `ai` серверную часть — шину команд `ai serve`,
WebSocket-транспорт, HTTP-мост `/v1/complete`, MCP-клиент и агентные инструменты
(доступ к FS, терминал, команды, workspace) — в самостоятельный сервис `ai-serve`
(`@u2ai/server`) со своим конфигом `~/.ai-serve`, который умеет:

1. отдавать наружу инструменты через MCP (сервер) — **приоритет v0.3**;
2. принимать подключения от расширений (VSCode и других) по протоколу `ai-serve`;
3. отдавать tab-autocomplete по HTTP/WS;
4. запускать и обслуживать другие AI-сервисы и утилиты, подключённые по `ai-serve` или MCP;
5. исполнять простые функции как ИИ-агент.

**Рамки нового пакета:**

| Параметр | Значение |
|---|---|
| Имя пакета | `@u2ai/server` |
| Бинарь | `ai-serve` (`bin/ai-serve.{js,cmd,ps1,sh}`) |
| Репозиторий | <https://github.com/u2re-space/u2ai-server> |
| Версия | 0.3.0-alpha |
| Конфиг | `~/.ai-serve/` — каталог: `config.json`, `mcp.json`, `skills/`, `logs/` (оверрайд `AI_SERVE_HOME`) |
| Префикс env | `AI_SERVE_*` (совместимость с `OPENAI_*`, `AI_MODEL`, `OPENAI_BASE_URL`) |
| Runtime | Node.js >= 26, ESM, без SDK (чистый `fetch`) |
| Зависимости | `@modelcontextprotocol/node` (MCP-клиент); серверная часть MCP — свой JSON-RPC без SDK |
| Транспорт | свой WebSocket-сервер поверх `node:http` (как в монолите), лимит кадра 1 МиБ |

**Приоритеты (решения пользователя):**

| Вопрос | Решение |
|---|---|
| Приоритет v0.3 | MCP-сервер с инструментами |
| Удалённый доступ | Отдельным поздним этапом (шаг-late) |
| Судьба монолита | Перенести в пакет, в монолите оставить мост |

**Что переносим, а что — нет:**

| Переносим | Не переносим |
|---|---|
| Шина команд `ai serve`: хаб, `hello`/`ready`, запуск `ask\|run\|chat\|image`, `run.started`/`run.ended` | Пайплайн монолитного `ai` целиком (команды остаются в монолите) |
| WebSocket-сервер и протокол кадров, лимит 1 МиБ, ping/idle | Каналы `ai channels`, Telegram, jobs, background- режимы |
| HTTP-мост `/v1/complete` и `/v1/structure` (второй — как заглушка) | `src/channels/*`, `src/jobs/*` |
| Агентные инструменты: FS, терминал, команды, workspace-скан | Инструменты картинок, браузер, десктоп, метрики, декомпозиция |
| MCP-клиент (stdio + HTTP) с конфигом серверов | MCP как *функция монолита* — переносится в пакет, в монолите мост |
| Роли серверного агента: анализ, планирование, исполнение, подсказки | Роли монолита (кодер, архитектор, стилист, ревьюер) — остаются в монолите |
| Токен и файл `serve.json` (`~/.ai-serve/serve.json`), режим `0600` | Каналы `ai channels`, галерея картинок, замена GPTunnel |
| Протокол `ai-serve` как отдельный контракт (кадры, лимиты) | Транспортные детали редактора (Tab, inline completion) — это зона расширения |

**Карта источников монолита:**

| Файл монолита | Файл нового пакета | Что забираем |
|---|---|---|
| `src/server/protocol.js` | `src/server/ws.js` | WebSocket-сервер: кадры, маска, ping, idle, лимит 1 МиБ |
| `src/server/hub.js` | `src/server/u2ai.js` | хаб: запуск, подписки, approve/question, `tool.request`, `processing.*` |
| `src/server/publish.js` | `src/shared/encoder.js` | упаковка кадров и broadcast |
| `src/commands/serve.js` | `src/cli.js`, `src/server/http.js` | `startServe`, `serve.json`, маппинг полей `start` в значения команд |
| `src/complete/server.js` | `src/server/http.js` | HTTP-мост с проверкой токена |
| `src/complete/complete.js`, `src/complete/context.js` | `src/agent/autocomplete.js` | сбор контекста файла, окно 262144/900000 байт, промпт дополнения |
| `src/complete/ws.js` | `src/shared/decoder.js` | разбор клиентских кадров (используется и в шине) |
| `src/mcp/client.js`, `src/mcp/frame.js`, `src/mcp/session.js` | `src/client/mcp.js`, `src/client/node.js` | MCP-клиент: `initialize`, `tools/list`, `tools/call`, протоколы `2025-06-18`/`2025-03-26`/`2024-11-05` |
| `src/mcp/servers.js` | `src/client/proxy.js` | нормализация описаний MCP-серверов, прокси-имена инструментов |
| `src/agent/fs-tools.js` | `src/tools/filesystem.js` | `listFiles`, `readTextFile`, `searchFiles`, `writeTextFile`, `replaceInFile`, `deleteFile`, `makeDirectory`, `copyPath` |
| `src/agent/shell.js` | `src/tools/terminal.js` | `runCommand`, `runProgram`, оболочки, `sshPlan` (отложенный этап) |
| `src/agent/file-commands.js` | `src/tools/tools.js` | пакетные команды файлов, `FILE_COMMANDS_SCHEMA` |
| `src/agent/command-risk.js` | `src/tools/tools.js` | оценка риска команды, approve-категории |
| `src/agent/workspace-scan.js` | `src/tools/context.js` | карта workspace, `parseJsonc`, html-entry, формат карточки |
| `src/agent/paths.js` | `src/agent/access.js` | пути внутри корня, запрет секретов |
| `src/agent/tool-specs.js`, `src/agent/tools.js` | `src/tools/tools.js`, `src/tools/cache.js` | каталог инструментов, `toolDefinitions`, категории, кэш результатов |
| `src/core/config*.js` | `src/config/*` | ключи конфига и валидация |
| `src/openai/*` | `src/openai/*` | клиент, fallback систем и моделей, решения, батчи |
| `src/roles/*` (серверные роли) | `src/roles/*` | анализ, директор, исполнитель, подсказчик, инструментальщик |

**Скелет нового пакета (уже размечен в `submodules/u2ai-server/src/`):**

```
src/agent/     access.js autocomplete.js callable.js context.js remote.js
src/cli/       colors.js compatibility.js doctor.js parser.js
src/client/    fetch.js http.js mcp.js proxy.js stdio.js
src/config/    constants.js defaults.js parser.js
src/model/     profiles.js
src/openai/    batch.js chat.js client.js completions.js decision.js fallback.js fetch.js http.js responses.js
src/roles/     analyzer.js director.js executor.js suggester.js tooler.js
src/server/    http.js mcp.js stdio.js u2ai.js ws.js
src/shared/    decoder.js encoder.js protocol.js
src/tools/     cache.js context.js filesystem.js suggest.js terminal.js tools.js transfer.js
```

**Поверхность CLI `ai-serve`:**

| Команда | Что делает |
|---|---|
| `ai-serve serve [--port n]` | поднять шину `ai-serve`, HTTP-мост и MCP-сервер; пишет `serve.json` |
| `ai-serve mcp [--stdio\|--http] [--port n]` | MCP-сервер с инструментами: stdio (по умолчанию) или HTTP |
| `ai-serve tools [--json]` | список инструментов пакета (имя, категория, риск, схема) |
| `ai-serve agent "<task>" [--cwd d]` | разовая задача как ИИ-агент (роль + инструменты) |
| `ai-serve complete --file f --line n` | одноразовое дополнение из командной строки |
| `ai-serve services` | список подключённых внешних сервисов (ai-serve и MCP) и их состояние |
| `ai-serve config` | показать разрешённый конфиг (секреты укорочены) |
| `ai-serve doctor` | проверка окружения: Node, конфиг, ключи, порт, доступность сервисов |

**Контракт `ai-serve` (совпадает с текущим поведением `ai serve`):**

| Событие | Кадр |
|---|---|
| Приветствие | клиент → `{ type: "hello", role: "client", token }`; сервер → `{ type: "ready", runs }` |
| Запуск | `{ type: "start", command, prompt, cwd, approve, …~40 полей }` |
| Продолжение чата | `{ type: "input", runId, text }` |
| Отмена | `{ type: "cancel", runId }` |
| Подтверждение | `{ type: "approve", requestId, decision }` (`yes\|no\|always\|abort`) |
| Ответ на вопрос | `{ type: "answer", requestId, text }` |
| События прогона | `text.delta`, `reasoning.delta`, `tool.exec.start`, `tool.exec.done`, `warning`, `error`, `image.saved`, `response.done` |
| Захват обработки | `processing.claim`, `processing.claimed`, `processing.held`, `processing.released` |
| Запрос инструмента | `tool.request` → `tool.result` |

`approve` по умолчанию `ask`; режимы: `ask\|read\|write\|all`. `background`, `detach`, `job` в кадре `start` отклоняются.
Токен генерирует сервер, флагом не задаётся; пишется в `~/.ai-serve/serve.json` вместе с `pid` и `url`.

---

## 1. Шаги

### step-1 — Каркас пакета и лаунчеры
- [x] `package.json` (`@u2ai/server`, бинарь `ai-serve`, Node >= 26, ESM, зависимости)
- [x] `bin/ai-serve.{js,cmd,ps1,sh}`
- [x] `index.js` — публичный точечный вход
- [x] `scripts/check-syntax.mjs` — разбор всех файлов пакета
- [x] `.gitignore` (без `package-lock.json`)
- [x] Каркас каталогов `src/{agent,cli,client,config,model,openai,roles,server,shared,tools}`
- [x] `src/cli.js`, `src/cli/{parser,colors,compatibility}.js`, `src/help.js`, `src/index.js` — разбор
      argv, коды возврата, тексты справки; команды пока отвечают «not built yet»
- [x] Проверка: `npm run check` (51 файл), `npm test`, `ai-serve --help`, `ai-serve --version`

### step-2 — Система конфигурации `~/.ai-serve`
- [x] `src/config/constants.js` — enum'ы (режимы approve, категории инструментов, режимы MCP, роли)
- [x] `src/config/defaults.js` — дефолты: API, порт, лимиты, инструменты, MCP-серверы, пути, роли
- [x] `src/config/parser.js` — разбор `config.json` и `mcp.json`, `{{env:}}`/`{{file:}}`
- [x] `src/config/index.js` — `loadConfig`, `ensureConfigFile`, `redactConfig`, пути `~/.ai-serve`
- [x] `src/config/validate.js` — проверки с русскими сообщениями (порядок из `u2ai-measurer`)
- [x] env-префикс `AI_SERVE_*` (совместимость с `OPENAI_*`, `AI_MODEL`)
- [x] `src/config/{env,merge,paths}.js` — env→поля, глубокое слияние, пути дома
- [x] `src/config.js` — публичная поверхность конфига
- [x] `src/cli.js` — команда `config` печатает разрешённый конфиг с укороченными секретами
- [x] `test/config.test.js` — 16 тестов: приоритеты, плейсхолдеры, русские сообщения

### step-3 — OpenAI-слой
- [x] `src/openai/{fetch,http}.js` — транспорт на чистом `fetch`
- [x] `src/openai/responses.js` — тело Responses-запроса, `parseResponse`, `parseJsonText`
- [x] `src/openai/chat.js` — запасной транспорт Chat Completions
- [x] `src/openai/fallback.js` — `fallbackWorthy`, `modelRefusal`, цепочка систем и моделей
- [x] `src/openai/client.js` — ротация бэкендов, ретраи, `responses.create`
- [x] `src/openai/{completions,batch,decision}.js` — батчи, решения, алиасы
- [x] `src/model/profiles.js` — профили моделей, усилие reasoning, лимиты контекста
- [x] `test/openai.test.js` — 53 теста: тело запроса, разбор ответа, fallback, бэкенды,
      чат-транспорт, решения, батчи, профили моделей

### step-4 — Протокол `ai-serve`: кадры и кодирование
- [x] `src/shared/protocol.js` — константы протокола, лимиты кадра (1 МиБ), окно дополнения (262144/900000 байт)
- [x] `src/shared/encoder.js` — сборка кадров, `sanitizeValue` для исходящих значений
- [x] `src/shared/decoder.js` — разбор входящих кадров, валидация `start`/`input`/`approve`/`answer`/`complete`
- [x] `test/protocol.test.js` — границы окна, отклонение `background|detach|job`, битый JSON

### step-5 — WebSocket-сервер и файл `serve.json`
- [x] `src/server/ws.js` — WebSocket поверх `node:http`: рукопожатие, маска, ping, idle, лимит кадра
- [x] `src/server/http.js` — HTTP-часть на том же порту: `/health`, `/v1/complete`, `/v1/structure`, `/v1/tools`
- [x] `src/server/serve.js` — время жизни сервера: токен, `serve.json` (`pid`, `url`, `token`, `0600`),
      удаление файла при остановке, отказ «сервер уже работает» по живому `pid`
- [x] `src/cli.js` — команда `serve`: `--port`, запись `~/.ai-serve/serve.json`, удаление при остановке
- [x] `test/serve.test.js` — 19 тестов: рукопожатие, `serve.json`, занятый порт, живой `pid`, `/health`, токен

### step-6 — Хаб шины
- [x] `src/server/u2ai.js` — запуск прогона, подписки на события, `run.started`/`run.ended`, `run.event`
- [x] `src/server/u2ai.js` — approve/question: `approval.request`, `question.request`, ожидание решения
- [x] `src/server/u2ai.js` — `waitInput` для продолжения чата
- [x] `src/server/u2ai.js` — `attachConnection`: разбор кадров клиента, `subscribe`/`unsubscribe`, `cancel`, `ping`
- [x] `test/hub.test.js` — 21 тест: жизненный цикл прогона, approve, вопрос, ввод, отмена, подписки

### step-7 — Инструменты файловой системы
- [x] `src/agent/access.js` — корень доступа, пути внутри корня, запрет секретов
- [x] `src/tools/filesystem.js` — `listFiles`, `readTextFile`, `searchFiles`, `writeTextFile`, `replaceInFile`, `deleteFile`, `makeDirectory`, `copyPath`
- [x] `src/tools/tools.js` — каталог инструментов: имя, описание, схема параметров, категория, риск
- [x] `src/shared/format.js` — `formatBytes`, `formatDuration`, `truncateText`
- [x] `test/filesystem.test.js` — 47 тестов: корень доступа, секреты, список, чтение, поиск, запись, замена, удаление, копирование, схемы

### step-8 — Терминал и команды
- [x] `src/tools/terminal.js` — `runCommand`, `runProgram`, оболочки (`powershell`, `pwsh`, `cmd`, `bash`, `sh`, `zsh`), таймауты, лимит вывода
- [x] `src/tools/command-risk.js` — оценка риска текста команды, переписывание опасных формулировок
- [x] `src/tools/file-commands.js` — `FILE_COMMANDS_SCHEMA`, пакет `fs:read` / `fs:write` / `fs:list` / `fs:copy`
- [x] `src/tools/cache.js` — кэш результатов инструментов в рамках прогона
- [x] `src/tools/tools.js` — каталог: `run_command`, `run_script`, категория `exec`, риск `high`
- [x] `test/terminal.test.js` — 30 тестов: запуск, таймаут, усечение вывода, отмена, секреты окружения, риск, пакет, кэш

### step-9 — Контекст и сканирование workspace
- [x] `src/tools/context.js` — карта workspace, `parseJsonc`, html-entry, формат карточки
- [x] `src/agent/context.js` — сбор контекста для роли: файлы, `AGENTS.md`, упоминания `@file`
- [x] `src/tools/suggest.js` — подсказки путей и команд по контексту
- [x] `src/tools/tools.js` — каталог: `scan_workspace`, `collect_context`, `suggest` (группа `workspace` / `suggest`)
- [x] `test/context.test.js` — 33 теста: карта проекта, разбор jsonc, html-entry, упоминания, `AGENTS.md`, подсказки

### step-10 — MCP-сервер (приоритет v0.3)
- [x] `src/server/mcp.js` — JSON-RPC 2.0 без SDK: `initialize`, `tools/list`, `tools/call`, `resources/list`, `prompts/list`
- [x] Режимы: stdio (по умолчанию) и HTTP (`--http [--port n]`) с тем же токеном, что и шина
- [x] `src/server/mcp.js` — экспорт всех инструментов пакета (FS, терминал, контекст) наружу
- [x] Таймауты вызова, отмена (`notifications/cancelled`), понятные тексты ошибок
- [x] `src/server/serve.js` — эндпоинт `/mcp` на порту шины с тем же токеном
- [x] `src/cli.js` — команда `mcp`: stdio по умолчанию, HTTP с `--http`
- [x] `test/mcp.test.js` — 28 тестов: `initialize` → `tools/list` → `tools/call`, ресурсы, промпты, таймаут, отмена, оба транспорта

### step-11 — MCP-клиент
- [x] `src/client/mcp.js` — `initialize`, `tools/list`, `tools/call`; протоколы `2025-06-18`, `2025-03-26`, `2024-11-05`
- [x] `src/client/node.js` — stdio-транспорт, запуск процесса, таймауты
- [x] `src/client/http.js`, `src/client/fetch.js` — HTTP-транспорт MCP
- [x] `src/client/proxy.js` — нормализация описаний серверов, прокси-имена инструментов (`server__tool`)
- [x] `src/config/defaults.js` — список MCP-серверов по умолчанию (`mcpServers`, формат записи)
- [x] `test/mcp-client.test.js` — 16 тестов: подъём локального stdio-сервера, обёртка имён, серверы HTTP и битые серверы

### step-12 — Роли и серверный агент
- [x] `src/roles/analyzer.js` — разбор задачи и проекта
- [x] `src/roles/director.js` — план работ
- [x] `src/roles/executor.js` — исполнение шагов плана
- [x] `src/roles/tooler.js` — выбор и вызов инструментов
- [x] `src/roles/suggester.js` — ответы и подсказки по контексту
- [x] `src/roles/index.js` — цикл роли с инструментами, схема ответа, лимит ходов
- [x] `src/agent/callable.js` — «простые функции как ИИ-агент»: одношаговая задача без плана
- [x] `src/tools/tools.js` — `toolAllowed`: единая проверка прав инструмента для ролей и MCP
- [x] `src/cli.js` — команда `agent`: агент целиком (`--role analyzer|director|executor|tooler|suggester`)
- [x] `test/roles.test.js` — 22 теста: настройки роли, разбор задачи, план, выбор и вызов инструмента, шаги плана, лимит ходов, callable

### step-13 — Tab-autocomplete
- [x] `src/agent/autocomplete.js` — сбор окна документа (до 262144 байт; иначе строки `line-200…line+50`), деление окна при >900000 байт
- [x] `src/agent/autocomplete.js` — промпт дополнения, чистка вставки (`stripCompletion`, `fitInsertion`, `acceptInsertion`, `stripDoubledClosers`)
- [x] `src/agent/autocomplete.js` — `AutocompleteError` с кодом `line_too_long` на строке курсора больше 512 КиБ
- [x] `src/server/http.js` — `POST /v1/complete` (проверка токена), `WS /v1/complete?token=` для расширения
- [x] `src/server/u2ai.js` — `attachCompletionSocket`: сокет дополнения без `hello`, кадр `complete` → `completion`
- [x] `src/server/ws.js` — запрос апгрейда передаётся в обработчик соединения (`req`)
- [x] `src/server/serve.js` — маршрут `/v1/complete` уходит в мост дополнения, токен проверяется
- [x] `src/cli.js` — команда `complete`: разовое дополнение файла (`--file`, `--line`, `--language`)
- [x] `test/autocomplete.test.js` — 19 тестов: окно, курсор в срезе, отказ на гигантской строке, чистка вставки, HTTP- и WebSocket-мост

### step-14 — Обработка инструментов в шине
- [x] `src/server/u2ai.js` — `tool.request` → `tool.result`, таймаут запроса (120 с, `limits.toolTimeoutMs`)
- [x] `src/server/u2ai.js` — `processing.claim` / `processing.claimed` / `processing.held` / `processing.released`
- [x] `src/server/u2ai.js` — `requestTool` и `runTool`: держатель отвечает, иначе сервер исполняет инструмент сам
- [x] `src/tools/tools.js` — исполнение запроса инструмента по имени и аргументам, категории approve (`ask`/`read`/`write`/`all`)
- [x] `src/tools/tools.js` — `TOOL_ALIASES`: имя `replace_text` монолита ведёт к `replace_in_file`
- [x] `src/shared/protocol.js`, `src/shared/decoder.js` — кадры `processing.claim` и `tool.result`, проверка полей
- [x] `test/processing.test.js` — 19 тестов: захват обработки, маршрутизация запроса, ответ, таймаут, локальное исполнение

### step-15 — HTTP-API для расширений
- [x] `src/server/http.js` — `GET /health`, `GET /v1/tools`, `POST /v1/complete`, `POST /v1/structure` (заглушка), `GET /v1/serves`
- [x] Токен в заголовке `Authorization: Bearer` и в query; без токена — 401
- [x] `src/server/http.js` — CORS для локальных расширений, лимит тела запроса
- [x] `src/server/serve.js` — `/v1/serves`: этот сервер и внешние сервисы из конфига
- [x] `src/cli.js` — команда `tools`: список инструментов пакета с категорией и риском
- [x] `test/http.test.js` — 21 тест: маршруты, коды, проверка токена, CORS, лимит тела

### step-16 — Внешние AI-сервисы и утилиты
- [x] `src/client/proxy.js` — запуск и сопровождение внешних процессов по протоколу `ai-serve`
- [x] `src/client/proxy.js` — подключение внешних MCP-серверов как источников инструментов
- [x] `src/cli.js` — команда `services`: список, состояние, адреса, токены
- [x] Регистрация внешних сервисов в `~/.ai-serve/mcp.json` и `config.json`
- [x] `test/services.test.js` — подъём внешнего `ai-serve`, чтение `serve.json`, обрыв

### step-17 — Мост из монолита
- [x] В монолите `ai serve` делегирует поднятие `@u2ai/server`, если пакет установлен; иначе — прежнее поведение
- [x] В монолите `ai` команда `mcp` (если появится) — тонкий клиент к `ai-serve mcp`
- [x] Совместимость: тот же `serve.json`-контракт, тот же порт, тот же токен
- [x] Проверка: монолитный `ai serve` и `ai-serve serve` не конфликтуют по порту

### step-18 — Тесты
- [x] `test/config.test.js` — конфиг, валидация, русские сообщения
- [x] `test/protocol.test.js`, `test/hub.test.js`, `test/serve.test.js` — шина и запуск
- [x] `test/filesystem.test.js`, `test/terminal.test.js`, `test/context.test.js` — инструменты
- [x] `test/mcp.test.js`, `test/mcp-client.test.js` — MCP в обе стороны
- [x] `test/http.test.js`, `test/autocomplete.test.js`, `test/processing.test.js` — HTTP, дополнение, обработка
- [x] `test/roles.test.js` — роли и агентный цикл
- [x] `test/openai.test.js` — слой OpenAI: Responses, Chat Completions, откат, поток
- [x] `test/services.test.js` — внешние сервисы и MCP-прокси
- [x] `test/cli.test.js` — CLI: помощь, версия, инструменты, конфиг, ошибки
- [x] `src/cli/doctor.js` — команда `doctor`: Node, домашний каталог, конфиг, ключ, порт, сервисы
- [x] `src/cli/parser.js` — неизвестная команда даёт ошибку, а не запускает сервер по умолчанию
- [x] `npm test` — 389 тестов: 388 проходят, 1 пропущен, 0 падений

### step-19 — README и релиз-чеклист
- [x] `README.md` — установка, команды, конфиг, протокол `ai-serve`, MCP, примеры
- [x] `package.json` — версия `0.3.0`, репозиторий `u2re-space/u2ai-server`, зависимостей нет
- [x] Убраны пустые файлы-заготовки: `src/cli/renderer.js`, `src/roles/suggestor.js`
- [x] Роль `suggester` в enum'ах и дефолтах конфига (было `suggestor`)
- [x] `planned.md` — отметки шагов
- [x] Чеклист релиза: `npm run check` (78 файлов), `npm test` (389 тестов: 388 проходят, 1 пропущен),
      `npm pack --dry-run` (69 файлов, 143.8 КиБ), версия `0.3.0`, репозиторий настроен

### step-20 — Транспорты stdio в отдельных модулях
- [x] `src/server/stdio.js` — stdio-транспорт MCP-сервера: строка JSON на вход, строка JSON на выход
- [x] `src/client/stdio.js` — stdio-транспорт MCP-клиента: запуск внешнего сервера как дочернего процесса
- [x] `src/client/node.js` — удалён, код переехал в `src/client/stdio.js`
- [x] `src/server/mcp.js` — `startStdioServer` ушла в `src/server/stdio.js`, `errorResponse` стала экспортом
- [x] `src/index.js` — публичные экспорты не изменились: `startStdioServer`, `startNodeServer`
- [x] `test/stdio.test.js` — 9 тестов: обе стороны транспорта, битая строка, уведомление, смерть ребёнка, CLI `mcp`
- [x] `npm test` — 398 тестов: 397 проходят, 1 пропущен, 0 падений

### step-21 — Копирование и список файлов в слое доступа
- [x] `src/access/native.js` — операция `copy` через `cp` из `node:fs/promises` (`dereference: false`); `stat` и `lstat` отдают свойства (`isDirectory`, `isFile`, `isSymbolicLink`), а не методы Node.js
- [x] `src/access/memory.js` — операция `copy` с копированием поддерева; `readdir`, `stat` и `lstat` в том же виде
- [x] `src/access/fs.js` — `listFiles(relative, { depth, limit, includeHidden })` и `copy(source, destination, { overwrite })`; правила путей, секреты, запрет симлинков и копирования каталога в себя
- [x] `src/tools/filesystem.js` — `listFiles` и `copyPath` делегируют слою доступа
- [x] `src/tools/file-commands.js` — команда `fs:copy` в пакете; `destination` обязателен для неё
- [x] MCP — `list_files` и `copy_path` идут через слой доступа автоматически (сервер зовёт `executeTool`)
- [x] `test/access.test.js`, `test/terminal.test.js`, `test/mcp.test.js` — тесты слоя доступа, пакета и MCP
- [x] Копия `src/access/*` — в `u2ai-webdev`, `u2ai-decomposer`, `u2ai-measurer`, `u2ai-images`
- [x] `npm test` — 440 тестов: 439 проходят, 1 пропущен, 0 падений

---

## 2. Поздние этапы (вне v0.3)

| Этап | Содержание | Файлы-заготовки |
|---|---|---|
| step-late-1 — Удалённый доступ | `ai-serve` слушает не только `127.0.0.1`: аутентификация, TLS, ACL по рабочему каталогу | `src/agent/remote.js`, `src/tools/transfer.js` |
| step-late-2 — SSH и передача данных | `sshPlan` из монолита, копирование файлов между узлами, потоковая передача | `src/tools/transfer.js`, `src/agent/remote.js` |
| step-late-3 — Поддержка в других `submodules` | Точка входа в `@u2ai/decomposer`, `@u2ai/images`, `@u2ai/measurer`: переопределение доступа к FS, удалённое исполнение команд, transfer | общие модули `src/client/*` |
| step-late-4 — Безопасность и разграничения | Профили доступа, журнал действий, режим «только чтение», подтверждения на стороне сервера | `src/agent/access.js` |

---

## 3. Совместимость с расширением VSCode и инструменты редактора (шаги A1–A9, B1–B2)

> План целиком: `C:\Projects\Universal-AI\.koda\plans\ai-serve-compat.md`.
> Расширение живёт в `C:\Projects\VSCodeExtension`. Один коммит на шаг, пуш не делаем.
> Статус: шаги A1–A9 и B1–B2 выполнены, шаг F1 (README расширения) — в работе.

Зачем: пакет `@u2ai/server` — это сервер, а не только MCP. Расширение VSCode должно
работать и с ним, и со старым монолитным `ai serve`; и только у расширения есть доступ
к API редактора — значит, инструменты редактора должны быть доступны другим
ИИ-системам.

| Шаг | Где | Что сделано |
|---|---|---|
| A1 | пакет | Серверный агент `src/server/agent.js`: команды `ask`, `run`, `chat`, `image`; инструменты через хаб; события `text.delta`, `tool.exec.start/done`, `response.done` |
| A2 | пакет | Контракт `serve.json`: `httpURL`, `complete`, `structure`, `completeWs`, `mcp`, `protocol` |
| A3 | пакет | Протокол 0.4: кадр `tools.register`, `hub.listClientTools()`, `hub.callClientTool()` |
| A4 | пакет | MCP-сервер публикует инструменты клиентов шины и вызывает их |
| A5 | расширение | Адрес сервера: оба домашних каталога (`AI_SERVE_HOME`, `AI_AGENT_HOME`), новые поля `serve.json` |
| A6 | расширение | Шина: захват инструментов для каждого нового прогона, регистрация своих инструментов |
| A7 | расширение | Настройки и запуск: `ai-serve serve` и `ai serve`, модель из дефолтов сервера |
| A8 | расширение | Tab-autocomplete: запасной путь через HTTP `/v1/complete` |
| A9 | расширение | MCP-клиент к `/mcp` сервера: список инструментов и вызов |
| B1 | расширение | stdio MCP-сервер расширения `src/agent/mcp.mjs` + команда `vext.agent.mcp` |
| B2 | расширение | Режим прокси: инструменты редактора видны в MCP пакета (совместно с A3/A4/A6) |

### step-A1 — Серверный агент
- [x] `src/server/agent.js` — агент за шиной: команды `ask`, `run`, `chat`, `image`
- [x] Инструменты модели идут через `hub.runTool`: клиент, который держит инструмент, выполняет его сам
- [x] События прогона: `text.delta`, `reasoning.delta`, `tool.exec.start`, `tool.exec.done`, `text.done`, `response.done`, `warning`, `error`
- [x] `src/cli.js` — `commandServe` больше не бросает «The agent of the server is not built yet.»
- [x] `test/agent.test.js` — 8 тестов: ответ, инструменты, отказ картинок, падение модели, прогон через живой хаб
- [x] `README.md` — раздел «The agent behind the bus»

### step-A2 — Контракт `serve.json`
- [x] Поля `httpURL`, `complete`, `structure`, `completeWs`, `mcp`, `protocol` в записи сервера
- [x] `src/server/serve.js` — `startServe` отдаёт и `record`, и те же поля в `handle`
- [x] `src/cli.js` — `serve` печатает адрес моста дополнения и адрес MCP
- [x] `test/serve.test.js` — 2 теста: контракт записи, адрес MCP
- [x] `README.md` — раздел «The contract of `serve.json`»

### step-A3 — Протокол 0.4
- [x] `src/shared/protocol.js` — версия `0.4`, кадр `tools.register`, `MAX_CLIENT_TOOLS`, `CLIENT_TOOL_SEPARATOR`
- [x] `src/shared/decoder.js` — проверка кадра `tools.register` и имени клиента в `hello`
- [x] `src/shared/encoder.js` — `toolCallFrame`, `toolsRegisteredFrame`, версия в `ready`
- [x] `src/server/u2ai.js` — приём `tools.register`, `hub.listClientTools()`, `hub.callClientTool()`
- [x] `test/client-tools.test.js` — 10 тестов: публикация, замена списка, вызов, таймаут, проверка кадра
- [x] `README.md` — раздел «The tools of the clients»

### step-A4 — Инструменты клиентов в MCP
- [x] `src/server/mcp.js` — `mcpClientToolList()`, опции `listClientTools` и `callClientTool`
- [x] `tools/list` показывает инструменты клиентов шины, `tools/call` вызывает их
- [x] `src/cli.js` — MCP-сервер сервера связан с хабом; `/v1/tools` тоже показывает инструменты клиентов
- [x] `test/mcp-client-tools.test.js` — 7 тестов: список, вызов, ушедший клиент, таймаут, отказ

### step-A5 … A9, B1, B2 — Расширение
- [x] Адрес сервера из двух домашних каталогов (`AI_SERVE_HOME`/`~/.ai-serve`, `AI_AGENT_HOME`/`~/.ai-agent`)
- [x] Захват инструментов для каждого прогона, регистрация своих инструментов (`tools.register`)
- [x] Настройки запуска и модель (`vext.agent.server`, `vext.agent.command`, дефолт `minimax/minimax-m3.1-flash`)
- [x] Запасной путь tab-autocomplete через HTTP (`/v1/complete`)
- [x] MCP-клиент к `/mcp` (`vext.agent.tools`)
- [x] stdio MCP-сервер расширения (`dist/agent-mcp.mjs`, команда `vext.agent.mcp`)
- [x] Режим прокси: инструменты редактора видны в MCP пакета под именами `vscode__*`

### step-B3 — Поиск: имена, маска, регулярное выражение
- [x] `src/tools/filesystem.js` — `globMatcher()`: маска имени (`*`, `**`, `?`); маска без
      слэша — имя файла, со слэшем — путь от корня
- [x] `src/tools/filesystem.js` — `searchFiles()`: `inContent=0` ищет по путям и отдаёт сами
      пути, `inContent=1` грепает текст и отдаёт `путь:строка: текст`; `glob` отсекает
      файлы до чтения, `regex` читает запрос как регулярное выражение
- [x] `src/tools/tools.js` — параметры `inContent` и `glob` в каталоге инструментов и в
      вызове
- [x] README (EN), planned.md (RU)
- [x] Проверка: `test/filesystem.test.js` (поиск по именам, маска), `npm test` — 442 теста,
      все проходят

### step-B4 — Gemini 4 Hydrogen вместо kimi, kimi — как fallback
- [x] Повод: карточка модели `google/gemini-4-hydrogen` на RouterAI (ноябрь 2026) — уровни
      усилия `low|medium|high|xhigh`, окно 1M токенов и до 1M токенов выхода с продолжением.
      Kimi становится моделью-фолбэком, Gemini — основной альтернативой
- [x] Живые пробы шлюза (2026-11-15): `POST /v1/responses` с `text.format` (json_schema) → 200 и
      ответ по схеме; с инструментом → 200 и `function_call`; с `reasoning.effort=xhigh` → 200 и
      305 reasoning-токенов; `POST /v1/chat/completions` с `response_format` → 200 и ответ по
      схеме ⇒ Gemini работает и в Responses, и в Chat Completions
- [x] `src/model/profiles.js` — профиль `google/gemini-4-hydrogen`: окно 262 144 байта, выход
      32 768, потолок `xhigh`, лестница `low|medium|high|xhigh` (уровня `none` у карточки нет —
      запрос поднимается до `low`); профиль kimi-k3.1-pro приведён к реальному: потолок
      `medium`, лестница `none|low|medium` (под скорость ответа)
- [x] `src/config/defaults.js` — цепочка фолбэков: у Gemini и у minimax первым идёт
      `moonshotai/kimi-k3.1-pro`, в общей цепочке `*` — тоже первым; модель по умолчанию
      остаётся `minimax/minimax-m3.1-flash`
- [x] `test/openai.test.js` — профиль Gemini, срез усилия, цепочка дома
- [x] README (EN): таблица моделей, цепочка фолбэков
- [x] Проверка: `npm test` — 444 теста, 443 проходят, 1 пропущен (Windows: нет прав на файлы)

### step-B5 — Закон дома: `.ai/` в проекте, один layout дома сервиса
- [x] `src/shared/house.js` — копия эталона `u2ai-webdev/src/shared/house.js`, побайтово такая же:
      SHA-256 `AF5BA37A…0B998` во всех пяти пакетах дома (webdev, measurer, decomposer, images, server)
- [x] `src/config/paths.js` — один layout дома сервиса: `homeLayout()` описывает его целиком,
      `homeTmpDir()` и `homeRunDir()` — состояние прогонов; `~/.ai-serve` не переезжает, имена
      `config.json`, `mcp.json`, `serve.json` сохраняются
- [x] `src/server/publish.js` — секция `server` контракта проекта: `changesRel()` (пути
      относительно корня, со слешами, без повторов), `publishServer()`, `writeRunState()`
      (`.ai/tmp/<run-id>/run.json`), `signRun()` — ошибка подписи это предупреждение, не падение
- [x] `src/server/agent.js` — прогон шины собирает изменения инструментов и подписывает дом:
      состояние прогона и контракт проекта
- [x] `src/cli.js` — команда `agent` подписывает дом своего прогона
- [x] `src/access/fs.js` — копия эталона `u2ai-webdev` (отличается только строкой `@usedBy`):
      атомарная запись через временный файл и rename
- [x] `src/tools/filesystem.js` — `writeTextFile()` и `replaceInFile()` пишут атомарно
- [x] `src/index.js` — публичные экспорты закона дома и подписи прогона
- [x] `test/house.test.js` — 14 тестов: дом, состояние прогона, контракт, layout дома сервиса,
      атомарная запись слоя доступа и инструментов
- [x] `test/agent.test.js` — прогон подписывает дом; корень тестов — временный каталог
- [x] README (EN) — раздел «The house of the project», layout дома сервиса; planned.md (RU)
- [x] Проверка: `npm run check` — 94 файла разобраны, `npm test` — 459 тестов, 458 проходят,
      1 пропущен (Windows: нет прав на файлы), 0 падений

### step-B6 — Юнит-тесты остаются офлайн- [x] Повод: юнит-тесты не должны ходить в сеть: живой вызов стоит денег и молчит долго,
      а провалившийся тест об этом не говорит — тест просто висит
- [x] `test/offline-guard.js` — гард офлайна: `fetch`, `http.request`, `https.request`,
      `net.connect` и `WebSocket` отказывают любому адресу, кроме самой машины; тот же файл
      побайтово одинаков во всех пяти пакетах дома
- [x] `package.json` — `npm test` грузит гард до тестов: `node --test --import
      ./test/offline-guard.js "test/*.test.js"`
- [x] `test/offline.test.js` — 4 теста: гард знает хосты машины, сеть выключена без флага,
      запрос наружу отказан, гард включён
- [x] Флаг пакета (`AI_<ПАКЕТ>_NETWORK_TESTS=1`) отпускает гард — живые тесты работают
- [x] README (EN) — раздел «The development»
- [x] Проверка: `npm run check` — 96 файлов разобраны, `npm test` — 463 теста, 462 проходят,
      1 пропущен (Windows: нет прав на файлы), 0 падений

### step-B7 — Суб-агенты в сервере: сквозной проброс инструментов и API-данных

- [x] Повод: в `u2ai-webdev` суб-агенты уже работают (отдельный поток/процесс, наследование
      роли, прав и API-данных, общая память), а у сервера передачи работы не было вовсе —
      рун шины приходилось делать всю работу в одном разговоре модели
- [x] **Решение пользователя**: в `u2ai-server` нужны те же общие улучшения, что вносились в
      `u2ai-webdev`, плюс поддержка сквозного проброса в суб-агентов (инструменты идут через
      тот же хаб: клиент, держащий инструмент, исполняет его и для суб-агента) и самих
      суб-агентов — включая web-worker принципы (отдельный воркер, общая память, флаг отмены)
- [x] `package.json` — зависимость `@u2ai/subagent` (`file:../u2ai-subagent`)
- [x] `src/agent/subagent.js` — спавнер суб-агента сервера: роли `analyzer | director |
      executor` (`SERVER_SUBAGENTS`), наследование инструментов (режим роли, срезанный
      инструментами рана; сам `subagent` не наследуется), наследование API-данных рана
      (`resolveBackends` читает env-ключи; названные в вызове `model`/`effort`/`apiKey`
      выигрывают), общая память при потоковом транспорте (`createSharedBlock`), флаг отмены
      (`onCancel`), проверка файлов цели на диске; глубина — один уровень
- [x] `src/tools/tools.js` — инструмент `subagent` в каталоге (группа `subagent`, read/low):
      роль, задача, причина, файлы, `model`, `effort`, `apiKey`, `transport` (thread |
      process); в каталогном раннере инструмент говорит, что он подключён в агенте рана
- [x] `src/config/defaults.js` — флаг `tools.subagent: true`
- [x] `src/server/agent.js` — агент шины подключает спавнер: исполнитель суб-агента — тот же
      `runTool` (клиент, держащий инструмент, исполняет его и для суб-агента; подтверждение
      спрашивается так же), события `subagent.start`/`status`/`done` публикуются в шину,
      отчёт суб-агента возвращается модели как вывод вызова; правило передачи — в
      инструкциях рана, когда инструмент разрешён
- [x] `test/subagent.test.js` — 8 тестов: реестр ролей, срез инструментов, правило передачи,
      отказы до старта воркера, поток с исполнителем сервера, наследование API-данных,
      отчёт как вывод вызова
- [x] `test/filesystem.test.js` — каталог: 16 инструментов
- [x] README (EN) — раздел «The hand-over to a sub-agent», события шины
- [x] Проверка: `npm run check` — 120 файлов разобраны, `npm test` — 511 тестов, 510
      проходят, 1 пропущен (Windows: нет прав на файлы), 0 падений

---

## 3a. ACP (Agent Client Protocol) — агент для чужих редакторов

> План всего дела: `C:\Projects\Universal-AI\.koda\plans\acp-for-u2ai-server.md`.
> Решение пользователя (2026-12-03): ACP нужен трём системам дома — серверу, webdev и
> images. Значит протокол **один**, а различие систем живёт в **профиле**.
>
> **Вендоринг побайтово** — как остальные общие модули дома (`shared/protocol.js`,
> `shared/worker.js`, `shared/house.js` совпадают по хешам между пакетами). Эталон —
> здесь; копии — в `u2ai-webdev/src/acp/` и `u2ai-images/src/acp/`.
>
> Вендорится: `protocol.js`, `stdio.js`, `server.js`, `profile.js`, `session.js`,
> `turn.js`, `paths.js`, `terminal.js`, `permissions.js`, `tools.js`, `proxy.js`.
> **Не** вендорится: профили систем (`profile-server.js`, `profile-webdev.js`,
> `profile-images.js`).

### step-1 — Эталон протокола

- [x] `src/acp/protocol.js` — константы и чистые функции: `ACP_PROTOCOL_VERSION = 1`,
      `ACP_SUPPORTED_VERSIONS`, `ACP_ERROR` (коды JSON-RPC + `-32002` неизвестная сессия +
      `-32800` отмена), `ACP_METHODS`, `ACP_SESSION_UPDATES`, `ACP_TOOL_KINDS`,
      `ACP_STOP_REASONS`, `ACP_PERMISSION_KINDS`, `ACP_MODE_KINDS`, `acpKindOf`
      (`read`→`read`, `write`→`edit`, `exec`→`execute`), `acpStopReasonOf`,
      `acpPermissionKind`, `acpText`, `acpContentBlock`, `acpToolCallContent`
- [x] `src/acp/stdio.js` — транспорт: одна строка JSON на сообщение; битая строка →
      `-32700`, сервер живёт; уведомление → без ответа; в stdout пишется **только** ACP
- [x] `src/acp/server.js` — диспетчер JSON-RPC: `initialize` (версия, capabilities,
      `agentInfo` из профиля, `authMethods: []`), `ping`, `session/new`, `session/list`,
      `session/delete`, `session/close`, `session/cancel`; ответ клиента на запрос агента
      (`session/request_permission`, `fs/*`, `terminal/*`) разбирается диспетчером
- [x] `src/acp/profile.js` — контракт профиля: `createProfile`, `isProfile`,
      `checkProfile`, `PROFILE_FIELDS`. Профиль — это имя системы, каталог её
      инструментов, исполнитель вызова и ответ хода. Всё остальное — общее
- [x] `src/index.js` — публичные экспорты адаптера
- [x] `test/acp.test.js` — 19 тестов: версия, kind/stopReason/permissionKind, блоки
      контента, контракт профиля, `initialize` со всеми capability, клиент со второй
      версией → ответ 1, capabilities клиента, неизвестный метод → `-32601`,
      уведомление без ответа, сессия открывается и перечисляется, неизвестная сессия →
      `-32002`, транспорт (три теста)
- [x] Проверка: `npm run check` — 165 файлов разобраны, `npm test` — 552 теста, 551
      проходят, 1 пропущен (Windows: нет прав на файлы), 0 падений

### step-2 — Инициализация, сессии и режимы

- [x] `src/acp/session.js` — стор сессий: `createSessionStore`, `acpSessionId`,
      `acpSessionState`. Сессия — это разговор над одним рабочим каталогом: у неё свой
      id (никогда не повторяется), свой корень (граница каждого пути сессии) и своё
      состояние, которое пишет **система** (функция `state` приходит снаружи — так файл
      остаётся общим, а закон дома пишет свой)
- [x] `src/acp/server.js` — `session/new` (ответ несёт `modes` сессии),
      `session/list` (с фильтром по `cwd`), `session/delete`, `session/close`,
      `session/set_mode` (+ уведомление `current_mode_update`), `session/prompt`
      (заготовка: ход приходит снаружи), ответ клиента на запрос агента
- [x] `src/acp/server.js` — `setTransport()`: транспорт соединения ставится извне, так
      файл остаётся общим для всех пакетов дома
- [x] `test/acp.test.js` — 29 тестов (+10): стор (открытие, id, закрытие, удаление,
      фильтр по каталогу, режимы, отказ неизвестного режима, состояние),
      `session/new` с режимами, `session/delete`, `session/list` с фильтром
- [x] Проверка: `npm run check` — 166 файлов разобраны, `npm test` — 562 теста, 561
      проходят, 1 пропущен (Windows: нет прав на файлы), 0 падений

### step-3 — Ход: промпт, обновления, отмена

- [x] `src/acp/turn.js` — ход: `runAcpTurn`, `acpPromptText`, `acpMessageId`. События работы
      профиля → уведомления протокола: `text.delta`→`agent_message_chunk`,
      `reasoning.delta`→`agent_thought_chunk`, `tool.call.start`→`tool_call`,
      `tool.call.done`→`tool_call_update`, `warning`→`agent_message_chunk`,
      `error`→`agent_message_chunk`
- [x] `src/acp/turn.js` — три правила протокола: отмена кончается словом `cancelled`, а не
      ошибкой JSON-RPC; `notice`/`compaction_update`/обновления субагента не летят клиенту без
      соответствующей capability; `messageId` один на сообщение. Поток и полный ответ не
      дублируются: если текст уже streamed — целиком не шлётся
- [x] `src/acp/server.js` — `session/prompt` отвечает `{ stopReason }`; отмена сессии через
      `session/cancel`
- [x] **Правка ядра №1:** `src/server/agent.js` — `forward()` **терял** `tool.call.start` и
      `tool.args.done`: редактор не видел бы начала вызова инструмента. Теперь события
      вызова и его аргументы идут в шину
- [x] **Правка ядра №2:** `src/cli.js` — `onEvent: (run, event) => renderer?.event?.(event)`
      не совпадал с вызовом `onEvent?.({id: runId, ...event})`: рендерер получал обёртку и
      печатал `[text.delta]` без текста. Теперь `onEvent: (event) => renderer?.event?.(event)`
- [x] `test/acp.test.js` — 43 теста (+14): текст промпта и не-текстовые блоки, уникальность
      id сообщения, стрим без повтора, полный ответ без стрима, мысль как `thought`, вызов
      инструмента (pending → completed), упавший вызов, предупреждение, отмена → `cancelled`
      без ошибки, отказ → `refusal`, неизвестная сессия, `usage_update`, отмена сессии
- [x] Проверка: `npm run check` — 167 файлов разобраны, `npm test` — 576 тестов, 575
      проходят, 1 пропущен (Windows: нет прав на файлы), 0 падений

### step-4 — Права: `session/request_permission`

- [x] `src/acp/permissions.js` — `acpPermissionRequest` (запрос: `toolCall` с id, именем,
      `kind` и `rawInput`, плюс четыре опции `allow_once`/`allow_always`/`reject_once`/
      `reject_always`), `acpPermissionOutcome` (разбор ответа клиента),
      `createPermissionMemory` (память решений: по инструменту и категории, с TTL),
      `acpRememberKey`
- [x] `src/acp/permissions.js` — два правила протокола: **outcome, которого агент не знает,
      не является разрешением**; помнящееся решение относится к инструменту и его
      категории — «always» на `write_file` ничего не говорит о `run_command`
- [x] `src/acp/server.js` — вопрос клиенту методом `session/request_permission`; ответ
      клиента разбирается диспетчером и отдаётся профилю через `requestPermission`
- [x] `src/acp/turn.js` — профиль получает `requestPermission` и `hasCapability`
- [x] `test/acp.test.js` — 51 тест (+8): форма запроса и четыре опции, разбор ответа,
      неизвестный outcome ≠ разрешение, память по ключу «инструмент + категория», TTL,
      вопрос → ответ клиента, отказ клиента, ответ на неизвестный запрос
- [x] Проверка: `npm run check` — 168 файлов разобраны, `npm test` — 584 теста, 583
      проходят, 1 пропущен (Windows: нет прав на файлы), 0 падений

### step-5 — Инструменты: адаптеры блокеров A (пути) и B (терминал)

- [x] `src/acp/paths.js` — **адаптер блокера A**: `acpPathToRelative`, `acpPathInRoot`,
      `acpRelativeToAbsolute`. Абсолютный путь клиента → относительный путь корня, **или
      ошибка**. Ни обрезания, ни угадывания: корень проверяется **по частям**, а не по
      префиксу (`/project-two` не внутри `/project`). Судья путей — `resolveInside`
      слоя доступа, второй судья не заводится
- [x] `src/acp/terminal.js` — **адаптер блокера B**: `acpTerminalLevel`,
      `createTerminalBridge`. Три уровня, потому что клиенты разные: `native` (клиент
      объявил `terminal: true` → честный `terminal/create` + `wait_for_exit` + `release`),
      `held` (клиент держит инструмент → `tool.request` → `tool.result`, механизм уже
      работает), `local` (сервер исполняет сам, в песочнице). Уровень решается **один раз**
      на соединение
- [x] `src/acp/tools.js` — `acpToolDefinition`, `acpToolCatalog`, `acpCallTool`. Порядок
      доверия: **файловая система клиента** (у редактора есть несохранённый буфер) →
      **инструменты снаружи** (MCP-серверы и клиенты шины) → **инструменты системы**
      (профиль)
- [x] `src/acp/server.js` — методы клиента `fs/read_text_file` и `fs/write_text_file`:
      capability проверяется **до** вызова, путь приводится к корню сессии, выход за
      корень → `-32602`
- [x] `test/acp.test.js` — 71 тест (+20): пути (перевод, отказ, проверка по частям,
      обратный перевод), терминал (три уровня, уровень решается один раз, native с
      release, held, local), каталог (описание, kind, без дубликатов), вызов (файл клиента,
      отказ за корнем, без capability → система, снаружи раньше системы), `fs/*` клиента
      (нет capability → отказ, чтение, запись, отказ за корнем, читать ≠ писать)
- [x] Проверка: `npm run check` — 171 файл разобран, `npm test` — 604 теста, 603 проходят,
      1 пропущен (Windows: нет прав на файлы), 0 падений

### step-6 — MCP-серверы из `session/new` (магнит)

- [x] `src/acp/proxy.js` — `acpMcpEntries`, `acpMcpToolName`, `acpProxyFromConnections`,
      `acpSafeServerName`. Модуль **общий** и вендорится побайтово, поэтому он не зависит
      от MCP-клиента ни одного пакета: соединения приходят **снаружи** (сервер — свой
      `createToolProxy`, webdev — свой `connectMcpServers`, images — свой)
- [x] `src/acp/proxy.js` — два правила: сервер, который не поднялся, — **предупреждение**, а
      не падение (сессия живёт с теми инструментами, что есть); **секреты клиента** (`env`,
      `headers`) не идут ни в обновление, ни в ошибку, ни в лог, ни в имя инструмента —
      имя сервера режется до безопасных букв, `acpSafeServerName`
- [x] `src/acp/session.js` — сессия поднимает серверы, которые назвал клиент, и закрывает их
      вместе с собой (`closeProxy`); прокси доступен как `store.proxy(sessionId)`
- [x] `test/acp.test.js` — 80 тестов (+9): безопасное имя сервера, имя инструмента с
      префиксом, записи серверов (stdio и http), каталог прокси без дублей, сервер не
      поднялся → предупреждение, вызов инструмента у своего сервера, упавший вызов,
      сессия открывает и закрывает серверы, сессия с упавшими серверами жива
- [x] `test/acp-magnet.test.js` — **живая проверка магнита**: MCP-сервер пакета поднимается
      как дочерний процесс, его инструменты доходят до каталога сессии с префиксом
      (`ai-serve__list_files`), вызов проходит, сессия закрывает сервер
- [x] Проверка: `npm run check` — 173 файла разобраны, `npm test` — 615 тестов, 614 проходят,
      1 пропущен (Windows: нет прав на файлы), 0 падений

### step-7 — Сессии: список, заголовок, удаление

- [x] `src/acp/server.js` — `session/delete` отвечает `-32002` на несуществующую сессию
      (раньше это был `-32601`); `session/load` → `-32601`: истории диалога ещё нет, а
      объявлять capability и ломаться — хуже, чем не объявлять
- [x] `src/acp/server.js` — **заголовок сессии** ставится по первому промпту и объявляется
      уведомлением `session_info_update`: клиент показывает его в списке сессий, и пустой
      заголовок там ничего не говорит. Заголовок — это **слова пользователя**, не наши;
      он ставится один раз и не длиннее 80 символов
- [x] `test/acp.test.js` — 86 тестов (+6): заголовок из первого промпта, ставится один раз,
      короткий, список показывает заголовок и время, удаление и повторное удаление,
      `session/load` → `-32601`
- [x] Проверка: `npm run check` — 173 файла разобраны, `npm test` — 621 тест, 620 проходят,
      1 пропущен (Windows: нет прав на файлы), 0 падений

### step-8 — Закон дома: состояние сессии, контракт, история

- [x] `src/acp/house.js` — `createAcpHouse`, `acpSessionStateFile`, `acpHistoryFile`,
      `ACP_SESSION_STATE_FILE`, `ACP_HISTORY_FILE`. Сессия — это прогон в смысле дома:
      у неё есть id, она работает над проектом и меняет файлы. Значит, она живёт **по
      тому же закону** — **теми же функциями**, а не вторым законом:
      - состояние сессии — `.ai/tmp/<session-id>/session.json`;
      - история диалога — `.ai/tmp/<session-id>/history.jsonl`, по строке на обмен (чтобы
        `session/load` пришёл позже без смены формата);
      - изменённые файлы — секция `server` контракта `.ai/manifest.json`, подписанная
        **той же** `signRun`, что и прогоны шины
- [x] `src/acp/house.js` — id сессии становится каталогом дома, поэтому он режется до
      безопасных букв, **и точки тоже**: каталог `..` — это шаг пути, а шаг пути — это
      способ выйти из дома
- [x] `src/acp/session.js` — функция `history` рядом с `state`: обмен пишется в историю
      при каждом ходе; `src/acp/turn.js` — ход пишет и вопрос пользователя, и ответ агента
- [x] `test/acp.test.js` — 92 теста (+6): состояние в доме, история по строке на обмен,
      подпись контракта секцией `server` (путь относительный, со слэшами), путь состояния
      внутри дома, id режется (нет `..`), ход пишет обмен в историю
- [x] Проверка: `npm run check` — 174 файла разобраны, `npm test` — 627 тестов, 626
      проходят, 1 пропущен (Windows: нет прав на файлы), 0 падений

### step-9 — Команда CLI `ai-serve acp` и профиль сервера

- [x] `src/acp/profile-server.js` — `createServerProfile`, `SERVER_MODES`. Профиль сервера:
      имя, каталог, исполнитель, ход, режимы (`ask`/`plan`/`code`/`auto`)
- [x] `src/acp/profile-server.js` — **исполнитель идёт через шину** (`hub.runTool`), а не
      вокруг неё: клиент, который держит инструмент, исполняет его сам. Это и было
      задумано изначально — FS и CLI от IDE
- [x] `src/acp/profile-server.js` — каталог профиля = свои инструменты **плюс инструменты
      клиентов шины** (`vscode__read_file` и подобное), и те и другие режутся конфигурацией
- [x] `src/cli.js` — команда `acp`: грузит конфиг, поднимает шину и агента, создаёт
      профиль, стор сессий (с законом дома: состояние, история, подпись контракта) и
      сервер протокола; **в stdout пишется только ACP** — лог сервиса идёт в stderr;
      закрытие stdin останавливает сервер
- [x] `src/help.js` — команда `acp` в `COMMAND_NAMES` и в тексте справки
- [x] `src/tui/cli.js` — команда `acp` идёт **мимо** графической оболочки: и обычный
      путь, и `--headless` печатают в stdout, а stdout принадлежит протоколу
- [x] `src/acp/index.js` + `package.json` — публичная точка входа `"./acp"`: другие пакеты
      дома берут протокол отсюда и дают ему свой профиль
- [x] `test/acp.test.js` — 100 тестов (+8): профиль сервера (имя, режимы, каталог,
      инструменты клиентов шины, рез конфигурацией, вызов через шину), команда `acp` в
      списке, **живой запуск `ai-serve acp`**: отвечает на `initialize` по stdio, и в
      stdout нет ничего, кроме ACP-сообщений
- [x] Проверка: `npm run check` — 176 файлов разобраны, `npm test` — 635 тестов, 634
      проходят, 1 пропущен (Windows: нет прав на файлы), 0 падений

### step-10 — Документация и запись в реестре ACP

- [x] `README.md` (EN) — раздел **«The Agent Client Protocol»**: что это и зачем (редакторы,
      не знающие про `ai-serve`), команда `ai-serve acp`, что редактор получает (свои
      инструменты, инструменты сервера, MCP-серверы пользователя, инструменты шины),
      правила дома внутри протокола (пути, три уровня терминала, права, секреты), режимы
      сессии, **что не объявлено и почему** (`loadSession`, `audio`, `sse`, `authMethods`),
      закон дома для сессии, профиль другого пакета
- [x] `README.md` — команда `acp` в таблице команд и в разделе «What is inside»
- [x] `idea.md` — строка о ACP-агенте в назначении пакета
- [x] `acp-registry/agent.json` — запись в реестре ACP: id `ai-serve`, версия пакета,
      лицензия MIT и её текст, дистрибуция `npx @u2ai/server acp`. **Решение пользователя:
      `authMethods` пустые, «подать и ждать»** — схема реестра поля `authMethods` вообще
      не знает, так что запись по форме валидна; отказ возможен по правилам кураторов
- [x] `test/acp-registry.test.js` — 6 тестов: запись есть и это json, id по форме схемы,
      версия совпадает с версией пакета, лицензия и её текст, дистрибуция начинает агента
      протокола (`args: ['acp']`), README рассказывает о протоколе
- [x] Проверка: `npm run check` — 177 файлов разобраны, `npm test` — 641 тест, 640 проходят,
      1 пропущен (Windows: нет прав на файлы), 0 падений

### step-11 — Вендоринг протокола в `u2ai-webdev` + `ai-webdev acp`

- [x] `src/acp/*` — **вендоринг побайтово**: одиннадцать файлов протокола, копии из
      `u2ai-server/src/acp/`. Тест на **хеши** держит их одинаковыми — копия, которая
      разошлась, — это второй протокол
- [x] `src/acp/profile-webdev.js` — `createWebdevProfile`, `WEBDEV_MODES`. Профиль веба:
      свои тридцать инструментов, свои режимы (`ask`/`plan`/`code`/`auto`), свой
      исполнитель (`createToolset` пакета)
- [x] `src/cli/acp.js` + `src/cli.js` — команда `acp`: профиль, стор сессий, сервер
      протокола, транспорт; **в stdout только ACP**. У веба нет графической оболочки на
      этом пути, так что stdout принадлежит протоколу целиком
- [x] `src/help.js` — команда `acp` в тексте справки
- [x] `test/acp.test.js` — 8 тестов: **вендоринг побайтово** (хеши всех одиннадцати
      файлов), профиль (имя, режимы, каталог, рез конфигурацией), вызов через
      исполнителя, упавший инструмент
- [x] Проверка: `npm test` — 1127 тестов, все проходят

### step-12 — Вендоринг протокола в `u2ai-images` + `ai-image acp`

- [x] `src/acp/*` — **вендоринг побайтово** (как в шаге 11), тест на хеши
- [x] `src/acp/profile-images.js` — `createImagesProfile`, `IMAGES_MODES`. Профиль
      картинок: каталог своих инструментов, свои режимы (`ask`/`plan`/`image`/`auto`),
      исполнитель — свои инструменты, а **текст хода — через `u2ai-subagent`** с
      контрактом роли. У картинок нет своих текстовых моделей
- [x] `src/commands/acp.js` + `src/help.js` — команда `acp` в таблице команд (команды
      картинок грузятся динамически — так и добавлена)
- [x] `test/acp.test.js` — 10 тестов: вендоринг побайтово, профиль (имя, режимы,
      каталог), **текст хода идёт через спавнер суб-агента** (роль `planner` — контракт
      картинок), упавший суб-агент → `refusal`, пустой вопрос без вызова, вызов
      инструмента, упавший инструмент
- [x] Проверка: `npm test` — 469 тестов, 468 проходят, 1 пропущен

### step-13 — Проверка дома: три агента вместе

- [x] `test/acp-house.test.js` — 4 теста, **живая проверка дома**: три агента
      (`ai-serve acp`, `ai-webdev acp`, `ai-image acp`) поднимаются как настоящие процессы и
      говорят по stdio:
      - каждый отвечает на `initialize` **своим** именем и своим `agentInfo`;
      - агент сервера открывает сессию и перечисляет её;
      - **магнит работает через агента**: клиент называет MCP-сервер в `session/new`, сервер
        его поднимает, сессия жива;
      - у веба свои режимы — свои роли
- [x] Проверка: `npm run check` — 178 файлов разобраны, `npm test` — 645 тестов, 644
      проходят, 1 пропущен (Windows: нет прав на файлы), 0 падений

### step-14 — Правки по живой проверке: агент говорит, но молчит

> **Повод:** пользователь попробовал `ai-serve acp` через расширение VSCode — и не увидел
> ничего: «словно даже в холостую шлёт запросы, но ничего даже не вижу».
> Проверка живым клиентом показала: агент **работал** и файлы создавал, но редактор не
> получал ни текста, ни вызовов инструментов.

- [x] **Ядро:** `src/server/agent.js` — новый метод `answer`: ответ на один промпт без
      прогона шины, **но с тем же стримом и теми же инструментами**. Агент шины умел
      только `start(run, frame)` — для прогона, а у протокола есть сессии и промпты
- [x] **Ядро:** `src/server/agent.js` — `ask()` принимает `onEvent`: события стрима идут и
      в шину, и наблюдателю (иначе редактор не видел бы ни текста, ни вызовов)
- [x] **Ядро:** `src/server/u2ai.js` — прогон **без владельца** (`openDirectRun`): у
      сессии протокола нет сокета, но инструменты идут через шину, и для этого нужен
      прогон. Без него был ответ «run is unknown or already finished»
- [x] **Ядро:** `src/server/u2ai.js` — **слушатель** прогона (`setDirectListener`,
      `answerDirectApproval`): права спрашиваются у клиента по протоколу, а не по кадру
      шины `approval.request` — у сессии нет сокета, которому можно отправить кадр
- [x] **Профиль:** `src/acp/profile-server.js` — ход идёт через `agent.answer`, а не через
      `createRoleAsk`: тот цикл не стримит и не публикует вызовы инструментов
- [x] **Профиль:** `src/acp/profile-server.js` — `bindClient`: профиль узнаёт, что умеет
      клиент, и как его спросить. Связывание позднее: сервер протокола создаётся после
      профиля
- [x] **Профиль:** `src/acp/profile-server.js` — решение клиента переводится в язык шины:
      `allow_once`→`yes`, `allow_always`→`always`, `reject_once`→`no`, `reject_always`→`abort`
- [x] **Протокол:** `src/acp/tools.js` — **направление `fs/*` было перевёрнуто**. По
      спецификации `fs/read_text_file` и `fs/write_text_file` — это методы **клиента**:
      агент спрашивает редактор (у него несохранённый буфер), а не наоборот. Теперь
      запрос уходит к клиенту через `ask`, и ответ читается
- [x] **Протокол:** `src/acp/server.js` — `fs/*` больше не обрабатываются как входящие
      методы: пришедший от клиента такой метод отвечает `-32601`
- [x] **Протокол:** `src/acp/server.js` — `resolve` вынесена в отдельную функцию: как
      метод объекта она была недоступна диспетчеру (`resolve is not defined`)
- [x] **Протокол:** `src/acp/server.js` — `ask` в публичном API: профиль спрашивает клиента
      через него
- [x] **CLI:** `src/tui/cli.js` — команда `acp` идёт **напрямую в этом процессе**, а не
      через воркер: воркер владеет обычным stdout и stderr, и framing протокола ломался
- [x] `test/acp.test.js` — 100 тестов (+3): ответ клиента без метода разбирается,
      сессия получает прогон шины, права идут через слушателя прогона
- [x] Проверка: `npm run check` — 178 файлов разобраны, `npm test` — 645 тестов, 644
      проходят, 1 пропущен, 0 падений; **живая проверка**: `index.html` и
      `styles/normalize.scss` созданы, вызовы инструментов и права видны клиенту
- [x] Вендоринг синхронизирован: `u2ai-webdev` и `u2ai-images` получили новые файлы
      протокола; тесты на хеши в обоих пакетах зелёные

### step-15 — Режимы работают, а агент уходит сам

> **Повод:** пользователь, 2026-12-04: агент ответил, но «оборвался» — «The limit of the
> turns is reached: 24». И режим в панели редактора не влиял на работу.

- [x] **Режимы были декорацией.** `ask`/`plan`/`code`/`auto` показывались в пикере, но не
      меняли ни инструменты, ни слова агента, ни бюджет ходов. Теперь каждый режим несёт:
      - **инструменты**: `ask` и `plan` видят только чтение, `code` и `auto` — всё;
      - **слова агента**: `MODE_INSTRUCTIONS` — в режиме `ask` агент прямо говорит, что
        не меняет ничего;
      - **бюджет ходов**: `ask` — 8, `plan` — 12, `code` и `auto` — 40
- [x] `src/acp/profile-server.js` — `serverMode(modeId)`: режим по имени; режим по умолчанию
      — **первый в списке**, то есть `code`: редактор пришёл работать, а не читать
- [x] `src/acp/session.js` — сессия помнит свой режим (`session.mode`) и начинает с первого
      режима системы
- [x] `src/server/agent.js` — `agent.answer` принимает `mode`, `instructions` и `maxTurns`:
      слова и бюджет ходов приходят из режима, а не из общей настройки
- [x] **Процесс не уходил сам.** Три причины:
      1. `session/close` не останавливал агента — добавлен `onEmpty`: когда последняя
         сессия закрыта, агент уходит (ответ уходит **первым**, иначе остановка убивает его);
      2. прогон шины держал процесс — сессия отпускает его через `onClose` →
         `hub.closeDirectRun`;
      3. **главное:** `input.resume()` держал event loop — поток в режиме flowing не даёт
         процессу уйти даже когда работа кончена. Транспорт теперь **отпускает** поток
         ввода при закрытии (`input.pause()`)
- [x] `src/cli.js` — агент останавливается и по `end`, и по `close` потока ввода
- [x] `test/acp.test.js` — 109 тестов (+4): режим режет инструменты, у каждого режима есть
      бюджет, режим по умолчанию — первый, закрытие последней сессии останавливает агента,
      закрытие одной из двух — нет, сессия отпускает прогон, транспорт отпускает поток
- [x] **Живая проверка жизни:** `initialize` → `session/new` → `session/prompt` →
      `session/close` → **процесс уходит сам с кодом 0**
- [x] Проверка: `npm run check` — 178 файлов разобраны, `npm test` — 654 теста, 653
      проходят, 1 пропущен, 0 падений; вендоринг синхронизирован

### step-16 — Субагент в цикле протокола

> **Повод:** субагент был подключён **только** в прогоне шины (`complete()`). В ходе
> протокола вызов падал с «the tool `subagent` is wired in the agent of the run».

- [x] `src/server/agent.js` — `answer()` обрабатывает `call.name === 'subagent'` так же,
      как `complete()`: через `subagentSpawner`. Отчёт субагента возвращается модели как
      вывод вызова
- [x] `src/server/agent.js` — события субагента (`subagent.start` / `subagent.status` /
      `subagent.done`) идут в наблюдателя: спавнер получает `notify`, который зовёт и
      шину, и наблюдателя
- [x] `src/agent/subagent.js` — события `subagent.start` и `subagent.done` несут
      **`childId`**: без него события ребёнка не связаны с его сессией
- [x] `src/agent/subagent.js` — **`childSignal`**: у ребёнка свой сигнал отмены, чтобы
      клиент мог отменить именно его, а не весь прогон
- [x] Тест: субагент в ходе протокола даёт отчёт модели, а не ошибку каталога

### step-17 — Дочерние сессии в протоколе

- [x] `src/acp/subagent.js` (общий, вендорится) — `createSubagentBridge`,
      `acpChildSessionId`: реестр детей, объявление, сообщения между сессиями, состояние,
      обновления ребёнка, ссылка на ребёнка в вызове инструмента
- [x] `src/acp/subagent.js` — **три правила протокола**:
      - **объявление идёт первым** — ничего не несёт id ребёнка до объявления;
      - **capability клиента проверяется** — в первой версии протокола агенту нельзя слать
        `subagent_update` клиенту без `subagents`; во второй версии правило ушло, и проверка
        снимается одной строкой;
      - **сообщение родителя — сообщение родителя**, а не пользователя
- [x] `src/acp/turn.js` — события `subagent.start` / `subagent.done` → объявление ребёнка,
      сообщение ему и его состояние (`idle` с причиной)
- [x] `src/acp/server.js` — `notify` принимает id сессии: обновления ребёнка идут с **его**
      id, и клиент показывает работу ребёнка отдельно
- [x] `src/acp/server.js` — `session/cancel` с id ребёнка отменяет **ребёнка**, а не
      родителя; `session/close` родителя убирает и его детей
- [x] `src/server/u2ai.js` — `cancelDirectRun`: отмена ребёнка гасит его воркер
- [x] `test/acp-subagent.test.js` — 13 тестов: объявление, четыре опции, capability клиента,
      сообщение ребёнку, «сначала объяви», состояние, обновление с id ребёнка, ссылка в
      вызове инструмента, отображение id дома, однократное объявление, отмена ребёнка
- [x] Проверка: `npm run check` — 180 файлов разобраны, `npm test` — 668 тестов, 667
      проходят, 1 пропущен, 0 падений; вендоринг синхронизирован

### step-18 — Проверка дома: делегирование видно клиенту

> **Повод:** субагент объявлялся, но живая проверка показала: у вызова инструмента **не было
> id** и **не было аргументов**, а `tool_call_update` приходил со статусом `pending`.
> Редактор не мог показать, что агент делает.

- [x] **Ядро:** `src/server/agent.js` — события вызова переименованы в `tool.call.start` /
      `tool.call.done` (как в протоколе); раньше было `tool.exec.*`, и адаптер их не слышал.
      Старые имена остаются в списке событий — расширение дома их читает
- [x] **Ядро:** `src/server/agent.js` — `runTool` публикует события **и** в шину, **и**
      наблюдателю: раньше наблюдатель их не получал, и адаптер протокола видел пустоту
- [x] **Ядро:** `src/server/agent.js` — `answer()` даёт правило делегирования
      (`subagentNote`) и каталог навыков: без него модель **не знала**, что работу можно
      отдать субагенту, и делала всё сама
- [x] **Ядро:** `src/openai/responses.js` — id вызова это **`item.id`**, а не `call_id`:
      `call_id` приходит только в финальном item и он другой, так начало и конец вызова
      не сходились бы
- [x] **Ядро:** `src/openai/responses.js` — `extractToolCalls` берёт вызовы из `items`, когда
      ответ собрался из потока и `output` в нём нет
- [x] **Ядро:** `src/openai/client.js` — поток дополняет ответ items'ами
- [x] **Ядро:** `src/cli.js` — модель агента и профиля разрешается через `resolveModelRef`:
      без неё субагент падал с «model configuration error: Mode '' not found»
- [x] **Протокол:** `src/acp/turn.js` — `acpRawInput`: аргументы вызова приходят текстом и
      читаются как json; `tool.args.done` дополняет уже объявленный вызов, а не начинает
      новый; повторное объявление того же вызова не создаёт второй карточки
- [x] `test/acp-subagent.test.js` — 15 тестов (+2): один вызов объявляется один раз,
      аргументы читаются как json
- [x] `test/agent.test.js` — тест событий вызова переведён на новое имя
- [x] **Живая проверка:** клиент видит `tool_call` с id и аргументами, `tool_call_update` со
      статусом, объявление ребёнка, его сообщение и его состояние
- [x] Проверка: `npm run check` — 180 файлов разобраны, `npm test` — 670 тестов, 669
      проходят, 1 пропущен, 0 падений; вендоринг синхронизирован

### step-19 — Вызов делегирования виден как обычный вызов

> **Повод:** в живой проверке вызов `subagent` не получал `tool_call_update` — ветка
> делегирования шла мимо `runTool`, и редактор видел вызов, который никогда не кончается.

- [x] `src/server/agent.js` — ветка `subagent` публикует `tool.call.start` и `tool.call.done`,
      как и любой другой вызов: делегирование видно в панели вызовов
- [x] `src/tools/tools.js` — описание `subagent` говорит прямо: список `files` **не должен
      быть пустым**, иначе hand-over отвергается. Модель передавала `files: []` и получала
      отказ
- [x] **Живая проверка с официальным SDK** (\`@agentclientprotocol/sdk@1.9.0\`): клиент видит
      \`tool_call\` с аргументами, \`tool_call_update\` со статусом, \`subagent_update\` с
      объявлением ребёнка, \`session_message\` с заданием ребёнку — и **субагент реально
      отработал**: \`list.md\` создан с правильным списком файлов
- [x] Проверка: \`npm run check\` — 180 файлов разобраны, \`npm test\` — 670 тестов, 669
      проходят, 1 пропущен, 0 падений

### step-20 — Мост: блок протокола → часть запроса модели

> **Повод:** ACP-блок картинки `{type: 'image', mimeType, data}` и часть запроса модели
> `{type: 'input_image', image_url: 'data:…'}` — разные языки. Мост не был построен, и
> картинка из редактора до модели не доходила.

- [x] **Протокол:** `src/acp/protocol.js` — `acpInputPart` и `acpInputParts`: блок клиента
      становится частью модели. Картинка → `input_image` с data URL, ресурс с текстом →
      `input_text`, ресурс с байтами → `input_file`, ссылка на ресурс → слова
- [x] **Протокол:** тип картинки берётся **по байтам**, а не по claim клиента: картинка,
      пришедшая как `application/octet-stream`, всё равно картинка
- [x] **Протокол:** битые данные (не base64) не роняют ход — блок просто уходит
- [x] **Протокол:** `src/acp/turn.js` — `acpPromptText` отдаёт части **в форме модели**;
      слова промпта по-прежнему называют картинку
- [x] `test/acp.test.js` — 8 тестов: форма частей, картинка → `input_image`, тип по байтам,
      битые данные, ресурс с байтами, ресурс с картинкой, ссылка → слова, порядок

### step-21 — Агент сервера отдаёт картинку модели

> **Повод:** `answer()` **игнорировал** `parts` из протокола: запрос нёс только текст.

- [x] `src/server/agent.js` — `answer()` принимает `parts` и кладёт их в сообщение
      пользователя: картинка едет как `input_image`, а base64 не едет в тексте
- [x] `test/acp-vision.test.js` — перехват тела запроса: картинка в теле, base64 не в тексте

### step-22 — Слова дома о картинках и инструмент `view_image`

- [x] `src/shared/vision.js` — три правила: data URL — это картинка, и она уже приложена;
      чтобы посмотреть картинку проекта, надо попросить её байты как data URL; вложение
      **не обязательно** — если картинка на диске, её data URL достаточно
- [x] `src/shared/vision.js` подключён к `AGENT_INSTRUCTIONS`, `RUN_INSTRUCTIONS`,
      `CHAT_INSTRUCTIONS` в `src/server/agent.js`
- [x] `src/tools/tools.js` — инструмент `view_image`: смотрит картинку проекта и отдаёт её
      байты как data URL. Тип — по байтам
- [x] `src/shared/data-urls.js` — `isTextBytes` добавлен (был только в webdev): файлы
      вендоренного слоя выровнены
- [x] `test/acp-vision.test.js` — 7 тестов: слова дома, инструмент в каталоге, data URL в
      ответе, вырезание в картинку, доступ только внутри корня, картинка в теле запроса
- [x] `test/filesystem.test.js` — число инструментов: 17 → 18
- [x] README (EN) — раздел «The pictures»: три пути картинки к модели и команда
      `ai-image b64`

### step-27 — Живая проверка: модель действительно видит картинку

> **Повод:** протокол проходил все тесты и **ломался вживую** — в третий раз. Живая
> проверка нашла три поломки, которых тесты не видели.

- [x] **Двойной мост.** `turn.js` отдаёт части уже в форме модели, а профиль мостил
      их **ещё раз** — и второй мост не находил блока протокола и **выбрасывал
      картинку**. Мост стал **идемпотентным**: часть в форме модели проходит как есть
- [x] `test/acp.test.js` — тест на идемпотентность моста
- [x] **Живая проверка (официальный SDK `@agentclientprotocol/sdk@1.9.0`):**
      - тот же вопрос **без** картинки → «Red» (модель угадала);
      - тот же вопрос **с** картинкой → **«Blue»** (модель увидела)
- [x] **Живая проверка второго пути:** агент смотрит картинку проекта инструментом
      `view_image` → **«Blue»**
- [x] **Живая проверка третьего пути:** модель сама берёт байты командой
      `ai-image b64` → **«Blue»** — вложение от пользователя не нужно
- [x] Проверка: `npm run check` — 182 файла разобраны, `npm test` — 686 тестов, 685
      проходят, 1 пропущен, 0 падений

### step-28 — `session/load`: сессия читается с диска

> **Повод:** `session/load` был объявлен в `ACP_METHODS`, но в `server.js` его не было, а
> `loadSession: false` означало, что клиент не должен его звать. История при этом
> **уже писалась** — `.ai/tmp/<id>/history.jsonl`.

- [x] `src/acp/house.js` — `readHistory(session)` и `readState(session)`: закон проекта
      теперь знает **оба** конца истории. Битая строка — пропускается, не роняет
- [x] `src/acp/session.js` — `load(sessionId, request)`: сессия поднимается с диска; новые
      опции `restore` и `readHistory`
- [x] `src/acp/server.js` — метод `session/load`: история **реплеится** через
      `session/update` (`user_message_chunk` и `agent_message_chunk`)
- [x] `src/acp/protocol.js` — `acpReplayContent(part)`: часть модели → блок протокола
      (картинка возвращается как картинка)
- [x] `src/acp/server.js` — `initialize`: `loadSession: true`, `sessionCapabilities.resume`
- [x] **Сессия без следа на диске — неизвестная:** клиент получает `-32002`, а не пустоту
- [x] `src/acp/house.js` — вендорен: закон проекта один для всех систем дома. Подпись
      контракта приходит **снаружи** (`signRun` есть только у сервера шины)
- [x] `test/acp-sessions.test.js` — 5 тестов: возврат с историей, resume без реплея,
      неизвестная сессия, битая строка, возврат картинки
- [x] `test/acp.test.js` — `loadSession: true`, дом без подписи не ломается

### step-29 — steering: ввод оператора посреди работы

> **Повод:** канал оператора в `u2ai-server` был **мёртвым**: `takeSteering()` не вызывал
> никто — слова копились и не читались. В протоколе способа не было вовсе.

- [x] `src/acp/server.js` — `session/prompt` **без id** — это уведомление, и оно несёт
      слова оператора
- [x] `src/acp/session.js` — `pushInput` / `takeInput`: очередь ввода сессии
- [x] `src/acp/server.js` → `src/acp/turn.js` → `src/acp/profile-server.js` →
      `src/server/agent.js` — слова доходят до агента
- [x] `src/server/agent.js` — агент забирает слова **между ходами** и кладёт их в запрос
      модели как слова пользователя (`## The operator says`)
- [x] `test/acp-steering.test.js` — 3 теста: слова ждут следующего хода, очередь, пустые
      слова не хранятся

### step-30 — режим `chat`: болтовня без работы

- [x] `src/acp/profile-server.js` — режим `chat`: **ни одного инструмента**, свои слова,
      маленький бюджет ходов
- [x] `src/acp/protocol.js` — `ACP_MODE_KINDS` знает `chat`
- [x] `test/acp-chat.test.js` — 4 теста: режим настоящий, инструментов нет, остальные режимы
      не сломаны

### step-31 — slash-команды

- [x] `src/acp/protocol.js` — `ACP_COMMANDS` и `acpCommandOf(text)`: команды дома
      (`help`, `modes`, `tools`, `status`)
- [x] `src/acp/server.js` — при `session/new` агент шлёт `available_commands_update`
- [x] `src/acp/server.js` — команда отвечает **сама**, модель не зовётся
- [x] `src/acp/profile.js` — профиль может принести свои команды
- [x] `test/acp-commands.test.js` — 5 тестов: разбор команды, объявление, ответ без модели

### step-32 — SVG в base64: отдельный блок в запросе

> **Повод:** SVG уходил как `input_file` с base64 — модель получала стену букв и **не
> получала документ**. A model cannot draw from an SVG given as an image anyway.

- [x] `src/shared/data-urls.js` — `sniffType` даёт SVG `kind: 'text'`
- [x] `src/shared/data-urls.js` — `assetPart`: SVG едет как `input_text` с **самим
      документом** и пометкой «the vector document (SVG)»
- [x] `test/data-urls.test.js` — SVG как текст, SVG отдельным блоком в запросе

### step-33 — де-дупликация base64

> **Повод:** 2 одинаковые картинки → 2 одинаковых `input_image`. Плюс баг: имена ассетов
> **коллизировали** (`data-1.png` дважды — счётчик начинался с нуля в каждом item).

- [x] `src/shared/data-urls.js` — ключ одинаковых — **хэш байтов** (sha256), а не
      написание data URL
- [x] `src/shared/data-urls.js` — повтор становится ссылкой: `[… — the same one again]`
- [x] `src/shared/data-urls.js` — карта одинаковых общая для всей беседы, счётчик имён
      сквозной
- [x] `test/data-urls.test.js` — 6 тестов: одинаковые, разные, между item'ами, имена

### step-34 — заглушки для мусора

> **Повод:** шрифт в base64, inline source-map и кусок CSS попадали в запрос **как текст**
> — мусор, забивающий контекст и поднимающий цену.

- [x] `src/shared/data-urls.js` — `isNoise`: `font/*`, source-map (JSON с `sources` и
      `mappings`), `text/css`
- [x] `src/shared/data-urls.js` — `noiseNote`: короткая заметка вместо payload
- [x] `test/data-urls.test.js` — 4 теста: шрифт, source-map, обычный JSON (не мусор),
      картинка (не мусор)

### step-35 — предел размера актива

- [x] `src/shared/data-urls.js` — `MAX_ASSET_BYTES` (4 МБ): слишком большой актив
      заменяется заметкой с именем и размером
- [x] `src/openai/responses.js` — предел применяется к запросу
- [x] `test/data-urls.test.js` — 2 теста: большой актив убран, малый идёт целиком

---

## 4. Правила работы

1. Каждый шаг — отдельный коммит с сообщением `step-N: <что сделано>`; в этом же коммите
   галочки соответствующего шага в `planned.md` отмечаются.
2. Пуш не делаем: remote настроен, но репозиторий остаётся локальным.
3. Тексты CLI и README — на английском; сообщения валидации конфига — на русском
   (как в `u2ai-decomposer`, `u2ai-images`, `u2ai-measurer`).
4. Файлы, портированные из монолита, помечаются тегом `@ai.hint legacy-0.2`.
5. Протокол `ai-serve` — обратно совместимый с текущим `ai serve`: те же кадры, тот же
   `serve.json`, тот же порт и токен. Расширение VSCode не правится без необходимости.
6. MCP-сервер — приоритет v0.3: он появляется раньше шины и не зависит от неё.
7. Безопасность: `serve.json` в режиме `0600`, токен генерируется сервером, доступ
   к FS ограничен корнем задачи, запись и терминал требуют подтверждения.
8. Удалённый доступ, SSH и transfer не попадают в v0.3 — это поздние этапы выше.

### The wait for a tool is renewable, and a late answer is quiet (2026-12-21)

- [x] `src/shared/protocol.js` — `FRAME_TYPES` + `tool.progress`; комментарий к
      `TOOL_REQUEST_TIMEOUT_MS`: ожидание держателя продлевается прогрессом.
- [x] `src/shared/decoder.js` — `validateFrame` принимает `tool.progress` (нужен `requestId`).
- [x] `src/server/u2ai.js` — `settled` (ограниченный по размеру и TTL, 10 мин):
      `rememberSettled` / `isSettled`; `requestTool` и `callClientTool` продлевают таймер
      по `tool.progress` (`touch`), `toolProgress`; `toolResult` и `control` игнорируют
      поздний ответ для уже закрытого id (чужой id по-прежнему `bad_request`).
- [x] `test/processing.test.js` — 3 теста: `tool.progress` продлевает ожидание, поздний
      `tool.result` для закрытого запроса тихий, поздний `approve` после конца прогона тихий.
- [x] README (EN): «The wait of the server for a tool».

### The stronger write: an escalated back request and the context of the write (2026-12-21)

> **Повод:** фазная запись писала сложный файл той же моделью, что и весь прогон, и без
> контекста: узкий запрос видел только файл (или его кусок) и `prompt` главного агента —
> ни задачи, ни шага плана, ни правил проекта, ни соседних файлов, с которыми новый код
> обязан совпасть.

- [x] `src/config/defaults.js`, `validate.js` — раздел `write`: `escalate`, `model`, `effort`,
      `complexKinds`, `complexLines`, `complexWords`, `context`, `contextFiles`, `contextBytes`;
      стартовый конфиг несёт раздел; валидация с русскими сообщениями.
- [x] `src/agent/back-request.js` — `strongerModelFor` (следующий член семейства `modelFamilies`
      в стиле имени модели прогона: `gpt-6.1-terra` → `gpt-6.2-sol`, `openai/...` остаётся
      `openai/...`; `write.model` перекрывает), `hardnessOfWrite` (вид файла + длина или слова
      сложности), `writeModelFor` (`model: "stronger"` / конкретный id / авто-эскалация /
      отключение `write.escalate`), `writeContextOf`; `write_ready` принимает `model` и
      `context`; `runBackRequest` получает `runModel`, `task`, `planStep`, `recentChanges`,
      возвращает `model`, `escalated`, `contextFiles`; `backRequestAnswer` называет модель.
- [x] `src/agent/write-context.js` (новый) — `collectWriteContext`: задача прогона, шаг плана,
      слова главного агента, `AGENTS.md`, связанные файлы (импорты `@use`/`import`/`src`,
      соседи по имени без расширения, файлы рядом, ссылающиеся на цель, например разметка
      для стилей), изменённые в прогоне файлы; всё читается через `resolveInside`, секреты и
      бинарные файлы отбрасываются, размер ограничен.
- [x] `src/server/agent.js` — `writeGate` выбирает модель (`writeModelFor`), усилие
      (`backRequestEffort`: `write.effort`, иначе усилие прогона, а для эскалации не `none`,
      а минимум `low`), передаёт контекст (задача кадра, активный шаг плана, `state.changedFiles`),
      события `back.request`/`back.result` несут `model`, `escalated`, `reason`, `contextFiles`;
      ответ гейта говорит, какая модель писала.
- [x] `test/write-gate.test.js` — 6 новых тестов: `backRequestOf` читает `model`/`context`;
      сильнее модель семейства в обоих стилях имени; эскалация по длине/словам/явному запросу и
      её отключение; контекст (задача, шаг, правила, импорты, соседи, вызывающие файлы);
      `runBackRequest` шлёт контекст и сообщает модель; гейт сам эскалирует для длинного SCSS и
      по `model: "stronger"` (остальной прогон остаётся на своей модели).
- [x] Проверено вживую на **epicai** (не routerai): `gpt-6.1-terra` → `gpt-6.2-sol` для
      `_hero.scss` (86 строк), в запрос ушли задача, контекст, `AGENTS.md`, `main.scss` и
      `Hero.astro`; ответ модели применился патчем.
- [x] Расширение (`src/agent/protocol.mjs`, `index.mjs`) — `write`-сообщение несёт `model`,
      `escalated`, `reason`; `test/agent.test.js` проверяет маппинг.
- [x] README (EN): «The stronger write (phased write, escalation)».
