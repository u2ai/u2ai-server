/**
 * @file src/acp/house.js
 * @module acp/house
 * @purpose The law of the project for a session of the Agent Client Protocol.
 *
 *   The house of a project is one directory, `.ai/`, and one contract,
 *   `.ai/manifest.json`. Every system of the house signs its own part of the contract,
 *   and the state of a run lives in `.ai/tmp/<run-id>/`.
 *
 *   A session of the protocol is a run in that sense: it has an id, it works over a
 *   project, and it changes files. So it lives in the same law — **the same functions**,
 *   not a second law:
 *
 *   - the state of the session — `.ai/tmp/<session-id>/session.json`;
 *   - the history of the dialogue — `.ai/tmp/<session-id>/history.jsonl`, one line per
 *     exchange, so that `session/load` may come later without a change of the format;
 *   - the files it changed — the section `server` of `.ai/manifest.json`, signed by the
 *     same `signRun` that signs the runs of the bus.
 *
 *   One law, one function, one place. A second law would be a second truth.
 *
 *   The history is written **and read**: `session/load` replays it back to the client,
 * so a conversation survives the restart of the agent.
 *
 *   The file is **vendored** byte for byte: the law of the project is one, and every
 *   system of the house that speaks the protocol keeps its sessions in the same place.
 *
 *   The signing of the contract of the project is **given from the outside**: the server
 *   of the bus has `signRun`, and the other systems of the house do not need it. So the
 *   house asks for it, and without it the contract is simply not signed — a warning,
 *   never a crash.
 *
 * @depends node:path, node:fs/promises, shared/house
 * @usedBy cli, acp/server
 * @exports createAcpHouse, acpSessionStateFile, acpHistoryFile
 * @ai.tags acp, house, manifest
 * @ai.hint io
 */

import path from 'node:path';
import { mkdir, appendFile, readFile } from 'node:fs/promises';
import { runStateDir, writeFileAtomic } from '../shared/house.js';

/** The name of the file with the state of a session, в каталоге сессии. */
export const ACP_SESSION_STATE_FILE = 'session.json';

/** The name of the файла с историей диалога, в каталоге сессии. */
export const ACP_HISTORY_FILE = 'history.jsonl';

/**
 * The id of a session as the name of a directory of the house.
 *
 * The id comes from the client, and the id becomes a path. So the id is cut down to
 * the safe letters, and the dots are cut away too: a directory named `..` is a step of
 * the path, and a step of the path is a way out of the house.
 *
 * @param {unknown} sessionId
 * @returns {string}
 * @ai.hint pure
 */
function acpSafeId(sessionId) {
    return String(sessionId ?? '')
        .trim()
        .replace(/[^A-Za-z0-9._-]+/g, '-')
        .replace(/\.+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^[-.]+/, '')
        .replace(/-+$/, '')
        .slice(0, 64);
}

/**
 * The path of the state of a session.
 *
 * @param {string} root the project directory
 * @param {string} sessionId the id of the session
 * @returns {string} the absolute path of the файла
 * @exports
 * @ai.hint pure
 */
export function acpSessionStateFile(root, sessionId) {
    return path.join(runStateDir(root, acpSafeId(sessionId)), ACP_SESSION_STATE_FILE);
}

/**
 * The path of the history of a session.
 *
 * @param {string} root the project directory
 * @param {string} sessionId the id of the session
 * @returns {string} the absolute path of the файла
 * @exports
 * @ai.hint pure
 */
export function acpHistoryFile(root, sessionId) {
    return path.join(runStateDir(root, acpSafeId(sessionId)), ACP_HISTORY_FILE);
}

/**
 * Create the law of the project for a session.
 *
 * @param {{ root?: string, sign?: Function|null }} [options]
 *   `sign` signs the contract of the project: `async (session, { changes, status }) => {}`.
 *   The server of the bus has `signRun`; the other systems of the house do not need it.
 * @returns {object}
 * @exports
 * @ai.hint io
 */
