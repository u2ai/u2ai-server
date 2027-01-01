/**
 * Default configuration of the server CLI.
 *
 * Shape mirrors the sibling packages: the same API section (models, backends,
 * fallback), plus the sections this service owns — the bus, the approval mode,
 * the tools it exposes and the external servers it talks to.
 *
 * Every section listed here is also the allow-list for user config files.
 *
 * @ai.hint keep
 */

import { ENUMS } from './constants.js';
import { MAX_COMPLETION_CONTEXT_BYTES, MAX_COMPLETION_FRAME_BYTES } from '../shared/protocol.js';

export const defaults = {
  // --- API -----------------------------------------------------------------
  /** Text model of the agent roles and of the completion bridge. */
  model: 'deepseek/deepseek-v4.1-flash-1214',
  /** Endpoint of the text API; backends[] below can override it. */
  baseURL: 'https://epicai.ru/v1',
  apiKey: null,
  organization: null,
  project: null,
  /** Send `store: true` on API calls. */
  store: false,
  /** The switch of the strict JSON schema of the gateway (RouterAI names it `structured_outputs`). */
  structuredOutputs: true,
  /** Return the reasoning text of the answer (RouterAI names it `include_reasoning`). */
  includeReasoning: true,
  /** How the model chooses tools when tools are given: auto | none | required | a named function. */
  toolChoice: 'auto',
  /** Let one turn call several tools at once (the parallel calls of the tools). */
  parallelToolCalls: true,
  truncation: 'auto',
  verbosity: null,
  temperature: null,
  maxOutputTokens: null,
  /** Per-model ceilings: { "<model>": { window, maxOutput, ceiling } }. */
  models: {},
  /**
   * The families of models: a named list of interchangeable models, from the cheapest to the
   * most expensive.
   *
   * The run answers with the cheapest member of the family that takes the effort the role
   * asks for, and the rest of the list is the ladder of the budget — the next member answers
   * when the first one refuses.
   */
  modelFamilies: {
    // The GPT ladder: Terra, then Sol, then the exceptional Astra. Astra is the rank above
    // the head of the family: it is reached by name (the media review tool asks for it),
    // never by the cheapest-member choice, the fallback or an automatic escalation.
    gpt: ['openai/gpt-6.1-terra', 'openai/gpt-6.2-sol', 'openai/gpt-6.3-astra'],
    gemini: ['google/gemini-helium', 'google/gemini-4-neon'],
    claude: ['anthropic/claude-haiku-5.5', 'anthropic/claude-sonnet-5.5'],
    minimax: ['minimax/minimax-m3.1-flash', 'minimax/minimax-m4'],
    glm: ['z-ai/glm-5.3-flash', 'z-ai/glm-5.4'],
    qwen: ['qwen/qwen4-35b-a3b', 'qwen/qwen4-max'],
    kimi: ['moonshotai/kimi-k3.2-flash', 'moonshotai/kimi-k3.1-pro'],
    // **The DeepSeek of the agent**: the snapshot of the 14th of December 2026 — the card
    // names the coding agents and the parallel calls of the tools. It is the one member of
    // the family: the model of the completion (`deepseek/deepseek-v4.1-flash`) does not stand
    // behind it, because a rung of a family is a model the agent falls back to.
    deepseek: ['deepseek/deepseek-v4.1-flash-1214'],
  },  /**
   * The groups of models: a named list of models of one kind — the small and the budget
   * models of the house.
   *
   * The members of a group are peers: the one that fits the work answers. A member may name
   * the limit of the context it is trusted with (`maxContext`, in tokens): the member is not
   * asked when the context of the role is bigger than the limit.
   *
   * A group is named where a model is expected with the prefix `group:`.
   */
  modelGroups: {
    small: [
      { model: 'openai/gpt-6-luna' },
      { model: 'anthropic/claude-haiku-5.5', maxContext: 100_000 },
      { model: 'google/gemini-3.8-flash' },
      { model: 'google/gemini-helium' },
      { model: 'minimax/minimax-m3.1-flash' },
      { model: 'z-ai/glm-5.3-flashx' },
      { model: 'deepseek/deepseek-v4.1-flash' },
      // The DeepSeek of the agent takes the reasoning off without a refusal: a peer of the
      // small actions too.
      { model: 'deepseek/deepseek-v4.1-flash-1214' },
      { model: 'qwen/qwen4-35b-a3b' }
    ],
  },
  reasoning: { effort: 'medium', summary: 'auto', mode: null },
  retries: 3,
  timeoutMs: 120_000,

  // --- HTTP backends -------------------------------------------------------
  /**
   * Ordered text-API hosts; the first usable one becomes the primary.
   * Entry: { baseURL, apiKey?, env?, headers?, body?, supports? }.
   * `env` is the environment variable name for the key (checked when apiKey
   * is not set).
   */
  backends: [
    { baseURL: 'https://epicai.ru/v1', env: 'EPICAI_API_KEY' },
    { baseURL: 'https://routerai.ru/api/v1', env: 'ROUTERAI_API_KEY' },
    { baseURL: 'https://api.proxyapi.ru/v1', env: 'PROXYAPI_API_KEY' },
    { baseURL: 'https://sprutdock.ru/v1', env: 'SPRUTDOCK_API_KEY' },
    { baseURL: 'https://gptunnel.ru/v1', env: 'GPTUNNEL_API_KEY' },
  ],
  /**
   * Ordered hosts of the tab-completion — the ghost text and its own gateway.
   *
   * The ghost text is a small action, and it is often served by another host than the agent:
   * a local model server, another account of the same provider, a proxy of the office. The
   * list is empty by default, and then the hosts of the house answer the ghost text too.
   *
   * The entry is the same as the entry of the house: { baseURL, apiKey?, env?, headers?,
   * body?, supports? }. The key may live in the environment: the entry names the variable
   * in `env`.
   */
  completionBackends: [
    { baseURL: 'https://epicai.ru/v1', env: 'EPICAI_COMPLETIONS_API_KEY' },
  ],
  /** Per-model host lists: { "<model>": [{ baseURL, apiKey?, prefix?, vendor?, suffix?, type? }] }. */
  modelsBackends: {},
  /**
   * The strong write: a back request (the narrow call that writes one file) may be answered
   * by a stronger model than the run — the next member of the family of the run model
   * (`modelFamilies`: `openai/gpt-6.1-terra` → `openai/gpt-6.2-sol`), or the model the
   * main agent names (`write_ready` with `model: "stronger"` or a concrete id).
   *
   * The main agent may always ask for the stronger model by name (`model: "stronger"`);
   * `escalate: true` lets the server pick it by itself when the write looks hard: a file
   * of one of `complexKinds`, long enough or asked in words of complexity. The context
   * of the write (the task, the step of the plan, the rules of the project, the related
   * files) travels with the request (`context: false` turns that off).
   */
  write: {
    /** Pick the stronger model automatically for a hard write. */
    escalate: true,
    /** The model of the stronger write: null = the next member of the family of the run model. */
    model: null,
    /** The effort of the stronger write: null = the effort of the run. */
    effort: null,
    /** The kinds of files a write of which is worth the stronger model. */
    complexKinds: ['scss', 'sass', 'css', 'less', 'svelte', 'vue', 'astro', 'tsx', 'jsx'],
    /** A file at least this many lines long is a hard write. */
    complexLines: 80,
    /** Words of the purpose or of the prompt that make a write hard. */
    complexWords: ['complex', 'refactor', 'rewrite', 'migrate', 'animation', 'keyframes', 'grid', 'layout', 'responsive', 'theme', 'design system', 'architecture', 'optimize', 'optimise'],
    /** Send the context of the write (task, step, rules, related files) with the request. */
    context: true,
    /** The most related files that go with the request. */
    contextFiles: 4,
    /** The largest text of the context, in bytes. */
    contextBytes: 12_000,
  },
  /**
   * Model fallback: when a model fails, the next one of the chain answers instead.
   * `models` maps a model to the models to try after it; the key `*` is the chain for every
   * other model.
   *
   * The chain of the house is the Kimi: it answers with the reasoning off in a fraction of the
   * time, so a run that met a refusal keeps going. The Kimi is the fallback of the Gemini and
   * of every other model — the two never stand in the same chain.
   */
  fallback: {
    enabled: true,
    models: {
      'minimax/minimax-m4': ['google/gemini-helium', 'minimax/minimax-m3.1-flash', 'moonshotai/kimi-k3.2-flash', 'openai/gpt-6.1-terra'],
      'minimax/minimax-m3.1-flash': ['moonshotai/kimi-k3.2-flash', 'openai/gpt-6.1-terra'],
      'google/gemini-helium': ['google/gemini-4-hydrogen', 'moonshotai/kimi-k3.2-flash', 'openai/gpt-6.1-terra'],
      'google/gemini-4-hydrogen': ['google/gemini-helium', 'moonshotai/kimi-k3.2-flash', 'openai/gpt-6.1-terra'],
      '*': ['google/gemini-helium', 'moonshotai/kimi-k3.2-flash', 'openai/gpt-6.1-terra'],
    },
  },

  // --- limits ---------------------------------------------------------------
  limits: {
    /** Agent-loop turns per role call. */
    maxTurns: 24,
    /** Retries per API request. */
    requestRetries: 3,
    /** Cap for {{file:...}} substitutions in config strings. */
    maxFileReadBytes: 256 * 1024,
    /** Cap of a file the tools may write. */
    maxWriteBytes: 4 * 1024 * 1024,
    /** Cap of the output a command tool returns. */
    maxOutputBytes: 64 * 1024,
    /** Wall-clock budget of one command. */
    commandTimeoutMs: 180_000,
    /** Largest accepted WebSocket frame. */
    maxFrameBytes: 1024 * 1024,
    /** Largest accepted body of an HTTP request. */
    maxBodyBytes: 8 * 1024 * 1024,
    /**
     * The budget of the memory of a run, in bytes.
     *
     * The file system of the run is flat: the code of the project goes into the memory
     * before the program starts, and the rest of the project stays on the disk — and the
     * note of a path says where the code lives. Zero means no preload: the memory holds
     * only what the program itself writes.
     */
    flatBytes: 64 * 1024 * 1024,
  },

  // --- tools ----------------------------------------------------------------
  /**
   * The tools the service exposes over MCP and to the agent.
   * `read` covers listing and reading, `write` covers every change of the disk,
   * `terminal` runs commands, `workspace` scans the project, `suggest` proposes
   * paths and commands.
   */
  tools: {
    read: true,
    write: true,
    list: true,
    search: true,
    terminal: true,
    workspace: true,
    suggest: true,
    /** Read the installed Agent Skills. */
    skills: true,
    /** Hand a bounded task to a sub-agent: a separate thread or process. */
    subagent: true,
    /** Write a program and run it in a sandbox, instead of calling the tools one by one. */
    code_mode: true,
    /** The eye of the service: shoot the page of the working directory. */
    browser: true,
    /** Ask the long-term memory of the project. */
    memory: true,
    /** Make pictures with the `ai-image` CLI of the house. */
    images: true,
    /** Work on the machines of the user over SSH: files, commands, tunnels and mounts. */
    remote: true,
    /** Let the tools write; when false the service is read-only. */
    allowWrite: true,
    /** Let the tools run commands; when false the terminal is off. */
    allowTerminal: true,
    /** The web rules, the modern-web guides and the deterministic web check/setup. */
    web: true,
  },

  // --- browser ---------------------------------------------------------------
  /**
   * The browser of the service: the engine that opens the page of the working directory.
   *
   * Ego Lite (`ego`) is the engine of the house when it is installed. Otherwise the
   * service falls back to headless Chrome/Edge, which is read-only: it opens a page and takes
   * a picture of it.
   */
  browser: {
    /** `auto` prefers Ego Lite, `ego` demands it, `chrome` demands a headless Chromium. */
    engine: 'auto',
    /** The path of the browser, when the usual places do not hold it. */
    executable: null,
    /** The path of the `ego-browser` command used to record a page, when PATH does not hold it. */
    egoBrowser: null,
    /** How long one call of the browser may take, in milliseconds. */
    timeoutMs: 45_000,
    /** The frame of the picture of the page: the width and the height in pixels. */
    viewport: { width: 1440, height: 900 },
  },

  // --- memory ----------------------------------------------------------------
  /**
   * The long-term memory of the project: the external program `ai-memory`.
   *
   * The memory holds what the project has already decided — the rules of it, the decisions
   * and the open questions. The program is asked through the tool `call_ai_memory`.
   */
  memory: {
    program: {
      /** The switch of the program of the memory: false means the tool answers "off". */
      enabled: true,
      /** The name of the program of the memory. */
      command: 'ai-memory',
      /** How long one call of the memory may take, in milliseconds. */
      timeoutMs: 60_000,
    },
  },

  // --- server ---------------------------------------------------------------
  /** The bus and the HTTP bridge. */
  server: {
    /**
     * The interface to listen on.
     *
     * `127.0.0.1` keeps the server to this machine. Another address (`0.0.0.0` for every
     * interface, or the address of the machine in the local network) lets an editor on
     * another machine — a Linux window over Remote-SSH, a second computer — reach the
     * server; the token of `serve.json` is then the only key, so it must not be shared.
     */
    host: '127.0.0.1',
    /** The port; 0 picks a free one. */
    port: 0,
    /**
     * The token of the bus and of the HTTP part.
     *
     * `null` means a new random token at every start — the default, and the right one for
     * a server only this machine talks to. A **fixed** token is for a server that an
     * editor on another machine reaches (`server.host`): the token is then the only key,
     * and a new one at every restart would force the user to edit the settings of the
     * editor again. A fixed token is stored in plain text in the configuration and in
     * `serve.json` (mode 0600), so it must be long and not shared.
     */
    token: null,
    /** How much the server asks before it runs a tool: ask | read | write | all. */
    approve: 'ask',
    /** Write serve.json into the home directory. */
    writeServeFile: true,
    /** Seconds a client may stay silent before the socket closes. */
    idleTimeoutMs: 90_000,
    /** Seconds between pings. */
    pingIntervalMs: 30_000,
  },

  // --- completion -----------------------------------------------------------
  /** The tab-autocomplete bridge. */
  completion: {
    /** Answer completion requests. */
    enabled: true,
    /** Extra tokens the bridge accepts beside the serve token. */
    tokens: [],
    /**
     * The model of the completion.
     *
     * A completion is a small action: the insertion of a few characters. The group of the
     * small models answers it — the cheapest model that fits the work.
     */
    model: 'deepseek/deepseek-v4.1-flash-1214',
    /**
     * The reasoning effort of the completion.
     *
     * **Off.** The reasoning is billed as the answer, and a ghost text is not a task to
     * think about: the model that "thinks" for a thousand tokens before it writes a line
     * costs a thousand tokens for a line the user may never accept. A model whose card
     * has no `none` answers with the lowest level of its ladder.
     */
    effort: 'none',
    /**
     * The cap of the answer of one completion, in tokens.
     *
     * An insertion is a few characters. The cap keeps a model from writing a whole file
     * into the ghost text — and paying for it. An answer the cap cut in half is thrown away
     * (see `completeAtCursor`), so the cap is the room for a whole line, not a budget.
     */
    maxOutputTokens: 1024,
    /** A document up to this size goes to the model whole, in bytes. */
    maxContextBytes: MAX_COMPLETION_CONTEXT_BYTES,
    /** The hard ceiling of the prompt of one completion, in bytes. */
    maxFrameBytes: MAX_COMPLETION_FRAME_BYTES,
    /** The most completions that run at once; the next one answers with an empty text. */
    maxConcurrent: 4,
    /** The deadline of one completion, in milliseconds. */
    timeoutMs: 30_000,
  },

  // --- MCP ------------------------------------------------------------------
  /**
   * The MCP server we run: the tools of this package, published to other agents.
   */
  mcp: {
    /** Run the MCP server next to the bus. */
    enabled: true,
    /** The transport of the MCP server: stdio | http. */
    transport: 'stdio',
    /** The port of the HTTP transport. */
    port: 0,
    /** Publish the tool list on initialize. */
    listTools: true,
  },
  /**
   * External MCP servers we call as clients. Each entry is either
   * `{ name, url }` for an HTTP server or `{ name, command, args }` for a server
   * started over stdio. The list lives in ~/.ai-serve/mcp.json.
   *
   * Entry: { name, url?, token?, command?, args?, env?, cwd?, enabled?, timeoutMs? }.
   * The proxy names the tools of a server `server__tool`, so two servers may have a tool
   * with the same name. The list starts empty: the servers of the user are his own.
   */
  mcpServers: [],

  // --- services -------------------------------------------------------------
  /**
   * External services we keep connected: other `ai-serve` instances.
   * Entry: { name, url, token }.
   */
  services: [],

  // --- remotes --------------------------------------------------------------
  /**
   * The machines of the user the agent may work on over SSH.
   *
   * The hosts of `~/.ssh/config` are known without an entry here; an entry names a host
   * the agent may not leave (`root`), the other roots it may pick per tool call (`roots`),
   * and the parameters the file of the user does not hold. The keys and the agent of the
   * machine are used — a password is never stored.
   *
   * Entry: { name, host?, user?, port?, root?, roots?, identityFile?, acceptUnknownHost?, strictHostKeyChecking? }.
   */
  remotes: [],

  // --- the house of the run ----------------------------------------------------
  /**
   * The house of the run: the ranks of the models of the house in their families.
   *
   * A path is a list of the places of a family: the role answers on the first place and
   * steps down to the next one when its work is done. The path belongs to the role: the
   * stages inherit it.
   */
  house: {
    ranks: { roles: {} },
  },

  // --- roles ----------------------------------------------------------------
  /**
   * Per-role overrides. Model/effort resolution chain:
   * role -> roles.default -> top level. `instructions` are appended to the
   * role prompt; `tools` limits the tools of that role.
   */
  roles: {
    default: { model: null, effort: null, summary: null, maxEffort: null, context: null, temperature: null, maxOutputTokens: null, instructions: null, tools: null },
    analyzer: {},
    director: {},
    executor: {},
    tooler: {},
    // The suggester answers questions about the project: a small action, a cheap model.
    suggester: { model: 'deepseek/deepseek-v4.1-flash' },
  },

  /** Extra named roles merged into the role registry at load. */
  customRoles: {},

  // --- skills ----------------------------------------------------------------
  /** Output root for role skills (read-only skill packs per role). */
  skills: { dir: null },
};

