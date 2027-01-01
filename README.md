# @u2ai/server

The agent service of the Universal-AI family: an MCP server with the tools of an agent,
a WebSocket bus for editor extensions, a completion bridge for the tab-autocomplete and a
client for the outside MCP servers.

The binary is `ai-serve`. Node.js 26 or newer, ESM, no SDK: the transport of the model is
the global `fetch` of Node, and the WebSocket server is written by hand.

```bash
npm install -g @u2ai/server
ai-serve --help
```

---

## What is inside

| Part | What it does |
|---|---|
| The bus (`src/server/u2ai.js`) | A WebSocket server on `127.0.0.1`: the frames of the protocol `ai-serve`, the runs, the approvals, the questions, the tools held by a client. |
| The HTTP part (`src/server/http.js`) | The routes `/health`, `/v1/tools`, `/v1/serves`, `/v1/complete`, `/v1/structure` on the same port and with the same token. |
| The MCP server (`src/server/mcp.js`) | JSON-RPC 2.0 without an SDK: `initialize`, `tools/list`, `tools/call`, `resources/list`, `resources/read`, `prompts/list`, `prompts/get`. Stdio or HTTP. |
| The ACP agent (`src/acp/*`) | The Agent Client Protocol: `initialize`, `session/new`, `session/prompt`, `session/cancel`, `session/request_permission`, `session/list`, `session/close`. Stdio, for any editor. |
| The stdio transports (`src/server/stdio.js`, `src/client/stdio.js`) | The line of JSON that goes in and the line of JSON that comes out: the server of the package and the child process of an outside server. |
| The tools (`src/tools/*`) | The catalog of the agent: the filesystem, the terminal, the map of the workspace, the suggestions, the eye (the screenshot of the page), the pictures (the `ai-image` CLI of the house), the hand-over to a sub-agent, the web standard (`web_rules`, `web_guidance`, `web_setup`, `web_check`). |
| The roles (`src/roles/*`) | The loop of the agent: the analyzer, the director, the executor, the tooler, the suggester. |
| The sub-agents (`src/agent/subagent.js`) | The hand-over of a bounded task to a separate worker — a thread or a process — that inherits the role, the tools, the rights and the API data of the run. |
| The OpenAI layer (`src/openai/*`) | The Responses API first, the Chat Completions as the fallback, the rotation of the backends with the retries. |
| The client (`src/client/*`) | The MCP client (stdio and HTTP) and the proxy of the outside services. |
| The completion (`src/agent/autocomplete.js`) | The window of the document, the prompt of the completion and the clean-up of the insertion. |

---

## Commands

| Command | What it does |
|---|---|
| `ai-serve serve [--port n]` | Run the bus, the HTTP part and the MCP endpoint. Writes `~/.ai-serve/serve.json`. |
| `ai-serve mcp [--stdio\|--http] [--port n]` | Run the MCP server only: stdio by default, HTTP with `--http`. |
| `ai-serve acp` | Run the Agent Client Protocol agent: stdio, for an editor. |
| `ai-serve tools [--json]` | The list of the tools of the package: the name, the category, the risk, the description. |
| `ai-serve skills [--json]` | The list of the installed Agent Skills of the project and the user. |
| `ai-serve agent "<task>" [--cwd dir] [--role name]` | A one-off task as an AI agent. Without a role the agent analyzes, plans and does the work. |
| `ai-serve agent [--cwd dir] [-m id]` | In a terminal, without a task: the agent of the terminal. It waits for the first task or command at the operator line. |
| `ai-serve complete --file <path> --line <n>` | A one-off completion for the file and the line. The answer is the text to insert. |
| `ai-serve services [list\|add\|add-mcp\|remove]` | The outside services: their state, their addresses, their tokens. |
| `ai-serve config` | The resolved configuration, with the secrets shortened. |
| `ai-serve doctor` | The check of the environment: Node.js, the home directory, the configuration, the key, the port, the services. |
| `ai-serve status` | The running server: its address and its token. An editor on another machine needs both. |
| `ai-serve pm2 <start\|stop\|restart\|status\|logs\|delete\|save\|ecosystem>` | The server as a service of the machine, kept alive by PM2. |
| `ai-serve serve [--port n] [--host addr]` | The address to listen on: `127.0.0.1` by default, another interface for another machine. |

The exit codes are `0` (done), `1` (a failure), `2` (a usage error) and `130` (interrupted).

### The shell of the service

In a terminal, `ai-serve` opens the graphical dashboard of the house: the commands of the
service, the addresses it listens on, the live log of the runs and the operator line. The
service itself is the internal worker `ai-serve-worker`: it owns the ordinary stdout and
stderr and talks to the shell over a versioned IPC protocol.

```bash
ai-serve serve            # the dashboard of the running service
ai-serve serve --headless # the worker alone: the machine output stays the same
ai-serve serve --json     # one json object per line on stdout
```

The events of the runs are shown in the dashboard as they happen: the tools the agent calls,
the answers of the model, the questions and the warnings. The signal of the shell reaches the
worker, so the service does not stay alive when the shell that started it is gone.

### The agent of the terminal

`ai-serve agent` **without a task** is another way to the agent — the way of the operator who
has a terminal and no editor open:

```bash
ai-serve agent            # in a terminal: the agent waits at the operator line
```

The shell opens and **nothing runs**: no run, no request to the model, until a line is typed.
A line is a task or a command.

```bash
text                 the next task of the agent — it becomes a run of the agent behind the bus
/mode <id>           ask | plan | code | auto | chat — the tools of the agent and its budget of the turns
/model <id>          the model of the next runs; "default" is the model of the house
/approve <mode>      ask | read | write | all — how much is asked before a tool runs
/new                 a new dialog: the agent forgets the questions and the answers of the old one
/help, /quit         the commands of the session
```

The left pane of the dashboard is the dialog — the tasks and the answers, the newest at the
bottom; the right pane is the live log of the tools; the thought of the model streams above the
operator line, and `Shift+↑/↓` scrolls it back.

Every task is a run of the same agent the extension of the house gets over the WebSocket — the
same tools, the same rights, the same memory of the dialog. The session is a client of the bus
that lives in the memory of the worker: nothing is listened on, no port is taken and
`serve.json` is not written, so the session works next to a running service and without one.
When the run ends the session waits again, and the next task continues the dialog.

The rights start where the gate of the editor starts: the reading goes free, and a write or a
command asks the operator. The answer is `yes`, `no`, `always` (the tool is remembered for the
session) or `abort` (the run stops too). A line typed while the agent works is taken when the
run ends; `Ctrl+C` stops the run at once and leaves the session waiting, and `/quit` leaves the
session. Without a terminal — a pipe, a redirect, `--json`, `--headless` — there is nobody to
type the task, and the command without a task is a usage error as before.

### Examples

```bash
ai-serve doctor                       # is the environment ready?
ai-serve tools --json | head -20      # what can the agent do?
ai-serve serve --port 8765            # the bus, the HTTP part and the MCP endpoint

ai-serve agent "name the entry points of this project" --cwd .
ai-serve agent "find the slow tests" --role analyzer
ai-serve agent --cwd .        # the agent of the terminal: it waits for the first task
ai-serve complete --file src/index.js --line 42 --language js

ai-serve services add other --url ws://127.0.0.1:9000 --token <token>
ai-serve services add-mcp files --command node --arg server.js
ai-serve services
```

---

## The home directory

Everything the service owns lives in `~/.ai-serve` (the environment variable `AI_SERVE_HOME`
moves it):