export function createAcpHouse({ root = process.cwd(), sign = null } = {}) {
    const base = path.resolve(String(root ?? process.cwd()));

    return {
        /**
         * The root of the проекта.
         * @returns {string}
         * @ai.hint pure
         */
        root() {
            return base;
        },

        /**
         * The path of the history of a session.
         * @param {string} sessionId the id of the session
         * @returns {string}
         * @ai.hint pure
         */
        historyFile(sessionId) {
            return acpHistoryFile(base, sessionId);
        },

        /**
         * The path of the state of a session.
         * @param {string} sessionId the id of the session
         * @returns {string}
         * @ai.hint pure
         */
        stateFile(sessionId) {
            return acpSessionStateFile(base, sessionId);
        },

        /**
         * Write the state of a session.
         *
         * The file is written whole: a session that dies in the middle leaves the old
         * state and not half of a new one.
         *
         * @param {object} session the session
         * @param {object} state the state of it
         * @returns {Promise<string>} the path of the file
         * @ai.hint io
         */
        async writeState(session, state = {}) {
            const file = acpSessionStateFile(base, session?.sessionId ?? '');
            await mkdir(path.dirname(file), { recursive: true });
            await writeFileAtomic(file, `${JSON.stringify({
                sessionId: session?.sessionId ?? '',
                cwd: session?.cwd ?? base,
                title: session?.title ?? '',
                model: session?.model ?? null,
                effort: session?.effort ?? null,
                ...state,
                updatedAt: new Date().toISOString(),
            }, null, 2)}\n`);
            return file;
        },

        /**
         * Write one exchange of the dialogue into the history.
         *
         * The history is a line per exchange: a file that grows and never has to be read
         * whole. It is what `session/load` will replay later.
         *
         * @param {object} session the session
         * @param {object} entry the exchange
         * @returns {Promise<string>} the path of the файла
         * @ai.hint io
         */
        async writeHistory(session, entry) {
            const file = acpHistoryFile(base, session?.sessionId ?? '');
            await mkdir(path.dirname(file), { recursive: true });
            await appendFile(file, `${JSON.stringify({
                at: new Date().toISOString(),
                ...entry,
            })}\n`);
            return file;
        },

        /**
         * Read the state of a session.
         *
         * The state is a file of the law of the project. A session that has no state is
         * not a failure: the session simply comes back empty, and the client sees a
         * session without a title.
         *
         * @param {object} session the session
         * @returns {Promise<object|null>} the state, or null when there is none
         * @ai.hint io
         */
        async readState(session) {
            const file = acpSessionStateFile(base, session?.sessionId ?? '');
            try {
                const raw = await readFile(file, 'utf8');
                const state = JSON.parse(raw);
                return state && typeof state === 'object' ? state : null;
            } catch {
                // The состояния нет: сессия поднимается пустой.
                return null;
            }
        },

        /**
         * Read the history of a session.
         *
         * The history is a file of lines, and a line may be broken — the process died in
         * the middle of the write. So a broken line is **skipped**, not a crash: the rest
         * of the history is still good, and a session that lost its last exchange is
         * better than no session at all.
         *
         * @param {object} session the session
         * @returns {Promise<object[]>} the exchanges, in the order they were written
         * @ai.hint io
         */
        async readHistory(session) {
            const file = acpHistoryFile(base, session?.sessionId ?? '');
            let raw = '';
            try {
                raw = await readFile(file, 'utf8');
            } catch {
                // The history is a hint: a session without it is still a session.
                return [];
            }
            const out = [];
            for (const line of raw.split('\n')) {
                const text = line.trim();
                if (!text) continue;
                try {
                    const entry = JSON.parse(text);
                    if (entry && typeof entry === 'object') out.push(entry);
                } catch {
                    // The broken line is skipped: the rest of the history is good.
                }
            }
            return out;
        },

        /**
         * Sign the contract of the project for a session.
         *
         * The signing is **given from the outside**: the server of the bus has
         * `signRun`, and it signs the runs of the sessions the same way. A system
         * without it simply does not sign — a warning, never a crash.
         *
         * @param {object} session the session
         * @param {{ changes?: object[], status?: string }} [payload]
         * @returns {Promise<{ ok: boolean, error: string|null }>}
         * @ai.hint io
         */
        async sign(session, { changes = [], status = 'running' } = {}) {
            if (typeof sign !== 'function') {
                return { ok: false, error: 'the contract of the project is not signed here' };
            }
            return await sign(session, {
                changes,
                status,
            });
        },
    };
}