/** Allowed fields of one `roles.<name>` entry (null = inherited). */
export const ROLE_FIELDS = Object.freeze([
  'model', 'effort', 'summary', 'maxEffort', 'context', 'temperature',
  'maxOutputTokens', 'instructions', 'tools',
]);

export function cloneDefaults() {
  return structuredClone(defaults);
}

/**
 * Starter file written to ~/.ai-serve/config.json on first run: only the
 * fields a user is expected to edit; everything else stays on the defaults.
 */
export function defaultConfigText() {
  const starter = {
    model: defaults.model,
    reasoning: { effort: defaults.reasoning.effort, summary: defaults.reasoning.summary },
    backends: structuredClone(defaults.backends),
    server: {
      host: defaults.server.host,
      port: defaults.server.port,
      approve: defaults.server.approve,
    },
    tools: {
      allowWrite: defaults.tools.allowWrite,
      allowTerminal: defaults.tools.allowTerminal,
    },
    completion: {
      enabled: defaults.completion.enabled,
      model: defaults.completion.model,
    },
    completionBackends: structuredClone(defaults.completionBackends),
    write: structuredClone(defaults.write),
    modelFamilies: structuredClone(defaults.modelFamilies),
    modelGroups: structuredClone(defaults.modelGroups),
    mcp: {
      enabled: defaults.mcp.enabled,
      transport: defaults.mcp.transport,
    },
    mcpServers: structuredClone(defaults.mcpServers),
    memory: {
      program: {
        enabled: defaults.memory.program.enabled,
        command: defaults.memory.program.command,
      },
    },
  };
  return `${JSON.stringify(starter, null, 2)}\n`;
}

/** The enums the validator needs; re-exported here to keep the import graph flat. */
export { ENUMS };