| Path | What it is |
|---|---|
| `~/.ai-serve/config.json` | The configuration. |
| `~/.ai-serve/mcp.json` | The outside MCP servers. |
| `~/.ai-serve/skills/` | The skill packs of the roles. |
| `~/.ai-serve/logs/` | The logs. |
| `~/.ai-serve/tmp/` | The state of the runs: one directory per run. |
| `~/.ai-serve/serve.json` | The address of the running server. Written by the server, mode `0600`, removed when the server stops. |

The layout of the home is described in one place — `homeLayout()` in `src/config/paths.js` — and
every path of it has its own function: `homeConfigFile`, `homeMcpFile`, `homeSkillsDir`,
`homeLogsDir`, `homeTmpDir`, `homeRunDir`, `serveFile`. Nothing guesses where a file of the
service lies.

### The contract of `serve.json`

The file is the address of the running server. A client reads it, checks the pid, and
connects. The old fields are still there — a client of the version 0.2 keeps working — and
the new ones name the parts of the server:

| Field | What it is |
|---|---|
| `pid` | The process of the server. A client checks it before it connects. |
| `url` | The WebSocket of the bus: `ws://127.0.0.1:<port>`. |
| `token` | The secret of the server. The client sends it in the `hello` frame. |
| `httpURL` | The root of the HTTP part. |
| `complete` | The route of the completion: `<httpURL>/v1/complete`. |
| `structure` | The route of the structure: `<httpURL>/v1/structure`. |
| `completeWs` | The WebSocket of the completion: `<url>/v1/complete`. |
| `mcp` | The endpoint of the MCP server: `<httpURL>/mcp`, or `null` when there is none. |
| `protocol` | The version of the protocol of the bus. |
| `startedAt` | When the server started. |

---

## The house of the project

The home of the service is the state of the service. The house of a project is the state of the
work: every project has one directory of its own, `.ai/`, and everything a run makes that is not
the product itself lives there, and nowhere else.

```
.ai/
  tmp/<run-id>/     the state of the run: what it was, what it changed
  assets/           the assets of the house
  logs/             the logs of the house
  manifest.json     the contract of the project: what every system made and where it lies
```

The state of a run dies with the run: a new run never reads the state of the old one. The
`ai-serve agent` command and every run of the bus leave the state of the run in
`.ai/tmp/<run-id>/run.json`.

The product stays where the user expects it — the files the agent writes stay in the project —
and the house keeps the state and the contract.

The contract is how the systems of the house find each other: the webdev, the measurer, the
decomposer, the images and the server sign the same file, and every system owns its own part of
it. The server signs the files its run wrote:

```json
{
  "manifestVersion": 1,
  "updatedAt": "2026-11-15T03:41:02.113Z",
  "systems": {
    "server": {
      "delivery": ".",
      "artifacts": {
        "changes": ["src/app.js", "README.md"]
      },
      "updatedAt": "2026-11-15T03:40:58.002Z"
    }
  }
}
```

The paths are relative to the project and with forward slashes: the contract is read on another
machine and another system, and the path has to mean the same thing there. A system that cannot
sign the contract warns and goes on — the contract is a hint, not a reason to fail.

The files of the house are written whole: the bytes go to a file next to the target and the
target is replaced by a rename. A reader never sees half of a file, and a run that dies in the
middle leaves the old file and not a broken one. The write of the tools and the write of the
access layer are atomic too.

---

## The configuration

The configuration files (`config.json` and `mcp.json`) are read as JSON5/JSON6 through
`lossless-json5` and `lossless-json6`: comments, unquoted keys, trailing commas, JSON6 numbers
and lossless values are accepted, and files are written back as strict pretty JSON.

The order of the sources: the defaults, then `~/.ai-serve/config.json`, then the file of
`--config`, then the environment, then the flags of the CLI.

```json
{
  "model": "minimax/minimax-m3.1-flash",
  "reasoning": { "effort": "medium", "summary": "auto" },
  "backends": [
    { "baseURL": "https://routerai.ru/api/v1", "env": "ROUTERAI_API_KEY" },
    { "baseURL": "https://api.proxyapi.ru/v1", "env": "PROXYAPI_API_KEY" }
  ],
  "server": { "host": "127.0.0.1", "port": 0, "approve": "ask" },
  "tools": { "allowWrite": true, "allowTerminal": true, "browser": true },
  "browser": { "engine": "auto", "viewport": { "width": 1440, "height": 900 } },
  "completion": { "enabled": true, "model": "group:small", "maxConcurrent": 4, "timeoutMs": 30000 },
  "completionBackends": [],
  "mcp": { "enabled": true, "transport": "stdio" },
  "roles": {
    "default": { "model": null, "effort": null },
    "executor": { "instructions": "Read before you write." }
  }
}
```

`approve` is the question of the server before it runs a tool: `ask` (every time), `read`,
`write` or `all`. `tools.allowWrite: false` makes the service read-only,
`tools.allowTerminal: false` turns the terminal off.

The completion bridge (`completion`) is bounded so a storm of tab-completion requests or a
slow/failed network cannot take the server down: `maxConcurrent` limits the requests that
run at once (4 by default; the rest get an empty text), `timeoutMs` aborts one request that
takes too long (30 s by default), and a failed request — a refusal of the API, a network
error or a crash of the completion thread — answers with an empty text instead of throwing.
`completion.enabled: false` turns the bridge off. The WebSocket and HTTP completion sockets
abort their requests when the editor cancels them or goes away.

The ghost text may live on **another gateway than the agent**: a local model server, another
account of the same provider, a proxy of the office. `completionBackends` names those
hosts and their keys — the same shape as the list of the house
(`{ baseURL, apiKey?, env?, headers?, body?, supports? }`), and the key may live in the
environment: the entry names the variable in `env`. An empty list (the default) means the
hosts of the house answer the ghost text too. The hosts of the completion are used as they
are: a local server needs no key at all, and a list that is named wins over the list of the
house — the ghost text goes where the operator told it to go.

```json
"completion": { "model": "deepseek/deepseek-v4.1-flash" },
"completionBackends": [
  { "baseURL": "http://127.0.0.1:11434/v1", "apiKey": "local-key" },
  { "baseURL": "https://routerai.ru/api/v1", "env": "ROUTERAI_API_KEY" }
]
```

### The stronger write (phased write, escalation)

A run with writing tools is gated: `write_ready` (alias `ready_write`) opens the writing
tools for the next turn and, with `path` + `prompt`, makes a **back request** — a narrow
model call without tools that writes the whole new file or answers a patch (`@@ from-to @@`
hunks or a unified diff; an existing file is always patched, and the file on the disk must
still be the one the model was shown — a changed file is not overwritten).

The narrow write may be answered by a **stronger model than the run**:

- `write_ready` accepts `model: "stronger"` (the next member of the family of the run model:
  `openai/gpt-6.1-terra` → `openai/gpt-6.2-sol`; the naming style of the run model is kept —
  a gateway with bare ids gets `gpt-6.2-sol`) or a concrete model id for that one write;
- `write.escalate` (default `true`) lets the server pick the stronger model by itself for a
  hard write: a file of one of `write.complexKinds` at least `write.complexLines` lines long,
  or a prompt/purpose naming one of `write.complexWords`;
- `write.model` pins the model of the stronger write (`null` = the family ladder), `write.effort`
  pins its effort (`null` = the effort of the run; an escalated write does not take `none`,
  it gets at least `low` when the run is on `none`);
- the rest of the run stays on its own model; the event `back.request` / `back.result` names
  the `model`, `escalated` and `reason`.

