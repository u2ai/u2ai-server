/**
 * @file test/agent.test.js
 * @module test/agent
 * @purpose The agent behind the bus: the answer of the model, the tools of the run, the
 *          chat, the pictures, and the end of every run.
 */

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createServerAgent } from '../src/server/agent.js';
import { createHub } from '../src/server/u2ai.js';

const TOKEN = 'secret-token';

// The runs sign the house of the project: the root of the tests is a temporary directory,
// and the package directory stays clean.
const ROOT = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-agent-'));

after(async () => {
    await rm(ROOT, { recursive: true, force: true });
});

/**
 * A response of the model in the shape of the Responses API.
 * @param {string} text
 * @returns {object}
 */
function answerOf(text) {
    return {
        id: 'resp_1',
        status: 'completed',
        model: 'test-model',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
        output_text: text,
        usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 },
    };
}

/**
 * A call of the model: the answer, and the tools it asks for.
 * @param {string} text
 * @param {Array<{ name: string, arguments?: object }>} [calls]
 * @returns {object}
 */
function rawWithCalls(text, calls = []) {
    const output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }];
    for (const [index, call] of calls.entries()) {
        output.push({
            type: 'function_call',
            id: `fc_${index}`,
            call_id: `call_${index}`,
            name: call.name,
            arguments: JSON.stringify(call.arguments ?? {}),
        });
    }
    return {
        id: 'resp_1',
        status: 'completed',
        model: 'test-model',
        output,
        output_text: text,
        usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 },
    };
}

/**
 * A client of the API that answers by a list of the answers.
 * @param {object[]} answers the raw answers, one per request
 * @returns {object}
 */
function fakeClient(answers) {
    const calls = [];
    return {
        calls,
        responses: {
            /**
             * @param {object} params
             * @returns {Promise<object>}
             */
            async create(params) {
                const index = calls.length;
                calls.push(params);
                const raw = answers[Math.min(index, answers.length - 1)];
                if (typeof params.onEvent === 'function') {
                    params.onEvent({ type: 'text.delta', text: raw.output_text ?? '' });
                }
                return raw;
            },
        },
    };
}

/**
 * A hub that keeps the events of the runs and the calls of the tools.
 * @param {{ answers?: object[] }} [options]
 * @returns {object}
 */
function fakeHub({ answers = [] } = {}) {
    const events = [];
    const tools = [];
    const finished = [];
    const inputs = [];
    return {
        events,
        tools,
        finished,
        inputs,
        /**
         * @param {string} runId
         * @param {object} event
         * @returns {void}
         */
        publish(runId, event) { events.push({ runId, ...event }); },
        /**
         * @param {string} runId
         * @param {string} name
         * @param {object} args
         * @returns {Promise<object>}
         */
        async runTool(runId, name, args) {
            tools.push({ runId, name, args });
            const answer = answers[Math.min(tools.length - 1, answers.length - 1)] ?? {};
            return {
                ok: true,
                output: answer.output ?? '',
                summary: answer.summary ?? 'done',
                changes: answer.changes ?? [],
                error: null,
            };
        },
        /**
         * @param {string} runId
         * @param {string} status
         * @param {number} [exitCode]
         * @returns {void}
         */
        finish(runId, status, exitCode = 0) { finished.push({ runId, status, exitCode }); },
        /**
         * @param {string} runId
         * @returns {Promise<string|null>}
         */
        async waitInput(runId) {
            inputs.push(runId);
            return null;
        },
    };
}

/**
 * A run and a frame of a client.
 * @param {object} [frame]
 * @returns {{ run: object, frame: object }}
 */
function runOf(frame = {}) {
    return {
        run: { id: 'run-1', cwd: '', controller: new AbortController() },
        frame: { type: 'start', command: 'ask', prompt: 'the question', ...frame },
    };
}

/**
 * The events of one type.
 * @param {object} hub
 * @param {string} type
 * @returns {object[]}
 */
function eventsOf(hub, type) {
    return hub.events.filter((event) => event.type === type);
}

test('the agent answers a question and finishes the run', async () => {
    const hub = fakeHub();
    const client = fakeClient([answerOf('the answer')]);
    const agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: ROOT });
    const { run, frame } = runOf();
    await agent.start(run, frame);

    assert.equal(eventsOf(hub, 'text.delta').length, 1);
    assert.equal(eventsOf(hub, 'text.delta')[0].text, 'the answer');
    assert.equal(eventsOf(hub, 'text.done')[0].text, 'the answer');
    assert.equal(eventsOf(hub, 'response.done')[0].usage.input, 12);
    assert.deepEqual(hub.finished, [{ runId: 'run-1', status: 'completed', exitCode: 0 }]);
});

