/**
 * @file test/acp-sessions.test.js
 * @module test/acp-sessions
 * @purpose The sessions of the protocol that come back from the disk: `session/load` and
 *          `session/resume`.
 *
 *   A conversation of the house is worth more than the process that had it. So the
 *   exchanges go into the law of the project (`.ai/tmp/<id>/history.jsonl`), and
 *   `session/load` gives them back to the client — the client sees the whole
 *   conversation again, as it was.
 *
 *   The difference between the two ways back:
 *
 *   - `session/load` **replays** the history — the client sees it again;
 *   - `session/resume` **does not** — the client continues the conversation, and the
 *     history is not shown twice.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';

import { createAcpServer } from '@u2ai/shared/acp-server';
import { createSessionStore } from '@u2ai/shared/acp-session';
import { createAcpHouse } from '@u2ai/shared/acp-house';
import { runAcpTurn } from '@u2ai/shared/acp-turn';
import { createProfile } from '@u2ai/shared/acp-profile';
import { ACP_ERROR } from '@u2ai/shared/acp-protocol';

/**
 * A profile that answers with one word and remembers nothing.
 * @returns {object}
 */
function profileOf() {
    return createProfile({
        name: 'test',
        title: 'The test system',
        tools: async () => [],
        call: async () => ({ ok: true, output: '', summary: '', changes: [], error: null }),
        ask: async ({ prompt }) => ({ text: `the answer of: ${String(prompt ?? '').slice(0, 20)}` }),
    });
}

/**
 * A project with a house of the project in it.
 * @returns {Promise<{ root: string, cleanup: Function }>}
 */
async function project() {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-sessions-'));
    return { root, cleanup: async () => { await rm(root, { recursive: true, force: true }); } };
}

/**
 * The store of the sessions, wired to the law of the project.
 * @param {string} root the project
 * @returns {object}
 */
function storeIn(root) {
    const house = createAcpHouse({ root });
    return createSessionStore({
        root,
        cwd: root,
        state: async (session, { status }) => {
            await house.writeState(session, { status });
        },
        history: async (session, entry) => {
            await house.writeHistory(session, entry);
        },
        restore: async (session) => await house.readState(session),
        readHistory: async (session) => await house.readHistory(session),
        modes: async () => [{ id: 'ask', name: 'Ask' }, { id: 'code', name: 'Code' }],
    });
}

/**
 * A server that collects the notifications it sends.
 * @param {object} store the store of the sessions
 * @returns {{ server: object, sent: object[] }}
 */
function serverOver(store) {
    const sent = [];
    const server = createAcpServer({ profile: profileOf(), sessions: store, turn: runAcpTurn });
    server.setTransport((message) => sent.push(message));
    return { server, sent };
}

test('the session comes back from the disk with its history', async () => {
    const { root, cleanup } = await project();
    try {
        const store = storeIn(root);
        const { server, sent } = serverOver(store);
        const opened = await server.handle({
            jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: root },
        });
        const sessionId = opened.result.sessionId;
        await server.handle({
            jsonrpc: '2.0',
            id: 2,
            method: 'session/prompt',
            params: { sessionId, prompt: [{ type: 'text', text: 'the first question' }] },
        });
        // The сессия закрыта — процесс мог умереть.
        await server.handle({ jsonrpc: '2.0', id: 3, method: 'session/close', params: { sessionId } });

        // The новая сессия — тот же проект, тот же закон.
        const store2 = storeIn(root);
        const { server: server2, sent: sent2 } = serverOver(store2);
        const loaded = await server2.handle({
            jsonrpc: '2.0', id: 4, method: 'session/load', params: { sessionId, cwd: root },
        });
        assert.equal(loaded.result.sessionId, sessionId);
        // The история пришла обратно: слова пользователя и слова агента.
        const chunks = sent2.filter((item) => item.method === 'session/update').map((item) => item.params.update);
        const user = chunks.find((item) => item.sessionUpdate === 'user_message_chunk');
        const agent = chunks.find((item) => item.sessionUpdate === 'agent_message_chunk');
        assert.ok(user, 'the words of the user must come back');
        assert.ok(agent, 'the words of the agent must come back');
        assert.match(user.content.text, /the first question/);
        assert.match(agent.content.text, /the answer of/);
    } finally {
        await cleanup();
    }
});

test('the session that is resumed comes back without the history', async () => {
    const { root, cleanup } = await project();
    try {
        const store = storeIn(root);
        const { server } = serverOver(store);
        const opened = await server.handle({
            jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: root },
        });
        const sessionId = opened.result.sessionId;
        await server.handle({
            jsonrpc: '2.0',
            id: 2,
            method: 'session/prompt',
            params: { sessionId, prompt: [{ type: 'text', text: 'the first question' }] },
        });
        await server.handle({ jsonrpc: '2.0', id: 3, method: 'session/close', params: { sessionId } });

        const store2 = storeIn(root);
        const { server: server2, sent } = serverOver(store2);
        const resumed = await server2.handle({
            jsonrpc: '2.0', id: 4, method: 'session/resume', params: { sessionId, cwd: root },
        });
        assert.equal(resumed.result.sessionId, sessionId);
        // The `resume` не показывает историю: клиент продолжает разговор.
        const chunks = sent.filter((item) => item.method === 'session/update').map((item) => item.params.update);
        assert.equal(chunks.filter((item) => item.sessionUpdate === 'user_message_chunk').length, 0);
        assert.equal(chunks.filter((item) => item.sessionUpdate === 'agent_message_chunk').length, 0);
    } finally {
        await cleanup();
    }
});

