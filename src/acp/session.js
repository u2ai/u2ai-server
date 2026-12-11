/**
 * @file src/acp/session.js
 * @module acp/session
 * @purpose The sessions of the Agent Client Protocol: what a session is, where it lives and
 *          how it ends.
 *
 *   A session is one conversation over one working directory. The protocol knows it by its
 *   id, and the client carries it from the answer of `session/new` to every later request.
 *
 *   The store of the sessions lives here, and it is common to every package of the house:
 *   the file is vendored byte for byte. What differs is the **state** of a session — what
 *   the system writes into it and what it signs with it — and that is the business of the
 *   system, not of the protocol. So the store takes a `state` function from the outside:
 *   the house asks it to write the state of the session, and the house answers in its own
 *   way (the law of the project: `.ai/tmp/<id>/session.json` and the contract).
 *
 *   The rules of the store:
 *
 *   - the id of a session is unique and never reused;
 *   - the root of a session is absolute and is the boundary of every path of the session;
 *   - a session that is closed is gone — the client gets `-32002` for it afterwards;
 *   - the state of a session dies with it, unless the system keeps it.
 *
 * @depends node:crypto, acp/protocol
 * @usedBy acp/server, cli
 * @exports createSessionStore, acpSessionId
 * @ai.tags acp, session
 * @ai.hint io
 */

