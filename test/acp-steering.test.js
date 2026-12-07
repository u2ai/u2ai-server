/**
 * @file test/acp-steering.test.js
 * @module test/acp-steering
 * @purpose The steering of the protocol: the words of the operator while the agent works.
 *
 *   The client may send a `session/prompt` **without an id** — that is a notification,
 *   and it carries the words of the operator. The agent is busy, the user sees it busy,
 *   and the user wants to say something. So the words wait for the next turn.
 *
 *   This is the same rule the bus of the house keeps: the input of the operator is
 *   delivered at once when the agent waits for it, and it waits in the queue when the
 *   agent is busy.
 *
 *   The check is against the **real agent** — the body of the request to the model is
 *   intercepted, so the words are seen where the model sees them.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';

import { createAcpServer } from '@u2ai/shared/acp-server';
import { createSessionStore } from '@u2ai/shared/acp-session';
import { createServerProfile } from '../src/acp/profile-server.js';
import { createProfile } from '@u2ai/shared/acp-profile';
import { runAcpTurn } from '@u2ai/shared/acp-turn';
import { createServerAgent } from '../src/server/agent.js';

/**
 * A profile that answers with words and does nothing else.
 * @returns {object}
 */
function profileOf() {
    return createProfile({
        name: 'test',
        title: 'The test system',
        tools: async () => [],
        call: async () => ({ ok: true, output: '', summary: '', changes: [], error: null }),
        ask: async () => ({ text: 'the answer' }),
    });
}

/**
 * A project directory for one test.
 * @returns {Promise<string>}
 */
async function tempProject() {
    return await mkdtemp(path.join(os.tmpdir(), 'ai-serve-steering-'));
}

/**
 * The client of the model: it answers with a tool call in the first turn and with text
 * in the second.
 *
 * The tool call is what makes the agent work for a while: the words of the operator
 * arrive while the agent is busy, and the agent takes them on the next turn.
 *
 * The first turn **waits** for the `release` — so the test decides exactly when the
 * words of the operator arrive, and there is no race.
 *
 * @param {{ bodies?: object[], release?: Promise<void> }} [state]
 * @returns {object}
 */
function modelClient(state = {}) {
    const bodies = state.bodies ?? [];
    let turn = 0;
    return {
        config: { model: 'test-model' },
        responses: {
            async create(body) {
                // The снимок: массив `input` живой — он меняется от хода к ходу, и
                // без снимка первый запрос показывал бы слова второго.
                bodies.push({ ...body, input: JSON.parse(JSON.stringify(body.input ?? [])) });
                turn += 1;
                if (turn === 1) {
                    // The агент занят: он ждёт, пока клиент скажет своё слово.
                    await state.release;
                    return {
                        status: 'completed',
                        output: [{
                            type: 'function_call',
                            id: 'fc-1',
                            call_id: 'c-1',
                            name: 'read_file',
                            arguments: '{}',
                        }],
                    };
                }
                return { status: 'completed', output_text: 'the answer', output: [] };
            },
        },
    };
}

/**
 * The agent of the server, wired to a client of the model.
 * @param {{ bodies: object[], root: string, release?: Promise<void> }} options
 * @returns {object}
 */
function agentOf({ bodies, root, release }) {
    const hub = {
        publish: () => {},
        runTool: async () => ({
            ok: true, output: 'the work is done', summary: 'done', changes: [], error: null,
        }),
    };
    return createServerAgent({
        hub,
        config: { model: 'test-model' },
        root,
        client: modelClient({ bodies, release }),
    });
}

/**
 * The server of the protocol with the agent inside.
 * @param {{ bodies: object[], root: string, release?: Promise<void> }} options
 * @returns {object}
 */
function serverOf({ bodies, root, release }) {
    const agent = agentOf({ bodies, root, release });
    const profile = createServerProfile({ config: null, root, agent });
    const store = createSessionStore({ cwd: root });
    const server = createAcpServer({ profile, sessions: store, turn: runAcpTurn });
    server.setTransport(() => {});
    return { server, store };
}

test('the words of the operator wait for the next turn', async () => {
    const project = await tempProject();
    try {
        const bodies = [];
        // The освобождение: клиент говорит своё слово, и только потом агент идёт дальше.
        let speak = () => {};
        const release = new Promise((resolve) => { speak = resolve; });
        const { server } = serverOf({ bodies, root: project, release });
        const opened = await server.handle({
            jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: project },
        });
        const sessionId = opened.result.sessionId;

        // The ход идёт, и посреди него клиент шлёт слова оператора — **без id**,
        // то есть как уведомление.
        const pending = server.handle({
            jsonrpc: '2.0',
            id: 2,
            method: 'session/prompt',
            params: { sessionId, prompt: [{ type: 'text', text: 'do the work' }] },
        });
        // The клиент ждёт, пока агент **позовёт модель** — и тогда говорит. The слова
        // приходят в ход, который уже начался, и ждут следующего.
        while (bodies.length < 1) await new Promise((resolve) => setTimeout(resolve, 5));
        await server.handle({
            jsonrpc: '2.0',
            method: 'session/prompt',
            params: { sessionId, prompt: [{ type: 'text', text: 'and do not touch the config' }] },
        });
        speak();
        await pending;

        // The первый запрос модели — без слов оператора: они пришли после него.
        assert.equal(bodies.length, 2);
        const first = JSON.stringify(bodies[0]);
        assert.ok(!first.includes('do not touch the config'));
        // The второй — с ними: агент забрал их между ходами, и модель их видит.
        const second = JSON.stringify(bodies[1]);
        assert.match(second, /do not touch the config/);
        // The слова оператора — это слова **пользователя**, а не системная просьба.
        assert.match(second, /The operator says/);
    } finally {
        await rm(project, { recursive: true, force: true });
    }
});

test('the words of the operator are kept for the next prompt too', async () => {
    const project = await tempProject();
    try {
        const store = createSessionStore({ cwd: project });
        const server = createAcpServer({ profile: profileOf(), sessions: store, turn: runAcpTurn });
        server.setTransport(() => {});
        const opened = await server.handle({
            jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: project },
        });
        const sessionId = opened.result.sessionId;
        // The уведомление пришло, а хода ещё не было: слова ждут.
        await server.handle({
            jsonrpc: '2.0',
            method: 'session/prompt',
            params: { sessionId, prompt: [{ type: 'text', text: 'first thing' }] },
        });
        const waiting = store.takeInput(sessionId);
        assert.deepEqual(waiting, ['first thing']);
        // The очередь пуста: слова забраны.
        assert.deepEqual(store.takeInput(sessionId), []);
    } finally {
        await rm(project, { recursive: true, force: true });
    }
});

test('the empty words of the operator are not kept', async () => {
    const project = await tempProject();
    try {
        const store = createSessionStore({ cwd: project });
        const opened = await store.create({ cwd: project });
        assert.equal(store.pushInput(opened.sessionId, '   '), false);
        assert.equal(store.pushInput(opened.sessionId, 'the words'), true);
        assert.deepEqual(store.takeInput(opened.sessionId), ['the words']);
    } finally {
        await rm(project, { recursive: true, force: true });
    }
});
