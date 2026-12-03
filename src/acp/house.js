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
 * @depends node:path, node:fs/promises, server/publish, shared/house
 * @usedBy cli, acp/server
 * @exports createAcpHouse, acpSessionStateFile, acpHistoryFile
 * @ai.tags acp, house, manifest
 * @ai.hint io
 */

import path from 'node:path';
import { mkdir, appendFile } from 'node:fs/promises';
import { signRun } from '../server/publish.js';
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
 * @param {{ root?: string }} [options]
 * @returns {object}
 * @exports
 * @ai.hint io
 */
export function createAcpHouse({ root = process.cwd() } = {}) {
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
         * Sign the contract of the project for a session.
         *
         * The same function that signs the runs of the bus: `signRun`. A failure is a
         * warning, never a crash — the work is already done, and the contract is a hint
         * for the other systems of the house.
         *
         * @param {object} session the session
         * @param {{ changes?: object[], status?: string }} [payload]
         * @returns {Promise<{ ok: boolean, error: string|null }>}
         * @ai.hint io
         */
        async sign(session, { changes = [], status = 'running' } = {}) {
            const answer = await signRun(base, session?.sessionId ?? '', {
                changes,
                state: {
                    kind: 'acp',
                    status,
                    cwd: session?.cwd ?? base,
                    title: session?.title ?? '',
                    startedAt: session?.createdAt ?? null,
                    finishedAt: new Date().toISOString(),
                },
            });
            return answer;
        },
    };
}
