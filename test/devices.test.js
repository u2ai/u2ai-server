/**
 * @file test/devices.test.js
 * @module test/devices
 * @purpose The devices of the machine: the port of the debugging, the arguments of the
 *          browser and the program of the PATH (the shims of Windows).
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import net from 'node:net';

import { freeDebugPort, portIsBusy, browserArgs, runBackground, DEBUG_PORT } from '../src/tools/devices.js';
import { resolveProgram } from '../src/tools/terminal.js';

/** A server on the loopback, so that the port is busy. */
function busyPort() {
    return new Promise((resolve) => {
        const server = net.createServer();
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            resolve({ port, close: () => new Promise((done) => server.close(done)) });
        });
    });
}

test('a free port is found', async () => {
    const port = await freeDebugPort(45000);
    assert.ok(port >= 45000);
    assert.equal(await portIsBusy(port), false);
});

test('a busy port is taken and the next one is free', async () => {
    const server = await busyPort();
    try {
        assert.equal(await portIsBusy(server.port), true);
        const port = await freeDebugPort(server.port);
        assert.equal(port, server.port + 1);
    } finally {
        await server.close();
    }
});

test('the browser is started with the port and the profile of the house', () => {
    const args = browserArgs({ port: 9223, userDataDir: 'C:/tmp/profile', url: 'http://localhost:5173/' });
    assert.ok(args.includes('--remote-debugging-port=9223'));
    assert.ok(args.includes('--user-data-dir=C:/tmp/profile'));
    assert.equal(args[args.length - 1], 'http://localhost:5173/');
});

test('the port of the debugging of the browser is 9222', () => {
    assert.equal(DEBUG_PORT, 9222);
});

test('a background process needs a program', async () => {
    const answer = await runBackground({ command: '  ' });
    assert.equal(answer.ok, false);
    assert.match(answer.text, /needs a program/);
});

test('the program of the PATH is found the way the shell finds it', async () => {
    const program = await resolveProgram('node', process.env);
    assert.ok(program, 'node is on the machine');
    assert.ok(program.file.length > 0);
    // На Windows `npm` — это шим `npm.cmd`, и Node не может запустить `.cmd` сам: он
    // отвечает ENOENT на программу, которая на машине есть.
    const npm = await resolveProgram('npm', process.env);
    if (process.platform === 'win32') {
        assert.ok(npm, 'npm is on the machine');
        assert.match(npm.file, /\.cmd$/i);
        assert.equal(npm.shell, true);
    }
});
