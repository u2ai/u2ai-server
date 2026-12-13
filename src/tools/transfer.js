/**
 * @file src/tools/transfer.js
 * @module tools/transfer
 * @purpose The transfer of one file between a store of the house and a remote machine,
 *          through the SFTP channel of the connection.
 *
 *   The remote stage of the plan named this file: the copy of a tree and the stream of the
 *   data between the nodes. The transfer here is the small, explicit part of it — an
 *   artifact of the build goes to the machine, a log of the machine comes back — and the
 *   rules of both sides hold:
 *
 *   - the remote path stays inside the root of the remote machine, and the access layer
 *     writes it the way it writes every file — next to the target, then a rename;
 *   - the local side is a **store of the house** (`tools/donor`): the disk of the project,
 *     the RAM-FS of the house, the virtual file system of the house, or a log of the
 *     house. The principle is the one of a donor and a warehouse: the house gives from
 *     itself and keeps for itself.
 *
 *   The bytes travel in the memory of the process, so one file is bounded by the limit of
 *   the writes of the access layer (4 MiB). A tree is transferred file by file by the
 *   caller; a disk is mounted with `ssh_mount`, and a file of any size is then an
 *   ordinary file of this machine.
 *
 * @depends tools/donor
 * @usedBy tools/remote
 * @exports transferBetween, transferFile
 * @ai.tags ssh, sftp, transfer, donor, remote
 * @ai.hint io
 */

import { readStore, writeStore } from './donor.js';

/**
 * Transfer one file between a store of the house and a remote machine.
 *
 * @param {{ access: object, direction: 'upload'|'download', store?: string, storePath: string,
 *           remotePath: string, root: string, config?: object|null, maxBytes?: number }} options
 *   `access` is the access of the remote machine (`agent/remote`), `store` one of
 *   `local`, `ram`, `vfs`, `log` (`log` is a donor only), `storePath` the path in that store.
 * @returns {Promise<{ text: string, data: { direction: string, store: string, from: string, to: string, bytes: number } }>}
 * @exports
 * @ai.hint io
 */
export async function transferBetween({
    access,
    direction,
    store = 'local',
    storePath,
    remotePath,
    root,
    config = null,
    maxBytes = 4 * 1024 * 1024,
}) {
    const upload = direction === 'upload';
    if (!upload && direction !== 'download') {
        throw new Error(`The direction of the transfer is upload or download: ${direction}`);
    }
    if (!access?.fs || !access?.remote) throw new Error('The transfer needs the access of a remote machine.');

    const host = `${access.remote.user ? `${access.remote.user}@` : ''}${access.remote.host}`;
    if (upload) {
        const from = await readStore({ store, path: storePath, root, config });
        if (from.bytes.byteLength > maxBytes) {
            throw new Error(`The file is too big for a transfer (${from.bytes.byteLength} bytes, the limit is ${maxBytes}). Mount the disk with ssh_mount and copy it as an ordinary file.`);
        }
        const to = await access.fs.resolve(remotePath, { forWrite: true, allowRoot: false });
        const wrote = await access.fs.writeBytes(to.rel, from.bytes, { createParents: true });
        return {
            text: `uploaded ${from.label} → ${host}:${to.abs} (${wrote.bytes} bytes)`,
            data: { direction, store, from: from.label, to: `${host}:${to.abs}`, bytes: wrote.bytes },
        };
    }

    const from = await access.fs.resolve(remotePath, { allowRoot: false });
    const read = await access.fs.readBytes(from.rel, { maxBytes });
    if (read.truncated) {
        throw new Error(`The file is too big for a transfer (${read.size} bytes, the limit is ${maxBytes}). Mount the disk with ssh_mount and copy it as an ordinary file.`);
    }
    const to = await writeStore({ store, path: storePath, root, bytes: read.bytes });
    return {
        text: `downloaded ${host}:${from.abs} → ${to.label} (${read.bytes.byteLength} bytes)`,
        data: { direction, store, from: `${host}:${from.abs}`, to: to.label, bytes: read.bytes.byteLength },
    };
}

/**
 * Transfer one file between the disk of the project and a remote machine.
 *
 * The old name of the function: the store is `local`, the path is the path of the project.
 *
 * @param {{ access: object, direction: 'upload'|'download', localRoot: string, local: string,
 *           remote: string, maxBytes?: number }} options
 * @returns {Promise<{ text: string, data: object }>}
 * @exports
 * @ai.hint io
 */
export async function transferFile({ access, direction, localRoot, local, remote, maxBytes }) {
    return await transferBetween({
        access,
        direction,
        store: 'local',
        storePath: local,
        remotePath: remote,
        root: localRoot,
        maxBytes,
    });
}
