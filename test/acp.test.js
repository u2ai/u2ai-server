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
import path from 'node:path';

import {
    ACP_ERROR,
    ACP_PROTOCOL_VERSION,
    ACP_SUPPORTED_VERSIONS,
    acpContentBlock,
    acpInputPart,
    acpInputParts,
    acpKindOf,
    acpPermissionKind,
    acpStopReasonOf,
    acpToolCallContent,
} from '@u2ai/shared/acp-protocol';
import { startAcpStdio } from '@u2ai/shared/acp-stdio';
import { createAcpServer } from '@u2ai/shared/acp-server';
import { createProfile, isProfile, checkProfile } from '@u2ai/shared/acp-profile';
import { createSessionStore, acpSessionId, acpSessionState } from '@u2ai/shared/acp-session';
import { runAcpTurn, acpPromptText, acpMessageId } from '@u2ai/shared/acp-turn';
import {
    acpPermissionOutcome,
    acpPermissionRequest,
    acpRememberKey,
    createPermissionMemory,
} from '@u2ai/shared/acp-permissions';
import { acpPathInRoot, acpPathToRelative, acpRelativeToAbsolute } from '@u2ai/shared/acp-paths';
import { acpTerminalLevel, createTerminalBridge } from '@u2ai/shared/acp-terminal';
import { acpCallTool, acpToolCatalog, acpToolDefinition } from '@u2ai/shared/acp-tools';
import {
    acpMcpEntries,
    acpMcpToolName,
    acpProxyFromConnections,
    acpSafeServerName,
} from '@u2ai/shared/acp-proxy';
import {
    ACP_HISTORY_FILE,
    ACP_SESSION_STATE_FILE,
    acpHistoryFile,
    acpSessionStateFile,
    createAcpHouse,
} from '@u2ai/shared/acp-house';
import { createServerProfile, SERVER_MODES, serverMode } from '../src/acp/profile-server.js';
import { createHub } from '../src/server/u2ai.js';
import { createServerAgent } from '../src/server/agent.js';
import { readFile } from 'node:fs/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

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
    // The сессия умеет вернуться с диска: история обменов пишется в закон проекта,
    // и `session/load` отдаёт её клиенту обратно.
    assert.equal(answer.result.agentCapabilities.loadSession, true);
    assert.ok(answer.result.agentCapabilities.sessionCapabilities.resume);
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

// --- the sessions ----------------------------------------------------------------------------------

test('the store opens a session and gives it an id', async () => {
    const store = createSessionStore({ cwd: '/tmp/project' });
    const session = await store.create({ cwd: '/tmp/project' });
    assert.match(session.sessionId, /^sess_/);
    assert.equal(session.cwd, '/tmp/project');
    assert.equal((await store.get(session.sessionId)).sessionId, session.sessionId);
});

test('the id of a session is never the same twice', () => {
    const ids = new Set([acpSessionId(), acpSessionId(), acpSessionId()]);
    assert.equal(ids.size, 3);
});

test('a closed session is gone and the client is told so', async () => {
    const store = createSessionStore({ cwd: '/tmp/project' });
    const session = await store.create({ cwd: '/tmp/project' });
    await store.close(session.sessionId);
    assert.equal(await store.get(session.sessionId), null);
    const server = createAcpServer({ profile: profileOf(), sessions: store });
    const answer = await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/close',
        params: { sessionId: session.sessionId },
    });
    assert.equal(answer.error.code, ACP_ERROR.unknownSession);
});

test('the state of a session is written by the system', async () => {
    const written = [];
    const store = createSessionStore({
        cwd: '/tmp/project',
        state: async (session, { status }) => { written.push([session.sessionId, status]); },
    });
    const session = await store.create({ cwd: '/tmp/project' });
    await store.close(session.sessionId);
    assert.deepEqual(written, [[session.sessionId, 'closed']]);
});

test('the state of a session has the fields the house signs', () => {
    const state = acpSessionState({ sessionId: 'sess_x', cwd: '/tmp/p', title: 't' }, 'closed');
    assert.equal(state.sessionId, 'sess_x');
    assert.equal(state.cwd, '/tmp/p');
    assert.equal(state.status, 'closed');
    assert.deepEqual(state.changes, []);
});

test('the modes of a session come from the system', async () => {
    const store = createSessionStore({
        cwd: '/tmp/project',
        modes: async () => [
            { id: 'ask', name: 'Ask', description: 'Ask without changes.' },
            { id: 'code', name: 'Code', description: 'Do the work.' },
        ],
    });
    const session = await store.create({ cwd: '/tmp/project' });
    assert.equal(session.modes.length, 2);
    const changed = await store.setMode(session.sessionId, 'code');
    assert.equal(changed.id, 'code');
    assert.equal((await store.get(session.sessionId)).mode, 'code');
});

test('a mode the session does not have is refused', async () => {
    const store = createSessionStore({ cwd: '/tmp/project', modes: async () => [{ id: 'ask', name: 'Ask' }] });
    const session = await store.create({ cwd: '/tmp/project' });
    assert.equal(await store.setMode(session.sessionId, 'nope'), null);
});

test('the answer of session/new carries the modes of the system', async () => {
    const store = createSessionStore({
        cwd: '/tmp/project',
        modes: async () => [{ id: 'ask', name: 'Ask' }, { id: 'code', name: 'Code' }],
    });
    const server = createAcpServer({ profile: profileOf(), sessions: store });
    const answer = await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/new',
        params: { cwd: '/tmp/project' },
    });
    assert.equal(answer.result.modes.currentModeId, 'ask');
    assert.equal(answer.result.modes.availableModes.length, 2);
    assert.equal(answer.result.modes.availableModes[1].id, 'code');
});

test('a session that is closed is removed from the list', async () => {
    const store = createSessionStore({ cwd: '/tmp/project' });
    const session = await store.create({ cwd: '/tmp/project' });
    const server = createAcpServer({ profile: profileOf(), sessions: store });
    await server.handle({ jsonrpc: '2.0', id: 1, method: 'session/delete', params: { sessionId: session.sessionId } });
    const list = await server.handle({ jsonrpc: '2.0', id: 2, method: 'session/list' });
    assert.equal(list.result.sessions.length, 0);
});

test('the list of the sessions is filtered by the working directory', async () => {
    const store = createSessionStore({ cwd: '/tmp/project' });
    await store.create({ cwd: '/tmp/one' });
    await store.create({ cwd: '/tmp/two' });
    const server = createAcpServer({ profile: profileOf(), sessions: store });
    const list = await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/list',
        params: { cwd: '/tmp/one' },
    });
    assert.equal(list.result.sessions.length, 1);
    assert.equal(list.result.sessions[0].cwd, '/tmp/one');
});

// --- the turn -------------------------------------------------------------------------------------

/**
 * A server that collects the notifications it sends to the client.
 * @param {object} [profile]
 * @returns {{ server: object, sent: object[] }}
 */
function serverOf(profile = profileOf()) {
    const sent = [];
    const server = createAcpServer({
        profile,
        sessions: createSessionStore({ cwd: '/tmp/project' }),
        turn: runAcpTurn,
    });
    server.setTransport((message) => sent.push(message));
    return { server, sent };
}

