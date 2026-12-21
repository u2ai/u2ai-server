/**
 * @file src/shared/protocol.js
 * @module shared/protocol
 * @purpose The constants of the `ai-serve` protocol: the frames, the commands, the limits.
 *
 * The protocol is a stream of JSON texts over a WebSocket. Two sockets speak it: the bus
 * (the runs of the agent) and the completion socket (`/v1/complete`). Both use the same
 * frames, the same limits and the same names.
 *
 * @depends nothing
 * @usedBy shared/encoder, shared/decoder, server/ws, server/u2ai, server/http, agent/autocomplete
 * @exports PROTOCOL_VERSION, MAX_FRAME_BYTES, MAX_COMPLETION_CONTEXT_BYTES,
 *          MAX_COMPLETION_FRAME_BYTES, TOOL_REQUEST_TIMEOUT_MS, COMPLETION_WINDOWS, COMMANDS,
 *          APPROVE_MODES, DECISIONS, START_FIELDS, REJECTED_START_FIELDS, FRAME_TYPES,
 *          EVENT_TYPES, PROCESSABLE_TOOLS, END_STATUSES, ROLES, MAX_CLIENT_TOOLS,
 *          CLIENT_TOOL_SEPARATOR, completionWindowLines
 * @ai.tags protocol, shared
 * @ai.hint pure
 */

/** The version of the protocol. The client sends it in the `hello` frame. */
export const PROTOCOL_VERSION = '0.4';

/** Largest accepted frame. A bigger frame closes the socket with the code 1009. */
export const MAX_FRAME_BYTES = 1_048_576;

/**
 * A document up to this size goes to the model whole.
 *
 * **The completion is asked on every pause of the typing**, so every byte of the window is
 * paid for again and again: a window of a quarter of a megabyte turns a day of typing into
 * a fortune. A completion needs the lines around the cursor, and the names they hold — not
 * the file. So the whole file goes only when it is really small, and a bigger one is cut to
 * the window below.
 */
export const MAX_COMPLETION_CONTEXT_BYTES = 32_768;

/**
 * A window bigger than this shrinks further.
 *
 * This is the hard ceiling of the prompt of one completion: whatever the lines of the file
 * are, the model never sees more than this.
 */
export const MAX_COMPLETION_FRAME_BYTES = 65_536;

/**
 * How long the server waits for the answer of the holder of a tool.
 *
 * A holder that is working sends `tool.progress` with the id of the request, and the wait
 * is renewed: a command that runs for minutes is not cut off at the threshold of the first
 * wait. A holder that never answers — or that died in the middle of the work — must not
 * hold the run forever: the request fails and the run goes on.
 */
export const TOOL_REQUEST_TIMEOUT_MS = 120_000;

/**
 * The radii of the window around the cursor: the lines above and below it.
 *
 * The window shrinks when the frame does not fit: 80/20, then 40/10, 20/5, 10/2, 5/1, and
 * at last the line of the cursor alone.
 *
 * **The first radius is the price of the whole feature.** A completion is asked on every
 * pause of the typing, so the window of two hundred and fifty lines was paid for hundreds
 * of times a day. Eighty lines above and twenty below hold the names the insertion needs —
 * the imports, the signature, the body of the function — and cost a third of that.
 * @type {ReadonlyArray<readonly [number, number]>}
 */
export const COMPLETION_WINDOWS = Object.freeze([
    Object.freeze([80, 20]),
    Object.freeze([40, 10]),
    Object.freeze([20, 5]),
    Object.freeze([10, 2]),
    Object.freeze([5, 1]),
    Object.freeze([0, 0]),
]);

/** The commands a client may start. */
export const COMMANDS = Object.freeze(['ask', 'run', 'chat', 'image']);

/** How much the server asks before it runs a tool. */
export const APPROVE_MODES = Object.freeze(['ask', 'read', 'write', 'all']);

/** The answers of a client to a request of the server. */
export const DECISIONS = Object.freeze(['yes', 'no', 'always', 'abort']);

/** The roles of a socket. */
export const ROLES = Object.freeze(['client', 'publisher']);

