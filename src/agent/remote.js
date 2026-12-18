/**
 * @file src/agent/remote.js
 * @module agent/remote
 * @purpose The machines of the user the agent may work on over SSH: the hosts it knows, the
 *          access of one of them, and the tunnels and the mounts it opened.
 *
 *   The remote stage of the plan lives here. The layer below is the shared package
 *   (`@u2ai/shared/remote`): it speaks SSH (the files over SFTP, the commands over an exec
 *   channel, the ports over a tunnel), and this module is the memory of the server about
 *   it:
 *
 *   - **the hosts** — the entries of `remotes` in `~/.ai-serve/config.json` and the hosts
 *     of `~/.ssh/config` the user already has. A host named in the configuration wins;
 *   - **the root of a host** — the directory the tools may not leave. It is named by the
 *     entry of the configuration; without it, the home directory of the remote user.
 *     An entry may also name several `roots` (for example `/opt/portfolio` and
 *     `/etc/nginx`), and a tool may pick one of them for the operation;
 *   - **what stays open** — the tunnels and the mounts live until the server stops, or
 *     until a tool closes them: a tunnel that closes with the tool is a tunnel nobody
 *     can use.
 *
 *   The server itself does not listen on a network for this: the machines are reached
 *   from the machine of the server, over the SSH the user already trusts.
 *
 * @depends @u2ai/shared/remote
 * @usedBy tools/remote, tools/transfer, cli
 * @exports remoteHosts, remoteTarget, remoteRoot, openRemote, openTunnel, closeTunnel, listTunnels,
 *          openMount, closeMount, listMounts, closeRemote
 * @ai.tags ssh, remote, hosts, tunnel, mount
 * @ai.hint io
 */

import path from 'node:path';
import {
    readSshConfig,
    listSshHosts,
    resolveSshHost,
    createSshAccess,
    openSshTunnel,
    mountRemote,
    closeAllSsh,
} from '@u2ai/shared/remote';

/** The tunnels that are open: the key of the target → the tunnel. */
const tunnels = new Map();

/** The mounts that are open: the mount point → the mount. */
const mounts = new Map();

/**
 * The entries of `remotes` of the configuration.
 * @param {object|null} config
 * @returns {object[]}
 */
function configuredHosts(config) {
    return Array.isArray(config?.remotes) ? config.remotes.filter((entry) => entry && typeof entry === 'object') : [];
}

/** One configured root as a normalized absolute POSIX path, or `null`. */
function rootOf(value) {
    const text = String(value ?? '').trim();
    if (!text || !text.startsWith('/')) return null;
    const normalized = path.posix.normalize(text).replace(/\/+$/, '');
    return normalized || '/';
}

/**
 * Pick the root of a tool call from what the entry allows.
 * @param {string} name
 * @param {string|null} requested
 * @param {string|null} primary
 * @param {string[]} roots
 * @returns {string|null}
 */
function chooseRoot(name, requested, primary, roots) {
    if (requested === null || requested === undefined || !String(requested).trim()) return primary;
    const wanted = rootOf(requested);
    if (wanted && roots.includes(wanted)) return wanted;
    const allowed = roots.length ? roots.join(', ') : (primary ?? 'the home directory (no named root)');
    throw new Error(`The root ${String(requested).trim()} is not allowed for ${name}: allowed roots are ${allowed}.`);
}

/**
 * The root a tool call asks for: the default root of the host, or one of the allowed roots.
 * @param {string} name the name of the host
 * @param {{ config?: object|null, root?: string|null }} [options]
 * @returns {string|null} the absolute POSIX root, or `null` for the home directory
 * @exports
 * @ai.hint pure
 */
export function remoteRoot(name, { config = null, root = null } = {}) {
    const { root: primary, roots } = remoteTarget(name, { config });
    return chooseRoot(name, root, primary, roots);
}