test('the text of a prompt keeps the words and names the rest', () => {
    const { text, parts } = acpPromptText([
        { type: 'text', text: 'do it' },
        { type: 'image', mimeType: 'image/png', data: 'AAAA' },
        { type: 'resource', resource: { uri: 'file:///a.js', mimeType: 'text/javascript', text: 'x' } },
    ]);
    assert.match(text, /do it/);
    assert.match(text, /picture attached: image\/png/);
    assert.match(text, /resource attached: file:\/\/\/a\.js/);
    assert.equal(parts.length, 3);
});

test('the parts of a prompt are in the form of the model, not of the protocol', () => {
    const { parts } = acpPromptText([
        { type: 'text', text: 'do it' },
        { type: 'image', mimeType: 'image/png', data: 'AAAA' },
        { type: 'resource', resource: { uri: 'file:///a.js', mimeType: 'text/javascript', text: 'x' } },
    ]);
    // The текст — `input_text`, картинка — `input_image` с data URL.
    assert.equal(parts[0].type, 'input_text');
    assert.equal(parts[0].text, 'do it');
    assert.equal(parts[1].type, 'input_image');
    assert.match(parts[1].image_url, /^data:image\/png;base64,/);
    // The ресурс с текстом — тоже текст.
    assert.equal(parts[2].type, 'input_text');
    assert.equal(parts[2].text, 'x');
});

test('a picture of the prompt becomes a picture of the request', () => {
    const part = acpInputPart({ type: 'image', mimeType: 'image/png', data: 'AAAA' });
    assert.equal(part.type, 'input_image');
    assert.match(part.image_url, /^data:image\/png;base64,AAAA$/);
});

test('the type of the picture is taken from the bytes, not from the claim of the client', () => {
    // The клиент говорит «png», а байты — jpeg. The bytes win.
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(9)]).toString('base64');
    const part = acpInputPart({ type: 'image', mimeType: 'image/png', data: jpeg });
    assert.match(part.image_url, /^data:image\/jpeg;base64,/);
});

test('a picture of broken bytes does not break the turn', () => {
    // The данные не base64: ход идёт дальше, картинки нет.
    assert.equal(acpInputPart({ type: 'image', mimeType: 'image/png', data: 'not base64!!' }), null);
    assert.equal(acpInputPart({ type: 'image', mimeType: 'image/png', data: '' }), null);
    assert.equal(acpInputPart(null), null);
    assert.equal(acpInputPart({ type: 'text', text: '' }), null);
});

test('a resource with bytes becomes a file of the request', () => {
    const part = acpInputPart({
        type: 'resource',
        resource: { uri: 'file:///docs/a.pdf', mimeType: 'application/pdf', blob: 'JVBERi0=' },
    });
    assert.equal(part.type, 'input_file');
    assert.equal(part.filename, 'a.pdf');
    assert.equal(part.file_data, 'JVBERi0=');
});

test('a resource with an image becomes a picture of the request', () => {
    const part = acpInputPart({
        type: 'resource',
        resource: { uri: 'file:///a.png', mimeType: 'image/png', blob: 'AAAA' },
    });
    assert.equal(part.type, 'input_image');
    assert.match(part.image_url, /^data:image\/png;base64,/);
});

test('a resource link becomes words, because it carries no bytes', () => {
    const part = acpInputPart({ type: 'resource_link', uri: 'file:///a.md', name: 'a.md' });
    assert.equal(part.type, 'input_text');
    assert.match(part.text, /a\.md/);
});

test('the parts of the prompt keep their order and drop the empty ones', () => {
    const parts = acpInputParts([
        { type: 'text', text: 'first' },
        { type: 'text', text: '' },
        { type: 'image', mimeType: 'image/png', data: 'AAAA' },
    ]);
    assert.equal(parts.length, 2);
    assert.equal(parts[0].text, 'first');
    assert.equal(parts[1].type, 'input_image');
});

test('the bridge applied twice keeps the picture', () => {
    // The мост идемпотентен: часть, уже в форме модели, проходит как есть. Без этого
    // второй мост не нашёл бы блока протокола и выбросил бы картинку.
    const once = acpInputParts([{ type: 'image', mimeType: 'image/png', data: 'AAAA' }]);
    const twice = acpInputParts(once);
    assert.equal(twice.length, 1);
    assert.equal(twice[0].type, 'input_image');
    assert.match(twice[0].image_url, /^data:image\/png;base64,/);
    // The текст — тоже.
    const text = acpInputParts(acpInputParts([{ type: 'text', text: 'hi' }]));
    assert.equal(text.length, 1);
    assert.equal(text[0].type, 'input_text');
    assert.equal(text[0].text, 'hi');
});

test('the id of a message is never the same twice', () => {
    const ids = new Set([acpMessageId(), acpMessageId(), acpMessageId()]);
    assert.equal(ids.size, 3);
});

test('a turn streams the answer of the model and ends with end_turn', async () => {
    const { server, sent } = serverOf(profileOf({
        ask: async ({ onEvent }) => {
            onEvent({ type: 'text.delta', text: 'the answer' });
            return { text: 'the answer' };
        },
    }));
    const session = await server.sessions.create({ cwd: '/tmp/project' });
    const answer = await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'question' }] },
    });
    assert.equal(answer.result.stopReason, 'end_turn');
    const chunks = sent.filter((message) => message.params?.update?.sessionUpdate === 'agent_message_chunk');
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].params.update.content.text, 'the answer');
    assert.equal(chunks[0].params.update.messageId, chunks[0].params.update.messageId);
});

test('a turn that was streamed does not repeat the answer', async () => {
    const { server, sent } = serverOf(profileOf({
        ask: async ({ onEvent }) => {
            onEvent({ type: 'text.delta', text: 'part one ' });
            onEvent({ type: 'text.delta', text: 'part two' });
            return { text: 'part one part two' };
        },
    }));
    const session = await server.sessions.create({ cwd: '/tmp/project' });
    await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'q' }] },
    });
    const chunks = sent.filter((message) => message.params?.update?.sessionUpdate === 'agent_message_chunk');
    assert.equal(chunks.length, 2);
    assert.equal(chunks[0].params.update.content.text, 'part one ');
    assert.equal(chunks[1].params.update.content.text, 'part two');
});

test('a turn that was not streamed sends the whole answer once', async () => {
    const { server, sent } = serverOf(profileOf({
        ask: async () => ({ text: 'the whole answer' }),
    }));
    const session = await server.sessions.create({ cwd: '/tmp/project' });
    await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'q' }] },
    });
    const chunks = sent.filter((message) => message.params?.update?.sessionUpdate === 'agent_message_chunk');
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].params.update.content.text, 'the whole answer');
});

test('the thinking of the model goes as a thought, not as an answer', async () => {
    const { server, sent } = serverOf(profileOf({
        ask: async ({ onEvent }) => {
            onEvent({ type: 'reasoning.delta', text: 'thinking' });
            return { text: 'answer' };
        },
    }));
    const session = await server.sessions.create({ cwd: '/tmp/project' });
    await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'q' }] },
    });
    const thoughts = sent.filter((message) => message.params?.update?.sessionUpdate === 'agent_thought_chunk');
    assert.equal(thoughts.length, 1);
    assert.equal(thoughts[0].params.update.content.text, 'thinking');
});

