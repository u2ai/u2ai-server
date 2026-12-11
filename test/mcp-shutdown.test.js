/**
 * @file test/mcp-shutdown.test.js
 * @module test/mcp-shutdown
 * @purpose The external servers of MCP live in the background, and the house keeps the
 *          record of them.
 *
 *   A program of MCP is a **service** of the machine: a bridge of the memory, the
 *   Playground of WordPress, the tools of the browser. Such a program is not a child of the
 *   run — it is started **detached**, it has its own group of processes, and it outlives
 *   the server that started it.
 *
 *   So the house does two things: it lets the program go when the run ends — it closes the
 *   pipes and does not kill it — and it writes the record of it, so the program can be
 *   stopped later by the command `stop`.
 *
 *   And the shutdown never **waits** for the handshake of a server that never answers.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createToolProxy } from '../src/client/proxy.js';
import { killTreeByPid } from '../src/tools/terminal.js';
import {
    backgroundFile,
    readBackground,
    rememberBackground,
    forgetBackground,
    stopBackground,
} from '../src/agent/background.js';
import { createServerAgent } from '../src/server/agent.js';

/** The body of a server that answers the protocol and writes its own pid down. */
const SERVER_BODY = `
import { writeFileSync } from 'node:fs';
let buffer = '';
const pidFile = process.argv[2];
try { writeFileSync(pidFile, String(process.pid), 'utf8'); } catch { /* the file is not there */ }
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
    buffer += chunk;
    for (;;) {
        const index = buffer.indexOf('\\n');
        if (index < 0) break;
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        const id = message?.id;
        if (message?.method === 'initialize') {
            process.stdout.write(JSON.stringify({
                jsonrpc: '2.0', id,
                result: {
                    protocolVersion: '2025-06-18',
                    capabilities: { tools: {} },
                    serverInfo: { name: 'fake', version: '1' },
                },
            }) + '\\n');
            continue;
        }
        if (message?.method === 'tools/list') {
            process.stdout.write(JSON.stringify({
                jsonrpc: '2.0', id,
                result: { tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } }] },
            }) + '\\n');
            continue;
        }
        if (id !== undefined) {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'pong' }] } }) + '\\n');
        }
    }
});
`;

/** The server that goes when its pipes are closed — as a program of the standard does. */
const FAKE_SERVER = `${SERVER_BODY}
process.stdin.on('end', () => process.exit(0));
`;

/** The server that stays after its pipes are closed — as a service of the machine does. */
const PERSISTENT_SERVER = `${SERVER_BODY}
setInterval(() => {}, 1000);
`;

/** The server that never answers the handshake. */
const SILENT_SERVER = `
import { writeFileSync } from 'node:fs';
const pidFile = process.argv[2];
try { writeFileSync(pidFile, String(process.pid), 'utf8'); } catch { /* the file is not there */ }
setInterval(() => {}, 1000);
`;

/** Whether the process is alive. */
function alive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

/** Wait for the condition — with a timer, never with a spin. */
async function until(check, tries = 60) {
    for (let attempt = 0; attempt < tries; attempt += 1) {
        if (await check()) { return true; }
        await new Promise((resolve) => { setTimeout(resolve, 50); });
    }
    return await check();
}

/** The pid the child wrote down. */
async function pidOf(file) {
    const text = await readFile(file, 'utf8').catch(() => '');
    return Number(String(text).trim()) || 0;
}

/** Stop a program of the test, so nothing is left on the machine. */
async function stop(pid) {
    if (!pid) { return; }
    killTreeByPid(pid);
    await until(() => !alive(pid), 40);
}

