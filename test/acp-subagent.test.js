/**
 * @file test/acp-subagent.test.js
 * @module test/acp-subagent
 * @purpose The child sessions of the Agent Client Protocol: how the delegation of the house
 *          is shown to the client.
 *
 *   The house delegates: the model hands a bounded piece of work to a sub-agent. The
 *   protocol knows this as a **child session** — у ребёнка свой `sessionId`, своя
 *   транскрипт и своё состояние, и клиент показывает их отдельно.
 *
 *   The rules the house keeps:
 *
 *   - the announcement comes **first** — nothing carries the id of the child before it;
 *   - the capability of the client is checked — в первой версии протокола агенту нельзя
 *     слать `subagent_update` клиенту, который не объявил `subagents`;
 *   - the message of the parent is a message **of the parent**, not of the user.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';

import {
    acpChildSessionId,
    createSubagentBridge,
} from '@u2ai/shared/acp-subagent';
import { createAcpServer } from '@u2ai/shared/acp-server';
import { createSessionStore } from '@u2ai/shared/acp-session';
import { runAcpTurn, acpRawInput } from '@u2ai/shared/acp-turn';

/**
 * A profile that answers a turn with a fixed answer.
 * @param {object} [over]
 * @returns {object}
 */
function profileOf(over = {}) {
    return {
        name: 'test',
        title: 'The test system',
        version: '1.0.0',
        tools: async () => [],
        call: async () => ({ ok: true, output: '', summary: '', changes: [] }),
        ask: async () => ({ text: 'the answer' }),
        ...over,
    };
}

/**
 * A bridge and the updates it sent.
 * @param {{ canShow?: boolean, sessionId?: string }} [options]
 * @returns {{ bridge: object, sent: object[] }}
 */
function bridgeOf(options = {}) {
    const sent = [];
    const bridge = createSubagentBridge({
        sessionId: options.sessionId ?? 'sess_parent',
        cwd: '/tmp/project',
        requireSubagents: true,
        canShow: () => options.canShow !== false,
        update: (target, payload) => { sent.push({ target, payload }); },
    });
    return { bridge, sent };
}

test('the id of a child carries the id of the parent', () => {
    const id = acpChildSessionId('sess_parent');
    assert.match(id, /^sess_parent\./);
    assert.notEqual(id, acpChildSessionId('sess_parent'));
});

test('the child is announced on the parent session', () => {
    const { bridge, sent } = bridgeOf();
    const child = bridge.announce({ title: 'Investigator', description: 'Looks into the tests.' });
    assert.ok(child);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].target, 'sess_parent');
    assert.equal(sent[0].payload.sessionUpdate, 'subagent_update');
    assert.equal(sent[0].payload.sessionId, child.sessionId);
    assert.equal(sent[0].payload.title, 'Investigator');
    assert.equal(sent[0].payload.description, 'Looks into the tests.');
    assert.equal(sent[0].payload.cwd, '/tmp/project');
});

test('the child may be cancelled by the client', () => {
    const { bridge, sent } = bridgeOf();
    bridge.announce({ title: 'Investigator' });
    assert.deepEqual(sent[0].payload.capabilities, { cancel: {} });
    assert.equal(bridge.cancellable(sent[0].payload.sessionId), true);
});

test('a child that may not be cancelled says so', () => {
    const { bridge, sent } = bridgeOf();
    bridge.announce({ title: 'Investigator', cancel: false });
    assert.deepEqual(sent[0].payload.capabilities, {});
    assert.equal(bridge.cancellable(sent[0].payload.sessionId), false);
});

test('the announcement is not sent to a client without the capability', () => {
    // В первой версии протокола клиент должен объявить `subagents`. Клиент без неё
    // не должен получать `subagent_update` вовсе.
    const { bridge, sent } = bridgeOf({ canShow: false });
    const child = bridge.announce({ title: 'Investigator' });
    assert.equal(child, null);
    assert.equal(sent.length, 0);
});

test('the message of the parent goes into the transcript of the child', () => {
    const { bridge, sent } = bridgeOf();
    const child = bridge.announce({ title: 'Investigator' });
    bridge.message(child.sessionId, [{ type: 'text', text: 'Look into the tests.' }]);
    const message = sent.find((item) => item.payload.sessionUpdate === 'session_message');
    assert.ok(message);
    // The сообщение идёт в транскрипте **ребёнка** — с id ребёнка снаружи.
    assert.equal(message.target, child.sessionId);
    assert.equal(message.payload.senderSessionId, 'sess_parent');
    assert.equal(message.payload.recipientSessionId, child.sessionId);
    assert.ok(message.payload.messageId);
});

test('nothing carries the id of the child before the announcement', () => {
    const { bridge, sent } = bridgeOf();
    // The сообщение ребёнку до его объявления — не уходит: правило «сначала объяви».
    const before = sent.length;
    bridge.message('sess_child_unknown', [{ type: 'text', text: 'too early' }]);
    assert.equal(sent.length, before);
});

test('the state of the child is told on the parent', () => {
    const { bridge, sent } = bridgeOf();
    const child = bridge.announce({ title: 'Investigator' });
    bridge.state(child.sessionId, 'running');
    bridge.state(child.sessionId, 'idle', 'end_turn');
    const last = sent[sent.length - 1];
    assert.equal(last.target, 'sess_parent');
    assert.equal(last.payload.sessionUpdate, 'subagent_update');
    assert.equal(last.payload.state.state, 'idle');
    assert.equal(last.payload.state.stopReason, 'end_turn');
});

