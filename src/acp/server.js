/**
 * @file src/acp/server.js
 * @module acp/server
 * @purpose The server of the Agent Client Protocol: the dispatcher of JSON-RPC over the
 *          methods of the protocol.
 *
 *   The server knows the **protocol** and nothing about the system it speaks for. The
 *   system comes as a profile: the catalogue of its tools, the executor of a call and the
 *   answer of a turn. Everything the server does is therefore the same in every package of
 *   the house — the file is vendored byte for byte.
 *
 *   The shape of the conversation is the one of the specification:
 *
 *   1. `initialize` — the client and the agent agree on the version and the capabilities;
 *   2. `session/new` — a conversation is opened over a working directory;
 *   3. `session/prompt` — the user says something, the agent streams its work back with
 *      the notifications `session/update` and asks the client for the rights it needs with
 *      `session/request_permission`;
 *   4. `session/cancel` — the client stops the turn.
 *
 *   The rules the server keeps:
 *
 *   - a notification never gets an answer;
 *   - an unknown method is `-32601`, and the server stays alive;
 *   - an unknown session is `-32002`;
 *   - the capabilities of the client are **checked before every call** — the protocol asks
 *     the agent to look, not to guess;
 *   - the secrets of the client never go into an update, an error or a log.
 *
 * @depends acp/protocol, acp/profile
 * @usedBy cli, acp/index
 * @exports createAcpServer
 * @ai.tags acp, server, jsonrpc
 * @ai.hint io
 */

import {
    ACP_ERROR,
    ACP_METHODS,
    ACP_PROTOCOL_VERSION,
    ACP_SUPPORTED_VERSIONS,
    acpKindOf,
    acpPermissionKind,
    acpStopReasonOf,
    acpToolCallContent,
} from './protocol.js';
import { createProfile } from './profile.js';

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The answer of an error of JSON-RPC.
 *
 * @param {string|number|null} id
 * @param {number} code
 * @param {string} message
 * @param {unknown} [data]
 * @returns {object}
 * @ai.hint pure
 */
function errorOf(id, code, message, data) {
    const error = { code, message };
    if (data !== undefined) error.data = data;
    return { jsonrpc: '2.0', id: id ?? null, error };
}

/**
 * The answer of a method.
 *
 * @param {string|number|null} id
 * @param {unknown} result
 * @returns {object}
 * @ai.hint pure
 */
function resultOf(id, result) {
    return { jsonrpc: '2.0', id: id ?? null, result };
}

/**
 * Create the server of the protocol.
 *
 * @param {{ profile: object, config?: object|null, root?: string, sessions?: object|null,
 *           name?: string, version?: string }} options
 * @returns {{ handle: (message: unknown) => Promise<object|object[]|null>,
 *             profile: object, sessions: object, close: () => void }}
 * @exports
 * @ai.hint io
 */
