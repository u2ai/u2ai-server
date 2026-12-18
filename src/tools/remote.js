/**
 * @file src/tools/remote.js
 * @module tools/remote
 * @purpose The tools of the remote machines: the files and the commands of another machine
 *          over SSH, the ports of that machine opened here, and its directory as a disk.
 *
 *   Every tool names a host (`host`) and works **inside a root of that host** — the
 *   directory the entry of `remotes` names, or the home directory of the remote user. An
 *   entry of `remotes` may allow several roots (`roots`), and a tool call picks one of them
 *   with `root`; every path and the working directory of a command stay inside the chosen
 *   root. The rules are the rules of the house: a path may not leave the root, the secret
 *   files and the secret directories are refused, a write is atomic. They are not
 *   re-implemented here: the access of the shared package (`@u2ai/shared/remote`) is the
 *   same facade the local tools use, with a backend that speaks SFTP and an exec channel.
 *
 *   The answers are plain text, the way the local tools answer: the model reads them, not
 *   a program.
 *
 * @depends agent/remote, tools/transfer, @u2ai/shared/fs-file-state
 * @usedBy tools/tools
 * @exports sshHosts, sshRun, sshReadFile, sshListFiles, sshSearchFiles, sshWriteFile,
 *          sshReplaceInFile, sshDeleteFile, sshMakeDirectory, sshCopyPath, sshTransfer,
 *          sshTunnel, sshMount
 * @ai.tags ssh, tools, remote, files, commands
 * @ai.hint io
 */

import {
    openRemote,
    remoteHosts,
    openTunnel,
    closeTunnel,
    listTunnels,
    openMount,
    closeMount,
    listMounts,
} from '../agent/remote.js';
import { transferBetween } from './transfer.js';
import { fragmentOf, stateBlock } from '@u2ai/shared/fs-file-state';

/** The shell of a remote machine, when the tool runs a line instead of a program. */
const REMOTE_SHELL = 'bash';

/**
 * Open the access of a host, do the work, give the connection back to the pool.
 * @template T
 * @param {string} host
 * @param {{ config?: object|null, timeoutMs?: number, root?: string|null }} options
 * @param {(access: object) => Promise<T>} body
 * @returns {Promise<T>}
 */
async function withRemote(host, { config = null, timeoutMs = undefined, root = null }, body) {
    const access = await openRemote(host, { config, timeoutMs, root });
    try {
        return await body(access);
    } finally {
        await access.close();
    }
}

/** The name of the machine in an answer: `user@host`. */
const machine = (access) => `${access.remote?.user ? `${access.remote.user}@` : ''}${access.remote?.host ?? ''}`;

/** The answer of a command of a remote machine, the way the local tools answer. */
function commandText(out) {
    return [
        `exit: ${out.code}${out.timedOut ? ' (the time is up)' : ''}`,
        out.stdout ? `stdout:\n${out.stdout}` : '',
        out.stderr ? `stderr:\n${out.stderr}` : '',
    ].filter((part) => part).join('\n');
}

/**
 * The hosts the agent may name.
 * @param {{ config?: object|null }} [options]
 * @returns {Promise<{ text: string, data: object }>}
 * @exports
 * @ai.hint io
 */
export async function sshHosts({ config = null } = {}) {
    const found = await remoteHosts({ config });
    return { text: found.text, data: { hosts: found.hosts } };
}

/**
 * Run a program on a remote machine.
 *
 * The program and its arguments are passed to the remote shell as a quoted command line,
 * so an argument with a space is one argument. A shell line goes as
 * `command: 'bash', args: ['-lc', '<the line>']`.
 *
 * @param {{ config?: object|null, host: string, root?: string|null, command: string, args?: string[], cwd?: string|null,
 *           timeoutMs?: number, signal?: AbortSignal|null }} options
 * @returns {Promise<{ text: string, data: object }>}
 * @exports
 * @ai.hint io
 */