test('the question of a client asks the model without the tools', async () => {
    const hub = fakeHub();
    const client = fakeClient([answerOf('the answer')]);
    const agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: ROOT });
    const { run, frame } = runOf();
    await agent.start(run, frame);

    assert.equal(client.calls.length, 1);
    assert.equal(client.calls[0].tools, null);
    assert.equal(client.calls[0].stream, true);
    assert.equal(client.calls[0].model, 'test-model');
    // The gateway switches of the model: the reasoning text and the strict schema are on.
    assert.equal(client.calls[0].includeReasoning, true);
    assert.equal(client.calls[0].structuredOutputs, true);
    // No tools — no tool choice.
    assert.equal(client.calls[0].toolChoice, null);
    assert.equal(client.calls[0].parallelToolCalls, null);
});

test('a run with tools asks the model for the tool choice and parallel calls', async () => {
    const hub = fakeHub({ answers: [{ output: 'ok' }] });
    const client = fakeClient([
        rawWithCalls('', [{ name: 'read_file', arguments: { path: 'notes.md' } }]),
        answerOf('done'),
    ]);
    const agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: ROOT });
    const { run, frame } = runOf({ command: 'run', prompt: 'read the file' });
    await agent.start(run, frame);

    assert.equal(client.calls[0].toolChoice, 'auto');
    assert.equal(client.calls[0].parallelToolCalls, true);
    assert.equal(client.calls[0].includeReasoning, true);
    assert.equal(client.calls[0].structuredOutputs, true);
});

test('the model of the frame wins over the model of the house', async () => {
    // The editor names the model the user chose: the model of the agent and the model
    // of the completion are two different things.
    const hub = fakeHub();
    const client = fakeClient([answerOf('the answer')]);
    const agent = createServerAgent({ hub, config: { model: 'house-model' }, client, root: ROOT });
    const { run, frame } = runOf({ model: 'chosen-model' });
    await agent.start(run, frame);

    assert.equal(client.calls[0].model, 'chosen-model');
});

test('the attachments of the client travel with the question', async () => {
    const hub = fakeHub();
    const client = fakeClient([answerOf('the answer')]);
    const agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: ROOT });
    const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64',
    );
    const { run, frame } = runOf({
        images: [{ name: 'pixel.png', mime: 'image/png', data: png.toString('base64') }],
        files: [{ name: 'notes.md', mime: 'text/plain', data: Buffer.from('# hello').toString('base64') }],
    });
    await agent.start(run, frame);

    const content = client.calls[0].input[0].content;
    // The picture goes as an image: the model sees it.
    const image = content.find((part) => part.type === 'input_image');
    assert.ok(image, 'the picture must travel as an image');
    assert.match(image.image_url, /^data:image\/png;base64,/);
    // The text goes as text. The question carries the attachments **and** the card of the
    // project — the model has to see both.
    const text = content.filter((part) => part.type === 'input_text');
    assert.ok(text.length >= 2, 'the question and the attachment travel as text');
    const said = text.map((part) => part.text).join('\n');
    assert.match(said, /notes\.md/);
    assert.match(said, /# hello/);
});

test('the tools of the run go through the hub', async () => {
    const hub = fakeHub({ answers: [{ output: 'the content of the file', summary: 'read 1 file' }] });
    const client = fakeClient([
        rawWithCalls('', [{ name: 'read_file', arguments: { path: 'notes.md' } }]),
        answerOf('the file says hello'),
    ]);
    const agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: ROOT });
    const { run, frame } = runOf({ command: 'run', prompt: 'read the file' });
    await agent.start(run, frame);

    assert.equal(hub.tools.length, 1);
    assert.equal(hub.tools[0].name, 'read_file');
    assert.deepEqual(hub.tools[0].args, { path: 'notes.md' });
    // The события вызова инструмента зовутся как в протоколе: `tool.call.start` и
    // `tool.call.done`.
    assert.equal(eventsOf(hub, 'tool.call.start')[0].name, 'read_file');
    assert.equal(eventsOf(hub, 'tool.call.done')[0].ok, true);
    assert.equal(eventsOf(hub, 'tool.call.done')[0].summary, 'read 1 file');
    assert.equal(eventsOf(hub, 'text.done')[0].text, 'the file says hello');
    assert.equal(hub.finished[0].status, 'completed');
});