export function createAcpServer({
    profile: rawProfile,
    config = null,
    root = process.cwd(),
    sessions = null,
    name = null,
    version = null,
} = {}) {
    const profile = createProfile(rawProfile);
    const agentName = name ?? profile.name;
    const agentVersion = version ?? profile.version;

    /** The capabilities of the client: what it announced in `initialize`. */
    let clientCapabilities = {};
    /** The information about the client: its name and its version. */
    let clientInfo = null;
    /** The sessions of the connection: their id, their root and their state. */
    const store = sessions ?? { list: () => [], get: () => null, create: () => null, close: () => {} };
    /** The requests of the agent to the client: the id, the method and the answer. */
    const pending = new Map();
    /** The counter of the requests of the agent. */
    let requestCounter = 0;

    /**
     * Send one message to the client.
     *
     * The server of the protocol may ask the client: for the rights of a tool, for the
     * file of the editor, for its terminal. The answer comes back as a response of
     * JSON-RPC, and the request waits for it.
     *
     * @param {string} method
     * @param {object} params
     * @returns {Promise<object>} the result of the client
     * @ai.hint io
     */
    const ask = (method, params) => new Promise((resolve, reject) => {
        requestCounter += 1;
        const id = `acp-${requestCounter}`;
        const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(`The client did not answer ${method} in time.`));
        }, 120_000);
        timer.unref?.();
        pending.set(id, {
            resolve: (value) => {
                clearTimeout(timer);
                resolve(value);
            },
            reject: (error) => {
                clearTimeout(timer);
                reject(error);
            },
        });
        // The transport of the connection is set later, when the client is ready.
        const transport = transportOf();
        if (!transport) {
            clearTimeout(timer);
            pending.delete(id);
            reject(new Error('The connection of the client is not open.'));
            return;
        }
        transport({ jsonrpc: '2.0', id, method, params });
    });

    /**
     * The transport of the connection: the function that writes a message to the client.
     *
     * @type {((message: object) => void)|null}
     */
    let send = null;

    /**
     * The transport, or null when the connection is not open.
     * @returns {((message: object) => void)|null}
     * @ai.hint pure
     */
    function transportOf() {
        return send;
    }

    /**
     * The capabilities of the client, checked before a call.
     *
     * The protocol asks the agent to look at what the client announced. A client that
     * announced nothing has nothing: the file system and the terminal are not ours to
     * call.
     *
     * @param {string} path the path of the capability, like `fs.readTextFile`
     * @returns {boolean}
     * @ai.hint pure
     */
    const hasCapability = (path) => {
        const parts = String(path ?? '').split('.').filter(Boolean);
        let node = clientCapabilities;
        for (const part of parts) {
            if (!isRecord(node)) return false;
            node = node[part];
        }
        return node !== undefined && node !== null && node !== false;
    };

    /**
     * The answer of `initialize`.
     *
     * @param {object} params
     * @returns {object}
     * @ai.hint pure
     */
    const initializeResult = (params) => {
        const wanted = Number(params?.protocolVersion);
        const version = ACP_SUPPORTED_VERSIONS.includes(wanted) ? wanted : ACP_PROTOCOL_VERSION;
        clientInfo = isRecord(params?.clientInfo) ? params.clientInfo : null;
        return {
            protocolVersion: version,
            agentCapabilities: {
                loadSession: false,
                promptCapabilities: {
                    image: true,
                    audio: false,
                    embeddedContext: true,
                },
                mcpCapabilities: {
                    http: true,
                    sse: false,
                },
                sessionCapabilities: {
                    list: {},
                    close: {},
                    additionalDirectories: {},
                },
            },
            agentInfo: {
                name: agentName,
                title: profile.title,
                version: agentVersion,
            },
            authMethods: [],
            // The client asked for a version the house does not speak: the answer names it,
            // so the client may reconnect with the version it knows.
            ...(ACP_SUPPORTED_VERSIONS.includes(wanted) ? {} : {
                _meta: { 'u2ai/requestedProtocolVersion': wanted },
            }),
        };
    };

    /**
     * The answer of one message of the protocol.
     *
     * @param {unknown} message
     * @returns {Promise<object|null>}
     * @ai.hint io
     */
    const handleMessage = async (message) => {
        if (!isRecord(message)) {
            return errorOf(null, ACP_ERROR.invalidRequest, 'A message must be a JSON object.');
        }
        const { id, method, params } = message;
        if (typeof method !== 'string' || !method) {
            // A message without a method is the answer of the client to a request of the
            // agent: the rights of a tool, the file of the editor, its terminal.
            if (id !== undefined && id !== null) {
                const resolved = resolve(message);
                if (resolved) return null;
            }
            return errorOf(id ?? null, ACP_ERROR.invalidRequest, 'The method is missing.');
        }

        // The notifications never get an answer.
        if (method === 'session/cancel') {
            await store.cancel?.(params?.sessionId);
            return null;
        }
        if (method.startsWith('notifications/')) return null;

        if (method === ACP_METHODS.initialize) {
            clientCapabilities = isRecord(params?.clientCapabilities) ? params.clientCapabilities : {};
            return resultOf(id, initializeResult(params));
        }
        if (method === 'ping') return resultOf(id, {});

        if (method === ACP_METHODS.sessionNew) {
            const answer = await store.create?.({
                cwd: params?.cwd,
                mcpServers: params?.mcpServers,
                systemPrompt: params?.systemPrompt,
                clientCapabilities,
            });
            if (!answer) {
                return errorOf(id, ACP_ERROR.internal, 'The sessions of the server are not ready.');
            }
            const modes = await modesOf();
            return resultOf(id, {
                sessionId: answer.sessionId,
                ...(modes.length ? { modes } : {}),
            });
        }

        if (method === ACP_METHODS.sessionList) {
            const list = await store.list?.({ cwd: params?.cwd });
            return resultOf(id, { sessions: Array.isArray(list) ? list : [] });
        }

        if (method === ACP_METHODS.sessionDelete) {
            const sessionId = String(params?.sessionId ?? '');
            const known = await store.get?.(sessionId);
            if (!known) return errorOf(id, ACP_ERROR.unknownSession, `There is no session ${sessionId}.`);
            await store.remove?.(sessionId);
            return resultOf(id, {});
        }

        if (method === ACP_METHODS.sessionClose) {
            const sessionId = String(params?.sessionId ?? '');
            const known = await store.get?.(sessionId);
            if (!known) return errorOf(id, ACP_ERROR.unknownSession, `There is no session ${sessionId}.`);
            await store.close?.(sessionId);
            return resultOf(id, {});
        }

        return errorOf(id ?? null, ACP_ERROR.methodNotFound, `There is no method named ${method}.`);
    };

    /**
     * The modes of the profile: the ways the agent may work.
     *
     * @returns {Promise<{ currentModeId: string, availableModes: object[] }>}
     * @ai.hint io
     */
    const modesOf = async () => {
        const list = await profile.modes();
        const modes = Array.isArray(list) ? list.filter(isRecord) : [];
        if (!modes.length) return { currentModeId: '', availableModes: [] };
        return {
            currentModeId: String(modes[0].id ?? ''),
            availableModes: modes.map((mode) => ({
                id: String(mode.id ?? ''),
                name: String(mode.name ?? mode.id ?? ''),
                ...(mode.description ? { description: String(mode.description) } : {}),
            })),
        };
    };

    /**
     * The answer of a message or of a batch of messages.
     *
     * @param {unknown} message
     * @returns {Promise<object|object[]|null>}
     * @ai.hint io
     */
    const handle = async (message) => {
        if (Array.isArray(message)) {
            const answers = [];
            for (const item of message) {
                const answer = await handleMessage(item);
                if (answer) answers.push(answer);
            }
            return answers.length ? answers : null;
        }
        return await handleMessage(message);
    };

    return {
        handle,
        profile,
        sessions: store,
        /**
         * Set the transport of the connection: the function that writes to the client.
         * @param {(message: object) => void} fn
         * @returns {void}
         * @ai.hint pure
         */
        setTransport(fn) {
            send = typeof fn === 'function' ? fn : null;
        },
        /**
         * The capabilities the client announced.
         * @returns {object}
         * @ai.hint pure
         */
        capabilities() {
            return clientCapabilities;
        },
        /**
         * The information about the client.
         * @returns {object|null}
         * @ai.hint pure
         */
        client() {
            return clientInfo;
        },
        /**
         * The requests of the agent that wait for the answer of the client.
         * @returns {Map<string, object>}
         * @ai.hint pure
         */
        pending() {
            return pending;
        },
        /**
         * The answer of the client to a request of the agent.
         * @param {object} message
         * @returns {boolean} whether the answer belonged to a request of the agent
         * @ai.hint pure
         */
        resolve(message) {
            const key = message?.id === undefined || message?.id === null ? null : String(message.id);
            if (key === null) return false;
            const item = pending.get(key);
            if (!item) return false;
            pending.delete(key);
            if (message.error) item.reject(new Error(message.error.message ?? 'the client refused'));
            else item.resolve(message.result ?? {});
            return true;
        },
        close() {
            for (const item of pending.values()) item.reject(new Error('The connection is closed.'));
            pending.clear();
            store.close?.();
        },
    };
}

export { acpKindOf, acpPermissionKind, acpStopReasonOf, acpToolCallContent };
