/**
 * @file src/server/u2ai.js
 * @module server/u2ai
 * @purpose The hub of the bus: the runs, the subscribers, the approvals and the questions.
 *
 *   The bus is a stream of frames over one WebSocket. A client says `hello` with the token
 *   of the server, starts a run with `start`, and reads the life of the run: `run.started`,
 *   `run.event` for every event of the run, and `run.ended` when it is over.
 *
 *   Two kinds of the events need the client: the approval of a tool and the question of
 *   the model. The hub asks the owner of the run and waits for the answer; the wait ends
 *   when the run ends, when the socket dies, or when the signal of the run is aborted.
 *
 *   The hub knows nothing about the work itself: the runner is plugged in by the caller,
 *   and the hub only keeps the bookkeeping of the runs.
 *
 *   A client may hold a tool of a run for itself: it sends `processing.claim`, and the
 *   server asks that client to run the tool with `tool.request` instead of running it.
 *   The client answers with `tool.result`.
 *
 *   A client may also publish the tools of its own — the file system of the editor, the
 *   terminal of the editor — with `tools.register`. The server keeps the catalog of every
 *   client, and `callClientTool` asks the owner of a tool to run it.
 *
 * @depends node:crypto, shared/protocol, shared/decoder, shared/encoder
 * @usedBy server/serve, cli
 * @exports createHub, attachConnection, attachCompletionSocket
 * @ai.tags websocket, runs, hub
 * @ai.hint io
 */

import { randomUUID } from 'node:crypto';
import { COMMANDS, FRAME_TYPES, DECISIONS, PROTOCOL_VERSION, TOOL_REQUEST_TIMEOUT_MS, CLIENT_TOOL_SEPARATOR } from '../shared/protocol.js';
import { validateFrame, validateStart, decodeFrame } from '../shared/decoder.js';
import { executeToolRequest } from '../tools/tools.js';
import { createThreadStore } from './thread.js';
import {
    errorFrame,
    encodeFrame,
    readyFrame,
    runStartedFrame,
    runEndedFrame,
    runEventFrame,
    approvalRequestFrame,
    questionRequestFrame,
    toolCallFrame,
    toolsRegisteredFrame,
} from '../shared/encoder.js';

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The error of an aborted run.
 * @returns {Error}
 * @ai.hint pure
 */
function abortError() {
    const error = new Error('The run was aborted.');
    error.name = 'AbortError';
    error.code = 'ABORT_ERR';
    return error;
}

/**
 * The run as the clients see it.
 * @param {object} run
 * @returns {object}
 * @ai.hint pure
 */
function publicRun(run) {
    return {
        id: run.id,
        source: run.source,
        command: run.command,
        title: run.title,
        cwd: run.cwd,
        status: run.status,
        startedAt: run.startedAt,
    };
}

/**
 * Create the hub of the bus.
 *
 * @param {{ token: string, onStart?: Function, onComplete?: Function|null,
 *           toolTimeoutMs?: number, createId?: () => string, now?: () => string }} options
 * @returns {object}
 * @exports
 * @ai.hint io
 */