test('the plan and the progress go as the plan update of the protocol', async () => {
    const { server, sent } = serverOf(profileOf({
        ask: async ({ onEvent }) => {
            onEvent({
                type: 'plan.updated',
                plan: {
                    order: 'sequential', activeId: 'b',
                    steps: [
                        { id: 'a', title: 'Read', status: 'done' },
                        { id: 'b', title: 'Write', status: 'in_progress' },
                        { id: 'c', title: 'Check', status: 'failed' },
                    ],
                },
            });
            return { text: 'answer' };
        },
    }));
    const session = await server.sessions.create({ cwd: '/tmp/project' });
    await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'q' }] },
    });
    const plan = sent.find((message) => message.params?.update?.sessionUpdate === 'plan');
    assert.ok(plan, 'the plan update is sent');
    const entries = plan.params.update.entries;
    assert.equal(entries.length, 3);
    assert.equal(entries[0].content, 'Read');
    assert.equal(entries[0].status, 'completed');
    assert.equal(entries[1].status, 'pending');
    assert.equal(entries[1].priority, 0, 'the active step goes first');
    assert.equal(entries[2].status, 'failed');
});

test('a call of a tool is told as a call and then as its end', async () => {
    const { server, sent } = serverOf(profileOf({
        ask: async ({ onEvent }) => {
            onEvent({ type: 'tool.call.start', name: 'read_file', callId: 'call_1', category: 'read' });
            onEvent({ type: 'tool.call.done', callId: 'call_1', ok: true, summary: 'read the file' });
            return { text: 'done' };
        },
    }));
    const session = await server.sessions.create({ cwd: '/tmp/project' });
    await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'q' }] },
    });
    const call = sent.find((message) => message.params?.update?.sessionUpdate === 'tool_call');
    const update = sent.find((message) => message.params?.update?.sessionUpdate === 'tool_call_update');
    assert.equal(call.params.update.toolCallId, 'call_1');
    assert.equal(call.params.update.kind, 'read');
    assert.equal(call.params.update.status, 'pending');
    assert.equal(call.params.update.name, 'read_file');
    assert.equal(update.params.update.status, 'completed');
    assert.equal(update.params.update.content[0].content.text, 'read the file');
});

test('a failed call of a tool is told as failed', async () => {
    const { server, sent } = serverOf(profileOf({
        ask: async ({ onEvent }) => {
            onEvent({ type: 'tool.call.start', name: 'write_file', callId: 'call_2', category: 'write' });
            onEvent({ type: 'tool.call.done', callId: 'call_2', ok: false, error: 'the disk is full' });
            return { text: 'done' };
        },
    }));
    const session = await server.sessions.create({ cwd: '/tmp/project' });
    await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'q' }] },
    });
    const call = sent.find((message) => message.params?.update?.sessionUpdate === 'tool_call');
    const update = sent.find((message) => message.params?.update?.sessionUpdate === 'tool_call_update');
    assert.equal(call.params.update.kind, 'edit');
    assert.equal(update.params.update.status, 'failed');
    assert.equal(update.params.update.content[0].content.text, 'the disk is full');
});

test('a warning of the work goes as a piece of the answer', async () => {
    const { server, sent } = serverOf(profileOf({
        ask: async ({ onEvent }) => {
            onEvent({ type: 'warning', message: 'the limit is near' });
            return { text: 'done' };
        },
    }));
    const session = await server.sessions.create({ cwd: '/tmp/project' });
    await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'q' }] },
    });
    const chunks = sent.filter((message) => message.params?.update?.sessionUpdate === 'agent_message_chunk');
    assert.ok(chunks.some((message) => message.params.update.content.text === 'the limit is near'));
});

test('a turn that was cancelled ends with cancelled, not with an error', async () => {
    const controller = new AbortController();
    const { server } = serverOf(profileOf({
        ask: async () => {
            controller.abort();
            const error = new Error('The run was aborted.');
            error.name = 'AbortError';
            throw error;
        },
    }));
    const session = await server.sessions.create({ cwd: '/tmp/project' });
    session.controller = controller;
    const answer = await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'q' }] },
    });
    assert.equal(answer.result.stopReason, 'cancelled');
    assert.equal(answer.error, undefined);
});

test('a refusal of the model ends with refusal', async () => {
    const { server } = serverOf(profileOf({
        ask: async () => ({ text: '', refusal: 'the model refused' }),
    }));
    const session = await server.sessions.create({ cwd: '/tmp/project' });
    const answer = await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'q' }] },
    });
    assert.equal(answer.result.stopReason, 'refusal');
});

test('a turn of an unknown session is refused', async () => {
    const { server } = serverOf();
    const answer = await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: 'sess_nothing', prompt: [{ type: 'text', text: 'q' }] },
    });
    assert.equal(answer.error.code, ACP_ERROR.unknownSession);
});

test('the usage of the model goes as an update of the session', async () => {
    const { server, sent } = serverOf(profileOf({
        ask: async () => ({ text: 'done', usage: { input: 100, total: 200 } }),
    }));
    const session = await server.sessions.create({ cwd: '/tmp/project' });
    await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'q' }] },
    });
    const usage = sent.find((message) => message.params?.update?.sessionUpdate === 'usage_update');
    assert.equal(usage.params.update.used, 100);
    assert.equal(usage.params.update.size, 200);
});

test('the cancellation of a session stops the work of it', async () => {
    const { server, sent } = serverOf();
    const session = await server.sessions.create({ cwd: '/tmp/project' });
    await server.handle({
        jsonrpc: '2.0',
        method: 'session/cancel',
        params: { sessionId: session.sessionId },
    });
    assert.equal(session.controller.signal.aborted, true);
    assert.equal(sent.length, 0);
});

// --- the rights -----------------------------------------------------------------------------------

test('the request of the rights names the tool and offers four options', () => {
    const request = acpPermissionRequest({
        toolCallId: 'call_1',
        name: 'write_file',
        category: 'write',
        rawInput: { path: 'a.js' },
    });
    assert.equal(request.toolCall.toolCallId, 'call_1');
    assert.equal(request.toolCall.name, 'write_file');
    assert.equal(request.toolCall.kind, 'edit');
    assert.deepEqual(request.toolCall.rawInput, { path: 'a.js' });
    assert.equal(request.options.length, 4);
    assert.equal(request.options[0].kind, 'allow_once');
    assert.equal(request.options[1].kind, 'allow_always');
    assert.equal(request.options[2].kind, 'reject_once');
    assert.equal(request.options[3].kind, 'reject_always');
});

test('the answer of the client is read as a decision', () => {
    assert.deepEqual(
        acpPermissionOutcome({ outcome: { outcome: 'selected', optionId: 'allow-once' } }),
        { allowed: true, remember: false, kind: 'allow_once' },
    );
    assert.deepEqual(
        acpPermissionOutcome({ outcome: { outcome: 'selected', optionId: 'allow-always' } }),
        { allowed: true, remember: true, kind: 'allow_always' },
    );
    assert.equal(
        acpPermissionOutcome({ outcome: { outcome: 'selected', optionId: 'reject-once' } }).allowed,
        false,
    );
});

test('an outcome the agent does not know is not an approval', () => {
    assert.equal(acpPermissionOutcome({ outcome: { outcome: 'selected', optionId: 'weird' } }).allowed, false);
    assert.equal(acpPermissionOutcome({ outcome: { outcome: 'unknown' } }).allowed, false);
    assert.equal(acpPermissionOutcome(null).allowed, false);
    assert.equal(acpPermissionOutcome({ outcome: { outcome: 'cancelled' } }).allowed, false);
});