/**
 * The host the name asks for, as the parameters of a connection.
 *
 * An entry of `remotes` is taken by its `name` or by its `host`; any other name is left
 * to `~/.ssh/config`, which is where the hosts of the user are.
 *
 * @param {string} name
 * @param {{ config?: object|null }} [options]
 * @returns {{ target: object, root: string|null, roots: string[], entry: object|null }}
 * @exports
 * @ai.hint pure
 */
export function remoteTarget(name, { config = null } = {}) {
    const wanted = String(name ?? '').trim();
    if (!wanted) throw new Error('The host is not named: name the host (ssh_hosts lists them).');
    const entry = configuredHosts(config).find((item) => item.name === wanted || item.host === wanted) ?? null;
    if (!entry) return { target: { host: wanted }, root: null, roots: [], entry: null };
    const target = { host: entry.host ?? entry.name };
    if (entry.user) target.user = entry.user;
    if (Number.isSafeInteger(entry.port) && entry.port > 0) target.port = entry.port;
    if (entry.identityFile) target.privateKeyPath = entry.identityFile;
    if (entry.acceptUnknownHost === true) target.acceptUnknownHost = true;
    if (entry.strictHostKeyChecking) target.strictHostKeyChecking = entry.strictHostKeyChecking;
    const primary = rootOf(entry.root);
    const extra = Array.isArray(entry.roots) ? entry.roots.map(rootOf).filter(Boolean) : [];
    const chosen = primary ?? extra[0] ?? null;
    const roots = [...new Set([chosen, ...extra].filter(Boolean))];
    return { target, root: chosen, roots, entry };
}

/**
 * The hosts the agent may name.
 *
 * The list is what the model reads: the name to pass to the tools, the address, the user,
 * the port and the root of the work.
 *
 * @param {{ config?: object|null, env?: object }} [options]
 * @returns {Promise<{ text: string, hosts: object[] }>}
 * @exports
 * @ai.hint io
 */
export async function remoteHosts({ config = null, env = process.env } = {}) {
    const blocks = await readSshConfig({ env });
    const out = [];
    const seen = new Set();
    for (const entry of configuredHosts(config)) {
        const name = String(entry.name ?? entry.host ?? '').trim();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        const { root, roots } = remoteTarget(name, { config });
        out.push({
            name,
            host: entry.host ?? name,
            user: entry.user ?? null,
            port: Number.isSafeInteger(entry.port) && entry.port > 0 ? entry.port : 22,
            root,
            roots,
            source: 'config',
        });
    }
    for (const name of listSshHosts({ config: blocks })) {
        if (seen.has(name)) continue;
        seen.add(name);
        const info = resolveSshHost(name, { config: blocks, env });
        out.push({ name, host: info.host, user: info.user, port: info.port, root: null, roots: [], source: 'ssh-config' });
    }
    const describeRoot = (host) => {
        const primary = host.root ? ` root ${host.root}` : ' root ~ (the home directory)';
        const extra = host.roots.filter((item) => item !== host.root);
        return `${primary}${extra.length ? ` also: ${extra.join(', ')}` : ''}`;
    };
    const lines = out.length
        ? out.map((host) => `${host.name} — ${host.user ? `${host.user}@` : ''}${host.host}:${host.port}`
            + `${describeRoot(host)}${host.source === 'config' ? ' [config.json]' : ''}`)
        : ['(no host: add one to `remotes` of ~/.ai-serve/config.json, or to ~/.ssh/config)'];
    return {
        text: [`The hosts the agent may reach over SSH (${out.length}):`, ...lines].join('\n'),
        hosts: out,
    };
}

/**
 * The access of a remote machine: its files and its commands under one root.
 *
 * @param {string} name the name of the host
 * @param {{ config?: object|null, root?: string|null, timeoutMs?: number }} [options]
 * @returns {Promise<object>} the access of the shared layer, with `remote` and `close`
 * @exports
 * @ai.hint io
 */