export function createHub({
    token,
    onStart = async () => {},
    onComplete = null,
    toolTimeoutMs = TOOL_REQUEST_TIMEOUT_MS,
    createId = () => randomUUID(),
    now = () => new Date().toISOString(),
} = {}) {
    /** @type {Map<string, object>} */
    const sockets = new Map();
    /** @type {Map<string, object>} */
    const runs = new Map();
    /** @type {Map<string, { runId: string, ownerId: string, kind: string, resolve: Function }>} */
    const pending = new Map();
    /**
     * The requests that are already settled: answered, timed out, aborted or dropped
     * with their holder. A late `tool.result` — a command that finished after the wait
     * of the server was over — is a normal race of a long call, not a mistake of the
     * client: the hub recognises its own id and ignores the frame instead of answering
     * with an error that the panel would show as a failure of the run.
     * @type {Map<string, number>}
     */
    const settled = new Map();
    /** How many settled ids are remembered, and for how long. */
    const SETTLED_LIMIT = 512;
    const SETTLED_TTL_MS = 10 * 60_000;

    /**
     * Remember a request that is settled, so a late answer is ignored.
     * @param {string} requestId
     * @returns {void}
     * @ai.hint pure
     */
    function rememberSettled(requestId) {
        const id = String(requestId ?? '');
        if (!id) return;
        const at = Date.now();
        // Delete first: a repeated id moves to the end, so the map stays ordered by age.
        settled.delete(id);
        settled.set(id, at);
        while (settled.size > SETTLED_LIMIT) {
            const oldest = settled.keys().next().value;
            settled.delete(oldest);
        }
        for (const [key, stamp] of settled) {
            if (at - stamp <= SETTLED_TTL_MS) break;
            settled.delete(key);
        }
    }

    /**
     * Was this request settled recently?
     * @param {string} requestId
     * @returns {boolean}
     * @ai.hint pure
     */
    function isSettled(requestId) {
        const id = String(requestId ?? '');
        if (!id || !settled.has(id)) return false;
        const stamp = settled.get(id);
        if (Date.now() - stamp > SETTLED_TTL_MS) {
            settled.delete(id);
            return false;
        }
        return true;
    }
    /** @type {Map<string, Array<{ name: string, description: string, parameters: object, client: string, tool: string }>>} */
    const clientTools = new Map();
    /**
     * The listeners of the runs without an owner: the runs of a session of the protocol.
     *
     * A run of the bus is owned by a socket, and the approval of a tool goes to that
     * socket. A session of the protocol has no socket — its approval goes to the **agent**
     * of the protocol, which asks the client with `session/request_permission` and answers
     * the bus. So the run has a listener instead of an owner.
     *
     * @type {Map<string, (event: { type: string, requestId: string, request: object }) => void>}
     */
    const listeners = new Map();

    /**
     * Send a frame to one socket. A broken socket never breaks the hub.
     * @param {object} socket
     * @param {object} frame
     * @returns {void}
     * @ai.hint pure
     */
    const send = (socket, frame) => {
        try { socket.send(frame); } catch { /* the socket is gone */ }
    };

    /**
     * Send a frame to the sockets that pass the test.
     * @param {object} frame
     * @param {(socket: object) => boolean} [include]
     * @returns {void}
     * @ai.hint pure
     */
    const broadcast = (frame, include = (socket) => socket.authed) => {
        for (const socket of sockets.values()) if (include(socket)) send(socket, frame);
    };

    /**
     * Publish one event of a run to the subscribers of the run.
     * @param {string} runId
     * @param {object} event
     * @returns {void}
     * @ai.hint pure
     */
    function publish(runId, event) {
        const frame = runEventFrame(runId, event);
        broadcast(frame, (socket) => socket.authed && (socket.all || socket.subs.has(runId)));
    }

    /**
     * Open a run for a session of the Agent Client Protocol.
     *
     *   A run of the bus belongs to a socket: the client starts it, and the run ends with
     *   the socket. A session of the protocol has no socket — it is a conversation, and
     *   it lives as long as the client wants it.
     *
     *   But the tools still go through the same road: the hub asks the holder of a tool
     *   (the client that claimed it), and if nobody holds it, the server runs it. So the
     *   run is opened **without an owner**: the tools work, and the run is closed when
     *   the session says so.
     *
     * @param {string} runId the id of the run
     * @returns {object|null} the run, or null when the id is taken
     * @ai.hint pure
     */
    function openDirectRun(runId) {
        const id = String(runId ?? '').trim();
        if (!id) return null;
        if (runs.has(id)) return null;
        const run = {
            id,
            ownerId: null,
            status: 'running',
            startedAt: now(),
            controller: new AbortController(),
            queue: [],
            waiters: [],
            holders: new Map(),
            source: 'acp',
            command: 'run',
            title: '',
            cwd: '',
            prompt: '',
        };
        runs.set(run.id, run);
        return run;
    }

    /**
     * Open a run.
     * @param {object} socket
     * @param {{ source?: string, command?: string, title?: string, cwd?: string, prompt?: string }} fields
     * @returns {object}
     * @ai.hint pure
     */
    function openRun(socket, fields) {
        const run = {
            id: createId(),
            ownerId: socket.id,
            status: 'running',
            startedAt: now(),
            controller: new AbortController(),
            queue: [],
            waiters: [],
            holders: new Map(),
            source: 'client',
            command: null,
            title: '',
            cwd: '',
            prompt: '',
            /**
             * The conversation of the run: the words of the user, the answers of the
             * model and the calls of the tools.
             *
             * The run that stopped at the limit of the turns **keeps** it — so the
             * client may continue the work from the point where it stopped, and the
             * model does not begin from nothing.
             */
            history: [],
            /**
             * The plan of the run: the last snapshot from `plan.updated`. A run that stops
             * keeps it with the conversation, so a continuation restores the plan.
             */
            plan: null,
            /**
             * The run that this one continues: the id of it, and the words that
             * continue it.
             */
            continues: null,
            ...fields,
        };
        runs.set(run.id, run);
        return run;
    }

    /**
     * The runs that are still going.
     * @returns {object[]}
     * @ai.hint pure
     */
    // The runs the client may take back: the ones that go on and the ones that **wait**
    // for their client. A run that waits is not listed as running — the client would
    // not know that its work is still there.
    const runningRuns = () => [...runs.values()]
        .filter((run) => run.status === 'running' || run.status === 'waiting')
        .map(publicRun);

    /**
     * The runs that stopped, and the conversation of them.
     *
     * A run that stopped at the limit of the turns is **not** forgotten: the client
     * may continue the work from the point where it stopped, and the model must see
     * what it has already done. So the conversation of the run is kept here, and the
     * run of the continuation takes it.
     *
     * @type {Map<string, { ownerId: string, command: string, cwd: string, prompt: string,
     *   history: object[], title: string, finishedAt: string }>}
     */
    const stopped = new Map();

    /** How many stopped runs the hub keeps. */
    const STOPPED_LIMIT = 32;

    /**
     * The thread of every client: the questions it asked and the answers it got.
     *
     * The run of the panel begins from nothing — and the second question of the user finds
     * an agent that knows nothing about the first. The thread is the memory of the client:
     * the next run starts from the words of the last one.
     */
    const threads = createThreadStore();

    /**
     * The thread of a client.
     * @param {string} ownerId
     * @returns {Array<{ role: string, text: string }>}
     */
    function threadOf(ownerId) {
        return threads.get(ownerId);
    }

    /**
     * Put the thread of a client.
     * @param {string} ownerId
     * @param {Array<{ role: string, text: string }>} messages
     * @returns {void}
     */
    function keepThread(ownerId, messages) {
        threads.set(ownerId, messages);
    }

    /**
     * End a run and release everything that waits for it.
     * @param {string} runId
     * @param {string} status
     * @param {number} [exitCode]
     * @returns {void}
     * @ai.hint pure
     */
    function finish(runId, status, exitCode = 0) {
        const run = runs.get(runId);
        if (!run || run.status !== 'running') return;
        run.status = status;
        broadcast(runEndedFrame(runId, status, exitCode));
        const waiters = run.waiters;
        run.waiters = [];
        for (const waiter of waiters) waiter.reject(abortError());
        for (const [requestId, item] of [...pending]) {
            if (item.runId !== runId) continue;
            rememberSettled(requestId);
            if (item.kind === 'approval') item.resolve('abort');
            else if (item.kind === 'question') item.resolve(null);
            else if (item.kind === 'tool') item.resolve(new Error('The run is over.'));
            pending.delete(requestId);
        }
        // The conversation of the run is kept: the work may be continued from the point
        // where it stopped, and the model must see what it has already done.
        if (Array.isArray(run.history) && run.history.length && run.ownerId) {
            stopped.set(runId, {
                ownerId: run.ownerId,
                command: run.command,
                cwd: run.cwd,
                prompt: run.prompt,
                history: run.history,
                plan: run.plan ?? null,
                title: run.title,
                finishedAt: now(),
            });
            while (stopped.size > STOPPED_LIMIT) {
                const oldest = stopped.keys().next().value;
                stopped.delete(oldest);
            }
        }
        runs.delete(runId);
    }

    /**
     * The conversation of a stopped run: the words of the user, the answers of the
     * model and the calls of the tools.
     *
     * @param {string} runId
     * @returns {object[]|null}
     */
    function historyOf(runId) {
        const entry = stopped.get(String(runId ?? ''));
        return entry ? entry.history : null;
    }

    /**
     * Put the conversation of a run into it.
     *
     * The agent fills the conversation as it goes — and the run that stops keeps it, so
     * the work may be continued from the point where it stopped.
     *
     * @param {string} runId
     * @param {object[]} conversation
     * @returns {void}
     * @ai.hint pure
     */
    function keepHistory(runId, conversation) {
        const run = runs.get(String(runId ?? ''));
        if (!run || !Array.isArray(conversation) || !conversation.length) {
            return;
        }
        run.history = conversation;
    }

    /**
     * The plan of a stopped run: the snapshot of its last `plan.updated`.
     *
     * @param {string} runId
     * @returns {object|null}
     */
    function planOf(runId) {
        const entry = stopped.get(String(runId ?? ''));
        return entry?.plan ?? null;
    }

    /**
     * Keep the plan of a run: the agent tells the hub with every `plan.updated`, so a
     * continuation restores it even when the run of the continuation is a new one.
     *
     * @param {string} runId
     * @param {object|null} plan
     * @returns {void}
     */
    function keepPlan(runId, plan) {
        const run = runs.get(String(runId ?? ''));
        if (!run) return;
        run.plan = plan && typeof plan === 'object' ? plan : null;
    }

    /**
     * Wait for the answer of the client: an approval or a question.
     * @param {string} runId
     * @param {'approval'|'question'} kind
     * @param {AbortSignal|undefined} signal
     * @param {*} aborted the answer of a run that ends
     * @param {(requestId: string) => void} notify
     * @returns {Promise<*>}
     * @ai.hint pure
     */
    function waitControl(runId, kind, signal, aborted, notify) {
        const run = runs.get(runId);
        if (!run || signal?.aborted) return Promise.resolve(aborted);
        const requestId = createId();
        return new Promise((resolve) => {
            /**
             * @param {*} value
             * @returns {void}
             * @ai.hint pure
             */
            const done = (value) => {
                rememberSettled(requestId);
                pending.delete(requestId);
                signal?.removeEventListener('abort', onAbort);
                resolve(value);
            };
            /**
             * @returns {void}
             * @ai.hint pure
             */
            const onAbort = () => done(aborted);
            pending.set(requestId, { runId, ownerId: run.ownerId, kind, resolve: done });
            if (signal) signal.addEventListener('abort', onAbort, { once: true });
            notify(requestId);
        });
    }

    /**
     * Ask the owner of a run for the permission of a tool.
     * @param {string} runId
     * @param {{ name?: string, category?: string, preview?: string }} request
     * @param {AbortSignal} [signal]
     * @returns {Promise<'yes'|'no'|'always'|'abort'>}
     * @ai.hint pure
     */
    function requestApproval(runId, request, signal) {
        return waitControl(runId, 'approval', signal, 'abort', (requestId) => {
            publish(runId, { type: 'approval.pending', name: request?.name ?? null, category: request?.category ?? null });
            const run = runs.get(runId);
            const owner = run ? sockets.get(run.ownerId) : null;
            // A run of the bus has an owner: a socket of the client. A run of a session of
            // the protocol has no socket — its owner is the **listener** of the run: the
            // agent of the protocol, which asks the client with `session/request_permission`.
            const listener = run?.ownerId ? null : listeners.get(runId);
            if (listener) {
                listener({ type: 'approval', requestId, request: request ?? {} });
                return;
            }
            owner?.send(approvalRequestFrame(runId, requestId, request ?? {}));
        });
    }

    /**
     * Ask the owner of a run a question.
     * @param {string} runId
     * @param {string} question
     * @param {AbortSignal} [signal]
     * @returns {Promise<string|null>}
     * @ai.hint pure
     */
    function requestQuestion(runId, question, signal) {
        return waitControl(runId, 'question', signal, null, (requestId) => {
            publish(runId, { type: 'question.pending', question: String(question ?? '') });
            const run = runs.get(runId);
            const owner = run ? sockets.get(run.ownerId) : null;
            owner?.send(questionRequestFrame(runId, requestId, question));
        });
    }

    /**
     * Wait for the next line of the owner of a run.
     * @param {string} runId
     * @param {AbortSignal} [signal]
     * @returns {Promise<string>}
     * @ai.hint pure
     */
    function waitInput(runId, signal) {
        const run = runs.get(runId);
        if (!run) return Promise.reject(abortError());
        if (run.queue.length) return Promise.resolve(run.queue.shift());
        return new Promise((resolve, reject) => {
            /**
             * @param {Error} error
             * @returns {void}
             * @ai.hint pure
             */
            const fail = (error) => {
                run.waiters = run.waiters.filter((item) => item.reject !== fail);
                signal?.removeEventListener('abort', onAbort);
                reject(error);
            };
            /**
             * @returns {void}
             * @ai.hint pure
             */
            const onAbort = () => fail(abortError());
            run.waiters.push({
                resolve: (text) => { signal?.removeEventListener('abort', onAbort); resolve(text); },
                reject: fail,
            });
            if (signal) signal.addEventListener('abort', onAbort, { once: true });
        });
    }

    /**
     * Attach a client to the bus.
     * @param {{ send: Function, close: Function }} transport
     * @returns {object} the socket of the hub
     * @ai.hint io
     */
    function connect(transport) {
        const socket = {
            id: randomUUID(),
            send: (frame) => transport.send(frame),
            close: (code) => transport.close(code),
            role: null,
            name: null,
            authed: false,
            subs: new Set(),
            all: false,
            completionAborts: new Set(),
        };
        sockets.set(socket.id, socket);
        return socket;
    }

    /**
     * A client is gone: the runs it owned **wait** for it, the runs it watched go on.
     *
     * The connection of the editor drops — a sleep of the machine, a network that
     * blinked — and the work of the agent is many minutes long. So the run is **not**
     * killed: it waits for the client to come back, and the conversation of it is
     * kept. The client that comes back takes the run of its own again, and the work
     * continues from the point where it stopped.
     *
     * @param {object} socket
     * @returns {void}
     * @ai.hint pure
     */
    function disconnect(socket) {
        sockets.delete(socket.id);
        clientTools.delete(socket.id);
        for (const controller of [...(socket.completionAborts ?? [])]) {
            try { controller.abort(); } catch { /* already aborted */ }
        }
        socket.completionAborts?.clear?.();
        for (const [requestId, item] of [...pending]) {
            if (item.kind !== 'tool' && item.kind !== 'client-tool') continue;
            if (item.holderId !== socket.id) continue;
            rememberSettled(requestId);
            item.resolve(new Error('The holder of the tool is gone.'));
            pending.delete(requestId);
        }
        for (const run of [...runs.values()]) {
            if (run.status !== 'running') continue;
            if (run.ownerId !== socket.id) continue;
            // The run waits for its owner: the work of the agent is long, and a network
            // that blinked must not throw the work away. The owner that comes back
            // takes it again — and the run is ended only when the client gives it up.
            run.status = 'waiting';
            run.previousOwnerId = socket.id;
            run.ownerId = null;
            run.controller?.abort();
            run.waitingSince = now();
        }
    }

    /**
     * End every run: the server is stopping.
     * @returns {void}
     * @ai.hint pure
     */
    function shutdown() {
        for (const run of [...runs.values()]) {
            if (run.status !== 'running') continue;
            run.controller?.abort();
            finish(run.id, 'cancelled', 130);
        }
    }

    /**
     * The run of the frame, when the socket owns it.
     * @param {object} socket
     * @param {unknown} runId
     * @returns {object|null}
     * @ai.hint pure
     */
    function owned(socket, runId) {
        const run = typeof runId === 'string' ? runs.get(runId) : null;
        if (!run || run.status !== 'running') {
            send(socket, errorFrame('unknown_run', 'The run is unknown or already finished.'));
            return null;
        }
        if (run.ownerId !== socket.id) {
            send(socket, errorFrame('not_owner', 'Only the owner of the run may send this frame.'));
            return null;
        }
        return run;
    }

    /**
     * Start a run.
     * @param {object} socket
     * @param {object} frame
     * @returns {void}
     * @ai.hint io
     */
    function start(socket, frame) {
        const checked = validateStart(frame);
        if (!checked.ok) {
            send(socket, errorFrame(checked.code, checked.message));
            return;
        }
        const prompt = typeof frame.prompt === 'string' ? frame.prompt : '';
        const run = openRun(socket, {
            source: 'client',
            command: frame.command,
            title: `${frame.command} ${prompt}`.trim().slice(0, 200),
            cwd: typeof frame.cwd === 'string' ? frame.cwd : '',
            prompt,
            // The frame of the run stays with it: a frame of `model` changes the model
            // of a run that is going on, and the run must see the change.
            frame,
        });
        socket.subs.add(run.id);
        broadcast(runStartedFrame(publicRun(run)));
        if (frame.command === 'chat' && prompt.trim()) run.queue.push(prompt);
        run.startPromise = Promise.resolve().then(() => onStart(run, frame)).catch((error) => {
            publish(run.id, { type: 'warning', message: error?.message ?? String(error) });
            finish(run.id, 'failed', error?.exitCode ?? 1);
        });
    }

    /**
     * Read one frame of a client.
     * @param {object} socket
     * @param {object} frame
     * @returns {Promise<void>}
     * @ai.hint io
     */
    async function receive(socket, frame) {
        if (!isRecord(frame) || typeof frame.type !== 'string') {
            send(socket, errorFrame('bad_request', 'The frame must be a JSON object.'));
            return;
        }
        if (!socket.authed) {
            if (frame.type !== 'hello') {
                send(socket, errorFrame('unauthorized', 'Send hello with the token first.'));
                socket.close(1008);
                return;
            }
            if (frame.token !== token) {
                send(socket, errorFrame('unauthorized', 'The token is wrong.'));
                socket.close(1008);
                return;
            }
            if (frame.role !== 'client') {
                send(socket, errorFrame('bad_request', 'The role of this bus is client.'));
                socket.close(1008);
                return;
            }
            socket.authed = true;
            socket.role = 'client';
            const asked = typeof frame.name === 'string' ? frame.name.trim() : '';
            socket.name = asked ? asked.slice(0, 40) : `client-${socket.id.slice(0, 8)}`;
            const ready = readyFrame(runningRuns());
            ready.protocol = PROTOCOL_VERSION;
            send(socket, ready);
            return;
        }
        if (frame.type === 'hello') {
            send(socket, errorFrame('conflict', 'The hello frame was already sent.'));
            return;
        }
        const checked = validateFrame(frame);
        if (!checked.ok) {
            send(socket, errorFrame(checked.code, checked.message));
            return;
        }
        switch (frame.type) {
            case 'start':
                return start(socket, frame);
            case 'subscribe':
                return subscribe(socket, frame.runId, true);
            case 'unsubscribe':
                return subscribe(socket, frame.runId, false);
            case 'resume': {
                // The client comes back and takes the run of its own again: the run
                // waited for it while the connection was down.
                const run = runs.get(String(frame.runId ?? ''));
                if (!run || run.status !== 'waiting') {
                    send(socket, errorFrame('bad_request', 'There is no run that waits for this client.'));
                    return;
                }
                run.ownerId = socket.id;
                run.status = 'running';
                socket.subs.add(run.id);
                for (const [name, holderId] of run.holders) {
                    if (holderId === run.previousOwnerId) run.holders.set(name, socket.id);
                }
                // The run is alive again — and the model continues the work.
                run.controller = new AbortController();
                const controller = run.controller;
                run.startPromise = Promise.resolve(run.startPromise).then(() => {
                    if (run.status === 'running' && run.controller === controller && typeof run.resume === 'function') {
                        return run.resume();
                    }
                }).catch((error) => {
                        publish(run.id, { type: 'error', message: error?.message ?? String(error) });
                        finish(run.id, 'failed', 1);
                });
                send(socket, runStartedFrame(publicRun(run)));
                publish(run.id, { type: 'text.delta', text: '' });
                return;
            }
            case 'cancel': {
                const run = owned(socket, frame.runId);
                if (!run) return;
                run.controller?.abort();
                finish(run.id, 'cancelled', 130);
                return;
            }
            case 'model': {
                // **The model of a run that is going on.** The run keeps everything it
                // has — the conversation, the files it wrote, the rights, the memory — and
                // the next turn is answered by the new model. The agent sees the change on
                // its next turn and says so in the run.
                const run = owned(socket, frame.runId);
                if (!run) return;
                if (!isRecord(run.frame)) {
                    send(socket, errorFrame('bad_request', 'This run does not take a model.'));
                    return;
                }
                run.frame.model = frame.model.trim();
                return;
            }
            case 'input': {
                const run = owned(socket, frame.runId);
                if (!run) return;
                const text = typeof frame.text === 'string' ? frame.text : '';
                const input = frame.images?.length || frame.files?.length
                    ? { text, images: frame.images ?? [], files: frame.files ?? [] }
                    : text;
                const waiter = run.waiters.shift();
                if (waiter) waiter.resolve(input);
                else run.queue.push(input);
                return;
            }
            case 'approve':
            case 'answer':
                return control(socket, frame);
            case 'processing.claim':
                return claim(socket, frame);
            case 'tool.progress':
                return toolProgress(socket, frame);
            case 'tool.result':
                return toolResult(socket, frame);
            case 'tools.register':
                return registerTools(socket, frame);
            case 'complete': {
                // A `complete` frame on the bus is served too: the editor's completion
                // socket is `/v1/complete`, and a client that sends it here is answered
                // the same way. The abort of the socket stops it.
                if (!onComplete) {
                    send(socket, errorFrame('not_ready', 'The completion bridge is not running yet.'));
                    return;
                }
                const controller = new AbortController();
                socket.completionAborts.add(controller);
                const completed = await Promise.resolve()
                    .then(() => onComplete(frame, { signal: controller.signal }))
                    .then((answer) => ({ text: String(answer?.text ?? answer ?? '') }), (error) => ({ error }))
                    .finally(() => socket.completionAborts.delete(controller));
                if (controller.signal.aborted) return;
                if (completed.error) {
                    send(socket, errorFrame('completion_failed', completed.error?.message ?? 'The completion failed.'));
                    return;
                }
                send(socket, { type: 'completion', id: frame.id, text: completed.text });
                return;
            }
            case 'ping':
                send(socket, { type: 'pong', id: frame.id ?? null });
                return;
            default:
                send(socket, errorFrame('unknown_type', `Unknown frame type: ${frame.type}.`));
        }
    }

    /**
     * Subscribe a client to a run, or to every run.
     * @param {object} socket
     * @param {unknown} runId
     * @param {boolean} on
     * @returns {void}
     * @ai.hint pure
     */
    function subscribe(socket, runId, on) {
        if (runId === '*') {
            socket.all = on;
            return;
        }
        if (typeof runId !== 'string' || !runs.has(runId)) {
            send(socket, errorFrame('unknown_run', 'The run is unknown or already finished.'));
            return;
        }
        if (on) socket.subs.add(runId);
        else socket.subs.delete(runId);
    }

    /**
     * The names of the tools that the sockets hold for the run.
     * @param {object} run
     * @returns {string[]}
     * @ai.hint pure
     */
    function heldTools(run) {
        return [...run.holders.keys()].sort();
    }

    /**
     * A socket holds the tools of a run for itself.
     *
     * The tools that another socket held and this socket takes are released: that socket
     * gets `processing.released`. The socket that claimed gets `processing.claimed`, and
     * the run publishes `processing.held` with the names of the tools that are held.
     *
     * @param {object} socket
     * @param {object} frame
     * @returns {void}
     * @ai.hint pure
     */
    function claim(socket, frame) {
        const run = typeof frame.runId === 'string' ? runs.get(frame.runId) : null;
        if (!run || run.status !== 'running') {
            send(socket, errorFrame('unknown_run', 'The run is unknown or already finished.'));
            return;
        }
        const tools = Array.isArray(frame.tools) ? frame.tools.map(String) : [];
        const next = new Set(tools);
        /** @type {Map<string, string[]>} */
        const released = new Map();
        for (const [name, holderId] of [...run.holders.entries()]) {
            const mine = holderId === socket.id;
            if (mine && !next.has(name)) run.holders.delete(name);
            if (!mine && next.has(name)) {
                run.holders.delete(name);
                const names = released.get(holderId) ?? [];
                names.push(name);
                released.set(holderId, names);
            }
        }
        for (const name of tools) run.holders.set(name, socket.id);
        for (const [holderId, names] of released) {
            sockets.get(holderId)?.send({ type: 'processing.released', runId: run.id, tools: names.sort() });
        }
        socket.send({ type: 'processing.claimed', runId: run.id, tools: [...tools] });
        publish(run.id, { type: 'processing.held', tools: heldTools(run) });
    }

    /**
     * Ask the holder of a tool to run it.
     *
     * A tool that nobody holds is not a request: the answer is `null`, and the caller
     * runs the tool itself. A holder that does not answer in time is a failure: the run
     * goes on without the tool.
     *
     * @param {string} runId
     * @param {string} name
     * @param {object} args
     * @param {{ signal?: AbortSignal|null, timeoutMs?: number }} [options]
     * @returns {Promise<{ output: string, summary: string, changes: object[] }|null>}
     * @ai.hint pure
     */
    function requestTool(runId, name, args = {}, { signal = null, timeoutMs = toolTimeoutMs } = {}) {
        if (signal?.aborted) return Promise.reject(abortError());
        const run = runs.get(runId);
        if (!run || run.status !== 'running') {
            // A run of the bus has an owner — a socket of the client. A session of the
            // Agent Client Protocol has no socket: it is a session, and its tools go
            // through the same road. So the hub opens a run for it — one without an
            // owner, and the holder of a tool still runs it.
            if (typeof openDirectRun === 'function') {
                const direct = openDirectRun(runId);
                if (direct) return requestTool(runId, name, args, { signal, timeoutMs });
            }
            return Promise.reject(new Error('The run is unknown or already finished.'));
        }
        // The tool of a client carries the prefix of the client: `vscode__read_file`.
        // The holder of the tool is found by the name **without** the prefix — the
        // editor published the tool under its own name — and the request carries the
        // name without it too, so the editor finds its own implementation.
        const bare = String(name ?? '');
        const cut = bare.indexOf(CLIENT_TOOL_SEPARATOR);
        const local = cut >= 0 ? bare.slice(cut + CLIENT_TOOL_SEPARATOR.length) : bare;
        const holderId = run.holders.get(local) ?? run.holders.get(bare);
        if (!holderId) return Promise.resolve(null);
        const holder = sockets.get(holderId);
        if (!holder) return Promise.reject(new Error('The holder of the tool is gone.'));
        const requestId = createId();
        return new Promise((resolve, reject) => {
            let settled = false;
            /**
             * @param {Error|null} error
             * @param {object} [value]
             * @returns {void}
             * @ai.hint pure
             */
            const done = (error, value) => {
                if (settled) return;
                settled = true;
                rememberSettled(requestId);
                pending.delete(requestId);
                signal?.removeEventListener('abort', onAbort);
                clearTimeout(timer);
                if (error) reject(error);
                else resolve(value);
            };
            /** @returns {void} */
            const onAbort = () => done(abortError());
            // The wait is renewable: a holder that is working sends `tool.progress` and
            // the timer starts again. A command of minutes is not cut off at the first
            // threshold of the wait.
            let timer = null;
            const arm = () => {
                if (settled) return;
                clearTimeout(timer);
                timer = setTimeout(() => {
                    done(new Error(`The holder of the tool ${name} did not answer in time.`));
                }, timeoutMs);
                timer.unref?.();
            };
            arm();
            pending.set(requestId, {
                runId,
                holderId,
                kind: 'tool',
                resolve: done,
                /** The holder says it is still working: the wait starts again. */
                touch: () => {
                    if (!settled) arm();
                },
            });
            if (signal) signal.addEventListener('abort', onAbort, { once: true });
            // The request carries the name **without** the prefix of the client: the
            // editor published the tool under its own name, and it finds its own
            // implementation by it.
            holder.send({ type: 'tool.request', runId, requestId, name: local, args });
        });
    }

    /**
     * A client publishes the tools of its own.
     *
     * The list of the socket replaces the list it had before: a client that changes its
     * catalog publishes it again. The names of the tools carry the name of the client, so
     * two clients may have a tool with the same name.
     *
     * @param {object} socket
     * @param {object} frame
     * @returns {void}
     * @ai.hint pure
     */
    function registerTools(socket, frame) {
        const client = socket.name || `client-${socket.id.slice(0, 8)}`;
        const tools = [];
        for (const tool of Array.isArray(frame.tools) ? frame.tools : []) {
            const name = String(tool?.name ?? '').trim();
            if (!name) continue;
            tools.push({
                name: `${client}${CLIENT_TOOL_SEPARATOR}${name}`,
                description: typeof tool?.description === 'string' ? tool.description : '',
                parameters: isRecord(tool?.parameters)
                    ? tool.parameters
                    : { type: 'object', properties: {} },
                client,
                tool: name,
            });
        }
        clientTools.set(socket.id, tools);
        send(socket, toolsRegisteredFrame(tools.map((tool) => tool.name)));
    }

    /**
     * The tools of the clients of the bus.
     *
     * The list is the catalog of the editors: the MCP server publishes it, and the model
     * may call any tool of it.
     *
     * @returns {Array<{ name: string, description: string, parameters: object, client: string, tool: string }>}
     * @exports
     * @ai.hint pure
     */
    function listClientTools() {
        const out = [];
        for (const list of clientTools.values()) out.push(...list);
        return out;
    }

    /**
     * Call a tool of a client.
     *
     * The client owns the tool, so the client runs it: the server only waits for the
     * answer. A client that does not answer in time is a failure — the caller decides
     * what to do with it.
     *
     * @param {string} name the name of the tool, with the prefix of the client
     * @param {object} [args]
     * @param {{ timeoutMs?: number }} [options]
     * @returns {Promise<{ ok: boolean, output: string, summary: string, changes: object[], error: string|null }>}
     * @ai.hint pure
     */
    function callClientTool(name, args = {}, { timeoutMs = toolTimeoutMs } = {}) {
        const wanted = String(name ?? '');
        let owner = null;
        let found = null;
        for (const [socketId, list] of clientTools) {
            const tool = list.find((item) => item.name === wanted);
            if (!tool) continue;
            owner = sockets.get(socketId) ?? null;
            found = tool;
            break;
        }
        if (!found) return Promise.reject(new Error(`There is no client tool named ${wanted}.`));
        if (!owner) return Promise.reject(new Error(`The client of the tool ${wanted} is gone.`));
        const requestId = createId();
        return new Promise((resolve, reject) => {
            let settled = false;
            /**
             * @param {Error|null} error
             * @param {object} [value]
             * @returns {void}
             * @ai.hint pure
             */
            const done = (error, value) => {
                if (settled) return;
                settled = true;
                rememberSettled(requestId);
                pending.delete(requestId);
                clearTimeout(timer);
                if (error) reject(error);
                else resolve(value);
            };
            /** @returns {void} */
            const timer = setTimeout(() => {
                done(new Error(`The client of the tool ${wanted} did not answer in time.`));
            }, timeoutMs);
            timer.unref?.();
            pending.set(requestId, { runId: null, holderId: owner.id, kind: 'client-tool', resolve: done });
            send(owner, toolCallFrame(requestId, found.tool, args));
        });
    }

    /**
     * The holder of a tool says it is still working on the request.
     *
     * The wait of the server for a holder is renewed, not ended: a command of the editor
     * that runs for minutes sends this frame now and then, and the server keeps waiting.
     * A frame of a request that is already settled is ignored — it is a race of the same
     * kind as a late result, not a mistake of the client.
     * @param {object} socket
     * @param {object} frame
     * @returns {void}
     * @ai.hint pure
     */
    function toolProgress(socket, frame) {
        const item = typeof frame.requestId === 'string' ? pending.get(frame.requestId) : null;
        if (!item || (item.kind !== 'tool' && item.kind !== 'client-tool')) return;
        if (item.holderId !== socket.id) return;
        item.touch?.();
    }

    /**
     * The answer of the holder of a tool.
     * @param {object} socket
     * @param {object} frame
     * @returns {void}
     * @ai.hint pure
     */
    function toolResult(socket, frame) {
        const item = typeof frame.requestId === 'string' ? pending.get(frame.requestId) : null;
        if (!item || (item.kind !== 'tool' && item.kind !== 'client-tool')) {
            // A result that comes after the wait of the server was over — or after the
            // run ended — is the normal end of a long call: the hub knows its id and
            // ignores the frame. Only a truly foreign id is refused.
            if (!isSettled(frame.requestId)) {
                send(socket, errorFrame('bad_request', 'The requestId is unknown.'));
            }
            return;
        }
        if (item.holderId !== socket.id) {
            send(socket, errorFrame('bad_request', 'This requestId belongs to another socket.'));
            return;
        }
        if (typeof frame.error === 'string' && frame.error.trim()) {
            // **Провал инструмента — с его выводом.** Инструмент, который не смог
            // записать файл, знает, что в файле: его вывод несёт это знание модели, и
            // она правит дальше без чтения. Дом не выбрасывает вывод.
            item.resolve(null, {
                ok: false,
                output: typeof frame.output === 'string' ? frame.output : '',
                summary: typeof frame.summary === 'string' ? frame.summary : '',
                changes: Array.isArray(frame.changes) ? frame.changes : [],
                error: frame.error,
            });
            return;
        }
        item.resolve(null, {
            ok: true,
            output: typeof frame.output === 'string' ? frame.output : '',
            summary: typeof frame.summary === 'string' ? frame.summary : '',
            changes: Array.isArray(frame.changes) ? frame.changes : [],
            error: null,
        });
    }

    /**
     * Run a tool of a run: the holder runs it, or the server does.
     *
     * The permission of the user is asked only when the server runs the tool itself: a
     * holder of the extension has already asked its own user.
     *
     * @param {string} runId
     * @param {string} name
     * @param {object} args
     * @param {{ root?: string, config?: object|null, signal?: AbortSignal|null, approve?: string,
     *           timeoutMs?: number }} [options]
     * @returns {Promise<{ ok: boolean, output: string, summary: string,
     *           changes: object[], error: string|null }>}
     * @ai.hint pure
     */
    async function runTool(runId, name, args = {}, {
        root = null,
        config = null,
        signal = null,
        approve = 'ask',
        timeoutMs = toolTimeoutMs,
        client = null,
        mcpTools = null,
        callMcp = null,
    } = {}) {
        const answer = await requestTool(runId, name, args, { signal, timeoutMs });
        if (answer) {
            // **Провал — с выводом.** Дом отдаёт и то, что инструмент успел узнать:
            // провалившаяся запись знает, что в файле, и это знание идёт модели.
            return {
                ok: answer.ok !== false,
                error: typeof answer.error === 'string' && answer.error.trim() ? answer.error : null,
                output: typeof answer.output === 'string' ? answer.output : '',
                summary: typeof answer.summary === 'string' ? answer.summary : '',
                changes: Array.isArray(answer.changes) ? answer.changes : [],
            };
        }
        const approveFn = async (request) => {
            const decision = await requestApproval(runId, request, signal);
            return decision === 'yes' || decision === 'always';
        };
        // The tools of the clients of the bus: the program of Code Mode may call them,
        // and it knows them by the names of the catalog of the model — with the prefix of
        // the client.
        const clientTools = listClientTools();
        const callClient = async (toolName, toolArgs) => {
            const cut = String(toolName ?? '').indexOf(CLIENT_TOOL_SEPARATOR);
            if (cut < 0) {
                return null;
            }
            const local = String(toolName).slice(cut + CLIENT_TOOL_SEPARATOR.length);
            const known = clientTools.find((tool) => tool.tool === local || tool.name === toolName);
            if (!known) {
                return null;
            }
            return await callClientTool(known.name, toolArgs, { timeoutMs });
        };
        return await executeToolRequest(name, args, {
            root,
            config,
            signal,
            approve,
            approveFn,
            client,
            clientTools,
            callClient,
            // The tools of the external MCP servers: the program of Code Mode may call them.
            mcpTools,
            callMcp,
            // The budget of the memory of the run: the code of the project goes into it
            // before the program starts.
            flatBytes: Number(config?.limits?.flatBytes) > 0 ? Number(config.limits.flatBytes) : 0,
        });
    }

    /**
     * The answer of the client to an approval or to a question.
     * @param {object} socket
     * @param {object} frame
     * @returns {void}
     * @ai.hint pure
     */
    function control(socket, frame) {
        const item = typeof frame.requestId === 'string' ? pending.get(frame.requestId) : null;
        if (!item) {
            // An answer that arrives after the run is over — or after the question was
            // already settled — is a normal race: the user clicked a card of a run that
            // has just ended. The hub remembers its own ids and ignores the frame; the
            // panel is not shown an error for it.
            if (!isSettled(frame.requestId)) {
                send(socket, errorFrame('bad_request', 'The requestId is unknown.'));
            }
            return;
        }
        if (item.ownerId !== socket.id) {
            send(socket, errorFrame('not_owner', 'Only the owner of the run may send this frame.'));
            return;
        }
        if (frame.type === 'approve') {
            if (!DECISIONS.includes(frame.decision)) {
                send(socket, errorFrame('bad_request', `The decision must be one of: ${DECISIONS.join(', ')}.`));
                return;
            }
            item.resolve(frame.decision);
            return;
        }
        item.resolve(typeof frame.text === 'string' ? frame.text : '');
    }

    return {
        connect,
        receive,
        disconnect,
        publish,
        requestApproval,
        requestQuestion,
        requestTool,
        runTool,
        listClientTools,
        callClientTool,
        historyOf,
        keepHistory,
        planOf,
        keepPlan,
        threadOf,
        keepThread,
        waitInput,
        finish,
        /**
         * Open a run without an owner: the run of a session of the protocol.
         * @param {string} runId
         * @returns {object|null}
         * @ai.hint pure
         */
        openDirectRun,
        /**
         * Set the listener of a run without an owner: the agent of the protocol, which
         * asks the client for the rights.
         * @param {string} runId
         * @param {(event: object) => void} listener
         * @returns {void}
         * @ai.hint pure
         */
        setDirectListener(runId, listener) {
            const id = String(runId ?? '').trim();
            if (!id) return;
            if (typeof listener === 'function') listeners.set(id, listener);
            else listeners.delete(id);
        },
        /**
         * Answer the approval of a run without an owner.
         * @param {string} runId
         * @param {string} requestId
         * @param {string} decision `yes`, `no`, `always` or `abort`
         * @returns {boolean} whether the decision was accepted
         * @ai.hint pure
         */
        answerDirectApproval(runId, requestId, decision) {
            const item = pending.get(String(requestId ?? ''));
            if (!item || item.kind !== 'approval') return false;
            if (!DECISIONS.includes(decision)) return false;
            item.resolve(decision);
            return true;
        },
        /**
         * Cancel the run of a child of the protocol: the run of the bus that holds the
         * work of the child.
         * @param {string} runId
         * @returns {void}
         * @ai.hint pure
         */
        cancelDirectRun(runId) {
            const run = runs.get(String(runId ?? ''));
            if (!run || run.source !== 'acp') return;
            run.controller.abort();
        },
        /**
         * Close the run of a session of the protocol.
         * @param {string} runId
         * @param {string} status
         * @param {number} [exitCode]
         * @returns {void}
         * @ai.hint pure
         */
        closeDirectRun(runId, status = 'completed', exitCode = 0) {
            const id = String(runId ?? '').trim();
            listeners.delete(id);
            const run = runs.get(id);
            if (!run || run.source !== 'acp') return;
            finish(run.id, status, exitCode);
        },
        shutdown,
        runs,
        sockets,
        commands: COMMANDS,
    };
}