export async function sshRun({ config = null, host, root = null, command, args = [], cwd = null, timeoutMs = undefined, signal = null }) {
    return await withRemote(host, { config, timeoutMs, root }, async (access) => {
        const out = await access.exec.run(command, args, {
            cwd: cwd ?? '.',
            timeoutMs: timeoutMs ?? undefined,
            signal,
        });
        return {
            text: `${machine(access)} $ ${[command, ...(args ?? [])].join(' ')}\n${commandText(out)}`,
            data: { host: machine(access), command, args, ...out },
        };
    });
}

/**
 * Read a text file of a remote machine with numbered lines.
 * @param {{ config?: object|null, host: string, root?: string|null, path: string, startLine?: number|null,
 *           endLine?: number|null, maxBytes?: number }} options
 * @returns {Promise<{ text: string, data: object }>}
 * @exports
 * @ai.hint io
 */
export async function sshReadFile({ config = null, host, root = null, path: file, startLine = null, endLine = null, maxBytes = 256 * 1024 }) {
    return await withRemote(host, { config, root }, async (access) => {
        const read = await access.fs.readText(file, { maxBytes });
        if (read.text.includes('\u0000')) throw new Error(`The file is binary (${read.bytes} bytes); a picture needs the tool of the images.`);
        const lines = read.text.split(/\r?\n/);
        const total = lines.length;
        const from = Math.max(1, startLine ?? 1);
        const to = Math.min(total, endLine ?? total);
        if (from > total) throw new Error(`The start_line ${from} is bigger than the number of the lines (${total}).`);
        const selected = lines.slice(from - 1, to);
        const width = String(to).length;
        const numbered = selected.map((line, index) => `${String(from + index).padStart(width)}| ${line}`).join('\n');
        const tail = read.truncated ? ' (cut by the size; ask for a range)' : '';
        return {
            text: `# ${machine(access)}:${read.path} — the lines ${from}-${to} of ${total}${tail}\n${numbered}`,
            data: { host: machine(access), rel: read.path, totalLines: total, from, to, bytes: read.bytes, truncated: read.truncated },
        };
    });
}

/**
 * The tree of a directory of a remote machine.
 * @param {{ config?: object|null, host: string, root?: string|null, path?: string, depth?: number, includeHidden?: boolean }} options
 * @returns {Promise<{ text: string, data: object }>}
 * @exports
 * @ai.hint io
 */
export async function sshListFiles({ config = null, host, root = null, path: dir = '.', depth = 2, includeHidden = false }) {
    return await withRemote(host, { config, root }, async (access) => {
        const listing = await access.fs.listFiles(dir, { depth, includeHidden });
        return {
            text: `# ${machine(access)}:${listing.path}\n${listing.text}`,
            data: { host: machine(access), rel: listing.path, count: listing.count, truncated: listing.truncated, entries: listing.entries },
        };
    });
}

/**
 * Find a text in the files of a remote machine.
 * @param {{ config?: object|null, host: string, root?: string|null, query: string, path?: string, limit?: number }} options
 * @returns {Promise<{ text: string, data: object }>}
 * @exports
 * @ai.hint io
 */
export async function sshSearchFiles({ config = null, host, root = null, query, path: dir = '.', limit = 60 }) {
    return await withRemote(host, { config, root }, async (access) => {
        const found = await access.fs.search({ query, path: dir, limit });
        const lines = found.matches.map((match) => `${match.path}:${match.line}: ${match.text}`);
        const head = found.matches.length
            ? `${found.matches.length} match(es) for "${found.query}" on ${machine(access)}:`
            : `No match for "${found.query}" on ${machine(access)}.`;
        return {
            text: [head, ...lines].join('\n'),
            data: { host: machine(access), query: found.query, count: found.matches.length, matches: found.matches },
        };
    });
}

/**
 * Write a text file on a remote machine.
 * @param {{ config?: object|null, host: string, root?: string|null, path: string, content: string, overwrite?: boolean,
 *           maxBytes?: number }} options
 * @returns {Promise<{ text: string, data: object }>}
 * @exports
 * @ai.hint io
 */