test('the run carries the catalogue of the installed skills', async () => {
    const skill = path.join(ROOT, '.agents', 'skills', 'oil-ui');
    await mkdir(skill, { recursive: true });
    await writeFile(
        path.join(skill, 'SKILL.md'),
        '---\nname: oil-ui\ndescription: UI design workflow.\n---\nChoose a direction.',
        'utf8',
    );
    const hub = fakeHub();
    const client = fakeClient([answerOf('done')]);
    const agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: ROOT });
    const { run, frame } = runOf({ command: 'run', prompt: 'polish the interface' });
    await agent.start(run, frame);
    assert.match(client.calls[0].instructions, /oil-ui/);
    assert.match(client.calls[0].instructions, /read_skill/);
});

test('the answer of a tool goes back to the model', async () => {
    const hub = fakeHub({ answers: [{ output: 'the content of the file' }] });
    const client = fakeClient([
        rawWithCalls('', [{ name: 'read_file', arguments: { path: 'notes.md' } }]),
        answerOf('done'),
    ]);
    const agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: ROOT });
    const { run, frame } = runOf({ command: 'run', prompt: 'read the file' });
    await agent.start(run, frame);

    const second = client.calls[1];
    const output = second.input.find((item) => item.type === 'function_call_output');
    assert.equal(output.output, 'the content of the file');
    // The `function_call_output` answers the id of the API (`call_…`), not the item id
    // (`fc_…`): the gateway pairs the answer with the call by `call_id` only.
    assert.equal(output.call_id, 'call_0');
    const call = second.input.find((item) => item.type === 'function_call');
    assert.equal(call.call_id, 'call_0');
});

test('a client may ask for no tools at all', async () => {
    const hub = fakeHub();
    const client = fakeClient([answerOf('the answer')]);
    const agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: ROOT });
    const { run, frame } = runOf({ command: 'run', prompt: 'the task', noTools: true });
    await agent.start(run, frame);

    assert.equal(client.calls[0].tools, null);
    assert.equal(hub.tools.length, 0);
});

test('the pictures are refused with a clear warning', async () => {
    const hub = fakeHub();
    const client = fakeClient([answerOf('never used')]);
    const agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: ROOT });
    const { run, frame } = runOf({ command: 'image', prompt: 'a cat' });
    await agent.start(run, frame);

    assert.equal(eventsOf(hub, 'warning').length, 1);
    assert.match(eventsOf(hub, 'warning')[0].message, /does not generate pictures/);
    assert.equal(hub.finished[0].status, 'failed');
    assert.equal(client.calls.length, 0);
});

test('a failure of the model is an event, not a crash', async () => {
    const hub = fakeHub();
    const client = {
        responses: {
            async create() { throw new Error('the host is down'); },
        },
    };
    const agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: ROOT });
    const { run, frame } = runOf();
    await agent.start(run, frame);

    assert.equal(eventsOf(hub, 'error').length, 1);
    assert.match(eventsOf(hub, 'error')[0].message, /the host is down/);
    assert.equal(hub.finished[0].status, 'failed');
});

test('a run that exhausts its turn limit is incomplete, not completed', async () => {
    const hub = fakeHub();
    const client = fakeClient([rawWithCalls('', [{ name: 'read_file', arguments: { path: 'a.txt' } }])]);
    const agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: ROOT });
    const { run, frame } = runOf({ command: 'run', prompt: 'do work', maxTurns: 1 });
    await agent.start(run, frame);
    assert.equal(hub.finished.at(-1).status, 'incomplete');
    const log = await readFile(path.join(ROOT, '.ai', 'logs', run.id, 'answer.md'), 'utf8');
    assert.match(log, /статус: incomplete/);
});

test('a disconnected invocation does not finish a waiting or resumed run', async () => {
    for (const resumed of [false, true]) {
        const hub = fakeHub();
        let started;
        const waiting = new Promise((resolve) => { started = resolve; });
        const client = { responses: { async create(params) {
            started();
            return new Promise((resolve, reject) => {
                params.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
            });
        } } };
        const agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: ROOT });
        const { run, frame } = runOf();
        run.status = 'running';
        const work = agent.start(run, frame);
        await waiting;
        run.status = 'waiting';
        run.controller.abort();
        if (resumed) {
            run.status = 'running';
            run.controller = new AbortController();
        }
        await work;
        assert.equal(hub.finished.length, 0);
    }
});

