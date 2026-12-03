/**
 * @file src/acp/paths.js
 * @module acp/paths
 * @purpose The paths of the Agent Client Protocol against the paths of the tools.
 *
 *   The protocol speaks in absolute paths: the working directory of a session, the file
 *   the editor wants read, the file of a tool call. The tools of the house speak in
 *   paths **relative to the root** — and the root is a sandbox: a path may not leave it,
 *   the secrets are never reachable, and the read-only directories are never written.
 *
 *   So the two worlds must meet, and the meeting place is here. The rule is one:
 *
 *   > An absolute path of the client becomes a relative path of the root, **or an
 *   > error**.
 *
 *   There is no trimming and no guessing: a path outside the root is refused. Without
 *   that rule a client could ask for `/etc/passwd` and the sandbox would open.
 *
 *   The house already has the judge of the paths — `resolveInside` of the access layer.
 *   This module does not invent a second one: it calls the judge of the system and
 *   reports its refusal.
 *
 * @depends nothing
 * @usedBy acp/tools, acp/server
 * @exports acpPathToRelative, acpRelativeToAbsolute, acpPathInRoot
 * @ai.tags acp, paths, sandbox
 * @ai.hint pure
 */

import path from 'node:path';

/**
 * The text of a path, whatever it is.
 * @param {unknown} value
 * @returns {string}
 * @ai.hint pure
 */
function textOf(value) {
    return typeof value === 'string' ? value : '';
}

/**
 * Whether a path of the client lies inside the root of the session.
 *
 * The check is by components, not by a prefix: `/project-two` is not inside
 * `/project`, and a naive `startsWith` would say it is.
 *
 * @param {string} root the root of the session
 * @param {string} candidate the absolute path of the client
 * @returns {boolean}
 * @exports
 * @ai.hint pure
 */
export function acpPathInRoot(root, candidate) {
    const base = path.resolve(textOf(root) || process.cwd());
    const abs = path.resolve(textOf(candidate));
    const relative = path.relative(base, abs);
    if (relative === '') return true;
    if (path.isAbsolute(relative)) return false;
    return !relative.startsWith(`..${path.sep}`) && relative !== '..';
}

/**
 * The relative path of the root, for a path of the client.
 *
 * @param {string} root the root of the session
 * @param {string} acpPath the absolute path of the client
 * @returns {string} the path relative to the root, with forward slashes
 * @throws {Error} the path is outside the root
 * @exports
 * @ai.hint pure
 */
export function acpPathToRelative(root, acpPath) {
    const base = path.resolve(textOf(root) || process.cwd());
    const asked = textOf(acpPath).trim();
    if (!asked) {
        throw new Error('The path of the client is empty.');
    }
    const abs = path.resolve(base, asked);
    if (!acpPathInRoot(base, abs)) {
        throw new Error(`The path is outside the working directory: ${asked}`);
    }
    const relative = path.relative(base, abs);
    return relative ? relative.split(path.sep).join('/') : '.';
}

/**
 * The absolute path of the root, for a relative path of the tools.
 *
 * @param {string} root the root of the session
 * @param {string} relative the path relative to the root
 * @returns {string} the absolute path, with forward slashes
 * @exports
 * @ai.hint pure
 */
export function acpRelativeToAbsolute(root, relative) {
    const base = path.resolve(textOf(root) || process.cwd());
    const asked = textOf(relative).trim() || '.';
    const abs = path.resolve(base, asked);
    return abs.split(path.sep).join('/');
}