/**
 * Attach one socket of the server to the hub.
 *
 * The frames of the client are read one at a time: a frame that does not parse is answered
 * with an error, and the socket goes on.
 * @param {object} hub the hub of `createHub`
 * @param {import('./ws.js').WsConnection} connection
 * @returns {object} the socket of the hub
 * @exports
 * @ai.hint io
 */
export function attachConnection(hub, connection) {
    const socket = hub.connect({
        send(frame) {
            try {
                connection.send(encodeFrame(frame));
            } catch {
                // A frame that does not fit is dropped: the run goes on without it.
            }
        },
        close(code) {
            connection.close(code);
        },
    });
    connection.on('message', (text) => {
        try {
            const answer = decodeFrame(text);
            if (!answer.ok) {
                socket.send(errorFrame(answer.code, answer.message));
                return;
            }
            void Promise.resolve(hub.receive(socket, answer.frame)).catch((error) => {
                try { socket.send(errorFrame('internal_error', error?.message ?? 'The frame failed.')); } catch { /* the socket is gone */ }
            });
        } catch (error) {
            try { socket.send(errorFrame('internal_error', error?.message ?? 'The frame failed.')); } catch { /* the socket is gone */ }
        }
    });
    connection.on('close', () => hub.disconnect(socket));
    return socket;
}