`write_ready` also accepts `context` — what the writer must know about the place and cannot
see in the file. The server adds, with `write.context` (default `true`): the task of the
run, the active step of the plan, the rules of the project (`AGENTS.md`), the related files
(the imports of the file, its siblings by base name, and the files around that reference
it — the markup of a stylesheet, the entry that imports a module) and the files already
changed in the run (`write.contextFiles`, `write.contextBytes`).

```json
"write": {
  "escalate": true,
  "model": null,
  "effort": null,
  "complexKinds": ["scss", "sass", "css", "less", "svelte", "vue", "astro", "tsx", "jsx"],
  "complexLines": 80,
  "complexWords": ["complex", "refactor", "rewrite", "migrate", "animation", "grid", "layout"],
  "context": true,
  "contextFiles": 4,
  "contextBytes": 12000
}
```

The gateway switches of the model (`structuredOutputs`, `includeReasoning`, `toolChoice`,
`parallelToolCalls`) are on by default: RouterAI names `structured_outputs` and
`include_reasoning` among the parameters of the model, and the reasoning text reaches the
panel and the log through `include_reasoning`. `toolChoice` and `parallelToolCalls` are sent
only when a turn has tools. A host that refuses a field by name loses the field and the call
is repeated once.

The strings of the configuration understand the placeholders `{{env:NAME}}` and
`{{file:path}}`.

### The models of the house

The profiles of the text models are tuned by the cards of the gateway (RouterAI, November 2026)
and by the live answers of it. The window and the output cap of the house are the same for every
model — the context of the agent is bounded by the service, not by the card of the model:

| Model | Window | Output | Ceiling | Ladder |
|---|---|---|---|---|
| `minimax/minimax-m3.1-flash` | 256K | 32K | `high` | `low`, `medium`, `high` |
| `google/gemini-4-hydrogen` | 256K | 32K | `xhigh` | `low`, `medium`, `high`, `xhigh` |
| `moonshotai/kimi-k3.1-pro` | 256K | 32K | `medium` | `none`, `low`, `medium` |

The Gemini 4 Hydrogen is the alternative to the Kimi: it takes the effort up to `xhigh`, so a
role that has to think hard is not cut short. The card of the vendor names the four levels of
its effort and has no `none`, so the reasoning off is raised to `low`. The Kimi K3.1 Pro takes
the reasoning off without a refusal and answers in a fraction of the time, so `none` stays on
its ladder — the levels above `medium` cost the same seconds, and `medium` is its ceiling.

When a model refuses, the next one of the chain answers instead. The chain of the house is the
Kimi: it is the fallback of the Gemini and of every other model — the two never stand in the
same chain.

```json
{
  "fallback": {
    "enabled": true,
    "models": {
      "google/gemini-4-hydrogen": ["moonshotai/kimi-k3.1-pro", "moonshotai/kimi-k3", "openai/gpt-5.1"],
      "minimax/minimax-m3.1-flash": ["moonshotai/kimi-k3.1-pro", "moonshotai/kimi-k3", "openai/gpt-5.1"],
      "*": ["moonshotai/kimi-k3.1-pro", "moonshotai/kimi-k3", "openai/gpt-5.1"]
    }
  }
}
```

The key `*` is the chain of every model that has no chain of its own. `fallback.enabled: false`
turns the chain off.

### The families and the groups of models

A model may be named in the configuration by a family of models or by a group of them.

A family is a named list of interchangeable models, from the cheapest to the most expensive.
The run answers with the cheapest member of the family that takes the effort of the role, and
the rest of the list is the ladder of the budget: when the model of the family refuses, the
next member answers in its place.

```json
{
  "modelFamilies": {
    "gpt": ["openai/gpt-6.1-terra", "openai/gpt-6.2-sol"],
    "gemini": ["google/gemini-4-hydrogen", "google/gemini-4-neon"],
    "claude": ["anthropic/claude-haiku-5.5", "anthropic/claude-sonnet-5.5"],
    "deepseek": ["deepseek/deepseek-v4.1-flash-1214"]
  }
}
```

The `deepseek` family is a model of the **agent**: `deepseek/deepseek-v4.1-flash-1214` is the
snapshot of the DeepSeek V4.1 Flash of the 14th of December 2026 — the card names the coding
agents and the parallel calls of the tools. The snapshot takes the reasoning off without a
refusal, so the completion may name it too: it is the cheaper of the two DeepSeek. The two
names differ by the date, and they are two models — `deepseek/deepseek-v4.1-flash` stays the
model of the completion by default.

A group is a named list of models of one kind — the small and the budget models of the house.
The members of a group are peers: the one that fits the work answers. A member may name the
limit of the context it is trusted with (`maxContext`, in tokens): the member is not asked when
the context of the role is bigger than the limit.

```json
{
  "modelGroups": {
    "small": [
      { "model": "openai/gpt-6-luna" },
      { "model": "anthropic/claude-haiku-5.5", "maxContext": 100000 },
      { "model": "google/gemini-3.8-flash" },
      { "model": "minimax/minimax-m3.1-flash" },
      { "model": "z-ai/glm-5.3-flashx" },
      { "model": "deepseek/deepseek-v4.1-flash" },
      { "model": "deepseek/deepseek-v4.1-flash-1214" },
      { "model": "qwen/qwen4-35b-a3b" }
    ]
  }
}
```

A family is named with the prefix `family:` and a group with the prefix `group:` — in the
model of the run, in the model of a role, in the model of the completion:

```json
{
  "model": "minimax/minimax-m3.1-flash",
  "completion": { "model": "group:small" },
  "roles": { "suggester": { "model": "group:small" } }
}
```

The small actions of the service answer on the group of the small models: the tab-completion
of the editor and the role `suggester` are two of them. The other members of the group are the
peers of the one that answered: when the model of the group refuses, the next member of the
group answers in its place.

The list of a family is also a ranking: a path of the ranks says where in its family a role
answers — the first place of the path, and the next one when its work is done:

```json
{
  "house": {
    "ranks": { "roles": { "suggester": [1, 0] } }
  }
}
```

### The environment

| Name | What it sets |
|---|---|
| `AI_SERVE_HOME` | The home directory of the service. |
| `AI_SERVE_CONFIG` | The file of the configuration. |
| `AI_SERVE_MODEL` (or `AI_MODEL`, `OPENAI_MODEL`) | The model of the agent. |
| `AI_SERVE_BASE_URL` (or `OPENAI_BASE_URL`) | The endpoint of the API. |
| `AI_SERVE_API_KEY` (or `OPENAI_API_KEY`) | The key of the API. |
| `AI_SERVE_EFFORT` | The effort of the reasoning: `minimal`, `low`, `medium`, `high`. |
| `AI_SERVE_RETRIES`, `AI_SERVE_TIMEOUT_MS`, `AI_SERVE_MAX_TURNS` | The limits of the requests and of the loop of the agent. |
| `AI_SERVE_BACKENDS` | The list of the backends as a JSON array. |
| `AI_SERVE_PORT`, `AI_SERVE_HOST`, `AI_SERVE_APPROVE` | The port, the interface and the question of the server. |
| `AI_SERVE_COMPLETION`, `AI_SERVE_MCP`, `AI_SERVE_MCP_TRANSPORT` | The switches of the completion bridge and of the MCP server. |
| `AI_SERVE_COMPLETION_BASE_URL`, `AI_SERVE_COMPLETION_API_KEY` | The endpoint and the key of the ghost text — its own gateway. |
| `AI_SERVE_COMPLETION_BACKENDS` | The list of the hosts of the ghost text as a JSON array. |

---

## The protocol `ai-serve`

The bus is a stream of JSON texts over a WebSocket. The version of the protocol is `0.4`;
the client sends it in the `hello` frame.

