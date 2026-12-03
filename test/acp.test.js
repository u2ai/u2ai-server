/**
 * @file test/acp.test.js
 * @module test/acp
 * @purpose The Agent Client Protocol of the package: the skeleton of the protocol, the
 *          stdio transport, the dispatcher and the profile of a system.
 *
 *   The tests hold the boundary of the protocol: what the client sends, what the agent
 *   answers, and what it never answers. The network is off — the guard of the package
 *   refuses every address outside the machine.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PassThrough } from 'node:stream';

import {
    ACP_ERROR,
    ACP_PROTOCOL_VERSION,
    ACP_SUPPORTED_VERSIONS,
    acpContentBlock,
    acpKindOf,
    acpPermissionKind,
    acpStopReasonOf,
    acpToolCallContent,
} from '../src/acp/protocol.js';
import { startAcpStdio } from '../src/acp/stdio.js';
import { createAcpServer } from '../src/acp/server.js';
import { createProfile, isProfile, checkProfile } from '../src/acp/profile.js';

/**
 * A profile of a system that answers a turn with a fixed answer.
 * @param {object} [over]
 * @returns {object}
 */
function profileOf(over = {}) {
    return createProfile({
        name: 'test',
        title: 'The test system',
        version: '1.0.0',
        tools: async () => [{
            name: 'read_file',
            description: 'Read a file.',
            parameters: { type: 'object', properties: { path: { type: 'string' } } },
            category: 'read',
        }],
        call: async (call) => ({ ok: true, output: `called ${call.name}`, summary: 'done', changes: [] }),
        ask: async () => ({ text: 'the answer', events: [] }),
        ...over,
    });
}

/**
 * A pair of streams and the lines the server writes into the output.
 * @returns {{ input: PassThrough, output: PassThrough, lines: object[] }}
 */
function streams() {
    const input = new PassThrough();
    const output = new PassThrough();
    const lines = [];
    output.on('data', (chunk) => {
        for (const line of String(chunk).split('\n')) {
            if (line.trim()) lines.push(JSON.parse(line));
        }
    });
    return { input, output, lines };
}

/**
 * Wait for a while, so the answer of the server has the time to come.
 * @param {number} ms
 * @returns {Promise<void>}
 */
function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * A store of sessions that answers the calls of the server.
 * @returns {object}
 */
function storeOf() {
    const sessions = new Map();
    let counter = 0;
    return {
        sessions,
        list: async () => [...sessions.values()].map((item) => ({
            sessionId: item.sessionId,
            cwd: item.cwd,
            title: item.title,
            updatedAt: item.updatedAt,
        })),
        get: async (id) => sessions.get(String(id)) ?? null,
        create: async (request) => {
            counter += 1;
            const sessionId = `sess_test_${counter}`;
            const session = {
                sessionId,
                cwd: request.cwd,
                title: '',
                updatedAt: new Date().toISOString(),
            };
            sessions.set(sessionId, session);
            return session;
        },
        remove: async (id) => { sessions.delete(String(id)); },
        close: async (id) => { sessions.delete(String(id)); },
        cancel: async (id) => { sessions.delete(String(id)); },
    };
}

test('the protocol speaks the first version', () => {
    assert.equal(ACP_PROTOCOL_VERSION, 1);
    assert.deepEqual(ACP_SUPPORTED_VERSIONS, [1]);
});

test('the kind of a tool call comes from the category of the tool', () => {
    assert.equal(acpKindOf('read'), 'read');
    assert.equal(acpKindOf('write'), 'edit');
    assert.equal(acpKindOf('exec'), 'execute');
    assert.equal(acpKindOf('something else'), 'other');
    assert.equal(acpKindOf(null), 'other');
});

test('the reason of the stop comes from the status of the run', () => {
    assert.equal(acpStopReasonOf('completed'), 'end_turn');
    assert.equal(acpStopReasonOf('cancelled'), 'cancelled');
    assert.equal(acpStopReasonOf('refused'), 'refusal');
    assert.equal(acpStopReasonOf('limit'), 'max_turn_requests');
});

test('the kind of a permission option comes from the decision of the house', () => {
    assert.equal(acpPermissionKind('yes'), 'allow_once');
    assert.equal(acpPermissionKind('always'), 'allow_always');
    assert.equal(acpPermissionKind('no'), 'reject_once');
    assert.equal(acpPermissionKind('abort'), 'reject_always');
});

test('the content of a message keeps its kind', () => {
    assert.deepEqual(acpContentBlock({ type: 'text', text: 'hi' }), { type: 'text', text: 'hi' });
    assert.deepEqual(
        acpContentBlock({ type: 'image', mimeType: 'image/png', data: 'AAAA' }),
        { type: 'image', mimeType: 'image/png', data: 'AAAA' },
    );
    assert.equal(acpContentBlock(null), null);
});