test('a bus run resumes after disconnect and delivers its answer to the new socket', async () => {
    let notifyStarted;
    const started = new Promise((resolve) => { notifyStarted = resolve; });
    let calls = 0;
    const client = { responses: { async create(params) {
        calls += 1;
        if (calls > 1) return answerOf('resumed answer');
        notifyStarted();
        return new Promise((resolve, reject) => {
            params.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
    } } };
    let agent;
    const hub = createHub({ token: TOKEN, onStart: (run, frame) => agent.start(run, frame) });
    agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: ROOT });
    const oldFrames = [];
    const old = hub.connect({ send: (frame) => oldFrames.push(frame), close() {} });
    await hub.receive(old, { type: 'hello', role: 'client', token: TOKEN });
    await hub.receive(old, { type: 'start', command: 'ask', prompt: 'test' });
    await started;
    const id = oldFrames.find((frame) => frame.type === 'run.started').run.id;
    hub.disconnect(old);
    const frames = [];
    const next = hub.connect({ send: (frame) => frames.push(frame), close() {} });
    await hub.receive(next, { type: 'hello', role: 'client', token: TOKEN });
    await hub.receive(next, { type: 'resume', runId: id });
    for (let i = 0; i < 1000 && !frames.some((frame) => frame.type === 'run.ended'); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(frames.find((frame) => frame.type === 'run.ended')?.status, 'completed');
    assert.ok(frames.some((frame) => frame.type === 'run.event' && frame.event.text === 'resumed answer'));
    assert.equal(calls, 2);
});

test('the agent answers the runs of the clients of the bus', async () => {
    const client = fakeClient([answerOf('the answer')]);
    let agent = null;
    const hub = createHub({
        token: TOKEN,
        onStart: (run, frame) => agent.start(run, frame),
    });
    agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: ROOT });

    const frames = [];
    const socket = hub.connect({ send: (frame) => frames.push(frame), close: () => {} });
    await hub.receive(socket, { type: 'hello', role: 'client', token: TOKEN });
    await hub.receive(socket, { type: 'start', command: 'ask', prompt: 'the question' });
    // The run goes on its own thread: the test waits for its end instead of guessing how
    // long it takes — a fixed pause fails as soon as the machine is busy.
    for (let waited = 0; waited < 5000; waited += 5) {
        if (frames.some((frame) => frame.type === 'run.ended')) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
    }

    const events = frames.filter((frame) => frame.type === 'run.event').map((frame) => frame.event);
    assert.ok(events.some((event) => event.type === 'text.delta' && event.text === 'the answer'));
    assert.ok(events.some((event) => event.type === 'response.done'));
    const ended = frames.find((frame) => frame.type === 'run.ended');
    assert.equal(ended.status, 'completed');
});

