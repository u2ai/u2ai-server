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
 *   the writes of the access layer (4 MiB). A tree is transferred with `recursive: true`
 *   file by file through the project root and the chosen remote root, with a limit of the
 *   entries, the bytes of one file and the bytes of the whole tree; a secret, a forbidden
 *   directory or a symbolic link in the tree refuses the transfer. A remote disk is also
 *   mounted with `ssh_mount`, and a file of any size is then an ordinary file of this one.
 *
 * @depends tools/donor
 * @usedBy tools/remote
 * @exports transferBetween, transferFile
 * @ai.tags ssh, sftp, transfer, donor, remote
 * @ai.hint io
 */

import path from 'node:path';
import { lstat, mkdir, readFile, readdir } from 'node:fs/promises';
import { readStore, writeStore } from './donor.js';
import { resolveInside } from '../agent/access.js';

/** The limit of one tree: the files, the bytes and the entries of the tree. */
const TREE_LIMITS = Object.freeze({
    maxFiles: 5000,
    maxTotalBytes: 128 * 1024 * 1024,
});

/**
 * The tree of the local project sent to a remote directory, file by file.
 *
 * The source is checked whole before the first byte is sent: a secret, a forbidden
 * directory, a symbolic link or a tree over the limits refuses the transfer. The remote
 * files are written atomically; a file that is there is replaced, but a file that is no
 * longer in the source is not deleted.
 *
 * @param {{ access: object, store: string, source: { abs: string, rel: string }, remotePath: string,
 *           root: string, maxBytes: number, maxFiles: number, maxTotalBytes: number }} options
 * @returns {Promise<{ text: string, data: object }>}
 */
async function uploadTree({ access, store, source, remotePath, root, maxBytes, maxFiles, maxTotalBytes }) {
    const host = `${access.remote.user ? `${access.remote.user}@` : ''}${access.remote.host}`;
    const to = await access.fs.resolve(remotePath, { forWrite: true, allowRoot: true });
    const existing = await access.fs.stat(to.rel === '.' ? '.' : to.rel);
    if (existing.exists && existing.type !== 'directory') {
        throw new Error(`The destination exists and is not a directory: ${remotePath}`);
    }
    const files = [];
    const directories = [];
    let totalBytes = 0;
    /**
     * Check one directory of the source and collect the files and the directories.
     * @param {string} directory the absolute path on this machine
     * @param {string} prefix the path relative to the source directory
     * @returns {Promise<void>}
     */
    const visit = async (directory, prefix) => {
        const items = await readdir(directory, { withFileTypes: true });
        items.sort((a, b) => a.name.localeCompare(b.name));
        for (const item of items) {
            const name = item.name;
            if (!name || name === '.' || name === '..') continue;
            const rel = prefix ? `${prefix}/${name}` : name;
            const projectRel = source.rel === '.' ? rel : `${source.rel}/${rel}`;
            const local = await resolveInside(root, projectRel, { allowRoot: true });
            const info = await lstat(local.abs);
            if (info.isSymbolicLink()) throw new Error(`The transfer of a symbolic link is denied: ${local.rel}`);
            if (info.isDirectory()) {
                if (files.length + directories.length >= maxFiles) {
                    throw new Error(`The tree has more than ${maxFiles} entries: ${source.rel}`);
                }
                directories.push({ rel });
                await visit(local.abs, rel);
                continue;
            }
            if (!info.isFile()) throw new Error(`The entry is neither a file nor a directory: ${local.rel}`);
            if (info.size > maxBytes) {
                throw new Error(`The file is too big for a transfer (${info.size} bytes, the limit is ${maxBytes}): ${local.rel}`);
            }
            totalBytes += info.size;
            if (totalBytes > maxTotalBytes) {
                throw new Error(`The tree is too big for a transfer (over ${maxTotalBytes} bytes): ${source.rel}`);
            }
            if (files.length + directories.length >= maxFiles) {
                throw new Error(`The tree has more than ${maxFiles} entries: ${source.rel}`);
            }
            files.push({ rel, abs: local.abs });
        }
    };
    await visit(source.abs, '');
    await access.fs.makeDir(to.rel === '.' ? '.' : to.rel);
    for (const directory of directories) {
        const remoteDir = to.rel === '.' ? directory.rel : path.posix.join(to.rel, directory.rel);
        await access.fs.makeDir(remoteDir);
    }
    let bytes = 0;
    for (const file of files) {
        const data = new Uint8Array(await readFile(file.abs));
        if (data.byteLength > maxBytes) {
            throw new Error(`The file is too big for a transfer (${data.byteLength} bytes, the limit is ${maxBytes}): ${file.rel}`);
        }
        const remoteFile = to.rel === '.' ? file.rel : path.posix.join(to.rel, file.rel);
        const wrote = await access.fs.writeBytes(remoteFile, data, { createParents: true });
        bytes += wrote.bytes;
    }
    const label = source.rel || '.';
    return {
        text: `uploaded the tree ${label} → ${host}:${to.abs} (${files.length} file(s), ${directories.length} director(ies), ${bytes} bytes)`,
        data: {
            direction: 'upload',
            store,
            from: label,
            to: `${host}:${to.abs}`,
            bytes,
            files: files.length,
            directories: directories.length,
            recursive: true,
        },
    };
}

/**
 * The tree of a remote directory brought into the local project, file by file.
 *
 * The tree is checked whole before the first local file is written: a secret, a forbidden
 * directory, a symbolic link or a tree over the limits refuses the transfer.
 *
 * @param {{ access: object, store: string, from: { abs: string, rel: string }, storePath: string,
 *           root: string, maxBytes: number, maxFiles: number, maxTotalBytes: number }} options
 * @returns {Promise<{ text: string, data: object }>}
 */