/**
 * Attach one socket to the bridge of the completion.
 *
 * The socket of the completion is not a client of the bus: it does not say `hello` and it
 * does not start runs. It sends `complete` frames and reads the answer of the model. The
 * token of the server is checked by the caller, before the socket is attached — the token
 * travels in the query of the upgrade.
 *
 * **A `cancel` frame stops a request that is on its way.** The user types on, and the
 * question the editor asked a moment ago is already stale: the model would answer a text
 * that is no longer there, and the house would pay for it. So the bridge keeps the
 * requests by their id, aborts the one the editor cancels, and aborts all of them when the
 * socket closes.
 *
 * @param {import('./ws.js').WsConnection} connection
 * @param {{ onComplete: Function }} options
 * @returns {void}
 * @exports
 * @ai.hint io
 */
export function attachCompletionSocket(connection, { onComplete } = {}) {
    /**
     * Send one frame of the bridge.
     * @param {object} frame
     * @returns {void}
     * @ai.hint pure
     */
    const send = (frame) => {
        try { connection.send(encodeFrame(frame)); } catch { /* the socket is gone */ }
    };

    /** The requests that are still on their way, by their id. */
    const pending = new Map();
    let closed = false;

    /**
     * Stop the request of an id.
     * @param {string} id
     * @returns {boolean} whether a request was stopped
     * @ai.hint io
     */
    const stop = (id) => {
        const controller = pending.get(id);
        if (!controller) return false;
        pending.delete(id);
        try { controller.abort(); } catch { /* already stopped */ }
        return true;
    };

    /**
     * Answer one request of the model.
     * @param {object} frame
     * @param {AbortController} controller
     * @returns {void}
     * @ai.hint io
     */
    const run = (frame, controller) => {
        const id = typeof frame.id === 'string' ? frame.id : '';
        const refuse = (code, message) => send({ ...errorFrame(code, message), id: id || null });
        void Promise.resolve()
            .then(() => onComplete(frame, { signal: controller.signal }))
            .then((result) => {
                if (closed || controller.signal.aborted) return;
                send({
                    type: 'completion',
                    id: id || null,
                    text: String(result?.text ?? result ?? ''),
                });
            })
            .catch((error) => {
                if (closed || controller.signal.aborted) return;
                refuse('completion_failed', error?.message ?? 'The completion failed.');
            })
            .finally(() => {
                if (id && pending.get(id) === controller) pending.delete(id);
            });
    };

    connection.on('message', (text) => {
        if (closed) return;
        // The message of the completion socket never takes the bus down: a broken frame
        // is answered with the error, and the socket goes on.
        try {
            // **The frames of this socket are read as they are.** The decoder of the bus checks
            // the frames of a client of the bus: `cancel` there stops a **run** and needs a
            // `runId`. The `cancel` of the completion socket stops a **request of the ghost text**
            // and carries the id of that request — so the shared decoder would refuse it.
            let frame = null;
            try {
                const parsed = JSON.parse(String(text));
                frame = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
            } catch { /* not JSON */ }
            if (!frame || typeof frame.type !== 'string') {
                send(errorFrame('bad_json', 'The frame must be a JSON object with a type.'));
                return;
            }
            // **Every answer carries the id of the request.** The editor waits for the answer of
            // the id it sent: a frame without the id is a frame nobody is waiting for, and the
            // request that asked hangs until the user types again. So the errors of this socket
            // are answered with the id of the frame that caused them.
            const id = typeof frame.id === 'string' ? frame.id : '';
            const refuse = (code, message) => send({ ...errorFrame(code, message), id: id || null });
            if (frame.type === 'cancel') {
                // The editor typed on: the request goes away, and no answer comes back.
                stop(id);
                return;
            }
            if (frame.type !== 'complete') {
                refuse('bad_request', 'The completion socket takes complete frames only.');
                return;
            }
            const checked = decodeFrame(text);
            if (!checked.ok) {
                refuse(checked.code, checked.message);
                return;
            }
            if (typeof onComplete !== 'function') {
                refuse('not_ready', 'The completion bridge is not running yet.');
                return;
            }
            // A request with the same id replaces the one that is still on its way.
            if (id) stop(id);
            if (connection.alive === false) return;
            const controller = new AbortController();
            if (id) pending.set(id, controller);
            // The concurrency of the model calls is guarded by the bridge itself; the socket
            // only keeps the abort of every request it started.
            run(frame, controller);
        } catch (error) {
            send(errorFrame('internal_error', error?.message ?? 'The completion socket failed.'));
        }
    });

    connection.on('close', () => {
        closed = true;
        for (const id of [...pending.keys()]) stop(id);
    });
}