test('steering with an image reaches the next model request without cancelling the run', async () => {
    let release;
    let started;
    const firstStarted = new Promise((resolve) => { started = resolve; });
    const calls = [];
    const modelClient = { responses: { async create(params) {
        calls.push(params);
        if (calls.length === 1) {
            started();
            await new Promise((resolve) => { release = resolve; });
            return answerOf('first answer');
        }
        return answerOf('steered answer');
    } } };
    let agent;
    const hub = createHub({ token: TOKEN, onStart: (run, frame) => agent.start(run, frame) });
    agent = createServerAgent({ hub, config: { model: 'test-model' }, client: modelClient, root: ROOT });
    const frames = [];
    const socket = hub.connect({ send: (frame) => frames.push(frame), close() {} });
    await hub.receive(socket, { type: 'hello', role: 'client', token: TOKEN });
    await hub.receive(socket, { type: 'start', command: 'run', prompt: 'original task', noTools: true });
    await firstStarted;
    const id = frames.find((frame) => frame.type === 'run.started').run.id;
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aWQAAAAASUVORK5CYII=';
    await hub.receive(socket, { type: 'input', runId: id, text: 'inspect this', images: [{ name: 'pixel.png', mime: 'image/png', data: png }] });
    release();
    for (let i = 0; i < 1000 && !frames.some((frame) => frame.type === 'run.ended'); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(frames.find((frame) => frame.type === 'run.ended')?.status, 'completed');
    assert.equal(calls.length, 2);
    const input = JSON.stringify(calls[1].input);
    assert.match(input, /original task/);
    assert.match(input, /inspect this/);
    assert.match(input, /data:image\/png;base64/);
});

test('the run signs the house of the project: the state and the contract', async () => {
    const hub = fakeHub({
        answers: [{ output: 'written', summary: 'wrote 1 file', changes: [{ op: 'create', path: 'notes.md' }] }],
    });
    const client = fakeClient([
        rawWithCalls('', [{ name: 'write_ready', arguments: {} }]),
        rawWithCalls('', [{ name: 'write_file', arguments: { path: 'notes.md' } }]),
        answerOf('the file is written'),
    ]);
    const agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: ROOT });
    const { run, frame } = runOf({ command: 'run', prompt: 'write the file' });
    await agent.start(run, frame);

    const state = JSON.parse(await readFile(path.join(ROOT, '.ai', 'tmp', 'run-1', 'run.json'), 'utf8'));
    assert.equal(state.status, 'completed');
    assert.deepEqual(state.changes, ['notes.md']);

    const manifest = JSON.parse(await readFile(path.join(ROOT, '.ai', 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.systems.server.artifacts.changes, ['notes.md']);
});

test('a turn that the network cut is asked again, and the run goes on', async () => {
    const hub = fakeHub();
    let calls = 0;
    const client = {
        responses: {
            /**
             * @param {object} params
             * @returns {Promise<object>}
             */
            async create(params) {
                calls += 1;
                if (calls === 1) {
                    // The gateway closed the stream in the middle of the thinking: nothing was
                    // executed, so the same turn may be asked again.
                    const error = new Error('Network error: terminated');
                    error.code = 'NETWORK_ERROR';
                    error.retryable = true;
                    throw error;
                }
                const raw = answerOf('the answer after the retry');
                params.onEvent?.({ type: 'text.delta', text: raw.output_text });
                return raw;
            },
        },
    };
    const agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: ROOT });
    const { run, frame } = runOf();
    await agent.start(run, frame);

    assert.equal(calls, 2, 'the turn must be asked again');
    const warnings = eventsOf(hub, 'warning');
    assert.ok(warnings.some((event) => /оборвала ход/.test(String(event.message))), 'the retry must be told to the bus');
    assert.equal(eventsOf(hub, 'text.done')[0].text, 'the answer after the retry');
    assert.deepEqual(hub.finished, [{ runId: 'run-1', status: 'completed', exitCode: 0 }]);
});

test('a refusal of the host is not asked again', async () => {
    const hub = fakeHub();
    let calls = 0;
    const client = {
        responses: {
            /**
             * @returns {Promise<object>}
             */
            async create() {
                calls += 1;
                const error = new Error('Spend cap exceeded');
                error.code = 'API_ERROR';
                error.status = 402;
                throw error;
            },
        },
    };
    const agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: ROOT });
    const { run, frame } = runOf();
    await agent.start(run, frame);

    assert.equal(calls, 1, 'a refusal must not be paid for twice');
    assert.notEqual(hub.finished[0]?.status, 'completed');
});

test('a request refused by its image format is asked again without the image, and the run goes on', async () => {
    const hub = fakeHub();
    let calls = 0;
    const received = [];
    const client = {
        responses: {
            /**
             * @param {object} params
             * @returns {Promise<object>}
             */
            async create(params) {
                calls += 1;
                received.push(JSON.parse(JSON.stringify(params.input)));
                if (calls === 1) {
                    const error = new Error('Invalid image: unsupported image format');
                    error.status = 400;
                    error.code = 'API_ERROR';
                    throw error;
                }
                const raw = answerOf('continued without the image');
                params.onEvent?.({ type: 'text.delta', text: raw.output_text });
                return raw;
            },
        },
    };
    const agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: ROOT });
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
    const { run, frame } = runOf({
        images: [{ name: 'pixel.png', mime: 'image/png', data: png.toString('base64') }],
    });
    await agent.start(run, frame);

    assert.equal(calls, 2, 'the turn is asked again without the attachment');
    assert.match(JSON.stringify(received[0]), /input_image/);
    assert.equal(JSON.stringify(received[1]).includes('input_image'), false);
    const warnings = eventsOf(hub, 'warning');
    assert.ok(warnings.some((event) => /request format/i.test(String(event.message))));
    assert.equal(eventsOf(hub, 'text.done')[0].text, 'continued without the image');
    assert.deepEqual(hub.finished, [{ runId: 'run-1', status: 'completed', exitCode: 0 }]);
});

