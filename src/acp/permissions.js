/**
 * @file src/acp/permissions.js
 * @module acp/permissions
 * @purpose The rights of a tool: the question the agent asks the client and the answer it
 *          gets back.
 *
 *   The Agent Client Protocol has one method for this: `session/request_permission`. The
 *   agent asks the client — may I run this tool? — and the client answers with one of the
 *   options the agent named.
 *
 *   The kinds of the options are four:
 *
 *   | Опция | Что значит |
 *   |---|---|
 *   | `allow_once` | пустить этот раз |
 *   | `allow_always` | пустить и запомнить |
 *   | `reject_once` | не пустить этот раз |
 *   | `reject_always` | не пустить и запомнить |
 *
 *   The decision of the client belongs to the **agent**: it decides the scope of a
 *   remembered decision and how long it lives. So the store of the rights lives here, and
 *   the client only says which option it chose.
 *
 *   Two rules:
 *
 *   - an option the agent does not know is **not** an approval. The agent must not treat
 *     an outcome it does not recognize as a yes;
 *   - a remembered decision belongs to the tool and the category: a remembered "yes" for
 *     `write_file` says nothing about `run_command`.
 *
 * @depends acp/protocol
 * @usedBy acp/server, acp/tools
 * @exports acpPermissionRequest, acpPermissionOutcome, createPermissionMemory, acpRememberKey
 * @ai.tags acp, permissions
 * @ai.hint pure
 */

import { ACP_METHODS, ACP_PERMISSION_KINDS, acpKindOf, acpPermissionKind } from '@u2ai/shared/acp-protocol';

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The key of a remembered decision.
 *
 * The decision is remembered for the tool and the category of it: a remembered "yes" for
 * the writing of a file says nothing about the running of a command.
 *
 * @param {string} name the name of the tool
 * @param {string} category the category of the tool
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function acpRememberKey(name, category) {
    return `${String(name ?? '')}::${String(category ?? '')}`;
}

/**
 * The request of the rights: what the client sees.
 *
 * @param {{ toolCallId: string, name?: string, title?: string, category?: string,
 *           rawInput?: unknown, description?: string }} request
 * @returns {{ toolCall: object, options: object[] }}
 * @exports
 * @ai.hint pure
 */
export function acpPermissionRequest({
    toolCallId,
    name = null,
    title = null,
    category = null,
    rawInput = undefined,
    description = null,
} = {}) {
    const kind = acpKindOf(category);
    const label = String(title ?? name ?? 'the tool');
    return {
        toolCall: {
            toolCallId: String(toolCallId ?? ''),
            ...(name ? { name: String(name) } : {}),
            title: label,
            kind,
            status: 'pending',
            ...(rawInput !== undefined ? { rawInput } : {}),
        },
        options: [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'allow-always', name: `Always allow ${label}`, kind: 'allow_always' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
            { optionId: 'reject-always', name: `Always reject ${label}`, kind: 'reject_always' },
        ],
    };
}

/**
 * The answer of the client: what the agent does with it.
 *
 * @param {object} result the answer of the client
 * @param {{ allowed: boolean, remember: boolean }} [options]
 * @returns {{ allowed: boolean, remember: boolean, kind: string }}
 * @exports
 * @ai.hint pure
 */
export function acpPermissionOutcome(result, { allowed = false, remember = false } = {}) {
    const outcome = isRecord(result) && isRecord(result.outcome) ? result.outcome : null;
    const kind = String(outcome?.outcome ?? '');
    if (kind === 'cancelled') {
        return { allowed: false, remember: false, kind: 'cancelled' };
    }
    if (kind !== 'selected') {
        // An outcome the agent does not know is not an approval.
        return { allowed: false, remember: false, kind: 'unknown' };
    }
    const optionId = String(outcome?.optionId ?? '');
    const option = [
        { id: 'allow-once', allowed: true, remember: false },
        { id: 'allow-always', allowed: true, remember: true },
        { id: 'reject-once', allowed: false, remember: false },
        { id: 'reject-always', allowed: false, remember: true },
    ].find((item) => item.id === optionId);
    if (!option) return { allowed: false, remember: false, kind: 'unknown' };
    return {
        allowed: option.allowed,
        remember: option.remember,
        kind: acpPermissionKind(option.allowed ? (option.remember ? 'always' : 'yes') : (option.remember ? 'abort' : 'no')),
    };
}

/**
 * The memory of the rights: what the user allowed once and for all.
 *
 * @param {{ ttlMs?: number, now?: () => number }} [options]
 * @returns {object}
 * @exports
 * @ai.hint pure
 */
export function createPermissionMemory({ ttlMs = 3_600_000, now = () => Date.now() } = {}) {
    /** @type {Map<string, { allowed: boolean, at: number }>} */
    const memory = new Map();

    return {
        /**
         * What is remembered for a tool, or null when nothing is.
         *
         * @param {string} name
         * @param {string} category
         * @returns {{ allowed: boolean }|null}
         * @ai.hint pure
         */
        get(name, category) {
            const key = acpRememberKey(name, category);
            const item = memory.get(key);
            if (!item) return null;
            if (now() - item.at > ttlMs) {
                memory.delete(key);
                return null;
            }
            return { allowed: item.allowed };
        },

        /**
         * Remember a decision.
         *
         * @param {string} name
         * @param {string} category
         * @param {boolean} allowed
         * @returns {void}
         * @ai.hint pure
         */
        set(name, category, allowed) {
            memory.set(acpRememberKey(name, category), { allowed: Boolean(allowed), at: now() });
        },

        /**
         * Forget everything.
         * @returns {void}
         * @ai.hint pure
         */
        clear() {
            memory.clear();
        },

        /**
         * The size of the memory.
         * @returns {number}
         * @ai.hint pure
         */
        size() {
            return memory.size;
        },
    };
}

export { ACP_METHODS, ACP_PERMISSION_KINDS };
