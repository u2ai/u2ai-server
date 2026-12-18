/**
 * @file test/donor.test.js
 * @module test/donor
 * @purpose Tests of the stores of the house a file may come from or go to: the disk of the
 *          project, the RAM-FS of the house, the logs — and of a transfer between a store
 *          and a remote machine (the remote side is a memory file system here).
 *
 * @depends node:test, node:assert, node:fs/promises, node:os, node:path,
 *          src/tools/donor, src/tools/transfer, @u2ai/shared/access, @u2ai/shared/access-memory
 * @ai.tags test, donor, ram, logs, transfer
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readStore, writeStore, STORES } from '../src/tools/donor.js';
import { transferBetween, transferFile } from '../src/tools/transfer.js';
import { createAccess } from '@u2ai/shared/access';
import { createMemoryFileSystem } from '@u2ai/shared/access-memory';

/**
 * The access of a "remote machine" in the memory.
 *
 * The backend of the memory answers in the flavour of the paths of **this** machine, so
 * the access is made with the same flavour: the rules of the paths compare like with like.
 *
 * @param {string} root the folder that plays the root of the remote machine
 * @returns {object}
 */
function fakeRemote(root) {
    const backend = createMemoryFileSystem();
    backend.mkdir(root, { recursive: true });
    const access = createAccess({ root, fs: backend });
    // What `createSshAccess` puts on the access: the name of the machine.
    access.remote = { host: '192.168.0.200', user: 'u2re-dev' };
    return access;
}

test('the stores are named, and a wrong one is refused', async () => {
    assert.deepEqual([...STORES], ['local', 'ram', 'vfs', 'log']);
    const root = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-donor-'));
    await assert.rejects(() => readStore({ store: 'moon', path: 'a', root }), /store is one of/);
    await assert.rejects(() => writeStore({ store: 'log', path: 'a', root, bytes: new Uint8Array([1]) }), /donor only/);
});

test('the disk of the project is a store with the rules of the paths', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-donor-'));
    await writeStore({ store: 'local', path: 'notes/todo.md', root, bytes: new TextEncoder().encode('# todo\n') });
    assert.equal(await readFile(path.join(root, 'notes', 'todo.md'), 'utf8'), '# todo\n');
    const read = await readStore({ store: 'local', path: 'notes/todo.md', root });
    assert.equal(new TextDecoder().decode(read.bytes), '# todo\n');
    assert.equal(read.label, 'notes/todo.md');
    await assert.rejects(() => readStore({ store: 'local', path: '../outside.txt', root }), /outside/);
    await assert.rejects(() => readStore({ store: 'local', path: '.env', root }), /secret/i);
});

test('the RAM-FS of the house is a warehouse: what is written there is read from there', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-donor-'));
    const bytes = new TextEncoder().encode('from the memory');
    const wrote = await writeStore({ store: 'ram', path: '/store/build/artifact.txt', root, bytes });
    assert.equal(wrote.label, 'ram:/store/build/artifact.txt');
    const read = await readStore({ store: 'ram', path: 'store/build/artifact.txt', root });
    assert.equal(new TextDecoder().decode(read.bytes), 'from the memory');
    // The warehouse is in the memory: the disk of the project does not know it.
    await assert.rejects(() => readFile(path.join(root, 'store', 'build', 'artifact.txt'), 'utf8'));
    await assert.rejects(() => readStore({ store: 'ram', path: '/store/../etc/passwd', root }), /may not leave its root/);
});

test('a log of the house is a donor: the newest one, or the named one', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-donor-'));
    await mkdir(path.join(root, '.ai', 'logs'), { recursive: true });
    await writeFile(path.join(root, '.ai', 'logs', 'run-1.md'), 'first\n', 'utf8');
    await writeFile(path.join(root, '.ai', 'logs', 'run-2.md'), 'second\n', 'utf8');
    const latest = await readStore({ store: 'log', path: 'latest', root });
    assert.match(new TextDecoder().decode(latest.bytes), /first|second/);
    const named = await readStore({ store: 'log', path: 'run-1.md', root });
    assert.equal(new TextDecoder().decode(named.bytes), 'first\n');
    await assert.rejects(() => readStore({ store: 'log', path: '../secret', root }), /no folders/);
    await assert.rejects(() => readStore({ store: 'log', path: 'nope.md', root }), /no log named/);
});