test('the tools of an external server are callable', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-mcp-'));
    const server = path.join(dir, 'fake.mjs');
    const pidFile = path.join(dir, 'pid.txt');
    await writeFile(server, FAKE_SERVER, 'utf8');

    try {
        const proxy = await createToolProxy([
            { name: 'fake', command: process.execPath, args: [server, pidFile] },
        ], { env: process.env });

        assert.equal(proxy.errors.length, 0, `the server must come up: ${JSON.stringify(proxy.errors)}`);
        assert.equal(proxy.tools.length, 1, 'the tools of the server must be there');
        assert.equal(proxy.has('fake__ping'), true, 'the tool of the server must be callable');

        const answer = await proxy.call('fake__ping', {});
        assert.equal(answer.ok, true, 'the call of the tool answers');
        assert.equal(answer.text, 'pong', 'the answer of the tool comes back');

        await proxy.close();
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('the program of an external server outlives the proxy', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-mcp-live-'));
    const server = path.join(dir, 'persistent.mjs');
    const pidFile = path.join(dir, 'pid.txt');
    await writeFile(server, PERSISTENT_SERVER, 'utf8');
    let pid = 0;

    try {
        const proxy = await createToolProxy([
            { name: 'fake', command: process.execPath, args: [server, pidFile] },
        ], { env: process.env });
        assert.equal(proxy.errors.length, 0, `the server must come up: ${JSON.stringify(proxy.errors)}`);

        pid = await until(async () => (await pidOf(pidFile)) > 0) ? await pidOf(pidFile) : 0;
        assert.ok(pid > 0, 'the child must write its pid down');

        // The house lets the program go: the pipes are closed, and the program is not killed.
        await proxy.close();
        await new Promise((resolve) => { setTimeout(resolve, 300); });
        assert.equal(alive(pid), true, 'the program of the service lives after the proxy');
    } finally {
        await stop(pid);
        await rm(dir, { recursive: true, force: true });
    }
});

test('the record of the background programs knows the program and the way to stop it', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-bg-'));
    const file = backgroundFile(dir);

    try {
        assert.deepEqual(await readBackground(file), [], 'a file that is not there is an empty record');

        await rememberBackground(file, { name: 'fake', pid: 4242, command: 'node fake.mjs' });
        const list = await readBackground(file);
        assert.equal(list.length, 1);
        assert.equal(list[0].name, 'fake');
        assert.equal(list[0].pid, 4242);

        // The same name replaces the record of the previous one.
        await rememberBackground(file, { name: 'fake', pid: 4343, command: 'node fake.mjs' });
        const again = await readBackground(file);
        assert.equal(again.length, 1, 'the record does not grow with every run');
        assert.equal(again[0].pid, 4343);

        await forgetBackground(file, 'fake');
        assert.deepEqual(await readBackground(file), []);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('the stop kills the programs of the record and only the living ones', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-stop-'));
    const file = backgroundFile(dir);
    const killed = [];

    try {
        await rememberBackground(file, { name: 'alive', pid: 111 });
        await rememberBackground(file, { name: 'gone', pid: 222 });

        const answer = await stopBackground(file, {
            alive: (pid) => pid === 111,
            kill: (pid) => { killed.push(pid); },
        });

        assert.deepEqual(answer.stopped, ['alive'], 'the living program is stopped');
        assert.deepEqual(answer.gone, ['gone'], 'the program that is already gone is named');
        assert.deepEqual(killed, [111], 'the kill goes to the living program only');
        assert.deepEqual(await readBackground(file), [], 'the record is empty after the stop');
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('the shutdown of the agent does not wait for a server that never answers', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-mcp-silent-'));
    const server = path.join(dir, 'silent.mjs');
    const pidFile = path.join(dir, 'pid.txt');
    await writeFile(server, SILENT_SERVER, 'utf8');
    let pid = 0;

    try {
        const hub = {
            publish() { },
            async runTool() { return { ok: true, output: '', summary: 'done', changes: [], error: null }; },
            finish() { },
            async waitInput() { return null; },
            listClientTools() { return []; },
            historyOf() { return null; },
            threadOf() { return []; },
            keepThread() { },
        };
        const agent = createServerAgent({
            hub,
            config: {
                model: 'test-model',
                // The home of the house is the folder of the test: the record of the
                // background programs must not land in the folder of the package.
                home: dir,
                mcpServers: [{
                    name: 'silent',
                    command: process.execPath,
                    args: [server, pidFile],
                    // The handshake that never comes must not hold the run for a minute.
                    timeoutMs: 500,
                }],
            },
            client: { responses: { create: async () => ({ output: [], usage: { input: 1, output: 1 } }) } },
            root: process.cwd(),
        });

        await agent.start(
            { id: 'run-1', cwd: process.cwd(), controller: new AbortController() },
            { type: 'start', command: 'ask', prompt: 'the question', cwd: process.cwd() },
        );

        pid = await until(async () => (await pidOf(pidFile)) > 0) ? await pidOf(pidFile) : 0;
        assert.ok(pid > 0, 'the silent child must write its pid down');

        // The shutdown must not hang on the handshake that never comes.
        const closed = await Promise.race([
            agent.close().then(() => 'closed'),
            new Promise((resolve) => { setTimeout(() => resolve('timeout'), 5000); }),
        ]);
        assert.equal(closed, 'closed', 'the shutdown must not wait for the handshake');

        // And the program is a service: it lives, and the record of it is there.
        assert.equal(alive(pid), true, 'the program of the service lives after the shutdown');
        const record = await readBackground(backgroundFile(dir));
        assert.equal(record.some((item) => item.name === 'silent' && item.pid === pid), true, 'the record knows the program');
    } finally {
        await stop(pid);
        await rm(dir, { recursive: true, force: true });
    }
});
