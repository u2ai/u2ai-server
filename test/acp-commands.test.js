/**
 * @file test/acp-commands.test.js
 * @module test/acp-commands
 * @purpose The commands of the house: the words the user types with a slash.
 *
 *   The protocol lets the agent tell the client what commands it knows, and the client
 *   shows them to the user. A command comes as an ordinary prompt — the text of it,
 *   with the slash.
 *
 *   The house answers the command **itself**: the model is not called for a list of the
 *   tools. So the answer is exact and it costs nothing.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';

import { createAcpServer } from '@u2ai/shared/acp-server';
import { createSessionStore } from '@u2ai/shared/acp-session';
import { createProfile } from '@u2ai/shared/acp-profile';
import { runAcpTurn } from '@u2ai/shared/acp-turn';
import { ACP_COMMANDS, acpCommandOf } from '@u2ai/shared/acp-protocol';

/**
 * A project directory for one test.
 * @returns {Promise<string>}
 */
async function tempProject() {
    return await mkdtemp(path.join(os.tmpdir(), 'ai-serve-commands-'));
}

/**
 * A profile that counts how many times the model was asked.
 * @param {{ asked?: string[] }} [state]
 * @returns {object}
 */
function profileOf(state = {}) {
    const asked = state.asked ?? [];
    return createProfile({
        name: 'test',
        title: 'The test system',
        tools: async () => [{ name: 'read_file', description: 'Read a file.', parameters: { type: 'object', properties: {} } }],
        call: async () => ({ ok: true, output: '', summary: '', changes: [], error: null }),
        ask: async ({ prompt }) => {
            asked.push(String(prompt ?? ''));
            return { text: 'the answer of the model' };
        },
        modes: async () => [{ id: 'code', name: 'Code', description: 'Do the work.' }],
    });
}

test('the command of a prompt is read', () => {
    const command = acpCommandOf('/help');
    assert.equal(command?.name, 'help');
    assert.equal(command?.argument, '');
    // The аргумент команды — после имени.
    assert.equal(acpCommandOf('/help the tools')?.argument, 'the tools');
    // The обычный текст — не команда.
    assert.equal(acpCommandOf('do the work'), null);
    // The неизвестная команда — не команда: её разбирает система.
    assert.equal(acpCommandOf('/nosuchcommand'), null);
    assert.equal(acpCommandOf('/'), null);
    assert.equal(acpCommandOf(''), null);
});

test('the house knows its commands', () => {
    const names = ACP_COMMANDS.map((command) => command.name);
    for (const name of ['help', 'modes', 'tools', 'status']) {
        assert.ok(names.includes(name), `the house must know the command ${name}`);
    }
    // The команда описана: клиент показывает её пользователю.
    for (const command of ACP_COMMANDS) {
        assert.ok(command.description, `the command ${command.name} needs a description`);
    }
});

test('the agent tells the client what commands it knows', async () => {
    const project = await tempProject();
    try {
        const sent = [];
        const store = createSessionStore({ cwd: project });
        const server = createAcpServer({ profile: profileOf(), sessions: store, turn: runAcpTurn });
        server.setTransport((message) => sent.push(message));
        await server.handle({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: project } });
        // The клиент получил объявление команд.
        const update = sent.find((item) => item.method === 'session/update');
        assert.ok(update, 'the agent must tell the client about its commands');
        assert.equal(update.params.update.sessionUpdate, 'available_commands_update');
        const names = update.params.update.availableCommands.map((item) => item.name);
        assert.ok(names.includes('help'));
        assert.ok(names.includes('tools'));
    } finally {
        await rm(project, { recursive: true, force: true });
    }
});

test('the command is answered by the house and not by the model', async () => {
    const project = await tempProject();
    try {
        const asked = [];
        const sent = [];
        const store = createSessionStore({ cwd: project });
        const server = createAcpServer({
            profile: profileOf({ asked }),
            sessions: store,
            turn: runAcpTurn,
        });
        server.setTransport((message) => sent.push(message));
        const opened = await server.handle({
            jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: project },
        });
        const sessionId = opened.result.sessionId;
        const answer = await server.handle({
            jsonrpc: '2.0',
            id: 2,
            method: 'session/prompt',
            params: { sessionId, prompt: [{ type: 'text', text: '/tools' }] },
        });
        assert.equal(answer.result.stopReason, 'end_turn');
        // The модель не звали: команда отвечает сам дом.
        assert.equal(asked.length, 0);
        // The ответ пришёл как слова агента.
        const chunk = sent.find((item) => item.params?.update?.sessionUpdate === 'agent_message_chunk');
        assert.ok(chunk, 'the command must answer as the agent');
        assert.match(chunk.params.update.content.text, /read_file/);
    } finally {
        await rm(project, { recursive: true, force: true });
    }
});

test('the command help lists the commands', async () => {
    const project = await tempProject();
    try {
        const sent = [];
        const store = createSessionStore({ cwd: project });
        const server = createAcpServer({ profile: profileOf(), sessions: store, turn: runAcpTurn });
        server.setTransport((message) => sent.push(message));
        const opened = await server.handle({
            jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: project },
        });
        await server.handle({
            jsonrpc: '2.0',
            id: 2,
            method: 'session/prompt',
            params: { sessionId: opened.result.sessionId, prompt: [{ type: 'text', text: '/help' }] },
        });
        const chunk = sent.find((item) => item.params?.update?.sessionUpdate === 'agent_message_chunk');
        assert.match(chunk.params.update.content.text, /\/help/);
        assert.match(chunk.params.update.content.text, /\/tools/);
    } finally {
        await rm(project, { recursive: true, force: true });
    }
});