import { randomUUID } from 'node:crypto';

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The id of a session.
 *
 * The prefix says what the id is: a client that keeps the ids of two agents apart sees
 * at once whose session it is.
 *
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function acpSessionId() {
    return `sess_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
}

/**
 * Create the store of the sessions.
 *
 * @param {{ root?: string, cwd?: string|null, state?: Function|null, modes?: Function|null,
 *           model?: string|null, effort?: string|null, id?: Function|null,
 *           restore?: Function|null, readHistory?: Function|null }} [options]
 *   `state` writes the state of a session: `async (session, { status }) => {}`. The house
 *   signs it in the law of the project.
 *   `restore` reads the state of a session back: `async (session) => {}`. The house knows
 *   where it keeps it.
 *   `readHistory` reads the exchanges of a session back: `async (session) => []`.
 * @returns {object} the store of the sessions
 * @exports
 * @ai.hint io
 */
export function createSessionStore({
    root = process.cwd(),
    cwd = null,
    state = null,
    history = null,
    restore = null,
    readHistory = null,
    modes = null,
    connect = null,
    onClose = null,
    model = null,
    effort = null,
    id = acpSessionId,
} = {}) {
    /** @type {Map<string, object>} */
    const sessions = new Map();

    /**
     * The session as the client sees it.
     *
     * @param {object} session
     * @returns {object}
     * @ai.hint pure
     */
    const publicSession = (session) => ({
        sessionId: session.sessionId,
        cwd: session.cwd,
        title: session.title,
        updatedAt: session.updatedAt,
    });

    /**
     * The modes of the system: the ways the agent may work.
     *
     * @returns {Promise<object[]>}
     * @ai.hint io
     */
    const modesOf = async () => {
        if (typeof modes !== 'function') return [];
        const list = await modes();
        return Array.isArray(list) ? list.filter(isRecord) : [];
    };

    /**
     * The state of a session, written by the system.
     *
     * @param {object} session
     * @param {string} status
     * @returns {Promise<void>}
     * @ai.hint io
     */
    const writeState = async (session, status) => {
        session.updatedAt = new Date().toISOString();
        if (typeof state !== 'function') return;
        try {
            await state(session, { status });
        } catch { /* the state is a hint: a failure is never a crash */ }
    };

    /**
     * The exchange of the dialogue, written into the history of the сессии.
     *
     * @param {object} session
     * @param {object} entry the exchange
     * @returns {Promise<void>}
     * @ai.hint io
     */
    const writeHistory = async (session, entry) => {
        if (typeof history !== 'function') return;
        try {
            await history(session, entry);
        } catch { /* the history is a hint: a failure is never a crash */ }
    };

    /**
     * Close the proxy of the servers of a session.
     *
     * The servers of the client are processes: they die with the session.
     *
     * @param {object} session
     * @returns {Promise<void>}
     * @ai.hint io
     */
    const closeProxy = async (session) => {
        if (!session?.proxy) return;
        try {
            await session.proxy.close?.();
        } catch { /* the servers are gone */ }
        session.proxy = null;
    };

    /**
     * Close the run of a session: the run of the bus holds the process alive, and the
     * session has to let it go.
     *
     * @param {object} session
     * @returns {Promise<void>}
     * @ai.hint io
     */
    const closeRun = async (session) => {
        if (typeof onClose !== 'function') return;
        try {
            await onClose(session);
        } catch { /* the run is gone */ }
    };

    return {
        /**
         * The list of the sessions: what `session/list` answers.
         *
         * @param {{ cwd?: string }} [request]
         * @returns {Promise<object[]>}
         * @ai.hint io
         */
        async list(request = {}) {
            const wanted = typeof request.cwd === 'string' ? request.cwd : null;
            const out = [];
            for (const session of sessions.values()) {
                if (wanted && session.cwd !== wanted) continue;
                out.push(publicSession(session));
            }
            return out;
        },

        /**
         * One session by its id, or null.
         *
         * @param {string} sessionId
         * @returns {Promise<object|null>}
         * @ai.hint io
         */
        async get(sessionId) {
            return sessions.get(String(sessionId ?? '')) ?? null;
        },

        /**
         * Open a session.
         *
         * The MCP servers of the client are named here: the agent connects to them
         * directly, so the tools of the editor reach the model without the editor
         * knowing anything about the house.
         *
         * @param {{ cwd?: string, mcpServers?: object[], systemPrompt?: object,
         *           clientCapabilities?: object }} request
         * @returns {Promise<object|null>}
         * @ai.hint io
         */
        async create(request = {}) {
            const asked = typeof request.cwd === 'string' ? request.cwd.trim() : '';
            const base = asked || cwd || root;
            const available = await modesOf();
            const session = {
                sessionId: id(),
                cwd: base,
                title: '',
                updatedAt: new Date().toISOString(),
                createdAt: new Date().toISOString(),
                status: 'running',
                model: model ?? null,
                effort: effort ?? null,
                modes: available,
                // The mode of the session: по умолчанию — первый в списке режимов
                // системы. `ask` — это «прочитай и ответь», а редактор пришёл работать.
                mode: available[0]?.id ?? null,
                mcpServers: Array.isArray(request.mcpServers) ? request.mcpServers : [],
                systemPrompt: isRecord(request.systemPrompt) ? request.systemPrompt : null,
                clientCapabilities: isRecord(request.clientCapabilities) ? request.clientCapabilities : {},
                controller: new AbortController(),
                changes: [],
                /** The proxy of the servers of the client: null, пока серверов нет. */
                proxy: null,
                /** Ошибки серверов: предупреждение, а не падение сессии. */
                proxyErrors: [],
                /** The слова оператора, которые пришли, пока агент работал. */
                input: [],
            };
            sessions.set(session.sessionId, session);
            if (typeof connect === 'function' && session.mcpServers.length) {
                try {
                    const answer = await connect({
                        servers: session.mcpServers,
                        cwd: base,
                        signal: session.controller.signal,
                    });
                    session.proxy = answer?.proxy ?? null;
                    session.proxyErrors = Array.isArray(answer?.errors) ? answer.errors : [];
                } catch (error) {
                    // A server that does not come up is a warning: the session lives with
                    // the tools it has.
                    session.proxy = null;
                    session.proxyErrors = [{ name: 'mcp', message: error?.message ?? String(error) }];
                }
            }
            return session;
        },

        /**
         * Load a session: bring it back from the disk.
         *
         * A session that is already here is returned as it is — the client continues the
         * live one. A session that is not here is **restored**: the state of it comes
         * from the law of the project, and the history comes from the file of the
         * exchanges.
         *
         * The restoring never throws: a session that cannot be restored is `null`, and
         * the client gets the error of an unknown session.
         *
         * @param {string} sessionId the id of the session
         * @param {{ cwd?: string, mcpServers?: object[], systemPrompt?: object }} [request]
         * @returns {Promise<object|null>} the session, or null when it cannot be restored
         * @ai.hint io
         */
        async load(sessionId, request = {}) {
            const wanted = String(sessionId ?? '').trim();
            if (!wanted) return null;
            // The живая сессия — та же: клиент продолжает её, а не создаёт вторую.
            const live = sessions.get(wanted);
            if (live) {
                live.updatedAt = new Date().toISOString();
                return live;
            }
            const asked = typeof request.cwd === 'string' ? request.cwd.trim() : '';
            const base = asked || cwd || root;
            const available = await modesOf();
            const session = {
                sessionId: wanted,
                cwd: base,
                title: '',
                updatedAt: new Date().toISOString(),
                createdAt: new Date().toISOString(),
                status: 'running',
                model: model ?? null,
                effort: effort ?? null,
                modes: available,
                mode: available[0]?.id ?? null,
                mcpServers: Array.isArray(request.mcpServers) ? request.mcpServers : [],
                systemPrompt: isRecord(request.systemPrompt) ? request.systemPrompt : null,
                clientCapabilities: {},
                controller: new AbortController(),
                changes: [],
                proxy: null,
                proxyErrors: [],
                /** The слова оператора, которые пришли, пока агент работал. */
                input: [],
                /** The сессия поднята с диска: её история ещё не отдана клиенту. */
                restored: true,
            };
            // The state of сессии — из закона проекта: он знает её заголовок и время.
            let state = null;
            if (typeof restore === 'function') {
                try {
                    state = await restore(session);
                } catch {
                    // The состояние — подсказка: сессия поднимается и без него.
                    state = null;
                }
            }
            if (state && typeof state === 'object') {
                if (typeof state.title === 'string' && state.title) session.title = state.title;
                if (typeof state.cwd === 'string' && state.cwd) session.cwd = state.cwd;
                if (typeof state.model === 'string' && state.model) session.model = state.model;
                if (typeof state.effort === 'string' && state.effort) session.effort = state.effort;
                if (typeof state.createdAt === 'string' && state.createdAt) session.createdAt = state.createdAt;
                if (typeof state.updatedAt === 'string' && state.updatedAt) session.updatedAt = state.updatedAt;
                if (Array.isArray(state.changes)) session.changes = state.changes;
            }
            // The история — из файла обменов: её клиенту и предстоит увидеть.
            if (typeof readHistory === 'function') {
                try {
                    session.history = await readHistory(session);
                } catch {
                    session.history = [];
                }
            }
            if (!Array.isArray(session.history)) session.history = [];
            // The сессии, которой нет на диске, нет и в доме: клиент получает код
            // неизвестной сессии, а не пустую болтовню.
            if (!state && !session.history.length) return null;
            sessions.set(session.sessionId, session);
            if (typeof connect === 'function' && session.mcpServers.length) {
                try {
                    const answer = await connect({
                        servers: session.mcpServers,
                        cwd: base,
                        signal: session.controller.signal,
                    });
                    session.proxy = answer?.proxy ?? null;
                    session.proxyErrors = Array.isArray(answer?.errors) ? answer.errors : [];
                } catch (error) {
                    session.proxy = null;
                    session.proxyErrors = [{ name: 'mcp', message: error?.message ?? String(error) }];
                }
            }
            return session;
        },

        /**
         * Forget a session: the client asked it to be gone.
         *
         * @param {string} sessionId
         * @returns {Promise<void>}
         * @ai.hint io
         */
        async remove(sessionId) {
            const session = sessions.get(String(sessionId ?? ''));
            if (!session) return;
            session.controller.abort();
            sessions.delete(session.sessionId);
            await closeRun(session);
            await closeProxy(session);
            await writeState(session, 'removed');
        },
        /**
         * Close a session: the work of it stops and the resources of it are freed.
         *
         * @param {string} sessionId
         * @returns {Promise<void>}
         * @ai.hint io
         */
        async close(sessionId) {
            const session = sessions.get(String(sessionId ?? ''));
            if (!session) return;
            session.controller.abort();
            session.status = 'closed';
            sessions.delete(session.sessionId);
            await closeRun(session);
            await closeProxy(session);
            await writeState(session, 'closed');
        },

        /**
         * Cancel the work of a session without closing it.
         *
         * @param {string} sessionId
         * @returns {Promise<void>}
         * @ai.hint io
         */
        async cancel(sessionId) {
            const session = sessions.get(String(sessionId ?? ''));
            if (!session) return;
            session.controller.abort();
            session.status = 'cancelled';
        },

        /**
         * Change the mode of a session.
         *
         * The mode is the way the agent works: the same tools, another behaviour. The
         * modes of a session are the modes of its system — the profile names them.
         *
         * @param {string} sessionId
         * @param {string} modeId
         * @returns {Promise<object|null>} the new mode, or null when there is no such mode
         * @ai.hint io
         */
        async setMode(sessionId, modeId) {
            const session = sessions.get(String(sessionId ?? ''));
            if (!session) return null;
            const modes = Array.isArray(session.modes) ? session.modes : [];
            const mode = modes.find((item) => String(item?.id ?? '') === String(modeId ?? ''));
            if (!mode) return null;
            session.mode = String(mode.id);
            session.updatedAt = new Date().toISOString();
            await writeState(session, 'running');
            return mode;
        },

        /**
         * The model of a session.
         *
         * The client names the model it wants. A session that is working keeps everything
         * it has — the conversation, the files, the rights — and the next turn is answered
         * by the model the session names now.
         *
         * @param {string} sessionId
         * @param {string} model the model from now on
         * @returns {Promise<string|null>} the model, or null when there is no such session
         * @ai.hint io
         */
        async setModel(sessionId, model) {
            const session = sessions.get(String(sessionId ?? ''));
            if (!session) return null;
            const wanted = typeof model === 'string' ? model.trim() : '';
            if (!wanted) return null;
            session.model = wanted;
            session.updatedAt = new Date().toISOString();
            await writeState(session, 'running');
            return session.model;
        },

        /**
         * The proxy of the servers of a session: the инструменты снаружи.
         *
         * @param {string} sessionId
         * @returns {object|null}
         * @ai.hint pure
         */
        proxy(sessionId) {
            const session = sessions.get(String(sessionId ?? ''));
            return session?.proxy ?? null;
        },

        /**
         * The input of the operator: the words that came while the agent was working.
         *
         *   The client may send a text **in the middle of a turn**: the agent is busy,
         *   the user sees it busy, and the user wants to say something. So the text waits
         *   in the session, and the agent takes it on the next turn.
         *
         *   This is the same rule the bus of the house keeps: the input of the operator
         *   is delivered at once when the agent waits for it, and it waits in the queue
         *   when the agent is busy.
         *
         * @param {string} sessionId
         * @param {string} text the words of the operator
         * @returns {boolean} whether the text was taken
         * @ai.hint pure
         */
        pushInput(sessionId, text) {
            const session = sessions.get(String(sessionId ?? ''));
            if (!session) return false;
            const line = String(text ?? '').trim();
            if (!line) return false;
            if (!Array.isArray(session.input)) session.input = [];
            session.input.push(line);
            return true;
        },

        /**
         * The words of the operator that have not been used yet.
         *
         * @param {string} sessionId
         * @returns {string[]}
         * @ai.hint pure
         */
        takeInput(sessionId) {
            const session = sessions.get(String(sessionId ?? ''));
            if (!session) return [];
            const out = Array.isArray(session.input) ? session.input : [];
            session.input = [];
            return out;
        },

        /**
         * The state of a session, written by the system.
         *
         * @param {object} session
         * @param {string} status
         * @returns {Promise<void>}
         * @ai.hint io
         */
        async writeState(session, status) {
            await writeState(session, status);
        },

        /**
         * Write one exchange of the dialogue into the history of a session.
         *
         * @param {object} session
         * @param {object} entry the exchange
         * @returns {Promise<void>}
         * @ai.hint io
         */
        async writeHistory(session, entry) {
            await writeHistory(session, entry);
        },

        /**
         * The sessions as they are now: the map itself, for the system that owns it.
         * @returns {Map<string, object>}
         * @ai.hint pure
         */
        all() {
            return sessions;
        },
    };
}

/**
 * The write of the state of a session.
 *
 * The helper lives here so that the store and the system agree on the shape of the
 * state. The house writes it into the law of the project.
 *
 * @param {object} session
 * @param {string} status
 * @returns {object}
 * @ai.hint pure
 */
export function acpSessionState(session, status) {
    return {
        sessionId: session?.sessionId ?? '',
        cwd: session?.cwd ?? '',
        title: session?.title ?? '',
        model: session?.model ?? null,
        effort: session?.effort ?? null,
        status,
        createdAt: session?.createdAt ?? null,
        updatedAt: new Date().toISOString(),
        changes: Array.isArray(session?.changes) ? session.changes : [],
    };
}