export async function sshWriteFile({ config = null, host, root = null, path: file, content, overwrite = true, maxBytes = 4 * 1024 * 1024 }) {
    return await withRemote(host, { config, root }, async (access) => {
        if (!overwrite && await access.fs.exists(file)) {
            throw new Error(`The file already exists: ${file} (overwrite is false).`);
        }
        const out = await access.fs.writeText(file, content);
        if (out.bytes > maxBytes) throw new Error(`The file is too big: ${out.bytes} bytes.`);
        const state = stateBlock({ path: out.path, text: String(content ?? ''), title: 'The file as it is now' });
        return {
            text: `${out.created ? 'created' : 'wrote'} ${machine(access)}:${out.path} (${out.bytes} bytes)\n\n${state}`,
            data: { host: machine(access), rel: out.path, bytes: out.bytes, created: out.created },
        };
    });
}

/**
 * Replace a text in a file of a remote machine.
 * @param {{ config?: object|null, host: string, root?: string|null, path: string, search: string, replacement: string,
 *           all?: boolean, maxBytes?: number }} options
 * @returns {Promise<{ text: string, data: object }>}
 * @exports
 * @ai.hint io
 */
export async function sshReplaceInFile({ config = null, host, root = null, path: file, search, replacement, all = false, maxBytes = 256 * 1024 }) {
    return await withRemote(host, { config, root }, async (access) => {
        const out = await access.fs.replace(file, search, replacement, { all });
        if (!out.changed) {
            return {
                text: `The text was not found in ${machine(access)}:${out.path}: nothing changed.`,
                data: { host: machine(access), rel: out.path, changed: false, replacements: 0 },
            };
        }
        // **Что стало.** Кусок — вокруг изменённого места: модель видит правку и её
        // окружение, и правит дальше без чтения.
        const text = (await access.fs.readText(out.path, { maxBytes })).text;
        const state = text
            ? stateBlock({ path: out.path, text, fragment: fragmentOf(text, { anchor: replacement }), title: 'The file as it is now' })
            : '';
        return {
            text: `edited ${machine(access)}:${out.path} (${out.count} replacement(s))\n\n${state}`,
            data: { host: machine(access), rel: out.path, changed: true, replacements: out.count },
        };
    });
}

/**
 * Delete a file of a remote machine.
 * @param {{ config?: object|null, host: string, root?: string|null, path: string }} options
 * @returns {Promise<{ text: string, data: object }>}
 * @exports
 * @ai.hint io
 */
export async function sshDeleteFile({ config = null, host, root = null, path: file }) {
    return await withRemote(host, { config, root }, async (access) => {
        const out = await access.fs.remove(file);
        return { text: `deleted ${machine(access)}:${out.path}`, data: { host: machine(access), rel: out.path } };
    });
}

/**
 * Create a directory on a remote machine.
 * @param {{ config?: object|null, host: string, root?: string|null, path: string }} options
 * @returns {Promise<{ text: string, data: object }>}
 * @exports
 * @ai.hint io
 */
export async function sshMakeDirectory({ config = null, host, root = null, path: dir }) {
    return await withRemote(host, { config, root }, async (access) => {
        const out = await access.fs.makeDir(dir);
        return { text: `created the directory ${machine(access)}:${out.path}`, data: { host: machine(access), rel: out.path } };
    });
}

/**
 * Copy a file or a tree on a remote machine.
 * @param {{ config?: object|null, host: string, root?: string|null, source: string, destination: string }} options
 * @returns {Promise<{ text: string, data: object }>}
 * @exports
 * @ai.hint io
 */
export async function sshCopyPath({ config = null, host, root = null, source, destination }) {
    return await withRemote(host, { config, root }, async (access) => {
        const out = await access.fs.copy(source, destination, { overwrite: false });
        return {
            text: `copied ${machine(access)}:${out.source} to ${out.destination} (${out.type})`,
            data: { host: machine(access), source: out.source, destination: out.destination, type: out.type },
        };
    });
}

/**
 * Transfer one file between a store of the house and a remote machine.
 * @param {{ config?: object|null, host: string, remoteRoot?: string|null, direction: 'upload'|'download',
 *           store?: string, storePath?: string, localPath?: string, remotePath: string, root?: string,
 *           recursive?: boolean }} options
 *   `root` is the local root of the project (the store `local`), `remoteRoot` picks one of the
 *   allowed roots of the host.
 * @returns {Promise<{ text: string, data: object }>}
 * @exports
 * @ai.hint io
 */
