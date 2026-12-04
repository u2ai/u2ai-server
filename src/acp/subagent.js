/**
 * @file src/acp/subagent.js
 * @module acp/subagent
 * @purpose The child sessions of the Agent Client Protocol: how a sub-agent of the house
 *          is shown to the client.
 *
 *   The house delegates: the model hands a bounded piece of work to a **sub-agent** — a
 *   separate worker with its own conversation, its own budget of turns and its own rights.
 *   The Agent Client Protocol knows this as a **child session**: the child has its own
 *   `sessionId`, its own transcript, and the client shows them apart.
 *
 *   So the delegation of the house becomes visible:
 *
 *   | Что случилось | Что видит клиент |
 *   |---|---|
 *   | ребёнок появился | `subagent_update` на родителе: id, заголовок, каталог |
 *   | родитель дал задание | `session_message` в транскрипте ребёнка |
 *   | ребёнок работает | `session/update` с `sessionId` ребёнка |
 *   | ребёнок закончил | `state: 'idle'` в `subagent_update` |
 *   | ребёнка можно отменить | `capabilities: { cancel: {} }` |
 *
 *   Two rules of the protocol, which the house keeps:
 *
 *   - **the announcement comes first.** Nothing may carry the `sessionId` of the child
 *     before the child is announced — not an update, not a request of the rights;
 *   - **the capability of the client is checked.** In the first version of the protocol
 *     the agent **must not** send `subagent_update` to a client that did not announce
 *     `subagents`. The second version dropped the requirement — so the check is a single
 *     flag, and the door to the second version is open.
 *
 * @depends acp/protocol
 * @usedBy acp/turn, acp/server
 * @exports createSubagentBridge, acpChildSessionId
 * @ai.tags acp, subagent
 * @ai.hint pure
 */

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The id of a child session.
 *
 * The id carries its parent: the client sees the tree even in the list of the sessions,
 * and the id of a child never means another child.
 *
 * @param {string} parentId the id of the parent session
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function acpChildSessionId(parentId) {
    const base = String(parentId ?? '').trim();
    const suffix = Math.random().toString(36).slice(2, 10);
    return base ? `${base}.${suffix}` : `sess_child_${suffix}`;
}

/**
 * Create the bridge of the child sessions.
 *
 * The bridge knows the children of one parent session: it announces them, tells the client
 * what they received, and keeps their state. The **client** is the one that decides
 * whether the children are shown at all — so the bridge asks it first.
 *
 * @param {{ sessionId?: string, cwd?: string|null, requireSubagents?: boolean,
 *           canShow?: Function|null, update?: Function|null }} options
 *   `canShow` — спросить клиента: `() => boolean`. В первой версии протокола это
 *   `clientCapabilities.subagents`; во второй — правило ушло.
 *   `update` — отправить обновление протокола: `(sessionId, update) => void`.
 * @returns {object}
 * @exports
 * @ai.hint pure
 */