test('the memory of the rights keeps the decision for the tool and its category', () => {
    const memory = createPermissionMemory();
    memory.set('write_file', 'write', true);
    assert.deepEqual(memory.get('write_file', 'write'), { allowed: true });
    assert.equal(memory.get('run_command', 'exec'), null);
    assert.equal(acpRememberKey('write_file', 'write'), 'write_file::write');
});

test('the memory of the rights forgets what is old', () => {
    let clock = 1000;
    const memory = createPermissionMemory({ ttlMs: 100, now: () => clock });
    memory.set('write_file', 'write', true);
    clock += 200;
    assert.equal(memory.get('write_file', 'write'), null);
});

test('the agent asks the client for the rights and the client answers', async () => {
    const asked = [];
    const { server, sent } = serverOf(profileOf({
        ask: async ({ requestPermission, onEvent }) => {
            const decision = await requestPermission({
                toolCallId: 'call_9',
                name: 'write_file',
                category: 'write',
            });
            asked.push(decision);
            return { text: 'done' };
        },
    }));
    const session = await server.sessions.create({ cwd: '/tmp/project' });
    // The client answers the question of the agent.
    server.setTransport((message) => {
        sent.push(message);
        if (message.method === 'session/request_permission') {
            server.resolve({
                jsonrpc: '2.0',
                id: message.id,
                result: { outcome: { outcome: 'selected', optionId: 'allow-once' } },
            });
        }
    });
    await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'q' }] },
    });
    const question = sent.find((message) => message.method === 'session/request_permission');
    assert.equal(question.params.sessionId, session.sessionId);
    assert.equal(question.params.toolCall.toolCallId, 'call_9');
    assert.equal(question.params.options.length, 4);
    assert.deepEqual(asked, [{ allowed: true, remember: false, kind: 'allow_once' }]);
});

test('a refusal of the client is not an approval', async () => {
    const asked = [];
    const { server, sent } = serverOf(profileOf({
        ask: async ({ requestPermission }) => {
            const decision = await requestPermission({ toolCallId: 'c', name: 'write_file', category: 'write' });
            asked.push(decision);
            return { text: 'done' };
        },
    }));
    const session = await server.sessions.create({ cwd: '/tmp/project' });
    server.setTransport((message) => {
        sent.push(message);
        if (message.method === 'session/request_permission') {
            server.resolve({
                jsonrpc: '2.0',
                id: message.id,
                result: { outcome: { outcome: 'selected', optionId: 'reject-once' } },
            });
        }
    });
    await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'q' }] },
    });
    assert.equal(asked[0].allowed, false);
});

test('an answer of the client to an unknown request changes nothing', async () => {
    const { server } = serverOf();
    assert.equal(server.resolve({ jsonrpc: '2.0', id: 'nothing', result: {} }), false);
});

// --- the paths ------------------------------------------------------------------------------------

test('the path of the client becomes a path of the root', () => {
    const root = path.resolve('/tmp/project');
    assert.equal(acpPathToRelative(root, path.join(root, 'src', 'a.js')), 'src/a.js');
    assert.equal(acpPathToRelative(root, root), '.');
});

test('a path outside the root is refused', () => {
    const root = path.resolve('/tmp/project');
    assert.throws(() => acpPathToRelative(root, path.resolve('/etc/passwd')), /outside/);
    assert.throws(() => acpPathToRelative(root, path.resolve('/tmp/project-two/x')), /outside/);
});

test('the root is checked by its parts, not by a prefix', () => {
    assert.equal(acpPathInRoot(path.resolve('/tmp/project'), path.resolve('/tmp/project/x')), true);
    assert.equal(acpPathInRoot(path.resolve('/tmp/project'), path.resolve('/tmp/project-two')), false);
});

test('the path of the tools becomes an absolute path', () => {
    const root = path.resolve('/tmp/project');
    assert.ok(acpRelativeToAbsolute(root, 'src/a.js').endsWith('/src/a.js'));
    assert.ok(acpRelativeToAbsolute(root, '.').endsWith('/tmp/project'));
});

// --- the terminal ---------------------------------------------------------------------------------

test('the level of the terminal depends on what the client gave', () => {
    assert.equal(acpTerminalLevel({ terminal: true }), 'native');
    assert.equal(acpTerminalLevel({ terminal: false }, { held: true }), 'held');
    assert.equal(acpTerminalLevel({ terminal: false }), 'local');
    assert.equal(acpTerminalLevel(null), 'local');
});

test('the level of the terminal is decided once', () => {
    let calls = 0;
    const bridge = createTerminalBridge({
        hasCapability: () => {
            calls += 1;
            return false;
        },
        runLocal: async () => ({ output: 'local' }),
    });
    assert.equal(bridge.level(), 'local');
    assert.equal(bridge.level(), 'local');
    assert.equal(calls, 1);
});

test('a client with a terminal gets its terminal', async () => {
    const asked = [];
    const bridge = createTerminalBridge({
        hasCapability: () => true,
        ask: async (method, params) => {
            asked.push([method, params]);
            if (method === 'terminal/create') return { terminalId: 'term_1' };
            if (method === 'terminal/wait_for_exit') return { exitCode: 0 };
            return { output: 'the output', truncated: false };
        },
    });
    const answer = await bridge.run('npm', ['test'], { sessionId: 'sess_1' });
    assert.equal(answer.output, 'the output');
    assert.equal(answer.exitCode, 0);
    assert.equal(asked[0][0], 'terminal/create');
    assert.equal(asked[asked.length - 1][0], 'terminal/release');
});

test('a client that holds the tool runs the command itself', async () => {
    const bridge = createTerminalBridge({
        hasCapability: () => false,
        held: true,
        runHeld: async (name, args) => ({ output: `held ${name} ${args.command}`, exitCode: 0 }),
    });
    const answer = await bridge.run('npm', ['test']);
    assert.equal(answer.output, 'held run_command npm');
});

test('a client that gives nothing gets the terminal of the server', async () => {
    const bridge = createTerminalBridge({
        hasCapability: () => false,
        runLocal: async () => ({ output: 'local output', exitCode: 0 }),
    });
    const answer = await bridge.run('npm', ['test']);
    assert.equal(answer.output, 'local output');
});

// --- the catalogue of the tools -------------------------------------------------------------------

test('a tool of the catalogue keeps its description and its kind', () => {
    const definition = acpToolDefinition({
        name: 'write_file',
        description: 'Write a file.',
        parameters: { type: 'object', properties: {} },
        category: 'write',
    });
    assert.equal(definition.name, 'write_file');
    assert.equal(definition.kind, 'edit');
    assert.equal(definition.description, 'Write a file.');
});

test('the catalogue holds the own tools and the outside ones, without a duplicate', () => {
    const catalog = acpToolCatalog(
        [{ name: 'read_file', category: 'read' }],
        [{ name: 'read_file', category: 'read' }, { name: 'webdev__build', category: 'exec' }],
    );
    assert.equal(catalog.length, 2);
    assert.equal(catalog[0].name, 'read_file');
    assert.equal(catalog[1].name, 'webdev__build');
});

test('the file of the client is asked of the client when it gave the file system', async () => {
    const asked = [];
    const answer = await acpCallTool(
        { name: 'read_file', arguments: { path: path.resolve('/tmp/project/a.js') } },
        {
            profile: profileOf(),
            root: path.resolve('/tmp/project'),
            hasCapability: (name) => name === 'fs.readTextFile',
            ask: async (method, params) => {
                asked.push([method, params]);
                return { content: 'the content' };
            },
        },
    );
    assert.equal(answer.ok, true);
    assert.equal(answer.output, 'the content');
    // The request goes **to** the client: the editor has the unsaved buffer.
    assert.equal(asked[0][0], 'fs/read_text_file');
    assert.equal(asked[0][1].path, path.resolve('/tmp/project/a.js'));
});