export async function sshTransfer({
    config = null,
    host,
    remoteRoot = null,
    direction,
    store = 'local',
    storePath,
    localPath,
    remotePath,
    root,
    recursive = false,
}) {
    return await withRemote(host, { config, root: remoteRoot }, async (access) => {
        const out = await transferBetween({
            access,
            direction,
            store,
            storePath: storePath ?? localPath,
            remotePath,
            root,
            config,
            recursive,
        });
        return { text: `${out.text} (${machine(access)})`, data: { host: machine(access), ...out.data } };
    });
}

/**
 * Open (or close) a port of a remote machine on this one.
 * @param {{ config?: object|null, host: string, remoteHost?: string, remotePort?: number|null,
 *           localPort?: number|null, close?: boolean }} options
 * @returns {Promise<{ text: string, data: object }>}
 * @exports
 * @ai.hint io
 */
export async function sshTunnel({ config = null, host, remoteHost = '127.0.0.1', remotePort = null, localPort = null, close = false }) {
    if (close) {
        const closed = await closeTunnel(host);
        const left = listTunnels();
        return {
            text: closed ? `closed ${closed} tunnel(s) of ${host}.` : `No tunnel of ${host} is open.`,
            data: { host, closed, tunnels: left },
        };
    }
    const port = Number(remotePort);
    if (!Number.isInteger(port) || port <= 0) throw new Error('The tunnel needs remote_port (the port of the remote machine).');
    const tunnel = await openTunnel(host, { config, remoteHost, remotePort: port, localPort: Number(localPort) || 0 });
    return {
        text: [
            `The port ${tunnel.remoteHost}:${tunnel.remotePort} of ${host} is open here: ${tunnel.url}`,
            'A browser with the debugging port answers /json/version and /json/list; an inspector of Node.js answers /json/list too.',
            `It stays open until the server stops, or until ssh_tunnel with close=true for ${host}.`,
        ].join('\n'),
        data: { host, key: tunnel.key, url: tunnel.url, remoteHost: tunnel.remoteHost, remotePort: tunnel.remotePort, localPort: tunnel.port },
    };
}

/**
 * Mount a directory of a remote machine as a directory (or a disk) of this one.
 * @param {{ config?: object|null, host: string, action?: 'mount'|'unmount'|'list', remotePath?: string,
 *           mountPoint?: string|null, backend?: string|null }} options
 * @returns {Promise<{ text: string, data: object }>}
 * @exports
 * @ai.hint io
 */
export async function sshMount({ config = null, host, action = 'mount', remotePath = '/', mountPoint = null, backend = null }) {
    if (action === 'list') {
        const list = listMounts();
        return {
            text: list.length
                ? ['The mounts that are open:', ...list.map((item) => `${item.mountPoint} ← ${item.host}:${item.remotePath} (${item.backend})`)].join('\n')
                : 'No mount is open.',
            data: { mounts: list },
        };
    }
    if (action === 'unmount') {
        const closed = await closeMount(mountPoint);
        return {
            text: closed ? `unmounted ${closed} mount(s).` : `Nothing is mounted at ${mountPoint ?? '(any point)'}.`,
            data: { closed, mounts: listMounts() },
        };
    }
    const mount = await openMount(host, { config, remotePath, mountPoint, backend });
    return {
        text: [
            `mounted ${host}:${mount.remotePath} at ${mount.mountPoint} with ${mount.backend}`,
            `the command: ${mount.command} ${(mount.args ?? []).join(' ')}`,
            'The files are ordinary files of this machine now: any tool of the house reads and writes them.',
            `To unmount: ssh_mount with action="unmount" and mount_point="${mount.mountPoint}".`,
        ].join('\n'),
        data: { host, mountPoint: mount.mountPoint, remotePath: mount.remotePath, backend: mount.backend },
    };
}

/** The shell the tools of the remote machines name in their descriptions. */
export const REMOTE_SHELLS = Object.freeze([REMOTE_SHELL, 'sh']);