/** The statuses a run may end with. */
export const END_STATUSES = Object.freeze(['completed', 'failed', 'cancelled', 'detached']);

/**
 * The fields a `start` frame may carry.
 *
 * The list is closed on purpose: a field the server does not know is a mistake of the client,
 * and a silent mistake is worse than a clear error.
 */
export const START_FIELDS = Object.freeze([
    'type', 'command', 'prompt', 'cwd', 'approve', 'effort', 'summary', 'reasoningMode', 'instructions',
    'images', 'files', 'detail', 'out', 'session', 'store', 'web', 'imagesTool', 'tools', 'noTools',
    'maxTurns', 'budgetUsd', 'budgetTokens', 'maxOutputTokens', 'temperature', 'verbosity', 'shell',
    'stream', 'size', 'complexity', 'format', 'imageBackground', 'partials', 'imageModel', 'count',
    'schema', 'role', 'single', 'team', 'memory', 'processing', 'extract', 'noExtract',
    'model', 'continue',
]);

/**
 * The fields of a `start` frame the server refuses by name.
 *
 * `background`, `detach` and `job` mean that the run outlives the socket that started it.
 * The bus of this server does not keep such runs: the client would wait for an answer that
 * never comes.
 */
export const REJECTED_START_FIELDS = Object.freeze(['background', 'detach', 'job']);

/** The frames a client may send. */
export const FRAME_TYPES = Object.freeze([
    'hello', 'start', 'input', 'approve', 'answer', 'complete', 'cancel', 'subscribe', 'unsubscribe', 'ping',
    'processing.claim', 'tool.progress', 'tool.result', 'tools.register', 'resume', 'model',
]);

/**
 * The largest list of the tools a client may publish in one frame.
 *
 * The list is the catalog of the editor: a few dozen tools, not a thousand.
 */
export const MAX_CLIENT_TOOLS = 200;

/**
 * The separator between the name of a client and the name of its tool.
 *
 * The tools of the clients live in the same namespace as the tools of the package, so the
 * names must not collide: every tool of a client is named `client__tool`.
 */
export const CLIENT_TOOL_SEPARATOR = '__';

/**
 * The events of a run.
 *
 * The names are the ones the extension reads: `text.delta` is the text of the answer,
 * `tool.call.start` and `tool.call.done` are the tools, `reasoning.delta` is the thinking of
 * the model, and the rest is the life of the run.
 *
 * The names `tool.exec.start` and `tool.exec.done` are the frames of the bus — the tool
 * call as the client of the bus sees it. They stay in the list: the extension of the
 * house reads them.
 */
export const EVENT_TYPES = Object.freeze([
    'text.delta', 'text.done', 'reasoning.start', 'reasoning.delta', 'reasoning.done', 'tool.call.start', 'tool.call.done',
    'tool.exec.start', 'tool.exec.done',
    'warning', 'error', 'image.saved', 'image.progress', 'response.done',
    'approval.pending', 'question.pending', 'processing.held',
    'processing.claimed', 'processing.released', 'tool.request',
    'subagent.start', 'subagent.status', 'subagent.done',
    'model.changed',
    'write.ready', 'back.request', 'back.result',
    'plan.updated',
]);

/**
 * The tools a client may hold for a run.
 *
 * The names are the ones of the monolith of the version 0.2: an extension that holds
 * `replace_text` keeps working, and the server maps the name to `replace_in_file`.
 */
export const PROCESSABLE_TOOLS = Object.freeze([
    'copy_path', 'delete_file', 'list_files', 'read_file', 'replace_text', 'replace_in_file',
    'run_command', 'run_script', 'search_files', 'write_file',
]);

/**
 * The lines around the cursor for one radius of the window.
 * @param {number} radius the index in COMPLETION_WINDOWS
 * @returns {readonly [number, number]}
 * @ai.hint pure
 */
export function completionWindowLines(radius) {
    const index = Number.isSafeInteger(radius) && radius >= 0 && radius < COMPLETION_WINDOWS.length
        ? radius
        : 0;
    return COMPLETION_WINDOWS[index];
}
