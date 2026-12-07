/**
 * @file test/acp-magnet.test.js
 * @module test/acp-magnet
 * @purpose The magnet of the house: the MCP servers that the client names in
 *          `session/new` reach the model of the agent.
 *
 *   This is the check of the whole idea of the house in one test: the editor knows the
 *   tools of the user, the agent does not have to know, and the model calls the tools of
 *   the editor as if they were its own.
 *
 *   The check is **живая**: it starts a real MCP server as a child process and talks to
 *   it through the proxy of the session. Nothing goes to the network — the server is a
 *   child process of the machine, and the guard of the package refuses every address
 *   outside it.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createSessionStore } from '@u2ai/shared/acp-session';
import { acpProxyFromConnections } from '@u2ai/shared/acp-proxy';
import { acpToolCatalog } from '@u2ai/shared/acp-tools';
import { connectServer } from '../src/client/proxy.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
test('the MCP server of the client reaches the tools of the session', async () => {
    // The server of пакета — как его поднимает редактор: как дочерний процесс.
    const connection = await connectServer({
        name: 'ai-serve',
        command: process.execPath,
        args: [path.join(root, 'bin', 'ai-serve.js'), 'mcp'],
    }, { index: 0 });

    try {
        assert.ok(connection.tools.length > 0, 'the MCP server must publish its tools');

        const proxy = acpProxyFromConnections([connection]);
        assert.ok(proxy.tools.length > 0);
        // The tools of an outside server carry the name of the сервера: two servers may
        // have a tool with the same name, and the call must go to the right one.
        assert.equal(proxy.tools[0].name, 'ai-serve__list_files');
        assert.equal(proxy.has('ai-serve__list_files'), true);
        assert.equal(proxy.has('list_files'), false);

        const catalog = acpToolCatalog([], proxy.tools);
        assert.ok(catalog.some((tool) => tool.name === 'ai-serve__list_files'));

        const answer = await proxy.call('ai-serve__list_files', { path: '.' });
        assert.equal(answer.ok, true);
        assert.ok(answer.text.length > 0);
    } finally {
        await connection.close();
    }
});

test('the session of a client opens the servers it named', async () => {
    const store = createSessionStore({
        cwd: root,
        connect: async ({ servers }) => {
            const connections = [];
            const errors = [];
            for (const [index, entry] of servers.entries()) {
                try {
                    connections.push(await connectServer(entry, { index }));
                } catch (error) {
                    errors.push({ name: entry.name, message: error?.message ?? String(error) });
                }
            }
            return { proxy: acpProxyFromConnections(connections, { errors }), errors, connections };
        },
    });

    const session = await store.create({
        cwd: root,
        mcpServers: [{
            name: 'ai-serve',
            command: process.execPath,
            args: [path.join(root, 'bin', 'ai-serve.js'), 'mcp'],
        }],
    });

    try {
        const proxy = store.proxy(session.sessionId);
        assert.ok(proxy, 'the session must hold the proxy of its servers');
        assert.ok(proxy.tools.some((tool) => tool.name === 'ai-serve__read_file'));
    } finally {
        await store.close(session.sessionId);
    }
});