| Moment | Frame |
|---|---|
| The greeting | client → `{ "type": "hello", "role": "client", "token": "<token>", "name": "vscode" }`; the server answers `{ "type": "ready", "runs": [...] }`. |
| The start of a run | `{ "type": "start", "command": "ask\|run\|chat\|image", "prompt": "...", "cwd": "...", "approve": "ask", ... }` |
| The announcement of a run | `{ "type": "run.started", "run": { "id": "...", "command": "ask", "cwd": "...", "status": "running" } }` |
| The continuation of a chat | `{ "type": "input", "runId": "...", "text": "..." }` |
| The cancel of a run | `{ "type": "cancel", "runId": "..." }` |
| The answer of the server | `{ "type": "approval.request", "requestId": "...", "name": "...", "category": "..." }` → `{ "type": "approve", "requestId": "...", "decision": "yes\|no\|always\|abort" }` |
| The question of the server | `{ "type": "question.request", "requestId": "...", "question": "..." }` → `{ "type": "answer", "requestId": "...", "text": "..." }` |
| The events of a run | `{ "type": "run.event", "runId": "...", "event": { "type": "text.delta", ... } }` |
| The end of a run | `{ "type": "run.ended", "runId": "...", "status": "completed\|failed\|cancelled", "exitCode": 0 }` |
| The tools of the processing | `{ "type": "processing.claim", "runId": "...", "tools": [...] }` → `processing.claimed`, `processing.held`, `processing.released` |
| A tool of a client | `{ "type": "tool.request", "requestId": "...", "name": "...", "args": {...} }` → `{ "type": "tool.result", "requestId": "...", "output": "..." }`; while the tool runs the holder sends `{ "type": "tool.progress", "requestId": "..." }` to renew the wait of the server |
| The tools of a client | `{ "type": "tools.register", "tools": [{ "name": "read_file", "description": "...", "parameters": {...} }] }` → `tools.registered` |
| A tool of the catalog of a client | server → `{ "type": "tool.call", "requestId": "...", "name": "read_file", "arguments": {...} }` → `{ "type": "tool.result", "requestId": "...", "output": "..." }` |

### The tools of the clients

A client may publish the tools of its own — the file system of the editor, the terminal of
the editor. The names of the tools carry the name of the client, so two clients may have a
tool with the same name: the tool `read_file` of the client `vscode` is `vscode__read_file`.

The server keeps the catalog of every client, and the MCP server publishes it. A client
that is gone takes its tools with it.

The VSCode extension is such a client: it publishes the tools of the workspace of the
editor — the files, the search, the terminal — and the server calls them back with the
frame `tool.call`. Any other AI system may take them through the MCP server of the
package, and the extension may serve them over stdio on its own.

The events of a run are `text.delta`, `text.done`, `reasoning.delta`, `tool.exec.start`,
`tool.exec.done`, `warning`, `error`, `image.saved`, `image.progress`, `response.done`,
`approval.pending`, `question.pending`, `processing.held`, `processing.claimed`,
`processing.released` and `tool.request`.

The list of the fields of the `start` frame is closed: a field the server does not know is
an error, not a silence. `background`, `detach` and `job` are refused by name — a run of
this bus never outlives the socket that started it.

### The wait of the server for a tool

A tool that a client holds — the terminal of the editor, the file system — runs in the
client, and the server waits for `tool.result`. The wait is 120 seconds by default, and it
is **renewable**: while the tool runs, the holder sends `{ "type": "tool.progress",
"requestId": "..." }` and the timer starts again. A command of minutes (a deploy, a build)
is therefore not cut off at the first threshold.

The requests that are already settled — answered, timed out, aborted, or dropped with the
holder — are remembered for a while (`settled` in the hub, bounded and expired). A late
`tool.result`, `approve` or `answer` for such an id is ignored instead of being answered
with `"The requestId is unknown."`: a long command that finishes after the wait was over, or
a card clicked a moment after the run ended, is a normal race, not a mistake of the client.
A truly foreign id is still refused with `bad_request`.

The token is made by the server (`randomBytes(32)`), it is not a flag, and it is written
into `serve.json` with the mode `0600`:

```json
{
  "pid": 12345,
  "url": "ws://127.0.0.1:8765",
  "httpURL": "http://127.0.0.1:8765",
  "complete": "http://127.0.0.1:8765/v1/complete",
  "structure": "http://127.0.0.1:8765/v1/structure",
  "completeWs": "ws://127.0.0.1:8765/v1/complete",
  "mcp": "http://127.0.0.1:8765/mcp",
  "token": "<64 hex characters>",
  "protocol": "0.4",
  "startedAt": "2026-11-14T12:00:00.000Z"
}
```

The HTTP part takes the token as `Authorization: Bearer <token>`, as `X-AI-Serve-Token` or
as `?token=`. `/health` is open, the routes under `/v1` are not.

---

## The MCP server

The server speaks JSON-RPC 2.0 over stdio (the default) or over HTTP (`--http`, the route
`/mcp` of the same port and with the same token as the bus). No SDK: the messages are
written by hand, one JSON object per line over stdio.

```bash
ai-serve mcp                 # stdio, for a client of MCP
ai-serve mcp --http --port 8765
```

The methods: `initialize`, `ping`, `tools/list`, `tools/call`, `resources/list`,
`resources/read`, `prompts/list`, `prompts/get`. The notifications
(`notifications/initialized`, `notifications/cancelled`) are answered silently.

### The data URLs of a message

A message that carries a picture as text carries it twice: once as the base64 and once as the
words around it. Nobody reads the base64 — the model sees a wall of characters, the request
grows by a third of the picture for nothing, and some gateways refuse such a message
altogether.

So every data URL is cut out of the text of a message and the payload goes into the request as
what it is: `data:image/png;base64,…` becomes an image part, `data:application/pdf;base64,…`
becomes a file part (`file_data` in base64), `data:text/plain,…` becomes a text part. In the
text itself a short note takes the place of the data URL:

```
The picture of the reference: [picture attached: image/png, 12.4 KB]
```

**The name of the caller is a claim, the bytes are the fact.** The house looks at the payload
before it decides what it is: a picture that came as `application/octet-stream` is a picture,
a JSON that came as a blob is text, and a binary that came as `text/plain` is a file. When the
name and the content differ, the note names both:

```
[picture attached: application/octet-stream → image/png, 317.8 KB]
```

The cut happens in the answer of a tool and in the builder of the request — the last one is the
safety net: every text that leaves the server is cut there, whatever path it took. The words
of a message without a data URL are not touched.

### The tools

| Tool | Category | Risk | What it does |
|---|---|---|---|
| `list_files` | read | low | The files and the directories of a path. The noisy folders are skipped. |
| `read_file` | read | low | A UTF-8 text file, with the numbered lines. |
| `search_files` | read | low | The text files that hold a string or a regular expression. The paths of the files are matched too (`inContent=false`), and a glob (`*.scss`, `src/**/*.js`) cuts the files by their name. |
| `write_file` | write | medium | Create or overwrite a file. The old version goes to the backup directory. |
| `replace_in_file` | write | medium | Replace a fragment of a file. |
| `delete_file` | write | high | Delete a file. The old version goes to the backup directory. |
| `make_directory` | write | low | Create a directory. |
| `copy_path` | write | medium | Copy a file or a tree. |
| `run_command` | exec | high | One command of the working directory. The output is capped, the command must exit. |
| `run_script` | exec | high | A script file: `.ps1`, `.cmd`, `.bat`, `.sh` or `.bash`. |
| `scan_workspace` | read | low | The map of the workspace: the kind of the project, the aliases, the entry points. |
| `collect_context` | read | low | The card of the workspace, the `AGENTS.md` files, the files of `@path`. |
| `suggest` | read | low | The paths and the commands that fit the context. |
| `screenshot` | read | low | A screenshot of the page of the working directory, taken in a real browser. |
| `record_page` | read | low | Record a page as a WebM (or GIF) in the Ego browser over the CDP screencast; with `review: true` the frames are watched by `openai/gpt-6.3-astra` or a Gemini model (`model: "gemini"` or `google/gemini-4-hydrogen`). |
| `review_media` | read | low | Watch a video, animation or picture with the exceptional vision model `openai/gpt-6.3-astra` (the latest Gemini models also take video and are the fallback): the frames are extracted in memory by WebCodecs (MP4/WebM/MKV, GIF, WebP, APNG, animated JPEG XL) and the answer is a report of problems and tasks. |
| `ai_image` | write | medium | Make or change a picture with the `ai-image` CLI of the house. |