test('a failed write is a reason to reconsider the approach, not to end the run', async () => {
    const hub = fakeHub();
    let writeAttempts = 0;
    hub.runTool = async (runId, name) => {
        if (name === 'write_ready') {
            return { ok: true, output: 'Write-ready.', summary: 'write gate opened', changes: [], error: null };
        }
        if (name === 'write_file') {
            writeAttempts += 1;
            if (writeAttempts === 1) {
                return {
                    ok: false,
                    output: '',
                    summary: '',
                    changes: [],
                    error: 'The file a.txt is not written: the text has 1 problem(s)',
                };
            }
            return {
                ok: true,
                output: 'wrote a.txt',
                summary: 'wrote a.txt',
                changes: [{ op: 'create', path: 'a.txt' }],
                error: null,
            };
        }
        return { ok: true, output: '', summary: '', changes: [], error: null };
    };
    const client = fakeClient([
        rawWithCalls('', [{ name: 'write_ready', arguments: {} }]),
        rawWithCalls('', [{ name: 'write_file', arguments: { path: 'a.txt', content: 'x' } }]),
        answerOf('I could not write the file'),
        rawWithCalls('', [{ name: 'write_file', arguments: { path: 'a.txt', content: 'x' } }]),
        answerOf('done'),
    ]);
    const agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: ROOT });
    const { run, frame } = runOf({ command: 'run', prompt: 'write the file' });
    await agent.start(run, frame);

    assert.equal(client.calls.length, 5, 'the model is asked again after it stops on a failed write');
    assert.equal(writeAttempts, 2, 'the write is tried again');
    const failedTurn = JSON.stringify(client.calls[2].input);
    assert.match(failedTurn, /reconsider/i);
    const reconsiderTurn = JSON.stringify(client.calls[3].input);
    assert.match(reconsiderTurn, /reconsider and try another way/i);
    assert.ok(eventsOf(hub, 'warning').some((event) => /reconsider/i.test(String(event.message))));
    assert.equal(eventsOf(hub, 'text.done')[0].text, 'done');
    assert.deepEqual(hub.finished, [{ runId: 'run-1', status: 'completed', exitCode: 0 }]);
});

test('a failed or empty answer of the model is not a completed run', async () => {
    const failed = {
        ...answerOf(''),
        status: 'failed',
        error: { code: 'server_error', message: 'the stream broke' },
        output: [],
        output_text: '',
    };
    const hub = fakeHub();
    const client = fakeClient([failed]);
    const agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: ROOT });
    const { run, frame } = runOf({ command: 'run', prompt: 'do the work' });
    await agent.start(run, frame);

    assert.equal(client.calls.length, 3, 'a failed answer is asked again');
    assert.ok(eventsOf(hub, 'warning').some((event) => /пригодного ответа/.test(String(event.message))));
    assert.equal(eventsOf(hub, 'error').length, 1);
    assert.match(eventsOf(hub, 'error')[0].message, /response failed: the stream broke/);
    assert.equal(hub.finished[0]?.status, 'failed');
    const log = await readFile(path.join(ROOT, '.ai', 'logs', run.id, 'answer.md'), 'utf8');
    assert.match(log, /- статус: failed/);
});

test('an empty completed answer with no calls is asked again before the run stops', async () => {
    const hub = fakeHub();
    let calls = 0;
    const client = {
        responses: {
            async create() {
                calls += 1;
                if (calls === 1) return { ...answerOf(''), output: [], output_text: '' };
                return answerOf('the real answer');
            },
        },
    };
    const agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: ROOT });
    const { run, frame } = runOf();
    await agent.start(run, frame);

    assert.equal(calls, 2);
    assert.equal(eventsOf(hub, 'text.done')[0].text, 'the real answer');
    assert.equal(hub.finished[0]?.status, 'completed');
});

test('a final answer without tools counts as a turn in the log', async () => {
    const hub = fakeHub();
    const client = fakeClient([answerOf('the whole answer')]);
    const agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: ROOT });
    const { run, frame } = runOf();
    await agent.start(run, frame);
    const log = await readFile(path.join(ROOT, '.ai', 'logs', run.id, 'answer.md'), 'utf8');
    assert.match(log, /- ходов: 1/);
});
