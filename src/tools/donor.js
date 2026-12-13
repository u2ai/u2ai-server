/**
 * @file src/tools/donor.js
 * @module tools/donor
 * @purpose The stores of the house a file may come from or go to: the disk of the project,
 *          the RAM-FS of the house, the virtual file system of the house and its logs.
 *
 *   The exchange with another machine is not only commands: it is files, and sometimes
 *   logs. A file may lie in four places on this side, and the SSH tools move it from any
 *   of them:
 *
 *   - **`local`** — the disk, inside the root of the run (the rules of the paths hold);
 *   - **`ram`** — the RAM-FS of the house: a file system in the memory of the server
 *     (`createRamdiskFileSystem`), a **warehouse** for what must not touch the disk;
 *   - **`vfs`** — the virtual file system of the house (`node:vfs`, mounted in this
 *     process): what a program of Code Mode left there;
 *   - **`log`** — the logs of the house (`.ai/logs` of the project, `logs/` of the home of
 *     the server): a donor only, never a destination.
 *
 *   The principle is the one of a donor and a warehouse: the house gives from itself and
 *   keeps for itself, and nothing is lost on the way.
 *
 * @depends node:fs, node:fs/promises, node:path, @u2ai/shared/ramdisk, @u2ai/shared/code-vfs,
 *          @u2ai/shared/house, agent/access, config/paths
 * @usedBy tools/transfer, tools/remote
 * @exports STORES, readStore, writeStore
 * @ai.tags donor, store, ram, vfs, logs, transfer
 * @ai.hint io
 */

import fs from 'node:fs';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createRamdiskFileSystem } from '@u2ai/shared/ramdisk';
import { createVfs, vfsReadBytes, vfsTarget, vfsWriteBytes } from '@u2ai/shared/code-vfs';
import { logsDir } from '@u2ai/shared/house';
import { resolveInside } from '../agent/access.js';
import { homeLogsDir } from '../config/paths.js';

/** The stores a file may come from or go to. */
export const STORES = Object.freeze(['local', 'ram', 'vfs', 'log']);

/** The RAM-FS of the house: one for the process. */
let ram = null;

/** The VFS of the house: one for the process, mounted when it is first asked for. */
let vfsPromise = null;

/** The path of a store in the memory: absolute, POSIX, without `..`. */
function memoryPath(text, store) {
    const raw = String(text ?? '').trim();
    const value = raw.startsWith('/') ? raw : `/${raw}`;
    const parts = value.split('/').filter(Boolean);
    if (parts.some((part) => part === '..' || part === '.')) {
        throw new Error(`The path of the ${store} store may not leave its root: ${raw}`);
    }
    return `/${parts.join('/')}`;
}

function ramOf() {
    ram ??= createRamdiskFileSystem({ root: '/' });
    return ram;
}

function vfsOf() {
    vfsPromise ??= createVfs({ mount: true });
    return vfsPromise;
}

/**
 * The bytes of a file of a store.
 *
 * @param {{ store?: string, path: string, root: string, config?: object|null }} options
 * @returns {Promise<{ bytes: Uint8Array, label: string }>}
 * @exports
 * @ai.hint io
 */
export async function readStore({ store = 'local', path: target, root, config = null } = {}) {
    const name = STORES.includes(store) ? store : null;
    if (!name) {
        throw new Error(`The store is one of ${STORES.join(', ')}: ${store}`);
    }
    if (name === 'local') {
        const inside = await resolveInside(root, target, { allowRoot: false });
        return { bytes: new Uint8Array(await readFile(inside.abs)), label: inside.rel };
    }
    if (name === 'ram') {
        const abs = memoryPath(target, 'ram');
        const bytes = await ramOf().readFile(abs);
        return { bytes: bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), label: `ram:${abs}` };
    }
    if (name === 'vfs') {
        const vfs = await vfsOf();
        if (!vfs) {
            throw new Error('The VFS of the house is not available in this process: it needs Node.js with --experimental-vfs.');
        }
        const abs = memoryPath(target, 'vfs');
        return { bytes: new Uint8Array(vfsReadBytes(vfs, abs)), label: `vfs:${abs}` };
    }
    // The logs of the house: the name of a file, or `latest`.
    const wanted = String(target ?? '').trim() || 'latest';
    if (/[\\/]/.test(wanted)) {
        throw new Error(`The name of a log has no folders: ${wanted}`);
    }
    const dirs = [logsDir(root), config?.home ? homeLogsDir(config.home) : null].filter(Boolean);
    const found = [];
    for (const dir of dirs) {
        const entries = await readdir(dir).catch(() => []);
        for (const entry of entries) {
            if (wanted !== 'latest' && entry !== wanted) continue;
            const file = path.join(dir, entry);
            const info = await stat(file).catch(() => null);
            if (info?.isFile()) found.push({ file, mtimeMs: info.mtimeMs });
        }
    }
    if (!found.length) {
        throw new Error(`There is no log named ${wanted} in the house.`);
    }
    found.sort((left, right) => right.mtimeMs - left.mtimeMs);
    return { bytes: new Uint8Array(await readFile(found[0].file)), label: `log:${found[0].file}` };
}

/**
 * Write the bytes of a file into a store.
 *
 * @param {{ store?: string, path: string, root: string, bytes: Uint8Array }} options
 * @returns {Promise<{ label: string }>}
 * @exports
 * @ai.hint io
 */
export async function writeStore({ store = 'local', path: target, root, bytes } = {}) {
    const name = STORES.includes(store) ? store : null;
    if (!name) {
        throw new Error(`The store is one of ${STORES.join(', ')}: ${store}`);
    }
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes ?? []);
    if (name === 'log') {
        throw new Error('A log is a donor only: the house writes its logs itself.');
    }
    if (name === 'local') {
        const inside = await resolveInside(root, target, { forWrite: true, allowRoot: false });
        await mkdir(path.dirname(inside.abs), { recursive: true });
        await writeFile(inside.abs, data);
        return { label: inside.rel };
    }
    if (name === 'ram') {
        const abs = memoryPath(target, 'ram');
        const backend = ramOf();
        await backend.mkdir(path.posix.dirname(abs), { recursive: true });
        await backend.writeFile(abs, data);
        return { label: `ram:${abs}` };
    }
    const vfs = await vfsOf();
    if (!vfs) {
        throw new Error('The VFS of the house is not available in this process: it needs Node.js with --experimental-vfs.');
    }
    const abs = memoryPath(target, 'vfs');
    fs.mkdirSync(vfsTarget(vfs, path.posix.dirname(abs)), { recursive: true });
    vfsWriteBytes(vfs, abs, Buffer.from(data));
    return { label: `vfs:${abs}` };
}