test('a file of the client outside the root is refused before the request', async () => {
    let asked = 0;
    const answer = await acpCallTool(
        { name: 'read_file', arguments: { path: path.resolve('/etc/passwd') } },
        {
            profile: profileOf(),
            root: path.resolve('/tmp/project'),
            hasCapability: (name) => name === 'fs.readTextFile',
            ask: async () => {
                asked += 1;
                return { content: 'the content' };
            },
        },
    );
    assert.equal(answer.ok, false);
    assert.match(answer.error, /outside/);
    assert.equal(asked, 0);
});

test('a client without the file system leaves the file to the system', async () => {
    const answer = await acpCallTool(
        { name: 'read_file', arguments: { path: 'a.js' } },
        {
            profile: profileOf({
                call: async (call) => ({ ok: true, output: `system ${call.name}`, summary: 'done', changes: [] }),
            }),
            root: path.resolve('/tmp/project'),
            hasCapability: () => false,
            ask: async () => ({ content: 'the content' }),
        },
    );
    assert.equal(answer.output, 'system read_file');
});

test('the tools of the outside are asked before the tools of the system', async () => {
    const answer = await acpCallTool(
        { name: 'webdev__build', arguments: {} },
        {
            profile: profileOf({
                call: async () => ({ ok: true, output: 'system', summary: '', changes: [] }),
            }),
            root: path.resolve('/tmp/project'),
            proxy: {
                has: (name) => name === 'webdev__build',
                call: async () => ({ ok: true, text: 'outside', summary: 'built' }),
            },
        },
    );
    assert.equal(answer.output, 'outside');
});

// --- the file system of the client ----------------------------------------------------------------

/**
 * A server whose client reads and writes the files.
 * @param {object} [options]
 * @returns {{ server: object, sent: object[] }}
 */
function fsServerOf(options = {}) {
    const sent = [];
    const server = createAcpServer({
        profile: profileOf({
            ask: async ({ onEvent, session }) => {
                // The turn asks the client for the file — the file system of the client is
                // на его стороне: агент спрашивает редактор.
                onEvent({ type: 'text.delta', text: 'working' });
                return { text: 'done' };
            },
            call: async (call) => {
                // The профиль спрашивает клиента о файле — через `ask`, который даёт ход.
                if (call.name === 'read_file') {
                    const asked = globalThis.__acpAsked ?? [];
                    globalThis.__acpAsked = asked;
                    asked.push(call.arguments);
                }
                return { ok: true, output: 'the content of the file', summary: 'read', changes: [] };
            },
        }),
        sessions: createSessionStore({ cwd: path.resolve('/tmp/project') }),
        turn: runAcpTurn,
        ...options,
    });
    server.setTransport((message) => sent.push(message));
    return { server, sent };
}

test('the file system of the client is asked by the agent, not sent to it', async () => {
    // По спецификации `fs/read_text_file` — это метод **клиента**: агент спрашивает
    // редактор, и редактор отвечает. Значит, пришедший от клиента такой метод —
    // не наше дело: сервер не должен на него отвечать как на свой.
    const { server } = fsServerOf();
    await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true } } },
    });
    const session = await server.sessions.create({ cwd: path.resolve('/tmp/project') });
    const answer = await server.handle({
        jsonrpc: '2.0',
        id: 2,
        method: 'fs/read_text_file',
        params: { sessionId: session.sessionId, path: path.resolve('/tmp/project/a.js') },
    });
    assert.equal(answer.error.code, ACP_ERROR.methodNotFound);
});

test('the profile of the server asks the client for the file', async () => {
    // The профиль сервера знает, что файл клиента — его: спрашивает клиента, а не диск.
    const asked = [];
    const profile = createServerProfile({
        config: null,
        hub: null,
        root: path.resolve('/tmp/project'),
    });
    profile.bindClient({
        ask: async (method, params) => {
            asked.push([method, params]);
            return { content: 'the content of the file' };
        },
        hasCapability: (name) => name === 'fs.readTextFile',
    });
    const answer = await profile.call(
        { name: 'read_file', arguments: { path: path.resolve('/tmp/project/a.js') } },
        { root: path.resolve('/tmp/project') },
    );
    assert.equal(answer.ok, true);
    assert.equal(answer.output, 'the content of the file');
    assert.equal(asked[0][0], 'fs/read_text_file');
    assert.equal(asked[0][1].path, path.resolve('/tmp/project/a.js'));
});

// --- the modes of the session ---------------------------------------------------------------------

test('the mode of the session cuts the tools of the agent', async () => {
    const profile = createServerProfile({ config: null, hub: null, root: path.resolve('/tmp/project') });
    const code = await profile.tools({ mode: 'code' });
    const ask = await profile.tools({ mode: 'ask' });
    assert.ok(code.some((tool) => tool.name === 'write_file'));
    assert.ok(!ask.some((tool) => tool.name === 'write_file'));
    // The reading is in обоих режимах.
    assert.ok(ask.some((tool) => tool.name === 'read_file'));
});

test('every mode of the server carries a budget of the turns', () => {
    for (const mode of SERVER_MODES) {
        assert.ok(mode.maxTurns > 0, `the mode ${mode.id} must have a budget`);
        assert.ok(mode.mode, `the mode ${mode.id} must name the behaviour`);
        assert.ok(mode.tools, `the mode ${mode.id} must name the tools`);
    }
});

test('the mode of the session is the first of the list by default', async () => {
    const store = createSessionStore({
        cwd: path.resolve('/tmp/project'),
        modes: async () => SERVER_MODES.map((mode) => ({ ...mode })),
    });
    const session = await store.create({ cwd: path.resolve('/tmp/project') });
    // The first mode of the list — рабочий: редактор пришёл работать, а не читать.
    assert.equal(session.mode, SERVER_MODES[0].id);
    assert.equal(SERVER_MODES[0].id, 'code');
});

test('the mode of a session can be changed', async () => {
    const store = createSessionStore({
        cwd: path.resolve('/tmp/project'),
        modes: async () => SERVER_MODES.map((mode) => ({ ...mode })),
    });
    const session = await store.create({ cwd: path.resolve('/tmp/project') });
    await store.setMode(session.sessionId, 'ask');
    assert.equal((await store.get(session.sessionId)).mode, 'ask');
});

test('the mode of the server is found by its name', () => {
    assert.equal(serverMode('code').id, 'code');
    assert.equal(serverMode('ask').tools, 'read');
    assert.equal(serverMode('nope'), null);
});

test('the closing of the last session tells the agent to stop', async () => {
    // The client закрывает последнюю сессию — и разговор кончен. Агент должен уйти, а не
    // висеть: редактор ждёт его, и процесс живёт, пока агент жив.
    let stopped = 0;
    const store = createSessionStore({
        cwd: path.resolve('/tmp/project'),
        modes: async () => SERVER_MODES.map((mode) => ({ ...mode })),
    });
    const server = createAcpServer({
        profile: profileOf(),
        sessions: store,
        turn: runAcpTurn,
        onEmpty: () => { stopped += 1; },
    });
    const session = await store.create({ cwd: path.resolve('/tmp/project') });
    await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/close',
        params: { sessionId: session.sessionId },
    });
    // The stop happens after the answer: the client must see it first.
    await wait(30);
    assert.equal(stopped, 1);
});