test('the content of a tool call is a content block', () => {
    assert.deepEqual(acpToolCallContent('done'), {
        type: 'content',
        content: { type: 'text', text: 'done' },
    });
});

test('a profile must have the name, the tools, the call and the answer', () => {
    assert.equal(isProfile(profileOf()), true);
    assert.equal(isProfile(null), false);
    const checked = checkProfile({ name: 'x' });
    assert.equal(checked.ok, false);
    assert.match(checked.error, /tools/);
});

test('a profile without the answer to a turn is refused', () => {
    assert.throws(() => createProfile({ name: 'x', tools: async () => [], call: async () => ({}) }), /ask/);
});

test('the server answers initialize with the version and the capabilities', async () => {
    const server = createAcpServer({ profile: profileOf(), sessions: storeOf() });
    const answer = await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true } } },
    });
    assert.equal(answer.result.protocolVersion, 1);
    assert.equal(answer.result.agentInfo.name, 'test');
    assert.equal(answer.result.agentInfo.title, 'The test system');
    assert.equal(answer.result.agentCapabilities.loadSession, false);
    assert.equal(answer.result.agentCapabilities.promptCapabilities.image, true);
    assert.deepEqual(answer.result.authMethods, []);
});

test('a client that asks for the second version is answered with the first', async () => {
    const server = createAcpServer({ profile: profileOf(), sessions: storeOf() });
    const answer = await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: 2 },
    });
    assert.equal(answer.result.protocolVersion, 1);
    assert.equal(answer.result._meta['u2ai/requestedProtocolVersion'], 2);
});

test('the server keeps the capabilities the client announced', async () => {
    const server = createAcpServer({ profile: profileOf(), sessions: storeOf() });
    await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: 1, clientCapabilities: { terminal: true, fs: { readTextFile: true } } },
    });
    assert.equal(server.capabilities().terminal, true);
    assert.equal(server.capabilities().fs.readTextFile, true);
    assert.equal(server.capabilities().fs.writeTextFile, undefined);
});

test('an unknown method is refused and the server stays alive', async () => {
    const server = createAcpServer({ profile: profileOf(), sessions: storeOf() });
    const answer = await server.handle({ jsonrpc: '2.0', id: 7, method: 'nope' });
    assert.equal(answer.error.code, ACP_ERROR.methodNotFound);
    const alive = await server.handle({ jsonrpc: '2.0', id: 8, method: 'ping' });
    assert.deepEqual(alive.result, {});
});

test('a notification never gets an answer', async () => {
    const server = createAcpServer({ profile: profileOf(), sessions: storeOf() });
    const answer = await server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(answer, null);
});

test('a session is opened and listed', async () => {
    const server = createAcpServer({ profile: profileOf(), sessions: storeOf() });
    const opened = await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/new',
        params: { cwd: '/tmp/project', mcpServers: [] },
    });
    assert.match(opened.result.sessionId, /^sess_test_/);
    const list = await server.handle({ jsonrpc: '2.0', id: 2, method: 'session/list' });
    assert.equal(list.result.sessions.length, 1);
    assert.equal(list.result.sessions[0].cwd, '/tmp/project');
});

test('an unknown session is refused with the code of the protocol', async () => {
    const server = createAcpServer({ profile: profileOf(), sessions: storeOf() });
    const answer = await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/close',
        params: { sessionId: 'sess_nothing' },
    });
    assert.equal(answer.error.code, ACP_ERROR.unknownSession);
});

test('a message that is not an object is refused', async () => {
    const server = createAcpServer({ profile: profileOf(), sessions: storeOf() });
    const answer = await server.handle('not a message');
    assert.equal(answer.error.code, ACP_ERROR.invalidRequest);
});

test('the transport answers a line with a line', async () => {
    const { input, output, lines } = streams();
    const server = createAcpServer({ profile: profileOf(), sessions: storeOf() });
    const handle = startAcpStdio({ server, input, output });
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`);
    await wait(60);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].id, 1);
    assert.deepEqual(lines[0].result, {});
    handle.close();
});

test('the transport writes nothing for a notification', async () => {
    const { input, output, lines } = streams();
    const server = createAcpServer({ profile: profileOf(), sessions: storeOf() });
    const handle = startAcpStdio({ server, input, output });
    input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    await wait(60);
    assert.equal(lines.length, 0);
    handle.close();
});

test('the transport survives a broken line', async () => {
    const { input, output, lines } = streams();
    const server = createAcpServer({ profile: profileOf(), sessions: storeOf() });
    const handle = startAcpStdio({ server, input, output });
    input.write('{not json}\n');
    await wait(60);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].error.code, ACP_ERROR.parse);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`);
    await wait(60);
    assert.equal(lines.length, 2);
    assert.equal(lines[1].id, 2);
    handle.close();
});