test('a file goes from a store of the house to the remote machine and back', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-donor-'));
    const access = fakeRemote(path.join(root, 'remote'));
    await writeStore({ store: 'ram', path: '/store/site.css', root, bytes: new TextEncoder().encode('body{color:red}') });
    const up = await transferBetween({ access, direction: 'upload', store: 'ram', storePath: '/store/site.css', remotePath: 'public/site.css', root });
    assert.match(up.text, /uploaded ram:\/store\/site\.css → /);
    assert.equal(up.data.bytes, 15);
    assert.equal((await access.fs.readText('public/site.css')).text, 'body{color:red}');

    const down = await transferBetween({ access, direction: 'download', store: 'local', storePath: 'backup/site.css', remotePath: 'public/site.css', root });
    assert.match(down.text, /downloaded .* → backup\/site\.css/);
    assert.equal(await readFile(path.join(root, 'backup', 'site.css'), 'utf8'), 'body{color:red}');

    // The old name of the function is the store `local`.
    const legacy = await transferFile({ access, direction: 'download', localRoot: root, local: 'backup/again.css', remote: 'public/site.css' });
    assert.equal(legacy.data.store, 'local');
    assert.equal(await readFile(path.join(root, 'backup', 'again.css'), 'utf8'), 'body{color:red}');
});

test('a wrong direction is refused, and so is a file that is not there', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-donor-'));
    const access = fakeRemote(path.join(root, 'remote'));
    await assert.rejects(() => transferBetween({ access, direction: 'sideways', storePath: 'a', remotePath: 'b', root }), /direction/);
    await assert.rejects(() => transferBetween({ access, direction: 'upload', store: 'local', storePath: 'nope.txt', remotePath: 'b', root }), /ENOENT|not found|outside/i);
});

test('a tree of the project is uploaded file by file into a remote directory', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-donor-'));
    const access = fakeRemote(path.join(root, 'remote'));
    await mkdir(path.join(root, 'dist', 'assets'), { recursive: true });
    await writeFile(path.join(root, 'dist', 'index.html'), '<h1>ok</h1>', 'utf8');
    await writeFile(path.join(root, 'dist', 'assets', 'app.js'), 'console.log(1)', 'utf8');

    // A directory needs recursive=true; without it the file path stays the single-file path.
    await assert.rejects(
        () => transferBetween({ access, direction: 'upload', store: 'local', storePath: 'dist', remotePath: 'site', root }),
        /directory.*recursive=true/,
    );
    const up = await transferBetween({ access, direction: 'upload', store: 'local', storePath: 'dist', remotePath: 'site', root, recursive: true });
    assert.equal(up.data.recursive, true);
    assert.equal(up.data.files, 2);
    assert.equal(up.data.directories, 1);
    assert.equal((await access.fs.readText('site/index.html')).text, '<h1>ok</h1>');
    assert.equal((await access.fs.readText('site/assets/app.js')).text, 'console.log(1)');
    // The limits of a tree are checked before the transfer.
    await assert.rejects(
        () => transferBetween({ access, direction: 'upload', store: 'local', storePath: 'dist', remotePath: 'other', root, recursive: true, maxFiles: 1 }),
        /more than 1 entries/,
    );
    // A secret inside a tree refuses the whole transfer.
    await writeFile(path.join(root, 'dist', '.env'), 'SECRET=1', 'utf8');
    await assert.rejects(
        () => transferBetween({ access, direction: 'upload', store: 'local', storePath: 'dist', remotePath: 'site', root, recursive: true }),
        /secret/i,
    );
});

test('a tree of the remote machine is downloaded file by file into the project', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-donor-'));
    const access = fakeRemote(path.join(root, 'remote'));
    await access.fs.writeText('release/index.html', '<h1>remote</h1>');
    await access.fs.writeText('release/assets/app.js', 'export {}');

    await assert.rejects(
        () => transferBetween({ access, direction: 'download', store: 'local', storePath: 'backup', remotePath: 'release', root }),
        /directory.*recursive=true/,
    );
    const down = await transferBetween({ access, direction: 'download', store: 'local', storePath: 'backup', remotePath: 'release', root, recursive: true });
    assert.equal(down.data.recursive, true);
    assert.equal(down.data.files, 2);
    assert.equal(down.data.directories, 1);
    assert.equal(await readFile(path.join(root, 'backup', 'index.html'), 'utf8'), '<h1>remote</h1>');
    assert.equal(await readFile(path.join(root, 'backup', 'assets', 'app.js'), 'utf8'), 'export {}');
    // A tree is only downloaded into the local store.
    await assert.rejects(
        () => transferBetween({ access, direction: 'download', store: 'ram', storePath: '/store/backup', remotePath: 'release', root, recursive: true }),
        /local store/,
    );
});