The configuration decides which of them the model sees: `tools.allowWrite: false` hides
every tool of the category `write`, `tools.allowTerminal: false` hides the category `exec`,
`tools.browser: false` hides the eye, `tools.images: false` hides the pictures, and
`tools.skills: false` hides `read_skill`.

### The pictures of the house

The pictures are not the work of the server: the package `@u2ai/images` owns them, its CLI is
`ai-image`, and the server calls it. The tool `ai_image` takes the command of the CLI and its
arguments — `generate`, `edit`, `vectorize`, `svg`, `decorate`, `crop`, `pad`, `fit`,
`resize`, `enhance`, `trim`, `split`, `alpha`, `background`, `compare`, `filter`, `info`,
`b64`, `draw`, `process` — and the picture is written into the working directory. The answer
names the files of the run, so the model knows where the picture lies and can look at it.

The binary is looked for in this order: the variable of the system that names it
(`AI_IMAGE_BIN`), the checkout of the sibling package next to the server, the installed
package, and the `PATH`. A `.js` entry is run with the same Node that runs the server.

### The eye of the service

The editor sees the code; the page is another thing. The tool `screenshot` opens the page of
the working directory in a real browser and takes a picture of it, so the agent can look at
what it has written — the layout, the proportions, the type — instead of guessing from the
CSS. The picture is written under `.ai/shots/`, and the answer names the file.

The project is served by a local server of the package: a `file://` URL breaks the modules and
the fetch of a modern project, so no server has to be running for the call.

Two engines are supported: **headless Chrome/Edge**, which is read-only, is on every desktop and
takes the snapshot by default; and **Ego Lite** (`ego`), the engine of the house with the window
and the interaction, used when it is asked for explicitly (`browser.engine: "ego"`).

The tool speaks to the browser over the Chrome DevTools Protocol, so the answer holds the
picture **and** what the page says about itself: the console, the exceptions and the failed
requests (404, 500). A failed request names the file that is missing, an exception names the line
that broke. The `url` argument points the browser at a live address — the dev server of the
project (`http://localhost:5173/`) shows the styles as they are now.

The tool `record_page` records a page as a movie for what one picture cannot show: the
animation, the transition, the hover or the jump of the layout. The Ego browser opens an
isolated task space through `ego-browser nodejs`, the CDP screencast captures the frames of
the page, and WebCodecs packs them into a WebM file under `.ai/shots/` (or an animated GIF
when the path asks for `.gif`). With `review: true` the recorded frames go to the same vision
review as `review_media`: `openai/gpt-6.3-astra` by default, or the Gemini family when
`model` is `gemini` or a Gemini model name; `question` says what to look for. The command of
the Ego runtime is `browser.egoBrowser` when it is not on `PATH`.

```json
{
  "browser": {
    "engine": "auto",
    "executable": null,
    "egoBrowser": null,
    "timeoutMs": 45000,
    "viewport": { "width": 1440, "height": 900 }
  }
}
```

### The tools of the clients

The bus may have clients: an editor that published its tools with `tools.register`. The
MCP server shows those tools in the same list and calls them on the owner of the tool.

The names carry the name of the client, so two clients may have a tool with the same
name: the tool `read_file` of the client `vscode` is `vscode__read_file`. The tool of
the package keeps its own name, and the tool of a client is called with the name the
client published, not with the name of the list.

```json
{ "name": "vscode__read_file", "description": "Read a file of the workspace.",
  "inputSchema": { "type": "object", "properties": { "path": { "type": "string" } } } }
```

The same list is in the route `/v1/tools` of the HTTP part: the tools of the clients are
there with the category `client`.

---

## The Agent Client Protocol

The Agent Client Protocol is the protocol between an **editor** and an **agent**. The
editor starts the agent as a child process and talks to it over JSON-RPC on stdin and
stdout — one JSON message per line.

The house already spoke this way to its own extension. The protocol gives it a **standard
name and a standard door**, so every editor that knows ACP — Zed, Neovim, Helix,
JetBrains, OpenCode — works with the agent of the house without knowing anything about
it.

```bash
ai-serve acp
```

The command writes **nothing but the protocol** to stdout. The log of the service goes to
stderr, and the closing of stdin stops the agent.

### What the editor gets

| | |
|---|---|
| The tools of the server | the file system, the terminal, the map of the workspace, the skills, the sub-agent |
| The tools of the editor | the editor's own file system and terminal, when it gives them (`fs.readTextFile`, `fs.writeTextFile`, `terminal`) |
| The tools of the outside | the MCP servers of the user, which the editor names in `session/new` — the agent connects to them itself |
| The tools of the bus | the tools of the clients of `ai-serve` (`vscode__read_file` and the like) |

### The rules of the house inside the protocol

- **The paths.** The protocol speaks in absolute paths, the tools of the house speak in
  paths relative to the root of the session. The absolute path of the client becomes a
  relative path of the root, **or an error**: a path outside the root is refused, and the
  root is checked by its parts, so `/project-two` is not inside `/project`.
- **The terminal.** Three levels, because the clients differ: `native` — the client gave
  its terminal and the command runs in the client; `held` — the client holds the tool and
  runs it itself; `local` — the command runs in the server, inside the sandbox.
- **The rights.** The agent asks the client with `session/request_permission` and the
  client answers with one of four options: allow once, allow always, reject once, reject
  always. The decision belongs to the agent: it owns the scope of a remembered decision.
- **The secrets.** The `env` and the `headers` of an MCP server of the client never go into
  an update, an error, a log or the name of a tool.

### The modes of the session

The mode says how the agent works with the tools it has. The roles of the house become
the modes of the protocol:

| Mode | What it does |
|---|---|
| `ask` | reads and answers; nothing is changed |
| `plan` | writes the plan of the work and shows it as the plan of the protocol |
| `code` | does the work with the tools of the catalog |
| `auto` | analyzes, plans and does the work |

### What is not there, and why

| Not declared | Why |
|---|---|
| `loadSession` | the history of the dialogue is not stored yet. The state and the history of a session live in the house of the project, but the replay is not implemented — better to promise nothing than to promise and break |
| `audio` | the house works with pictures and text |
| `sse` for MCP | the transport of MCP over SSE is deprecated by MCP itself |
| `authMethods` | the keys of the house are in `~/.ai-serve/config.json`; the protocol asks for a flow of its own, and the house has none |

### The law of the project

A session of the protocol is a run in the sense of the house: it has an id, it works over
a project and it changes files. So it lives under the same law, by the same functions:

- the state of the session — `.ai/tmp/<session-id>/session.json`;
- the history of the dialogue — `.ai/tmp/<session-id>/history.jsonl`, one line per exchange;
- the files it changed — the section `server` of `.ai/manifest.json`, signed by the same
  `signRun` that signs the runs of the bus.