test('a session that is not on the disk is refused', async () => {
    const { root, cleanup } = await project();
    try {
        const store = storeIn(root);
        const { server } = serverOver(store);
        const answer = await server.handle({
            jsonrpc: '2.0', id: 1, method: 'session/load', params: { sessionId: 'sess_nothing', cwd: root },
        });
        assert.equal(answer.error.code, ACP_ERROR.unknownSession);
    } finally {
        await cleanup();
    }
});

test('the broken line of the history does not break the load', async () => {
    const { root, cleanup } = await project();
    try {
        const store = storeIn(root);
        const { server } = serverOver(store);
        const opened = await server.handle({
            jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: root },
        });
        const sessionId = opened.result.sessionId;
        await server.handle({
            jsonrpc: '2.0',
            id: 2,
            method: 'session/prompt',
            params: { sessionId, prompt: [{ type: 'text', text: 'the question' }] },
        });
        await server.handle({ jsonrpc: '2.0', id: 3, method: 'session/close', params: { sessionId } });

        // The процесс умер посреди записи: последняя строка — обрывок.
        const house = createAcpHouse({ root });
        const file = house.historyFile(sessionId);
        const fs = await import('node:fs/promises');
        await fs.appendFile(file, '{"role":"user","content":"the broken\n');

        const store2 = storeIn(root);
        const { server: server2, sent } = serverOver(store2);
        const loaded = await server2.handle({
            jsonrpc: '2.0', id: 4, method: 'session/load', params: { sessionId, cwd: root },
        });
        assert.equal(loaded.result.sessionId, sessionId);
        // The хорошие обмены на месте, битая строка — пропущена.
        const chunks = sent.filter((item) => item.method === 'session/update').map((item) => item.params.update);
        assert.equal(chunks.filter((item) => item.sessionUpdate === 'agent_message_chunk').length, 1);
    } finally {
        await cleanup();
    }
});

test('the chunk carries one block, not a list', async () => {
    // The официальный SDK отвергает список в `content` с «Invalid params». So the
    // chunk carries **one** block, and a message with a picture and words goes as
    // several chunks with the same `messageId`.
    const { root, cleanup } = await project();
    try {
        const store = storeIn(root);
        const { server, sent } = serverOver(store);
        const opened = await server.handle({
            jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: root },
        });
        const sessionId = opened.result.sessionId;
        await server.handle({
            jsonrpc: '2.0',
            id: 2,
            method: 'session/prompt',
            params: {
                sessionId,
                prompt: [
                    { type: 'text', text: 'what is on the picture?' },
                    { type: 'image', mimeType: 'image/png', data: 'AAAA' },
                ],
            },
        });
        await server.handle({ jsonrpc: '2.0', id: 3, method: 'session/close', params: { sessionId } });

        const store2 = storeIn(root);
        const { server: server2, sent: sent2 } = serverOver(store2);
        await server2.handle({
            jsonrpc: '2.0', id: 4, method: 'session/load', params: { sessionId, cwd: root },
        });
        const chunks = sent2
            .filter((item) => item.method === 'session/update')
            .map((item) => item.params.update)
            .filter((item) => item.sessionUpdate === 'user_message_chunk');
        assert.ok(chunks.length >= 2, 'the message must come back in pieces');
        for (const chunk of chunks) {
            // The блок — **один**, а не список: так требует протокол.
            assert.ok(chunk.content && !Array.isArray(chunk.content));
            assert.equal(typeof chunk.content.type, 'string');
        }
        // The куски одного сообщения носят **один** `messageId`.
        const ids = new Set(chunks.map((chunk) => chunk.messageId));
        assert.equal(ids.size, 1);
    } finally {
        await cleanup();
    }
});

test('the picture of the past comes back to the client', async () => {
    const { root, cleanup } = await project();
    try {
        const store = storeIn(root);
        const { server } = serverOver(store);
        const opened = await server.handle({
            jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: root },
        });
        const sessionId = opened.result.sessionId;
        await server.handle({
            jsonrpc: '2.0',
            id: 2,
            method: 'session/prompt',
            params: {
                sessionId,
                prompt: [
                    { type: 'text', text: 'what is on the picture?' },
                    { type: 'image', mimeType: 'image/png', data: 'AAAA' },
                ],
            },
        });
        await server.handle({ jsonrpc: '2.0', id: 3, method: 'session/close', params: { sessionId } });

        const store2 = storeIn(root);
        const { server: server2, sent } = serverOver(store2);
        await server2.handle({
            jsonrpc: '2.0', id: 4, method: 'session/load', params: { sessionId, cwd: root },
        });
        const chunks = sent.filter((item) => item.method === 'session/update').map((item) => item.params.update);
        const user = chunks.filter((item) => item.sessionUpdate === 'user_message_chunk');
        // The картинка вернулась как картинка, а не как стена букв.
        const image = user.map((chunk) => chunk.content).find((block) => block.type === 'image');
        assert.ok(image, 'the picture must come back');
        assert.equal(image.mimeType, 'image/png');
        assert.equal(image.data, 'AAAA');
    } finally {
        await cleanup();
    }
});