export function createSubagentBridge({
    sessionId = null,
    cwd = null,
    requireSubagents = true,
    canShow = null,
    update = null,
} = {}) {
    /** @type {Map<string, object>} */
    const children = new Map();
    /** The mapping: the id of the дома → the id of the сессии протокола. */
    const mapping = new Map();
    /** The counter of the сообщений: у каждого свой id. */
    let messageCounter = 0;

    /**
     * The client understands the children.
     * @returns {boolean}
     * @ai.hint pure
     */
    const shown = () => {
        if (!requireSubagents) return true;
        if (typeof canShow !== 'function') return false;
        try {
            return Boolean(canShow());
        } catch {
            return false;
        }
    };

    /**
     * Send one update of the protocol.
     * @param {string} target the session the update belongs to
     * @param {object} payload the update
     * @returns {boolean} whether it went out
     * @ai.hint pure
     */
    const send = (target, payload) => {
        if (typeof update !== 'function') return false;
        try {
            update(target, payload);
            return true;
        } catch {
            return false;
        }
    };

    return {
        /**
         * The children of the parent: their ids and their state.
         * @returns {object[]}
         * @ai.hint pure
         */
        list() {
            return [...children.values()];
        },

        /**
         * The child by its id: и по id сессии протокола, и по id дома.
         * @param {string} childId
         * @returns {object|null}
         * @ai.hint pure
         */
        get(childId) {
            const id = String(childId ?? '');
            const direct = children.get(id);
            if (direct) return direct;
            const mapped = children.get(mapping.get(id));
            if (mapped) return mapped;
            // The id дома: ищем по нему в самих детях.
            for (const child of children.values()) {
                if (child.homeId === id) return child;
            }
            return null;
        },
        /**
         * Announce a child: the client learns that it exists.
         *
         * The announcement comes **first** — nothing may carry the id of the child before
         * this call.
         *
         * @param {{ id?: string, title?: string, description?: string, cwd?: string|null,
         *           cancel?: boolean }} child
         * @returns {object|null} the child, or null when the client does not show them
         * @ai.hint pure
         */
        announce(child = {}) {
            if (!shown()) return null;
            // The `homeId` — id ребёнка в доме: по нему приходят его события и по нему
            // его отменяют. The id сессии — его имя в протоколе.
            const homeId = String(child.homeId ?? child.id ?? '');
            const known = homeId ? mapping.get(homeId) : null;
            const id = known ?? acpChildSessionId(sessionId);
            const record = children.get(id);
            if (record) return record;
            // The ребёнок без своего id: опознаём его по заголовку — иначе каждое
            // объявление создавало бы нового.
            if (!homeId) {
                for (const known0 of children.values()) {
                    if (known0.title === String(child.title ?? 'Sub-agent')) return known0;
                }
            }
            const child0 = {
                sessionId: id,
                parentSessionId: sessionId,
                homeId: homeId || null,
                title: String(child.title ?? 'Sub-agent'),
                description: String(child.description ?? ''),
                cwd: child.cwd ?? cwd ?? null,
                state: 'running',
                stopReason: null,
                announced: false,
                cancel: child.cancel !== false,
            };
            children.set(id, child0);
            if (homeId) mapping.set(homeId, id);
            send(sessionId, {
                sessionUpdate: 'subagent_update',
                sessionId: id,
                title: child0.title,
                ...(child0.description ? { description: child0.description } : {}),
                ...(child0.cwd ? { cwd: child0.cwd } : {}),
                // The client может отменить ребёнка — только если мы это умеем.
                capabilities: child0.cancel ? { cancel: {} } : {},
            });
            child0.announced = true;
            return child0;
        },

        /**
         * What the parent gave to the child: the message in the transcript of the child.
         *
         * The message is **not** a message of the user: it is a message of the parent, and
         * the client must show it as such.
         *
         * @param {string} childId
         * @param {object[]} content the blocks of the content
         * @returns {boolean} whether it went out
         * @ai.hint pure
         */
        message(childId, content = []) {
            const record = children.get(String(childId ?? ''));
            if (!record || !record.announced) return false;
            if (!shown()) return false;
            messageCounter += 1;
            const messageId = `msg_${messageCounter}_${record.sessionId}`;
            return send(record.sessionId, {
                sessionUpdate: 'session_message',
                messageId,
                senderSessionId: record.parentSessionId,
                recipientSessionId: record.sessionId,
                content,
            });
        },

        /**
         * The state of the child: running, idle, requires_action or unknown.
         *
         * @param {string} childId
         * @param {string} state
         * @param {string|null} [stopReason]
         * @returns {boolean} whether it went out
         * @ai.hint pure
         */
        state(childId, state = 'running', stopReason = null) {
            const record = children.get(String(childId ?? ''));
            if (!record || !record.announced) return false;
            if (!shown()) return false;
            record.state = String(state ?? 'running');
            record.stopReason = stopReason ?? null;
            return send(sessionId, {
                sessionUpdate: 'subagent_update',
                sessionId: record.sessionId,
                state: {
                    state: record.state,
                    ...(record.stopReason ? { stopReason: record.stopReason } : {}),
                },
            });
        },

        /**
         * The update of the child goes out with **its** id: так клиент показывает работу
         * ребёнка отдельно от работы родителя.
         *
         * @param {string} childId
         * @param {object} payload the update of the protocol
         * @returns {boolean} whether it went out
         * @ai.hint pure
         */
        childUpdate(childId, payload = {}) {
            const record = children.get(String(childId ?? ''));
            if (!record || !record.announced) return false;
            if (!shown()) return false;
            return send(record.sessionId, payload);
        },

        /**
         * The reference to the child in the content of a tool call: так редактор видит
         * связь вызова с ребёнком.
         *
         * @param {string} childId
         * @returns {object|null}
         * @ai.hint pure
         */
        reference(childId) {
            const record = children.get(String(childId ?? ''));
            if (!record || !record.announced) return null;
            return { type: 'session', sessionId: record.sessionId };
        },

        /**
         * The child may be cancelled by the client.
         * @param {string} childId
         * @returns {boolean}
         * @ai.hint pure
         */
        cancellable(childId) {
            const record = children.get(String(childId ?? ''));
            return Boolean(record && record.announced && record.cancel !== false);
        },
    };
}

export { isRecord };