### The editor that speaks ACP

The `vscode-acp` extension (<https://github.com/formulahendry/vscode-acp>) is an ACP client
for VS Code, and it works with the agent of the house: it uses the official SDK
(`@agentclientprotocol/sdk`), and the agent answers it exactly as the specification says.

Add the agent to the settings of the extension:

```jsonc
{
  "acp.agents": {
    "ai-serve": {
      "command": "node",
      "args": ["C:/Projects/Universal-AI/submodules/u2ai-server/bin/ai-serve.js", "acp"]
    }
  }
}
```

The extension gives the agent the file system of the editor (`fs.readTextFile`,
`fs.writeTextFile`) and its terminal (`terminal: true`), so the agent reads the unsaved
buffer of the editor and runs the commands in the terminal of the editor.

The extension shows the traffic of the protocol in the channel **ACP Traffic**, and the log
of the service in the channel **ACP Client**. When something does not show up, those two
channels say where the conversation stopped.

### The session comes back from the disk

A conversation of the house is worth more than the process that had it. So the exchanges
go into the law of the project — `.ai/tmp/<session-id>/history.jsonl`, one line per
exchange — and the session comes back:

| Method | What it does |
|---|---|
| `session/load` | brings the session back **and replays the history** to the client: the words of the user as `user_message_chunk`, the words of the agent as `agent_message_chunk`, the pictures as pictures |
| `session/resume` | brings the session back **without** the replay: the client continues the conversation |

So an editor may be closed and opened again, and the conversation is there. The agent
announces `loadSession: true` and the capability `sessionCapabilities.resume`.

### The steering: the words of the operator

The client may send a `session/prompt` **without an id** — that is a notification, and it
carries the words of the operator. The agent is busy, the user sees it busy, and the user
wants to say something: the words wait in the session and the agent takes them between the
turns, as the words of the user.

```jsonc
// while the agent is working:
{ "jsonrpc": "2.0", "method": "session/prompt",
  "params": { "sessionId": "sess_…", "prompt": [{ "type": "text", "text": "and do not touch the config" }] } }
```

### The commands

The agent tells the client what commands it knows (`available_commands_update`), and the
client shows them to the user. A command comes as an ordinary prompt — the text of it,
with the slash:

| Command | What it does |
|---|---|
| `/help` | what the agent can do, and what commands it knows |
| `/modes` | the modes of the work |
| `/tools` | the tools of the catalog |
| `/status` | what the agent has done in this session |

A command is answered by the **house itself** — the model is not called for a list of the
tools. So the answer is exact and it costs nothing.

### The agent of another system

The protocol of the house is one file set, and the difference between two agents of the
house is a **profile**: the name of the system, the catalogue of its tools, the executor of
a call and the answer of a turn.

```js
import { createAcpServer, createProfile, createSessionStore, startAcpStdio } from '@u2ai/server/acp';

const profile = createProfile({
    name: 'my-system',
    title: 'My system',
    tools: async () => [{ name: 'do_it', description: 'Do the thing.', parameters: { type: 'object', properties: {} } }],
    call: async (call) => ({ ok: true, output: 'done', summary: 'done', changes: [] }),
    ask: async () => ({ text: 'the answer' }),
});

const server = createAcpServer({ profile, sessions: createSessionStore() });
server.setTransport((message) => process.stdout.write(`${JSON.stringify(message)}\n`));
startAcpStdio({ server });
```

The same protocol serves `ai-webdev acp` and `ai-image acp`: their profiles carry their
own tools.

### The pictures

The house sees pictures. There are three ways for one to reach the model, and all three
end the same way: as an **image part of the request**, not as a wall of base64 in the
text.

| Where the picture comes from | How it reaches the model |
|---|---|
| The editor | the block `{ "type": "image", "mimeType": "image/png", "data": "…" }` of `session/prompt` — the agent turns it into an image part |
| A tool | the answer of the tool carries a **data URL** — the house cuts the payload out of the text and gives it as an image |
| The project | the tool `view_image` looks at a picture of the project and answers with its bytes as a data URL |

The type of a picture is taken from the **bytes**, not from the name of the file: a
`.png` that holds a jpeg is a jpeg, and a picture that came as
`application/octet-stream` is still a picture.

And the model is told about it. The house gives it three rules: a data URL in the input
is a picture and it is already seen; to look at a picture of the project, ask for its
bytes as a data URL; and the user **does not have to attach** a picture for the model to
see it — if the picture is on the disk, its data URL is enough.

So the command of the house for the bytes is one line:

```bash
ai-image b64 logo.png
# → data:image/png;base64,iVBORw0KGgo…
```

### The base64 and the noise

The house has one rule for the data URLs, and it is the same in every package:

| What comes | What the model gets |
|---|---|
| A picture (`image/png`, `image/jpeg`, `image/webp`, `image/gif`) | an **image part** — the model sees it |
| An **SVG** | the **document itself**, in its own block of text — it is XML, and a model cannot draw from an SVG given as an image |
| A text (`text/plain`, `application/json`, `text/html`) | the text |
| A file (pdf, zip, …) | a file part |

And three rules that keep the context clean:

- **The same bytes come back once.** A picture that is in the text twice — the answer of a
  tool names it, the log repeats it — is **one** picture for the model. The second mention
  becomes a reference to the first, and the request does not grow. The key of the sameness
  is the bytes, not the spelling of the data URL.
- **The noise is replaced by a note.** A font in base64, an inline source-map, a piece of
  CSS — the model reads none of it, and the context pays for every byte. Such a data URL
  becomes a short note:

  ```text
  [inline font/woff2 omitted: 650 B of base64 — the model does not read it]
  ```

- **The huge assets are replaced by a note.** An asset over four megabytes is named and
  measured instead of being sent.

A picture is **not** noise: the model sees it, and it is worth every byte.

---

## The Agent Skills

`ai-serve` discovers standard Agent Skills in the project (`.agents/skills`, `.koda/skills`,
`.claude/skills`, `.rules/skills`) and in the global user directory (`~/.agents/skills`).
The catalogue is given to the roles and to the agent behind the bus, and the model opens a
skill with the `read_skill` tool when the task fits it.

```bash
npx skills add heydamir/unslop -g
npx skills add felipebasurto/unslop-ui -g
npx skills add oil-oil/oil-ui -g
npx skills add GoogleChrome/modern-web-guidance -g
npx modern-web-guidance@latest install

ai-serve skills
ai-serve skills --json
```

The MCP server publishes the catalogue as the resource `ai-serve://skills` and exposes
`read_skill` as an ordinary MCP tool.

The server bundles the pack `modern-web-guidance` (`skills/modern-web-guidance`): the guides
of the modern web platform are read offline through the `web_guidance` tool (`query` to search,
`ids` to read the matching guides). The `web_rules` tool returns the full standard of the web
work — `setup`, `markup`, `styles`, `code`, `consistency`; a run that sees a web project gets the
short brief of that standard in its instructions. `web_setup` scaffolds a missing web project
(`package.json`, `vite.config.js`, `index.html`, the entry script importing the stylesheet, the
entry stylesheet, `.rules`), adds the style compiler and checks readiness; `web_check` compares
the class names, ids, states, tokens, styles wiring and assets across markup, styles and scripts
and reports the mismatches without a model. All four tools are behind the `tools.web` flag.

Role-specific packs live in `~/.ai-serve/skills` (or in `skills.dir` from the configuration).
A file named after a role belongs to that role; `shared.md` belongs to every role. A directory
with a `SKILL.md` may declare its roles in the frontmatter:

```markdown
---
name: House style
description: The conventions of this project.
roles: analyzer, director, executor
---
```

The text of a role pack is appended to the instructions of the role. The packs are read, never
written.

---

## The roles of the agent

| Role | What it does | Tools |
|---|---|---|
| `analyzer` | Names the task, the files of it, the risks and the questions. | read |
| `director` | Turns the task into a plan of the work. | read |
| `executor` | Does the steps of the plan with the tools. | all |
| `tooler` | Chooses the one tool that fits the task. | none |
| `suggester` | Answers the question of the user about the project. | read |

The loop of a role asks the model, runs the tools the model asks for and stops when the
model submits the schema of the role or when the limit of the turns is reached
(`limits.maxTurns`).

---

## The agent behind the bus

The bus carries the runs of the clients. The agent of the package answers them:

| Command | What it does | Tools |
|---|---|---|
| `ask` | Answers the question of the client. | none |
| `run` | Does the work of the client with the tools. | the catalog of the configuration |
| `chat` | Keeps the thread of the conversation until the client stops it. | the catalog of the configuration |
| `image` | Answers with a warning: the package has no image generator. | none |

The tools of the model go through the hub: a client that holds a tool runs it itself, and
the server runs the tools that nobody holds. Every step of the work is published to the
bus as an event, so the editor sees the life of the run:

| Event | What it carries |
|---|---|
| `text.delta` | A piece of the answer of the model. |
| `reasoning.delta` | A piece of the thinking of the model. |
| `tool.exec.start` | The tool the model asks for. |
| `tool.exec.done` | The answer of the tool: `ok`, `summary`, `changes`. |
| `subagent.start` | A sub-agent starts: the role it inherits and the task of the hand-over. |
| `subagent.status` | The state of a sub-agent: the turn and the status of the worker. |
| `subagent.done` | The report of a sub-agent: the turns, whether the files were verified. |
| `text.done` | The whole answer. |
| `response.done` | The usage of the tokens and the model that answered. |
| `warning`, `error` | What went wrong. |

The agent is also a library:

```js
import { createHub, createServerAgent } from '@u2ai/server';

const hub = createHub({ token: '<token>', onStart: (run, frame) => agent.start(run, frame) });
const agent = createServerAgent({ hub, config, root: process.cwd() });
```

---

## The hand-over to a sub-agent

A run of the bus meets work that is one bounded piece of another kind — a wide search, a
scan, a second opinion on a plan. That piece does not belong in the conversation of the
run: it eats the context of the model and buries the thread of the work. The model hands
it over with the tool `subagent`:

```json
{ "role": "executor", "task": "Search every page for a link to the old host and write
the list into links.md.", "files": ["links.md"] }
```

The work goes to a **sub-agent**: a separate worker — a thread of the server process by
default, or a child process of its own with `transport: "process"` — that starts with a
clean conversation, its own instructions and its own budget of turns. The sub-agent
carries no role of its own:

| Inherited | From where |
|---|---|
| The role | The call: `analyzer` (a look), `director` (a plan), `executor` (the hands). |
| The tools | The role's mode (`read` or `all`), cut by the tools of the run; the hand-over tool itself is never inherited. |
| The rights | The working directory of the run; the files it writes are written by the tools of the server. |
| The API data | The endpoint, the key and the model of the run; a named `model`, `effort` or `apiKey` in the call wins. |
| The skills | The same catalogue of the installed Agent Skills. |

The tools of the sub-agent go through the **same hub**: a client that holds a tool runs
it for the sub-agent too, the approval is asked the same way, and the events land in the
same run — the editor sees the hand-over as it sees a tool. The big texts of the
hand-over (the instructions of the role) travel in shared memory when the transport is a
thread: one `SharedArrayBuffer` the parent writes and the thread reads, with the flag of
cancellation inside it. The hand-over is one level deep: a sub-agent never hands work
over itself.

The flag `tools.subagent: false` turns the hand-over off: the tool disappears from the
catalogue and the run does its work in one conversation.

The CLI agent has the same hand-over: the roles of the CLI — analyzer, director, executor,
tooler, suggester — may hand one bounded piece of work to a sub-agent too. The sub-agent
inherits the tools of the run and its rights, and the files it writes are written by the
tools of this process.

---

## The worker of the house

The sub-agent is the hand-over of a role to another role. The **worker** is the mechanism
underneath it, and the same mechanism is open to any parent of the house:

```js
import { runServerWorker } from '@u2ai/server/worker';

const report = await runServerWorker({
    spec: { role: { name: 'executor', instructions }, goal, files: ['summary.md'] },
    onCall: (call) => tools.execute(call.name, call.arguments),
});
```

| Transport | What it is | What crosses the border |
|---|---|---|
| `'thread'` (default) | A worker thread of the parent process. | The spec, the frames of the tools, the **shared memory** and the **bytes**. |
| `'process'` | A child process of its own (`bin/ai-serve-agent-worker.js`). Its own crash domain, its own env. | The spec, the frames of the tools and the bytes as base64. |

The worker reads its instructions from the shared memory, and it stops when the parent sets
the flag of cancellation — without a message round trip.

The bytes of the work travel in their own frame — a buffer that moves without a copy — or
as base64, for the transport that cannot move a buffer.

```js
import { createSharedBlock } from '@u2ai/server/shared';
import { bytesFrame } from '@u2ai/server/protocol';

const shared = createSharedBlock({ instructions, notes });
const { frame, transfer } = bytesFrame(picture, { name: 'hero.png', mime: 'image/png' });
```

The tmp cache of the house is the ramdisk: a file system in the memory and a cache of bytes
that the parent and the worker share.

```js
import { createRamdisk, createRamdiskFileSystem, allocateMemory } from '@u2ai/server/ramdisk';

const block = allocateMemory({ bytes: 4 * 1024 * 1024 * 1024 });  // 4 GB of address space
```

The block is virtual memory: the pages are taken when the bytes are written, not when the
block is made.

---

## The outside services

`~/.ai-serve/config.json` holds the outside `ai-serve` instances:

```json
{
  "services": [
    { "name": "other", "url": "ws://127.0.0.1:9000", "token": "<token>" },
    { "name": "worker", "command": "ai-serve", "args": ["serve"], "enabled": true }
  ]
}
```

`~/.ai-serve/mcp.json` holds the outside MCP servers:

```json
{
  "servers": [
    { "name": "files", "command": "node", "args": ["server.js"], "cwd": "/srv/files" },
    { "name": "remote", "url": "https://mcp.example.com", "token": "<token>" }
  ]
}
```

The tools of an outside server are named `server__tool`, so two servers may have a tool
with the same name and the call still goes to the server that owns it. A server that does
not come up does not stop the others: its failure is reported and the rest of the
catalog stays.

`ai-serve services` shows the state of everything: `running`, `stopped`, `configured`,
`disabled` or `error`.

---

## The machines of the user (SSH)

The agent may work on another machine over the SSH the user already has — the same
`~/.ssh/config`, the same keys and agent, the same `known_hosts`. The tools are the
`ssh_*` family of the catalog (the group `remote`, the flag `tools.remote`):

| Tool | What it does |
|---|---|
| `ssh_hosts` | The machines the agent may name: the entries of `remotes` and the hosts of `~/.ssh/config`. |
| `ssh_run` | A program and its arguments on that machine, quoted for the shell of POSIX (`bash -lc "<line>"` for a shell line), in the root picked with `root` and the `cwd` inside it. |
| `ssh_read_file`, `ssh_list_files`, `ssh_search_files` | The files of that machine, the way the local tools read them. |
| `ssh_write_file`, `ssh_replace_in_file`, `ssh_delete_file`, `ssh_make_directory`, `ssh_copy_path` | The changes there, atomic and inside the root picked with `root`. |
| `ssh_transfer` | A file, or a whole tree with `recursive: true`, between the project and that machine. |
| `ssh_tunnel` | A port of that machine opened here: a browser with the debugging port, an inspector of Node.js, a dev server on its loopback. |
| `ssh_mount` | A directory of that machine as a directory (or a disk) of this one, with `sshfs` or `rclone`. |

The rules are the rules of the house: the access of the shared package
(`@u2ai/shared/remote`) is the same facade the local tools use, with a backend that speaks
SFTP and an exec channel, so the paths may not leave the root, the secret files are
refused and a write is atomic. The root of a host is the `root` of its entry, or the home
directory of the remote user.

An entry of `remotes` may allow more than one root: `roots` lists the directories the
tools may work in, and every SSH tool that takes a path or a working directory accepts
`root` to pick one of them (the primary root by default — the first entry of `roots` when
`root` is not set). Any other root is refused before a connection is opened. A tree
transferred with `ssh_transfer` and `recursive: true` goes file by file through the local
project root and the chosen remote root: passwords and keys, `.env` and other protected
files, forbidden directories and symbolic links refuse the whole tree, existing files are
replaced atomically, files that are no longer in the source are not deleted, and one
tree is bounded by 5000 entries, 4 MiB per file and 128 MiB in total.

```json
{
  "remotes": [
    {
      "name": "app",
      "host": "192.0.2.10",
      "user": "root",
      "root": "/opt/portfolio",
      "roots": ["/opt/portfolio", "/etc/systemd/system", "/etc/nginx", "/etc/portfolio", "/var/log"]
    }
  ]
}
```

With such an entry the agent can run the deploy script locally, upload the built trees
with `ssh_transfer` (`root: "/opt/portfolio"`, `recursive: true`), write the unit and nginx
files under `/etc/systemd/system` and `/etc/nginx`, and then run `systemctl`, `nginx -t`
or `npm ci` with `ssh_run` in that root — for example `command: "bash"`,
`args: ["-lc", "systemctl daemon-reload && systemctl restart portfolio-api"]`.

### The knowledge the house does not have yet

Three tools let the agent learn by itself instead of asking the user to change the system:

| Tool | What it does |
|---|---|
| `fetch_url` | Reads one address of the web as text: the documentation of a framework, a page of a registry, the answer of an API. |
| `skills_search` | Finds packs of Agent Skills on GitHub (a pack is a repository with folders that hold a `SKILL.md`). |
| `skills_install` | Installs the skills of a repository into `.agents/skills` of the project or `skills/` of the home. No package manager is used: the archive is read and its files are written; nothing is run. |

```json
{
  "remotes": [
    { "name": "linux", "host": "192.168.0.200", "user": "u2re-dev", "root": "/home/u2re-dev/TestDir" }
  ]
}
```

A password is never stored in the configuration: the agent of the machine and the identity
files of `~/.ssh/config` are used. An unknown key of a host is let in only when the
configuration says so (`StrictHostKeyChecking no` / `accept-new` in `~/.ssh/config`, or
`acceptUnknownHost` in the entry); a key that replaced a known one is always refused.

### The server as a service, and on another machine

```bash
ai-serve pm2 start --name ai-serve --port 8765 --host 0.0.0.0   # the server lives without an editor
ai-serve pm2 status
ai-serve status            # the address and the token: an editor on another machine needs both
```

PM2 starts the entry of the package with node itself (`node bin/ai-serve.js serve --headless …`); the npm shims of Windows are not used, and `pm2 start npm …` cannot work there — PM2 forks `npm.cmd` as a JavaScript file. The command prints the line it runs before it runs it.

With `--host 0.0.0.0` (or `server.host` in the configuration, `AI_SERVE_HOST`) the server
answers on the network, and the token of `serve.json` is the only key — it must not be
shared. An editor in a Linux window over Remote-SSH connects to it with `vext.agent.host`
and `vext.agent.token`; the tools the editor holds still run in that window.

The token is new at every start unless it is fixed: `--token <token>`, `server.token` in
the configuration or `AI_SERVE_TOKEN` in the environment (16 characters at least, without
spaces). A fixed token is what lets the editor on another machine keep its settings across
the restarts of the service:

```bash
ai-serve pm2 start --name ai-serve --port 8765 --host 0.0.0.0 --token <long-random-token>
ai-serve status            # the same token every time
```

---

## The access layer

The access is the door between the model and the machine: the files and the commands under
one root. Both halves work through a backend, so the same rules hold on a native disk, in
the memory, or over a remote one.

```js
import { createAccess } from '@u2ai/server';

const access = createAccess({ root: process.cwd() });

await access.fs.writeText('notes/todo.md', '# todo');
const read = await access.fs.readText('notes/todo.md');
const found = await access.fs.search({ query: 'todo' });

const listing = await access.fs.listFiles('src', { depth: 2, limit: 400 });
const copied = await access.fs.copy('src/app.js', 'lib/app.js');

const answer = await access.exec.run('node', ['--version']);
```

The rules of the paths live in one place and are never optional: a path may not leave the
root — neither through `..` nor through a symbolic link — the secret files and the secret
directories are never accessible, and the read-only directories may be read, but never
written.

`listFiles` returns the tree of a path as the model reads it: the noisy folders are marked
and not opened, the dot-files are hidden unless they are asked for, the sizes are in the
text, and a path that does not exist yet answers with the nearest existing parent.
`copy` copies a file or a tree under the same rules: no secret, no symbolic link, no
directory into itself, and the destination must not exist unless `overwrite` is asked for.

The default backend is Node.js: `node:fs/promises` and `node:child_process`. Another one
may be put in its place:

```js
import { createAccess } from '@u2ai/server';
import { createMemoryBackend } from '@u2ai/server/src/access/memory.js';

const backend = createMemoryBackend();
const access = createAccess({ root: '/work', fs: backend.fs, exec: backend.exec });
```

The backend of the files answers `readFile`, `writeFile`, `readdir`, `stat`, `lstat`,
`realpath`, `unlink`, `mkdir`, `rename` and `copy`; the backend of the commands answers
`run`. The state of a path is a plain object with the properties (`isDirectory`, `isFile`,
`isSymbolicLink`), not the methods of Node.js: every backend answers in one shape.

---

## The programmatic API

The package is also a library. The monolith `ai` uses it to raise the server of the bus.

```js
import { startServe, createHub, loadConfig } from '@u2ai/server';

const config = await loadConfig({ cwd: process.cwd() });
const hub = createHub({ token: '<token>' });

const handle = await startServe({
  home: config.home,
  config,
  port: 0,
  hub,
  onComplete: async (frame) => ({ id: frame.id, text: 'the answer' }),
});

console.log(handle.url, handle.httpURL, handle.token);
await handle.close();
```

`startServe` answers with the address of the bus, the address of the HTTP part, the port,
the token, the path of the file with the address and a `close()` that stops everything and
removes the file. It refuses a busy port with the code `PORT_BUSY` and a server that
already runs with the code `ALREADY_RUNNING`.

---

## The development

```bash
npm run check     # parse every file of the package
npm test          # 463 tests
npm pack --dry-run
```

The tests need no key and no network: the model is a stub, the servers listen on
`127.0.0.1` and the home directory of every test is a temporary one. The suite is also
guarded: `test/offline-guard.js` refuses every address outside the machine, so a test that
reaches the outside fails fast instead of spending money.

---

## The license

MIT.
