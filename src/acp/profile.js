/**
 * @file src/acp/profile.js
 * @module acp/profile
 * @purpose The profile of a system: what it takes to speak the Agent Client Protocol as
 *          that system.
 *
 *   The protocol of the house is one, and the systems of the house are three: the server
 *   with its files and its terminal, the webdev with its thirty tools and its pipeline,
 *   the images with their registry of assets. So the code of the protocol is vendored into
 *   every package — byte for byte, like the other shared modules — and what differs is
 *   the **profile**: the name of the system, the catalogue of its tools, the executor of a
 *   call and the answer of a turn.
 *
 *   A profile is therefore the whole difference between two agents of the house. Everything
 *   else — the sessions, the rights, the paths, the terminal, the proxy — is common.
 *
 *   The shape of a profile:
 *
 *   ```js
 *   {
 *     name: 'server',                      // the name of the system
 *     title: 'Universal-AI server',        // the name for a human
 *     version: '0.3.0',                   // the version of the system
 *     tools: async () => [{ name, description, parameters, category }],
 *     call: async (call, ctx) => ({ ok, output, summary, changes, error }),
 *     ask: async (request, ctx) => ({ text, events }),
 *     modes: () => [{ id, name, description }],
 *     sessionOptions: async (ctx) => ({...}),
 *   }
 *   ```
 *
 *   Every field but the name is checked: a profile without a catalogue of tools or
 *   without an answer to a turn is not a profile, and the server says so at once instead
 *   of failing in the middle of the first turn.
 *
 * @depends nothing
 * @usedBy acp/server, acp/turn, acp/tools
 * @exports createProfile, isProfile, PROFILE_FIELDS
 * @ai.tags acp, profile
 * @ai.hint pure
 */

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The fields a profile must have, and the fields it may have.
 */
export const PROFILE_FIELDS = Object.freeze({
    required: Object.freeze(['name', 'tools', 'call', 'ask']),
    optional: Object.freeze(['title', 'version', 'modes', 'sessionOptions', 'commands']),
});

/**
 * Whether a value looks like a profile.
 *
 * @param {unknown} value
 * @returns {boolean}
 * @exports
 * @ai.hint pure
 */
export function isProfile(value) {
    if (!isRecord(value)) return false;
    for (const field of PROFILE_FIELDS.required) {
        if (value[field] === undefined || value[field] === null) return false;
    }
    if (typeof value.tools !== 'function') return false;
    if (typeof value.call !== 'function') return false;
    if (typeof value.ask !== 'function') return false;
    return true;
}

/**
 * Check a profile and name what is missing.
 *
 * @param {unknown} value
 * @returns {{ ok: boolean, error: string|null }}
 * @exports
 * @ai.hint pure
 */
export function checkProfile(value) {
    if (!isRecord(value)) {
        return { ok: false, error: 'The profile must be an object.' };
    }
    for (const field of PROFILE_FIELDS.required) {
        if (value[field] === undefined || value[field] === null) {
            return { ok: false, error: `The profile has no ${field}.` };
        }
    }
    for (const field of ['tools', 'call', 'ask']) {
        if (typeof value[field] !== 'function') {
            return { ok: false, error: `The ${field} of the profile must be a function.` };
        }
    }
    if (value.modes !== undefined && value.modes !== null && typeof value.modes !== 'function') {
        return { ok: false, error: 'The modes of the profile must be a function.' };
    }
    if (value.sessionOptions !== undefined && value.sessionOptions !== null && typeof value.sessionOptions !== 'function') {
        return { ok: false, error: 'The session options of the profile must be a function.' };
    }
    return { ok: true, error: null };
}

/**
 * Make a profile of a system.
 *
 * The helper does three things and nothing more: it checks the profile, it fills the
 * fields that may be missing with their defaults, and it returns a frozen copy. The
 * copy matters: the profile is read on every turn, and a system that changes its own
 * profile in the middle of a turn changes the rules under the model.
 *
 * @param {object} raw the profile of the system
 * @returns {object} the profile, frozen
 * @exports
 * @ai.hint pure
 */
export function createProfile(raw = {}) {
    const checked = checkProfile(raw);
    if (!checked.ok) throw new Error(checked.error);
    const profile = {
        name: String(raw.name),
        title: typeof raw.title === 'string' && raw.title ? raw.title : String(raw.name),
        version: typeof raw.version === 'string' ? raw.version : '0.0.0',
        tools: raw.tools,
        call: raw.call,
        ask: raw.ask,
        modes: typeof raw.modes === 'function' ? raw.modes : () => [],
        sessionOptions: typeof raw.sessionOptions === 'function' ? raw.sessionOptions : null,
        // The команды системы: клиент показывает их пользователю. The house has its
        // own commands too, and the two are joined.
        commands: typeof raw.commands === 'function' ? raw.commands : () => [],
        // The link to the client: a system may want to learn, что клиент умеет, и как его
        // спросить. The link is bound late — the server of the protocol is made after the
        // profile, and the connection to the client belongs to the server.
        bindClient: typeof raw.bindClient === 'function' ? raw.bindClient : null,
        clientCapability: typeof raw.clientCapability === 'function' ? raw.clientCapability : null,
        // The отмена ребёнка: клиент прислал `session/cancel` с id ребёнка.
        cancelChild: typeof raw.cancelChild === 'function' ? raw.cancelChild : null,
    };
    return Object.freeze(profile);
}