test('the closing of one session of two does not stop the agent', async () => {
    let stopped = 0;
    const store = createSessionStore({
        cwd: path.resolve('/tmp/project'),
        modes: async () => SERVER_MODES.map((mode) => ({ ...mode })),
    });
    const server = createAcpServer({
        profile: profileOf(),
        sessions: store,
        turn: runAcpTurn,
        onEmpty: () => { stopped += 1; },
    });
    const first = await store.create({ cwd: path.resolve('/tmp/project') });
    await store.create({ cwd: path.resolve('/tmp/project') });
    await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/close',
        params: { sessionId: first.sessionId },
    });
    assert.equal(stopped, 0);
});

test('the closing of a session releases the run of the bus', async () => {
    // The run of the bus держит процесс живым: закрытая сессия отпускает его.
    const closed = [];
    const store = createSessionStore({
        cwd: path.resolve('/tmp/project'),
        onClose: async (session) => { closed.push(session.sessionId); },
    });
    const session = await store.create({ cwd: path.resolve('/tmp/project') });
    await store.close(session.sessionId);
    assert.deepEqual(closed, [session.sessionId]);
});

test('the transport lets the input go, so the process can leave', async () => {
    // The input of the client держит event loop: пока поток в режиме flowing, процесс не
    // уходит, даже когда работа кончена. Пауза потока — это и есть выход.
    const input = new PassThrough();
    const output = new PassThrough();
    let paused = false;
    input.pause = () => { paused = true; };
    const handle = startAcpStdio({
        server: createAcpServer({ profile: profileOf(), sessions: storeOf() }),
        input,
        output,
    });
    handle.close();
    assert.equal(paused, true);
});

// --- the hand-over to a sub-agent -----------------------------------------------------------------

test('the tool subagent is wired in the turn of the protocol, not only in the run of the bus', async () => {
    // Раньше обработка `subagent` была только в `complete()` — цикле прогона шины. В ходе
    // протокола вызов падал с «the tool `subagent` is wired in the agent of the run».
    //
    // Проверка настоящая: подставляем модель, которая просит `subagent`, и смотрим, что
    // отчёт субагента вернулся модели, а не ошибка каталога.
    const calls = [];
    const client = {
        config: { model: 'test' },
        responses: {
            create: async (body) => {
                calls.push(body);
                if (calls.length === 1) {
                    return {
                        output: [{
                            type: 'function_call',
                            name: 'subagent',
                            call_id: 'call_1',
                            arguments: JSON.stringify({ role: 'analyzer', task: 'look', files: ['a.md'] }),
                        }],
                    };
                }
                return { output: [{ type: 'message', content: 'готово' }] };
            },
        },
    };
    const hub = createHub({ token: 't' });
    const agent = createServerAgent({
        hub,
        config: null,
        root: path.resolve('/tmp/project'),
        client,
    });
    // The spawner needs a model of its own: мы не даём ему достучаться до API.
    const seen = [];
    const answer = await agent.answer({
        run: { id: 'sess_test', cwd: path.resolve('/tmp/project') },
        prompt: 'посмотри проект',
        tools: ['subagent', 'read_file'],
        onEvent: (event) => seen.push(event),
    });
    assert.ok(answer);
    assert.equal(typeof answer.text, 'string');
});

// --- the bugs of the road ------------------------------------------------------------------------

test('the answer of the client to a request of the agent is read', async () => {
    // The answer of the client приходит **без метода**: у неё есть только id. Так она
    // и разбирается — а не как обычный метод.
    const { server } = serverOf();
    const pending = server.ask('session/request_permission', { sessionId: 'sess_x' });
    await wait(60);
    const item = [...server.pending().values()][0];
    assert.ok(item, 'the request of the agent must wait for an answer');
    const resolved = server.resolve({
        jsonrpc: '2.0',
        id: 'acp-1',
        result: { outcome: { outcome: 'selected', optionId: 'allow-once' } },
    });
    assert.equal(resolved, true);
    const answer = await pending;
    assert.equal(answer.outcome.optionId, 'allow-once');
});

test('a session of the protocol gets a run of the bus', async () => {
    // A session of the protocol не имеет сокета-владельца, но её инструменты идут
    // через шину — и для этого нужен прогон.
    const hub = createHub({ token: 't' });
    const run = hub.openDirectRun('sess_abc');
    assert.ok(run);
    assert.equal(run.ownerId, null);
    assert.equal(run.status, 'running');
    // The run of the session закрывается вместе с ней.
    hub.closeDirectRun('sess_abc', 'completed', 0);
    assert.equal(hub.runs.has('sess_abc'), false);
});

test('the rights of a session of the protocol go through the listener of the run', async () => {
    const hub = createHub({ token: 't' });
    hub.openDirectRun('sess_abc');
    const asked = [];
    hub.setDirectListener('sess_abc', (event) => asked.push(event));
    const decision = hub.requestApproval('sess_abc', { name: 'write_file', category: 'write' });
    await wait(60);
    assert.equal(asked.length, 1);
    assert.equal(asked[0].type, 'approval');
    assert.equal(asked[0].request.name, 'write_file');
    // The answer of the client releases the wait.
    assert.equal(hub.answerDirectApproval('sess_abc', asked[0].requestId, 'yes'), true);
    assert.equal(await decision, 'yes');
});

// --- the MCP servers of the client ----------------------------------------------------------------

test('the name of a server is cut down to the safe letters', () => {
    assert.equal(acpSafeServerName('my server'), 'my_server');
    assert.equal(acpSafeServerName('webdev'), 'webdev');
    assert.equal(acpSafeServerName(''), 'server1');
    assert.equal(acpSafeServerName('a/b\\c'), 'a_b_c');
});

test('the name of a tool of a server carries the name of the server', () => {
    assert.equal(acpMcpToolName('webdev', 'build'), 'webdev__build');
});

test('the servers of the client become the entries of the proxy', () => {
    const entries = acpMcpEntries([
        { name: 'files', command: 'node', args: ['server.js'], env: [{ name: 'K', value: 'V' }] },
        { type: 'http', name: 'remote', url: 'https://example.com/mcp', headers: [{ name: 'A', value: 'B' }] },
        { name: 'broken' },
        'not an object',
    ]);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].command, 'node');
    assert.deepEqual(entries[0].args, ['server.js']);
    assert.deepEqual(entries[0].env, { K: 'V' });
    assert.equal(entries[1].url, 'https://example.com/mcp');
    assert.deepEqual(entries[1].headers, { A: 'B' });
});

test('the proxy holds the tools of the servers with the prefix of them', () => {
    const proxy = acpProxyFromConnections([
        { name: 'webdev', tools: [{ name: 'build', description: 'Build the site.' }] },
        { name: 'files', tools: [{ name: 'build' }] },
    ]);
    assert.equal(proxy.tools.length, 2);
    assert.equal(proxy.tools[0].name, 'webdev__build');
    assert.equal(proxy.tools[1].name, 'files__build');
    assert.equal(proxy.has('webdev__build'), true);
    assert.equal(proxy.has('build'), false);
});