async function downloadTree({ access, store, from, storePath, root, maxBytes, maxFiles, maxTotalBytes }) {
    const host = `${access.remote.user ? `${access.remote.user}@` : ''}${access.remote.host}`;
    const tree = await access.fs.walk(from.rel === '.' ? '.' : from.rel, { limit: maxFiles * 2 + 100 });
    const files = tree.entries.filter((entry) => entry.type === 'file');
    const directories = tree.entries.filter((entry) => entry.type === 'directory');
    if (files.length + directories.length > maxFiles) {
        throw new Error(`The tree has more than ${maxFiles} entries: ${from.rel}`);
    }
    let totalBytes = 0;
    for (const file of files) {
        if (file.size > maxBytes) {
            throw new Error(`The file is too big for a transfer (${file.size} bytes, the limit is ${maxBytes}): ${file.path}`);
        }
        totalBytes += file.size;
        if (totalBytes > maxTotalBytes) {
            throw new Error(`The tree is too big for a transfer (over ${maxTotalBytes} bytes): ${from.rel}`);
        }
    }
    const dest = await resolveInside(root, storePath, { forWrite: true, allowRoot: true });
    const existing = await lstat(dest.abs).catch((error) => {
        if (error?.code === 'ENOENT') return null;
        throw error;
    });
    if (existing?.isSymbolicLink()) throw new Error(`The transfer of a symbolic link is denied: ${dest.rel}`);
    if (existing && !existing.isDirectory()) {
        throw new Error(`The destination exists and is not a directory: ${storePath}`);
    }
    if (!existing) await mkdir(dest.abs, { recursive: true });
    for (const directory of directories) {
        const localRel = dest.rel === '.' ? directory.path : `${dest.rel}/${directory.path}`;
        const local = await resolveInside(root, localRel, { forWrite: true, allowRoot: true });
        await mkdir(local.abs, { recursive: true });
    }
    let bytes = 0;
    for (const file of files) {
        const remoteRel = from.rel === '.' ? file.path : path.posix.join(from.rel, file.path);
        const read = await access.fs.readBytes(remoteRel, { maxBytes });
        if (read.truncated || read.size > maxBytes) {
            throw new Error(`The file is too big for a transfer (${read.size} bytes, the limit is ${maxBytes}): ${remoteRel}`);
        }
        const localRel = dest.rel === '.' ? file.path : `${dest.rel}/${file.path}`;
        await writeStore({ store: 'local', path: localRel, root, bytes: read.bytes });
        bytes += read.bytes.byteLength;
    }
    const label = dest.rel || '.';
    return {
        text: `downloaded the tree ${host}:${from.abs} → ${label} (${files.length} file(s), ${directories.length} director(ies), ${bytes} bytes)`,
        data: {
            direction: 'download',
            store: 'local',
            from: `${host}:${from.abs}`,
            to: label,
            bytes,
            files: files.length,
            directories: directories.length,
            recursive: true,
        },
    };
}

/**
 * Transfer one file (or a tree, with `recursive`) between a store of the house and a
 * remote machine.
 *
 * @param {{ access: object, direction: 'upload'|'download', store?: string, storePath: string,
 *           remotePath: string, root: string, config?: object|null, maxBytes?: number,
 *           recursive?: boolean, maxFiles?: number, maxTotalBytes?: number }} options
 *   `access` is the access of the remote machine (`agent/remote`), `store` one of
 *   `local`, `ram`, `vfs`, `log` (`log` is a donor only), `storePath` the path in that store.
 *   A tree is transferred with `recursive: true` and only between `local` and the machine.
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
    recursive = false,
    maxFiles = TREE_LIMITS.maxFiles,
    maxTotalBytes = TREE_LIMITS.maxTotalBytes,
}) {
    const upload = direction === 'upload';
    if (!upload && direction !== 'download') {
        throw new Error(`The direction of the transfer is upload or download: ${direction}`);
    }
    if (!access?.fs || !access?.remote) throw new Error('The transfer needs the access of a remote machine.');

    const host = `${access.remote.user ? `${access.remote.user}@` : ''}${access.remote.host}`;
    if (upload) {
        if (store === 'local') {
            const source = await resolveInside(root, storePath, { allowRoot: recursive });
            const info = await lstat(source.abs).catch((error) => {
                if (error?.code === 'ENOENT') return null;
                throw error;
            });
            if (info?.isSymbolicLink()) throw new Error(`The transfer of a symbolic link is denied: ${source.rel}`);
            if (recursive && !info) throw new Error(`The source is not found: ${storePath}`);
            if (info?.isDirectory()) {
                if (!recursive) throw new Error(`The source is a directory: ${storePath}. Pass recursive=true to transfer the tree.`);
                return await uploadTree({ access, store, source, remotePath, root, maxBytes, maxFiles, maxTotalBytes });
            }
        }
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

    const from = await access.fs.resolve(remotePath, { allowRoot: recursive });
    const info = await access.fs.stat(from.rel === '.' ? '.' : from.rel);
    if (!info.exists) throw new Error(`The path is not found on ${host}: ${remotePath}`);
    if (info.type === 'directory') {
        if (!recursive) throw new Error(`The path is a directory: ${remotePath}. Pass recursive=true to transfer the tree.`);
        if (store !== 'local') throw new Error(`A tree is downloaded only into the local store: ${store}`);
        return await downloadTree({ access, store, from, storePath, root, maxBytes, maxFiles, maxTotalBytes });
    }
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
