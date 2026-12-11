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
    ACP_COMMANDS,
    ACP_ERROR,
    ACP_METHODS,
    ACP_PROTOCOL_VERSION,
    ACP_SUPPORTED_VERSIONS,
    acpCommandOf,
    acpKindOf,
    acpPermissionKind,
    acpReplayContent,
    acpStopReasonOf,
    acpText,
    acpToolCallContent,
} from '@u2ai/shared/acp-protocol';
import { createProfile } from '@u2ai/shared/acp-profile';
import { runAcpTurn, acpMessageId } from '@u2ai/shared/acp-turn';
import { acpPermissionOutcome, acpPermissionRequest } from '@u2ai/shared/acp-permissions';
import { createSubagentBridge } from '@u2ai/shared/acp-subagent';
import { acpPathToRelative } from '@u2ai/shared/acp-paths';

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
    turn = null,
    readClientFile = null,
    writeClientFile = null,
    onEmpty = null,
    cancelChild = null,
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
     * The session of a request, or the answer that says there is none.
     *
     * @param {string} sessionId
     * @returns {Promise<object|null>}
     * @ai.hint io
     */
    const sessionOf = async (sessionId) => await store.get?.(String(sessionId ?? '')) ?? null;

    /**
     * The answer that says the session is unknown.
     *
     * @param {string|number|null} id
     * @param {string} sessionId
     * @returns {object}
     * @ai.hint pure
     */
    const unknownSession = (id, sessionId) => errorOf(
        id,
        ACP_ERROR.unknownSession,
        `There is no session ${sessionId}.`,
    );

    /**
     * Ask the client for the rights of a tool.
     *
     * The question goes to the client as the method `session/request_permission`; the
     * answer comes back as the response of it. The client chooses one of the options the
     * agent named — and the agent owns what it remembers.
     *
     * @param {string} sessionId
     * @param {{ toolCallId: string, name?: string, title?: string, category?: string,
     *           rawInput?: unknown }} request
     * @returns {Promise<{ allowed: boolean, remember: boolean, kind: string }>}
     * @ai.hint io
     */
    const requestPermission = async (sessionId, request) => {
        const payload = acpPermissionRequest(request);
        const answer = await ask(ACP_METHODS.requestPermission, {
            sessionId,
            ...payload,
        });
        return acpPermissionOutcome(answer);
    };

    /**
     * The answer of the client to a request of the agent.
     *
     * @param {object} message
     * @returns {boolean} whether the answer belonged to a request of the agent
     * @ai.hint pure
     */
    const resolveAnswer = (message) => {
        const key = message?.id === undefined || message?.id === null ? null : String(message.id);
        if (key === null) return false;
        const item = pending.get(key);
        if (!item) return false;
        pending.delete(key);
        if (message.error) item.reject(new Error(message.error.message ?? 'the client refused'));
        else item.resolve(message.result ?? {});
        return true;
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
        // The profile of the system learns about the client: what it can do, and how to
        // ask it. The file system of the editor is asked **through** the client.
        if (typeof profile.bindClient === 'function') {
            profile.bindClient({ ask, hasCapability });
        }
        return {
            protocolVersion: version,
            agentCapabilities: {
                // The сессия умеет вернуться с диска: история обменов пишется в закон
                // проекта, и `session/load` отдаёт её клиенту обратно.
                loadSession: true,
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
                    // The `resume` — вернуться без реплея истории.
                    resume: {},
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
                const resolved = resolveAnswer(message);
                if (resolved) return null;
            }
            return errorOf(id ?? null, ACP_ERROR.invalidRequest, 'The method is missing.');
        }

        // The notifications never get an answer.
        if (method === 'session/cancel') {
            const sessionId = String(params?.sessionId ?? '');
            // The client может отменить **ребёнка**: у ребёнка своя capability `cancel`,
            // и отмена его не трогает родителя.
            const child = subagentsOf(sessionId);
            if (child) {
                // The отмена идёт в дом по `homeId` — так id ребёнка переживает
                // превращение в id сессии протокола.
                await cancelChild?.(child.homeId ?? child.sessionId);
                return null;
            }
            await store.cancel?.(sessionId);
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
            // The modes of the session are the modes of its system: the store knows them.
            const modes = modesOf(answer.modes);
            // The команды системы: клиент показывает их пользователю.
            notify(answer.sessionId, {
                sessionUpdate: 'available_commands_update',
                availableCommands: commandsOf(),
            });
            return resultOf(id, {
                sessionId: answer.sessionId,
                ...(modes.availableModes.length ? { modes } : {}),
            });
        }

        if (method === ACP_METHODS.sessionList) {
            const list = await store.list?.({ cwd: params?.cwd });
            return resultOf(id, { sessions: Array.isArray(list) ? list : [] });
        }

        if (method === ACP_METHODS.sessionLoad || method === ACP_METHODS.sessionResume) {
            const sessionId = String(params?.sessionId ?? '');
            const resumed = method === ACP_METHODS.sessionResume;
            const known = await store.load?.(sessionId, {
                cwd: params?.cwd,
                mcpServers: params?.mcpServers,
                systemPrompt: params?.systemPrompt,
            });
            if (!known) return unknownSession(id, sessionId);
            // The заголовок сессии — из закона проекта: клиент показывает его в списке.
            if (known.title) {
                notify(sessionId, { sessionUpdate: 'session_info_update', title: known.title });
            }
            // The `load` **replays** the history: the client sees the whole conversation
            // again, as it was. The `resume` does not — the client continues the
            // conversation, and the history is not shown twice.
            if (!resumed) {
                for (const entry of Array.isArray(known.history) ? known.history : []) {
                    replayEntry(sessionId, entry);
                }
            }
            const modes = modesOf(known.modes);
            return resultOf(id, {
                sessionId: known.sessionId,
                ...(modes.availableModes.length ? { modes } : {}),
            });
        }

        if (method === ACP_METHODS.sessionDelete) {
            const sessionId = String(params?.sessionId ?? '');
            const known = await sessionOf(sessionId);
            if (!known) return unknownSession(id, sessionId);
            await store.remove?.(sessionId);
            return resultOf(id, {});
        }

        if (method === ACP_METHODS.sessionClose) {
            const sessionId = String(params?.sessionId ?? '');
            const known = await sessionOf(sessionId);
            if (!known) return unknownSession(id, sessionId);
            await store.close?.(sessionId);
            // The children of the closed session уходят с ней: закрытие родителя
            // отменяет и детей.
            bridges.delete(sessionId);
            // The answer goes out **first**: the client must see it, and only then the
            // agent stops. Otherwise the stop kills the answer.
            const answer = resultOf(id, {});
            // The client closed the session — and with it the conversation. When no
            // session is left, the agent has nothing to wait for.
            const left = await store.list?.();
            if (Array.isArray(left) && left.length === 0 && typeof onEmpty === 'function') {
                // The stop happens after the answer: the client must see it.
                setTimeout(() => onEmpty(), 0);
            }
            return answer;
        }

        if (method === ACP_METHODS.sessionSetMode) {
            const sessionId = String(params?.sessionId ?? '');
            const known = await sessionOf(sessionId);
            if (!known) return unknownSession(id, sessionId);
            const modeId = String(params?.modeId ?? '');
            const answer = await store.setMode?.(sessionId, modeId);
            if (!answer) {
                return errorOf(id, ACP_ERROR.invalidParams, `There is no mode named ${modeId}.`);
            }
            // The client must learn that the mode changed: the notification is the way of it.
            notify(sessionId, {
                sessionUpdate: 'current_mode_update',
                currentModeId: String(answer.id ?? modeId),
            });
            return resultOf(id, {});
        }

        if (method === ACP_METHODS.sessionSetModel) {
            // **The model of the session changes under the work.** The session keeps its
            // conversation, its files and its rights: the next turn is answered by the
            // model the client names now.
            const sessionId = String(params?.sessionId ?? '');
            const known = await sessionOf(sessionId);
            if (!known) return unknownSession(id, sessionId);
            const wanted = typeof params?.model === 'string' ? params.model.trim() : '';
            if (!wanted) {
                return errorOf(id, ACP_ERROR.invalidParams, 'The model is needed.');
            }
            const answer = await store.setModel?.(sessionId, wanted);
            if (!answer) {
                return errorOf(id, ACP_ERROR.invalidParams, 'The session does not take a model.');
            }
            return resultOf(id, { model: String(answer) });
        }

        // The file system of the client is NOT a method the client sends us: it is a method
        // **we** send to the client. The protocol puts the file system of the client on
        // its side: the editor has the unsaved buffer, and the agent asks it for the file.
        //
        // So these two methods are **answers** to our own requests, and they arrive here
        // without a method of their own. The dispatcher hands them to the waiting request.
        if (method === ACP_METHODS.sessionPrompt) {
            const sessionId = String(params?.sessionId ?? '');
            const known = await sessionOf(sessionId);
            if (!known) {
                // The уведомление без ответа: ошибку отправить некуда.
                if (id === undefined || id === null) return null;
                return unknownSession(id, sessionId);
            }
            const prompt = Array.isArray(params?.prompt) ? params.prompt : [];
            // **The слова оператора.** A `session/prompt` **without an id** is a
            // notification: the client sends it while the agent is working, and the
            // words wait for the next turn. That is the steering of the protocol —
            // the same rule the bus of the house keeps.
            if (id === undefined || id === null) {
                const text = promptTextOf(prompt);
                if (text) store.pushInput?.(sessionId, text);
                return null;
            }
            // The заголовок сессии ставится по первому промпту: клиент показывает его в
            // списке сессий, и пустой заголовок там ничего не говорит.
            if (!known.title) {
                const title = titleOf(prompt);
                if (title) {
                    known.title = title;
                    notify(sessionId, { sessionUpdate: 'session_info_update', title });
                }
            }
            // **The команда.** A prompt that starts with a slash and a name the house
            // knows is a command, and the house answers it itself: the model is not
            // called for a list of the tools.
            const command = acpCommandOf(promptTextOf(prompt));
            if (command) {
                const answer = await runCommand({
                    session: known,
                    command,
                });
                if (answer !== null) return resultOf(id, answer);
            }
            const answer = await runTurn({
                session: known,
                prompt,
                signal: known.controller?.signal ?? null,
            });
            return resultOf(id, answer);
        }

        return errorOf(id ?? null, ACP_ERROR.methodNotFound, `There is no method named ${method}.`);
    };

    /**
     * The commands of the system: what the client shows to the user.
     *
     * The system may have its own commands — the profile knows them. The house has its
     * own too, and the two are joined.
     *
     * @returns {object[]}
     * @ai.hint pure
     */
    const commandsOf = () => {
        const own = typeof profile.commands === 'function' ? profile.commands() : [];
        const list = Array.isArray(own) ? own.filter(isRecord) : [];
        const names = new Set(list.map((item) => String(item.name ?? '')));
        const house = ACP_COMMANDS
            .filter((command) => !names.has(command.name))
            .map((command) => ({ ...command }));
        return [...list, ...house];
    };

    /**
     * The answer of a command.
     *
     * A command is answered by the house itself: the model is not called for a list of
     * the tools. So the answer is a text of the agent, and the turn ends right away.
     *
     * @param {{ session: object, command: { name: string, argument: string } }} request
     * @returns {Promise<object|null>} the answer, or null when the command is not known
     * @ai.hint io
     */
    const runCommand = async ({ session, command }) => {
        const name = String(command?.name ?? '');
        let text = '';
        if (name === 'help') {
            const list = commandsOf()
                .map((item) => `- /${item.name} — ${item.description ?? ''}`)
                .join('\n');
            text = `The commands of the agent:\n${list}`;
        } else if (name === 'modes') {
            const modes = Array.isArray(session?.modes) ? session.modes : [];
            const list = modes
                .map((item) => `- ${item.id}: ${item.description ?? item.name ?? ''}`)
                .join('\n');
            text = `The modes of the work:\n${list}`;
        } else if (name === 'tools') {
            const list = await profile.tools({ session });
            const names = list.map((item) => `- ${item.name}`).join('\n');
            text = `The tools of the catalog:\n${names}`;
        } else if (name === 'status') {
            const changes = Array.isArray(session?.changes) ? session.changes : [];
            text = [
                `The session: ${session?.sessionId ?? ''}`,
                `The working directory: ${session?.cwd ?? ''}`,
                `The files it changed: ${changes.length}`,
            ].join('\n');
        } else {
            // The команда не наша: пусть её разбирает система.
            return null;
        }
        // The ответ команды — это слова агента: клиент показывает их как ответ.
        const messageId = acpMessageId('msg_agent');
        notify(session.sessionId, {
            sessionUpdate: 'agent_message_chunk',
            messageId,
            content: acpText(text),
        });
        return { stopReason: 'end_turn' };
    };

    /**
     * The title of a session: the words of the first prompt.
     *
     * The title goes into the list of the sessions, so it must be short and it must be
     * the words of the user — not ours.
     *
     * @param {object[]} prompt the blocks of the prompt
     * @returns {string}
     * @ai.hint pure
     */
    const titleOf = (prompt) => {
        for (const block of Array.isArray(prompt) ? prompt : []) {
            if (!isRecord(block)) continue;
            if (block.type !== 'text') continue;
            const text = String(block.text ?? '').trim().replace(/\s+/g, ' ');
            if (text) return text.slice(0, 80);
        }
        return '';
    };

    /**
     * The words of a prompt: the text of it.
     *
     * The steering is words — не картинки и не файлы. So the text of the blocks is
     * taken, and everything else is left alone.
     *
     * @param {object[]} prompt the blocks of the prompt
     * @returns {string}
     * @ai.hint pure
     */
    const promptTextOf = (prompt) => {
        const words = [];
        for (const block of Array.isArray(prompt) ? prompt : []) {
            if (!isRecord(block)) continue;
            if (block.type !== 'text') continue;
            const text = String(block.text ?? '').trim();
            if (text) words.push(text);
        }
        return words.join('\n');
    };

    /**
     * The modes of a session: the ways the agent may work.
     *
     * The modes come from the session — the store got them from the system when the
     * session was opened. The profile is not asked again: the session knows its own
     * modes, and a session that has none has none.
     *
     * @param {object[]} list the modes of the session
     * @returns {{ currentModeId: string, availableModes: object[] }}
     * @ai.hint pure
     */
    const modesOf = (list) => {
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
     * The bridge of the children — на сессию: у каждой сессии свои дети.
     * @type {Map<string, object>}
     */
    const bridges = new Map();

    /**
     * The bridge of the children of a session.
     * @param {string} sessionId
     * @returns {object|null}
     * @ai.hint pure
     */
    const subagentsOf = (sessionId) => {
        const id = String(sessionId ?? '');
        // The мост лежит под id **родителя**, а ребёнка ищем по всем мостам: клиент
        // отменяет ребёнка, а не родителя.
        for (const bridge of bridges.values()) {
            const child = bridge.get(id);
            if (child && child.parentSessionId !== id) return child;
        }
        return null;
    };

    /**
     * The turn: the user said something, the agent answers.
     *
     * The work of the turn is the business of the **profile**: the profile asks the model
     * and gives the events of the work back. The server only turns those events into the
     * notifications of the protocol and ends the turn with the reason it stopped.
     *
     * The function of the turn is passed from the outside (`options.turn`), so the file
     * stays vendored: the system decides how a turn is run.
     *
     * @param {{ session: object, prompt: object[], signal: AbortSignal|null }} request
     * @returns {Promise<object>} the answer of the prompt
     * @ai.hint io
     */
    const runTurn = async ({ session, prompt, signal }) => {
        const runner = typeof turn === 'function' ? turn : runAcpTurn;
        // The children of the session: мост знает их, и клиент видит их как сессии.
        const subagents = createSubagentBridge({
            sessionId: session.sessionId,
            cwd: session.cwd ?? null,
            // В первой версии протокола клиент должен объявить `subagents`, иначе агенту
            // нельзя слать `subagent_update`. Во второй версии правило ушло — и проверка
            // снимается одной строкой.
            requireSubagents: true,
            canShow: () => hasCapability('subagents'),
            update: (target, payload) => notify(target, payload),
        });
        bridges.set(session.sessionId, subagents);
        return await runner({
            session,
            prompt,
            signal,
            profile,
            ask,
            hasCapability,
            requestPermission: (request) => requestPermission(session.sessionId, request),
            history: (entrySession, entry) => store.writeHistory?.(entrySession ?? session, entry),
            subagents,
            update: (update) => notify(session.sessionId, update),
            // The слова оператора, которые пришли, пока агент работал: агент забирает
            // их между ходами.
            takeInput: () => store.takeInput?.(session.sessionId) ?? [],
        });
    };

    /**
     * The notification of the protocol: `session/update`.
     *
     * @param {string} sessionId the session the update belongs to — у ребёнка свой
     * @param {object} update
     * @returns {void}
     * @ai.hint pure
     */
    const notify = (sessionId, update) => {
        const transport = transportOf();
        if (!transport) return;
        transport({
            jsonrpc: '2.0',
            method: ACP_METHODS.sessionUpdate,
            params: { sessionId, update },
        });
    };

    /**
     * One exchange of the history comes back to the client.
     *
     * The history holds two kinds of lines: the words of the user and the words of the
     * agent. The client sees them as they were — `user_message_chunk` and
     * `agent_message_chunk` — so the conversation looks the same as it looked when it
     * happened.
     *
     * The `content` of a chunk is **one block**, not a list: the protocol says so, and the
     * official SDK refuses a list with «Invalid params». So a message with a picture and
     * words goes as **several chunks with the same `messageId`** — the message is one, and
     * the chunks are its pieces.
     *
     * @param {string} sessionId the session the exchange belongs to
     * @param {object} entry the exchange of the history
     * @returns {void}
     * @ai.hint pure
     */
    const replayEntry = (sessionId, entry) => {
        if (!isRecord(entry)) return;
        const role = String(entry.role ?? '');
        const kind = role === 'user' ? 'user_message_chunk' : (role === 'agent' ? 'agent_message_chunk' : '');
        if (!kind) return;
        const messageId = acpMessageId(role === 'user' ? 'msg_user' : 'msg_agent');
        // The блоки: картинки и файлы — с текстом. The текст — последним, чтобы он
        // шёл после того, что было приложено.
        const blocks = [];
        for (const part of Array.isArray(entry.parts) ? entry.parts : []) {
            const block = acpReplayContent(part);
            if (block) blocks.push(block);
        }
        const text = String(entry.content ?? '');
        if (text.trim() || !blocks.length) blocks.push(acpText(text));
        for (const block of blocks) {
            notify(sessionId, { sessionUpdate: kind, messageId, content: block });
        }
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
         * Ask the client: the file system of the editor, its terminal, the rights.
         * @param {string} method
         * @param {object} params
         * @returns {Promise<object>} the answer of the client
         * @ai.hint io
         */
        ask(method, params) {
            return ask(method, params);
        },
        /**
         * The answer of the client to a request of the agent.
         * @param {object} message
         * @returns {boolean} whether the answer belonged to a request of the agent
         * @ai.hint pure
         */
        resolve: resolveAnswer,
        close() {
            for (const item of pending.values()) item.reject(new Error('The connection is closed.'));
            pending.clear();
            store.close?.();
        },
    };
}

export { acpKindOf, acpPermissionKind, acpStopReasonOf, acpToolCallContent };