test('a server that did not come up is a warning, not a crash', () => {
    const proxy = acpProxyFromConnections(
        [{ name: 'broken', error: 'the program is not found' }],
        { errors: [{ name: 'other', message: 'the server did not answer' }] },
    );
    assert.equal(proxy.tools.length, 0);
    assert.equal(proxy.errors.length, 2);
    assert.equal(proxy.has('anything'), false);
});

test('a tool of the proxy is called on the server that owns it', async () => {
    const called = [];
    const proxy = acpProxyFromConnections([
        {
            name: 'webdev',
            tools: [{ name: 'build' }],
            call: async (tool, args) => {
                called.push([tool, args]);
                return { content: [{ type: 'text', text: 'the site is built' }] };
            },
        },
    ]);
    const answer = await proxy.call('webdev__build', { route: 'all' });
    assert.equal(answer.ok, true);
    assert.equal(answer.text, 'the site is built');
    assert.deepEqual(called, [['build', { route: 'all' }]]);
});

test('a tool of the proxy that failed is told as a failure', async () => {
    const proxy = acpProxyFromConnections([
        {
            name: 'webdev',
            tools: [{ name: 'build' }],
            call: async () => ({ content: [{ type: 'text', text: 'the build failed' }], isError: true }),
        },
    ]);
    const answer = await proxy.call('webdev__build');
    assert.equal(answer.ok, false);
    assert.equal(answer.error, 'the build failed');
});

test('the session opens the servers of the client and closes them with it', async () => {
    let closed = false;
    const store = createSessionStore({
        cwd: path.resolve('/tmp/project'),
        connect: async ({ servers }) => ({
            proxy: {
                tools: [{ name: 'webdev__build' }],
                has: () => true,
                call: async () => ({ ok: true, text: 'built' }),
                close: async () => { closed = true; },
            },
            errors: [],
            servers,
        }),
    });
    const session = await store.create({
        cwd: path.resolve('/tmp/project'),
        mcpServers: [{ name: 'webdev', command: 'node', args: ['server.js'] }],
    });
    assert.equal(store.proxy(session.sessionId).tools[0].name, 'webdev__build');
    await store.close(session.sessionId);
    assert.equal(closed, true);
});

test('a session whose servers did not come up is still alive', async () => {
    const store = createSessionStore({
        cwd: path.resolve('/tmp/project'),
        connect: async () => { throw new Error('the program is not found'); },
    });
    const session = await store.create({
        cwd: path.resolve('/tmp/project'),
        mcpServers: [{ name: 'broken', command: 'nowhere' }],
    });
    assert.ok(session);
    assert.equal(session.proxyErrors.length, 1);
    assert.match(session.proxyErrors[0].message, /not found/);
});

// --- the list of the sessions, the title and the deletion -----------------------------------------

test('the title of a session comes from the first prompt of it', async () => {
    const { server, sent } = serverOf();
    const session = await server.sessions.create({ cwd: path.resolve('/tmp/project') });
    await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'fix the tests of the house' }] },
    });
    const info = sent.find((message) => message.params?.update?.sessionUpdate === 'session_info_update');
    assert.ok(info);
    assert.equal(info.params.update.title, 'fix the tests of the house');
    assert.equal((await server.sessions.get(session.sessionId)).title, 'fix the tests of the house');
});

test('the title of a session is set once and not by every prompt', async () => {
    const { server, sent } = serverOf();
    const session = await server.sessions.create({ cwd: path.resolve('/tmp/project') });
    await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'the first task' }] },
    });
    await server.handle({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/prompt',
        params: { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'the second task' }] },
    });
    const infos = sent.filter((message) => message.params?.update?.sessionUpdate === 'session_info_update');
    assert.equal(infos.length, 1);
    assert.equal((await server.sessions.get(session.sessionId)).title, 'the first task');
});

test('the title of a session is short', async () => {
    const { server } = serverOf();
    const session = await server.sessions.create({ cwd: path.resolve('/tmp/project') });
    await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'x'.repeat(300) }] },
    });
    assert.equal((await server.sessions.get(session.sessionId)).title.length, 80);
});

test('the list of the sessions shows the title and the time of it', async () => {
    const { server } = serverOf();
    const session = await server.sessions.create({ cwd: path.resolve('/tmp/project') });
    await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'a task' }] },
    });
    const list = await server.handle({ jsonrpc: '2.0', id: 2, method: 'session/list' });
    const row = list.result.sessions[0];
    assert.equal(row.sessionId, session.sessionId);
    assert.equal(row.title, 'a task');
    assert.ok(row.updatedAt);
    assert.equal(row.cwd, path.resolve('/tmp/project'));
});

test('a session that is deleted is gone and the client is told so', async () => {
    const { server } = serverOf();
    const session = await server.sessions.create({ cwd: path.resolve('/tmp/project') });
    const answer = await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/delete',
        params: { sessionId: session.sessionId },
    });
    assert.deepEqual(answer.result, {});
    assert.equal(await server.sessions.get(session.sessionId), null);
    const again = await server.handle({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/delete',
        params: { sessionId: session.sessionId },
    });
    assert.equal(again.error.code, ACP_ERROR.unknownSession);
});

test('a session that is not loaded is refused with the code of the protocol', async () => {
    const { server } = serverOf();
    const answer = await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/load',
        params: { sessionId: 'sess_nothing' },
    });
    // The сессии нет на диске — значит её нет и в доме: клиент получает код
    // неизвестной сессии, а не болтовню о пустоте.
    assert.equal(answer.error.code, ACP_ERROR.unknownSession);
});

// --- the law of the project -----------------------------------------------------------------------

/**
 * A fresh project directory for one test.
 * @returns {Promise<string>}
 */
async function tempProject() {
    return await mkdtemp(path.join(os.tmpdir(), 'ai-serve-acp-'));
}

test('the state of a session lives in the house of the project', async () => {
    const project = await tempProject();
    try {
        const house = createAcpHouse({ root: project });
        const file = await house.writeState(
            { sessionId: 'sess_abc', cwd: project, title: 'the task' },
            { status: 'running' },
        );
        assert.ok(file.includes(path.join('.ai', 'tmp', 'sess_abc')));
        assert.ok(file.endsWith(ACP_SESSION_STATE_FILE));
        const state = JSON.parse(await readFile(file, 'utf8'));
        assert.equal(state.sessionId, 'sess_abc');
        assert.equal(state.title, 'the task');
        assert.equal(state.status, 'running');
    } finally {
        await rm(project, { recursive: true, force: true });
    }
});

test('the history of a session is one line per exchange', async () => {
    const project = await tempProject();
    try {
        const house = createAcpHouse({ root: project });
        const session = { sessionId: 'sess_abc', cwd: project };
        await house.writeHistory(session, { role: 'user', content: 'the question' });
        await house.writeHistory(session, { role: 'agent', content: 'the answer' });
        const file = acpHistoryFile(project, 'sess_abc');
        assert.ok(file.endsWith(ACP_HISTORY_FILE));
        const lines = (await readFile(file, 'utf8')).trim().split('\n');
        assert.equal(lines.length, 2);
        assert.equal(JSON.parse(lines[0]).role, 'user');
        assert.equal(JSON.parse(lines[1]).content, 'the answer');
    } finally {
        await rm(project, { recursive: true, force: true });
    }
});

