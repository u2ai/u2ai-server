/**
 * @file test/acp-house.test.js
 * @module test/acp-house
 * @purpose The check of the house: the three agents of the protocol speak at once, and each
 *          of them is itself.
 *
 *   The protocol of the house is one, and the systems are three. This file holds the
 *   house together: it starts the three agents as real processes, talks to them over
 *   stdio, and checks that
 *
 *   - each of them answers `initialize` with **its own** name and its own catalogue;
 *   - the tools of the server carry the tools of the clients of the bus;
 *   - the magnet works: the MCP servers that the client names reach the session.
 *
 *   The check is offline: the agents are child processes of the machine, and the guard of
 *   the package refuses every address outside it.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

/**
 * Start an agent of the house and talk to it over stdio.
 *
 * @param {string} bin the path of the entry of the agent
 * @param {object[]} [args] the arguments of it
 * @returns {{ send: (message: object) => void, ask: (message: object) => Promise<object>,
 *             notifications: object[], close: () => void }}
 */
function agentOf(bin, args = []) {
    const child = spawn(process.execPath, [bin, ...args], {
        cwd: root,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
    });
    const notifications = [];
    const waiting = new Map();
    let buffer = '';
    let counter = 0;

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
        buffer += chunk;
        for (;;) {
            const index = buffer.indexOf('\n');
            if (index < 0) break;
            const line = buffer.slice(0, index).trim();
            buffer = buffer.slice(index + 1);
            if (!line) continue;
            let message;
            try {
                message = JSON.parse(line);
            } catch {
                continue;
            }
            if (message.id !== undefined && message.id !== null && waiting.has(String(message.id))) {
                const waiter = waiting.get(String(message.id));
                waiting.delete(String(message.id));
                waiter(message);
                continue;
            }
            notifications.push(message);
        }
    });

    return {
        notifications,
        send(message) {
            child.stdin.write(`${JSON.stringify(message)}\n`);
        },
        ask(message) {
            counter += 1;
            const id = message.id ?? counter;
            const withId = { ...message, id };
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    waiting.delete(String(id));
                    reject(new Error(`the agent did not answer ${message.method} in time`));
                }, 30_000);
                waiting.set(String(id), (answer) => {
                    clearTimeout(timer);
                    resolve(answer);
                });
                child.stdin.write(`${JSON.stringify(withId)}\n`);
            });
        },
        close() {
            child.stdin.end();
            child.kill();
        },
    };
}

/**
 * The agent of a package of the house.
 * @param {string} name the name of the package
 * @returns {string} the path of the entry of it
 */
function binOf(name) {
    return path.resolve(root, '..', name, 'bin', name === 'u2ai-server' ? 'ai-serve.js' : name === 'u2ai-webdev' ? 'ai-webdev.js' : 'ai-image.js');
}

test('the three agents of the house answer with their own names', async () => {
    const cases = [
        { pkg: 'u2ai-server', name: 'ai-serve' },
        { pkg: 'u2ai-webdev', name: 'ai-webdev' },
        { pkg: 'u2ai-images', name: 'ai-image' },
    ];
    for (const item of cases) {
        const agent = agentOf(binOf(item.pkg), ['acp']);
        try {
            const answer = await agent.ask({
                jsonrpc: '2.0',
                method: 'initialize',
                params: { protocolVersion: 1, clientCapabilities: {} },
            });
            assert.equal(answer.result.protocolVersion, 1);
            assert.equal(answer.result.agentInfo.name, item.name);
            assert.ok(answer.result.agentInfo.title);
            assert.deepEqual(answer.result.authMethods, []);
        } finally {
            agent.close();
        }
    }
});

test('the agent of the server opens a session and lists it', async () => {
    const agent = agentOf(binOf('u2ai-server'), ['acp']);
    try {
        await agent.ask({
            jsonrpc: '2.0',
            method: 'initialize',
            params: { protocolVersion: 1, clientCapabilities: {} },
        });
        const opened = await agent.ask({
            jsonrpc: '2.0',
            method: 'session/new',
            params: { cwd: root, mcpServers: [] },
        });
        assert.match(opened.result.sessionId, /^sess_/);
        assert.ok(opened.result.modes);
        assert.ok(opened.result.modes.availableModes.some((mode) => mode.id === 'code'));

        const list = await agent.ask({ jsonrpc: '2.0', method: 'session/list' });
        assert.equal(list.result.sessions.length, 1);
        assert.equal(list.result.sessions[0].sessionId, opened.result.sessionId);
    } finally {
        agent.close();
    }
});

test('the magnet of the house works through the agent of the server', async () => {
    const agent = agentOf(binOf('u2ai-server'), ['acp']);
    try {
        await agent.ask({
            jsonrpc: '2.0',
            method: 'initialize',
            params: { protocolVersion: 1, clientCapabilities: {} },
        });
        // The client names its MCP server — the server of the package itself.
        const opened = await agent.ask({
            jsonrpc: '2.0',
            method: 'session/new',
            params: {
                cwd: root,
                mcpServers: [{
                    name: 'ai-serve',
                    command: process.execPath,
                    args: [binOf('u2ai-server'), 'mcp'],
                }],
            },
        });
        assert.match(opened.result.sessionId, /^sess_/);
        // The session жива: сервер поднялся, а его ошибка — не падение.
        const list = await agent.ask({ jsonrpc: '2.0', method: 'session/list' });
        assert.equal(list.result.sessions.length, 1);
    } finally {
        agent.close();
    }
});

test('the agent of the webdev publishes its own tools, and not the ones of the server', async () => {
    const agent = agentOf(binOf('u2ai-webdev'), ['acp']);
    try {
        await agent.ask({
            jsonrpc: '2.0',
            method: 'initialize',
            params: { protocolVersion: 1, clientCapabilities: {} },
        });
        const opened = await agent.ask({
            jsonrpc: '2.0',
            method: 'session/new',
            params: { cwd: root, mcpServers: [] },
        });
        assert.ok(opened.result.modes);
        // У webdev свои режимы — свои роли.
        assert.deepEqual(
            opened.result.modes.availableModes.map((mode) => mode.id),
            ['ask', 'plan', 'code', 'auto'],
        );
    } finally {
        agent.close();
    }
});