test('the update of the child goes out with its own id', () => {
    const { bridge, sent } = bridgeOf();
    const child = bridge.announce({ title: 'Investigator' });
    bridge.childUpdate(child.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'msg_1',
        content: { type: 'text', text: 'the work of the child' },
    });
    const last = sent[sent.length - 1];
    // The обновление ребёнка идёт с id **ребёнка**: так клиент показывает его работу.
    assert.equal(last.target, child.sessionId);
    assert.equal(last.payload.sessionUpdate, 'agent_message_chunk');
});

test('the reference to the child shows in the content of a tool call', () => {
    const { bridge } = bridgeOf();
    const child = bridge.announce({ title: 'Investigator' });
    assert.deepEqual(bridge.reference(child.sessionId), {
        type: 'session',
        sessionId: child.sessionId,
    });
});

test('the id of the child of the house finds its session', () => {
    // The house names its children by the role and the time (`analyzer-l3k2j`), а протокол —
    // по сессии. The bridge remembers the mapping, so the events of the child find their
    // session and the cancellation finds the worker.
    const { bridge, sent } = bridgeOf();
    const child = bridge.announce({ id: 'analyzer-l3k2j', homeId: 'analyzer-l3k2j', title: 'Analyzer' });
    assert.match(child.sessionId, /^sess_parent\./);
    assert.equal(bridge.get('analyzer-l3k2j').sessionId, child.sessionId);
    assert.equal(bridge.get(child.sessionId).sessionId, child.sessionId);
    // The отмена идёт по id дома — так находится нужный воркер.
    assert.equal(bridge.get(child.sessionId).homeId, 'analyzer-l3k2j');
    assert.ok(sent);
});

test('the child is announced only once', () => {
    const { bridge, sent } = bridgeOf();
    const first = bridge.announce({ title: 'Investigator' });
    const second = bridge.announce({ title: 'Investigator' });
    assert.equal(first.sessionId, second.sessionId);
    assert.equal(sent.length, 1);
});

test('one call of a tool is announced once', async () => {
    // The вызов объявляется дважды: из потока модели и из `runTool`. Редактор увидит два
    // вызова — и покажет две карточки одного и того же. Значит, второе объявление
    // дополняет первое, а не начинает новое.
    const sent = [];
    const store = createSessionStore({ cwd: path.resolve('/tmp/project') });
    const server = createAcpServer({
        profile: profileOf({
            ask: async ({ onEvent }) => {
                onEvent({ type: 'tool.call.start', name: 'read_file', callId: 'fc_1' });
                onEvent({ type: 'tool.call.start', name: 'read_file', callId: 'fc_1' });
                onEvent({ type: 'tool.args.done', name: 'read_file', callId: 'fc_1', arguments: '{"path":"a.js"}' });
                return { text: 'done' };
            },
        }),
        sessions: store,
        turn: runAcpTurn,
    });
    server.setTransport((message) => sent.push(message));
    await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: 1, clientCapabilities: {} },
    });
    const session = await store.create({ cwd: path.resolve('/tmp/project') });
    await server.handle({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/prompt',
        params: { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'q' }] },
    });
    const calls = sent.filter((message) => message.params?.update?.sessionUpdate === 'tool_call');
    assert.equal(calls.length, 1, 'the tool call must be announced once');
    assert.equal(calls[0].params.update.toolCallId, 'fc_1');
    // The аргументы приходят отдельным обновлением — и дополняют тот же вызов.
    const updates = sent.filter((message) => message.params?.update?.sessionUpdate === 'tool_call_update');
    assert.ok(updates.length >= 1);
    assert.equal(updates[0].params.update.toolCallId, 'fc_1');
    assert.deepEqual(updates[0].params.update.rawInput, { path: 'a.js' });
});

test('the arguments of a call are read as json', () => {
    assert.deepEqual(acpRawInput('{"path":"a.js"}'), { path: 'a.js' });
    assert.deepEqual(acpRawInput('[1,2]'), [1, 2]);
    // The текст, который не json, остаётся текстом.
    assert.equal(acpRawInput('просто слова'), 'просто слова');
    assert.equal(acpRawInput(''), null);
    assert.equal(acpRawInput(null), null);
});

test('the cancel of a child does not touch the parent', async () => {
    // The client может отменить **ребёнка**: у ребёнка своя capability `cancel`, и его
    // отмена не трогает родителя.
    const cancelled = [];
    const sent = [];
    const store = createSessionStore({ cwd: path.resolve('/tmp/project') });
    const server = createAcpServer({
        profile: profileOf({
            ask: async ({ onEvent }) => {
                // The ход объявляет ребёнка — так же, как это делает дом.
                onEvent({ type: 'subagent.start', to: 'analyzer', childId: 'analyzer-1', task: 'look' });
                return { text: 'done' };
            },
        }),
        sessions: store,
        turn: runAcpTurn,
        cancelChild: async (homeId) => { cancelled.push(homeId); },
    });
    server.setTransport((message) => sent.push(message));
    await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: 1, clientCapabilities: { subagents: {} } },
    });
    const session = await store.create({ cwd: path.resolve('/tmp/project') });
    await server.handle({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/prompt',
        params: { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'q' }] },
    });

    // The ребёнок объявлен, и клиент знает его id.
    const announced = sent.find((message) => message.params?.update?.sessionUpdate === 'subagent_update');
    assert.ok(announced, 'the child must be announced');
    const childId = announced.params.update.sessionId;

    // The отмена ребёнка уходит к ребёнку, а не к родителю. The дом знает ребёнка по
    // `homeId` — его id в доме, а не id сессии протокола.
    await server.handle({
        jsonrpc: '2.0',
        method: 'session/cancel',
        params: { sessionId: childId },
    });
    assert.equal(cancelled.length, 1);
    assert.equal(cancelled[0], 'analyzer-1');
    // The родительская сессия жива: её отмена не была.
    assert.ok(await store.get(session.sessionId));
});