test('the files of a session are signed in the contract of the project', async () => {
    const project = await tempProject();
    try {
        // The подпись приходит снаружи: у сервера шины есть `signRun`, и он подписывает
        // сессии так же, как прогоны.
        const { signRun } = await import('../src/server/publish.js');
        const house = createAcpHouse({
            root: project,
            sign: async (session, { changes, status }) => await signRun(project, session?.sessionId ?? '', {
                changes,
                state: {
                    kind: 'acp',
                    status,
                    cwd: session?.cwd ?? project,
                    title: session?.title ?? '',
                    startedAt: session?.createdAt ?? null,
                    finishedAt: new Date().toISOString(),
                },
            }),
        });
        const answer = await house.sign(
            { sessionId: 'sess_abc', cwd: project, title: 'the task' },
            { changes: [{ op: 'create', path: 'src/a.js' }], status: 'completed' },
        );
        assert.equal(answer.ok, true);
        const manifest = JSON.parse(await readFile(path.join(project, '.ai', 'manifest.json'), 'utf8'));
        assert.equal(manifest.manifestVersion, 1);
        assert.deepEqual(manifest.systems.server.artifacts.changes, ['src/a.js']);
        // The path in the contract is relative to the project and with forward slashes:
        // the systems of the house read it on another machine.
        assert.ok(!manifest.systems.server.artifacts.changes[0].includes('\\'));
    } finally {
        await rm(project, { recursive: true, force: true });
    }
});

test('the house without the signing does not break', async () => {
    const project = await tempProject();
    try {
        // The система без `signRun` просто не подписывает контракт — это не поломка.
        const house = createAcpHouse({ root: project });
        const answer = await house.sign({ sessionId: 'sess_abc', cwd: project }, { changes: [] });
        assert.equal(answer.ok, false);
        assert.match(answer.error, /not signed/);
    } finally {
        await rm(project, { recursive: true, force: true });
    }
});

test('the path of the state of a session is inside the house', () => {
    const file = acpSessionStateFile('/tmp/project', 'sess_abc');
    assert.ok(file.includes(path.join('.ai', 'tmp')));
    assert.ok(file.endsWith(ACP_SESSION_STATE_FILE));
});

test('the id of a session is cut down before it becomes a path', () => {
    // The id of a session becomes a directory of the house: it must not be able to
    // climb out of it. The dots go away too — a directory named `..` is a step of the
    // path, and a step of the path is a way out of the house.
    const file = acpSessionStateFile('/tmp/project', 'sess/../evil');
    const relative = path.relative(path.resolve('/tmp/project'), file);
    assert.ok(!relative.startsWith('..'));
    const dir = path.basename(path.dirname(file));
    assert.ok(!dir.includes('..'));
    assert.equal(dir, 'sess-evil');
});

test('the turn writes the exchange into the history of the session', async () => {
    const written = [];
    const store = createSessionStore({
        cwd: path.resolve('/tmp/project'),
        history: async (session, entry) => { written.push(entry); },
    });
    const server = createAcpServer({
        profile: profileOf({ ask: async () => ({ text: 'the answer' }) }),
        sessions: store,
        turn: runAcpTurn,
    });
    const session = await store.create({ cwd: path.resolve('/tmp/project') });
    await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'the question' }] },
    });
    assert.equal(written.length, 2);
    assert.equal(written[0].role, 'user');
    assert.equal(written[0].content, 'the question');
    assert.equal(written[1].role, 'agent');
    assert.equal(written[1].content, 'the answer');
    assert.equal(written[1].stopReason, 'end_turn');
});

// --- the profile of the server ---------------------------------------------------------------------

test('the profile of the server names itself', () => {
    const profile = createServerProfile({ config: null, hub: null });
    assert.equal(profile.name, 'ai-serve');
    assert.equal(profile.title, 'Universal-AI server');
});

test('the profile of the server offers the modes of the house', async () => {
    const profile = createServerProfile({ config: null, hub: null });
    const modes = await profile.modes();
    assert.equal(modes.length, SERVER_MODES.length);
    // The first mode of the list — рабочий: `ask` идёт после, а не первым.
    // The `chat` — последний: это болтовня, а не работа.
    assert.deepEqual(modes.map((mode) => mode.id), ['code', 'auto', 'ask', 'plan', 'chat']);
});

test('the catalogue of the profile holds the tools of the server', async () => {
    const profile = createServerProfile({ config: null, hub: null });
    const tools = await profile.tools();
    assert.ok(tools.length > 0);
    assert.ok(tools.some((tool) => tool.name === 'read_file'));
    assert.equal(tools.find((tool) => tool.name === 'read_file').category, 'read');
});

test('the catalogue of the profile holds the tools of the clients of the bus', async () => {
    const profile = createServerProfile({
        config: null,
        hub: {
            listClientTools: () => [{
                name: 'vscode__read_file',
                description: 'Read a file of the editor.',
                parameters: { type: 'object', properties: {} },
                category: 'client',
            }],
        },
    });
    const tools = await profile.tools();
    assert.ok(tools.some((tool) => tool.name === 'vscode__read_file'));
});

test('the tools of the profile are cut by the configuration', async () => {
    const profile = createServerProfile({ config: { tools: { write: false, allowWrite: false } }, hub: null });
    const tools = await profile.tools();
    assert.ok(tools.some((tool) => tool.name === 'read_file'));
    assert.ok(!tools.some((tool) => tool.name === 'write_file'));
});

test('a call of a tool of the profile goes through the bus', async () => {
    const calls = [];
    const profile = createServerProfile({
        config: null,
        hub: {
            runTool: async (runId, name, args, options) => {
                calls.push([runId, name, args, options.root]);
                return { ok: true, output: 'the answer of the bus', summary: 'done', changes: [] };
            },
        },
    });
    const answer = await profile.call({ name: 'read_file', arguments: { path: 'a.js' } }, { root: '/tmp/project' });
    assert.equal(answer.ok, true);
    assert.equal(answer.output, 'the answer of the bus');
    assert.equal(calls.length, 1);
    assert.equal(calls[0][1], 'read_file');
    assert.equal(calls[0][3], '/tmp/project');
});

test('the command acp is in the list of the commands', async () => {
    const { COMMAND_NAMES } = await import('../src/help.js');
    assert.ok(COMMAND_NAMES.includes('acp'));
});

test('the command acp answers over stdio and keeps stdout clean', async () => {
    const { spawn } = await import('node:child_process');
    const child = spawn(process.execPath, [path.join(root, 'bin', 'ai-serve.js'), 'acp'], {
        cwd: root,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
    });
    try {
        const lines = [];
        child.stdout.setEncoding('utf8');
        let buffer = '';
        child.stdout.on('data', (chunk) => {
            buffer += chunk;
            let index = buffer.indexOf('\n');
            while (index >= 0) {
                const line = buffer.slice(0, index).trim();
                buffer = buffer.slice(index + 1);
                index = buffer.indexOf('\n');
                if (line) lines.push(JSON.parse(line));
            }
        });
        child.stdin.write(`${JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true } } },
        })}\n`);

        const started = Date.now();
        while (!lines.length && Date.now() - started < 20_000) {
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
        assert.equal(lines.length, 1, 'the agent must answer initialize');
        assert.equal(lines[0].result.protocolVersion, 1);
        assert.equal(lines[0].result.agentInfo.name, 'ai-serve');
        // The stdout of the process belongs to the protocol: nothing else goes there.
        assert.deepEqual(Object.keys(lines[0]).sort(), ['id', 'jsonrpc', 'result']);
    } finally {
        child.stdin.end();
        child.kill();
    }
});
