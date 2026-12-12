/**
 * @file src/tools/transfer.js
 * @module tools/transfer
 * @purpose The transfer of the files between the machine of the server and a remote one:
 *          one file in one direction, through the SFTP channel of the connection.
 *
 *   The remote stage of the plan named this file: the copy of a tree and the stream of the
 *   data between the nodes. The transfer here is the small, explicit part of it — an
 *   artifact of the build goes to the machine, a log of the machine comes back — and the
 *   rules of both sides hold:
 *
 *   - the local path stays inside the root of the run (`agent/access`), so the model
 *     cannot read or write outside the project;
 *   - the remote path stays inside the root of the remote machine, and the access layer
 *     writes it the way it writes every file — next to the target, then a rename.
 *
 *   The bytes travel in the memory of the process, so one file is bounded by the limit of
 *   the writes of the access layer (4 MiB). A tree is transferred file by file by the
 *   caller; a disk is mounted with `ssh_mount`, and a file of any size is then an
 *   ordinary file of this machine.
 *
 * @depends node:fs/promises, node:path, agent/access
 * @usedBy tools/remote
 * @exports transferFile
 * @ai.tags ssh, sftp, transfer, remote
 * @ai.hint io
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveInside } from '../agent/access.js';

/**
 * Transfer one file between the machine of the server and a remote one.
 *
 * @param {{ access: object, direction: 'upload'|'download', localRoot: string, local: string,
 *           remote: string, maxBytes?: number }} options
 *   `access` is the access of the remote machine (`agent/remote`), `localRoot` the root of
 *   the run on this machine.
 * @returns {Promise<{ text: string, data: { direction: string, local: string, remote: string, bytes: number } }>}
 * @exports
 * @ai.hint io
 */
export async function transferFile({ access, direction, localRoot, local, remote, maxBytes = 4 * 1024 * 1024 }) {
    const upload = direction === 'upload';
    if (!upload && direction !== 'download') {
        throw new Error(`The direction of the transfer is upload or download: ${direction}`);
    }
    if (!access?.fs || !access?.remote) throw new Error('The transfer needs the access of a remote machine.');

    const host = `${access.remote.user ? `${access.remote.user}@` : ''}${access.remote.host}`;
    if (upload) {
        const from = await resolveInside(localRoot, local, { allowRoot: false });
        const to = await access.fs.resolve(remote, { forWrite: true, allowRoot: false });
        const bytes = new Uint8Array(await readFile(from.abs));
        if (bytes.byteLength > maxBytes) {
            throw new Error(`The file is too big for a transfer (${bytes.byteLength} bytes, the limit is ${maxBytes}). Mount the disk with ssh_mount and copy it as an ordinary file.`);
        }
        const wrote = await access.fs.writeBytes(to.rel, bytes, { createParents: true });
        return {
            text: `uploaded ${from.rel} → ${host}:${to.abs} (${wrote.bytes} bytes)`,
            data: { direction, local: from.rel, remote: to.abs, bytes: wrote.bytes },
        };
    }

    const from = await access.fs.resolve(remote, { allowRoot: false });
    const to = await resolveInside(localRoot, local, { forWrite: true, allowRoot: false });
    const read = await access.fs.readBytes(from.rel, { maxBytes });
    if (read.truncated) {
        throw new Error(`The file is too big for a transfer (${read.size} bytes, the limit is ${maxBytes}). Mount the disk with ssh_mount and copy it as an ordinary file.`);
    }
    await mkdir(path.dirname(to.abs), { recursive: true });
    await writeFile(to.abs, read.bytes);
    return {
        text: `downloaded ${host}:${from.abs} → ${to.rel} (${read.bytes.byteLength} bytes)`,
        data: { direction, local: to.rel, remote: from.abs, bytes: read.bytes.byteLength },
    };
}