export async function openRemote(name, { config = null, root = null, timeoutMs = undefined } = {}) {
    const { target, root: configured, roots } = remoteTarget(name, { config });
    const chosen = chooseRoot(name, root, configured, roots);
    return await createSshAccess(target, {
        root: chosen,
        pool: true,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
}

/**
 * Open a tunnel to a port of a remote machine, or answer the one that is already open.
 *
 * @param {string} name the name of the host
 * @param {{ config?: object|null, remoteHost?: string, remotePort: number, localPort?: number }} options
 * @returns {Promise<{ key: string, host: string, port: number, url: string, remoteHost: string, remotePort: number }>}
 * @exports
 * @ai.hint io
 */
export async function openTunnel(name, { config = null, remoteHost = '127.0.0.1', remotePort, localPort = 0 } = {}) {
    const { target } = remoteTarget(name, { config });
    const key = `${target.host}:${remoteHost}:${remotePort}`;
    const found = tunnels.get(key);
    if (found) return found;
    const tunnel = await openSshTunnel(target, { remoteHost, remotePort, localPort, pool: true });
    const entry = { key, ...tunnel, hostName: name };
    tunnels.set(key, entry);
    return entry;
}

/**
 * Close a tunnel by its key, or every tunnel of a host when the key is not given.
 * @param {string} key
 * @returns {Promise<number>} how many tunnels were closed
 * @exports
 * @ai.hint io
 */
export async function closeTunnel(key) {
    let closed = 0;
    for (const [found, tunnel] of [...tunnels.entries()]) {
        if (key && found !== key && tunnel.hostName !== key) continue;
        tunnels.delete(found);
        await tunnel.close().catch(() => {});
        closed += 1;
    }
    return closed;
}

/**
 * The tunnels that are open.
 * @returns {object[]}
 * @exports
 * @ai.hint pure
 */
export function listTunnels() {
    return [...tunnels.values()].map((tunnel) => ({
        key: tunnel.key,
        host: tunnel.hostName,
        url: tunnel.url,
        remoteHost: tunnel.remoteHost,
        remotePort: tunnel.remotePort,
    }));
}

/**
 * Mount a directory of a remote machine as a directory (or a disk) of this one.
 * @param {string} name the name of the host
 * @param {{ config?: object|null, remotePath?: string, mountPoint?: string|null, backend?: string|null,
 *           volume?: string|null, env?: object }} [options]
 * @returns {Promise<object>} the mount, with `unmount`
 * @exports
 * @ai.hint io
 */
export async function openMount(name, { config = null, remotePath = '/', mountPoint = null, backend = null, volume = null, env = process.env } = {}) {
    const { target } = remoteTarget(name, { config });
    const mount = await mountRemote(target, { remotePath, mountPoint, backend, volume, env });
    mounts.set(mount.mountPoint, { ...mount, hostName: name });
    return mounts.get(mount.mountPoint);
}

/**
 * Unmount a mount point, or every mount when the point is not given.
 * @param {string|null} [mountPoint]
 * @returns {Promise<number>} how many mounts were closed
 * @exports
 * @ai.hint io
 */
export async function closeMount(mountPoint = null) {
    let closed = 0;
    for (const [point, mount] of [...mounts.entries()]) {
        if (mountPoint && point !== mountPoint) continue;
        mounts.delete(point);
        await mount.unmount?.().catch(() => null);
        closed += 1;
    }
    return closed;
}

/**
 * The mounts that are open.
 * @returns {object[]}
 * @exports
 * @ai.hint pure
 */
export function listMounts() {
    return [...mounts.values()].map((mount) => ({
        host: mount.hostName,
        mountPoint: mount.mountPoint,
        remotePath: mount.remotePath,
        backend: mount.backend,
        command: [mount.command, ...(mount.args ?? [])].join(' '),
    }));
}

/**
 * Close everything the remote stage holds: the tunnels, the mounts and the connections.
 *
 * The end of the server calls it; a process that keeps an SSH connection to another
 * machine after its work is done keeps a socket nobody asked for.
 *
 * @returns {Promise<void>}
 * @exports
 * @ai.hint io
 */
export async function closeRemote() {
    await closeTunnel(null);
    await closeMount(null);
    await closeAllSsh();
}
