/**
 * @file test/agent-session.test.js
 * @module test/agent-session
 * @purpose The agent of the terminal: the session waits for the operator, a task becomes a
 *          run of the agent behind the bus, the dialog continues, and the rights are asked.
 *
 *   The difference between this session and the one-off `agent <task>` is the waiting:
 *   nothing is started until the operator types a line. So the first test is that the
 *   model is not asked at all while the session waits.
 *
 * @depends node:test, node:assert, cli/agent-session, cli/worker, tui/worker-client
 * @ai.tags test, agent, session, terminal
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { after } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createWorkerFrame, WORKER_FRAME } from '@u2ai/shared/cli-protocol';
import { createWorkerInput } from '../src/cli/worker.js';
import { createWorkerClient } from '../src/tui/worker-client.js';
import {
    SESSION_DEFAULT_APPROVE,
    SESSION_MODES,
    runAgentSession,
    sessionLine,
    decisionOf,
    sessionStartFrame,
} from '../src/cli/agent-session.js';
import { SESSION_GUIDE, SESSION_PROMPT } from '../src/help.js';

// The runs sign the house of the project: the root of the tests is a temporary directory,
// and the package directory stays clean.
const ROOT = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-session-'));

after(async () => {
    await rm(ROOT, { recursive: true, force: true });
});

/**
 * Wait until the function answers something.
 * @param {Function} read
 * @param {number} [ms]
 * @returns {Promise<*>}
 */
async function waitFor(read, ms = 8000) {
    const start = Date.now();
    for (;;) {
        const value = read();
        if (value) return value;
        if (Date.now() - start > ms) throw new Error('The test waited too long.');
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
}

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
 * A response of the model that asks for tools.
 * @param {string} text
 * @param {Array<{ name: string, arguments?: object }>} calls
 * @returns {object}
 */
function withCalls(text, calls) {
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
    return { ...answerOf(''), output, output_text: text };
}

/**
 * A client of the API that answers by a list. An item that is a function is asked for its
 * answer, so a test may hold a turn until it decides.
 * @param {Array<object|Function>} answers
 * @returns {object}
 */
function fakeClient(answers) {
    const calls = [];
    return {
        calls,
        responses: {
            async create(params) {
                const index = calls.length;
                calls.push(params);
                const item = answers[Math.min(index, answers.length - 1)];
                const raw = typeof item === 'function' ? await item(params) : item;
                if (typeof params.onEvent === 'function' && raw.output_text) {
                    params.onEvent({ type: 'text.delta', text: raw.output_text });
                }
                return raw;
            },
        },
    };
}

/**
 * The words of a request of the model, as one text.
 * @param {object} params
 * @returns {string}
 */
function textOf(params) {
    const input = Array.isArray(params?.input) ? params.input : [];
    return input.map((item) => (Array.isArray(item.content)
        ? item.content.map((part) => part?.text ?? '').join('\n')
        : JSON.stringify(item.output ?? item.arguments ?? ''))).join('\n');
}

/**
 * A session on the real hub, the real agent and a fake model.
 * @param {{ answers?: Array<object|Function>, approve?: string, model?: string|null }} [options]
 * @returns {object}
 */
function session({ answers = [], approve, model = null } = {}) {
    const frames = [];
    const events = [];
    const logs = [];
    const answered = new Set();
    const input = createWorkerInput({
        send: (frame) => frames.push(frame),
        stderr: { write() {} },
    });
    const client = fakeClient(answers);
    const done = runAgentSession({
        config: { model: 'house-model' },
        cwd: ROOT,
        input,
        client,
        send: (frame) => events.push(frame.event),
        ...(approve ? { approve } : {}),
        ...(model ? { model } : {}),
    });
    input.log = (text) => logs.push(String(text));
    return {
        frames,
        events,
        logs,
        client,
        done,
        input,
        of(type) {
            return events.filter((event) => event?.type === type);
        },
        /** The question of the worker that waits for the operator and is not answered yet. */
        pending(match = () => true) {
            return frames.find((frame) => frame.type === 'question' && !answered.has(frame.id) && match(frame)) ?? null;
        },
        /** Answer the oldest question that is not answered yet. */
        async answer(text, match = () => true) {
            const question = await waitFor(() => this.pending(match));
            answered.add(question.id);
            input.receive(createWorkerFrame(WORKER_FRAME.answer, { id: question.id, text }));
            return question;
        },
        /** Send a command of the shell. */
        command(name, extra = {}) {
            input.receive(createWorkerFrame(WORKER_FRAME.command, { name, ...extra }));
        },
    };
}

// --- the words of the operator -------------------------------------------------------------------

test('a line is a task unless it is a command of the session', () => {
    assert.deepEqual(sessionLine('fix the tests'), { kind: 'prompt', text: 'fix the tests' });
    assert.deepEqual(sessionLine('  /mode   plan  '), { kind: 'command', name: 'mode', value: 'plan' });
    assert.deepEqual(sessionLine('/MODEL test/model'), { kind: 'command', name: 'model', value: 'test/model' });
    assert.deepEqual(sessionLine('/exit'), { kind: 'command', name: 'quit', value: '' });
    // A slash word that is not a command is not a task: nothing runs on a typo.
    assert.deepEqual(sessionLine('/modee plan'), { kind: 'unknown', name: 'modee' });
    assert.deepEqual(sessionLine('   '), { kind: 'empty' });
});

test('a decision is read in English and in Russian, and a broken answer is no decision', () => {
    assert.equal(decisionOf('yes'), 'yes');
    assert.equal(decisionOf(' Да '), 'yes');
    assert.equal(decisionOf('always'), 'always');
    assert.equal(decisionOf('n'), 'no');
    assert.equal(decisionOf('abort'), 'abort');
    assert.equal(decisionOf('sure, go on'), null);
    assert.equal(decisionOf(''), null);
});

test('the frame of a task follows the modes of the server', () => {
    const ask = sessionStartFrame('what is this?', { cwd: '/work', mode: 'ask' });
    assert.equal(ask.type, 'start');
    assert.equal(ask.command, 'ask');
    assert.equal(ask.maxTurns, 8);
    assert.equal(ask.approve, SESSION_DEFAULT_APPROVE);
    assert.equal(ask.prompt, 'what is this?');
    assert.equal(ask.cwd, '/work');
    assert.equal(ask.model, undefined);

    const plan = sessionStartFrame('plan it', { mode: 'plan' });
    assert.equal(plan.command, 'ask');
    assert.equal(plan.maxTurns, 12);
    assert.match(plan.instructions, /plan of the work/);

    const code = sessionStartFrame('do it', { mode: 'code', model: 'test/model', approve: 'write' });
    assert.equal(code.command, 'run');
    assert.equal(code.maxTurns, 40);
    assert.equal(code.model, 'test/model');
    assert.equal(code.approve, 'write');
    assert.equal(code.noTools, undefined);

    // The chat has no tools at all, and its words come with the run.
    const chat = sessionStartFrame('hello', { mode: 'chat' });
    assert.equal(chat.command, 'run');
    assert.equal(chat.noTools, true);
    assert.equal(chat.maxTurns, 4);
    assert.match(chat.instructions, /no tools at all/);

    // A mode and rights that are not known are the default ones, never a refused frame.
    const unknown = sessionStartFrame('x', { mode: 'wizard', approve: 'everything' });
    assert.equal(unknown.command, 'run');
    assert.equal(unknown.approve, SESSION_DEFAULT_APPROVE);
    assert.deepEqual([...SESSION_MODES], ['code', 'auto', 'ask', 'plan', 'chat']);
});

// --- the waiting ---------------------------------------------------------------------------------

test('the session waits: no run and no request to the model until the first task', async () => {
    const h = session({ answers: [answerOf('the answer')] });

    const idle = await waitFor(() => h.pending());
    assert.equal(idle.kind, 'prompt');
    assert.equal(idle.question, SESSION_PROMPT);
    // Nothing has started: the model is not asked, and the dialog is empty.
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(h.client.calls.length, 0);
    assert.equal(h.of('session.prompt').length, 0);
    assert.equal(h.of('session.answer').length, 0);
    // The guide of the session is in the ordinary log of the worker.
    assert.ok(h.logs.includes(SESSION_GUIDE));

    h.command('abort', { reason: 'quit' });
    assert.equal(await h.done, 0);
});

test('a task becomes a run of the agent, and the session waits again', async () => {
    const h = session({ answers: [answerOf('src/index.js is the entry.')] });

    await h.answer('name the entry points');
    const done = await waitFor(() => h.of('session.answer')[0]);

    assert.equal(done.status, 'completed');
    assert.equal(done.text, 'src/index.js is the entry.');
    assert.equal(h.of('session.prompt')[0].text, 'name the entry points');
    assert.equal(h.client.calls.length, 1);
    assert.match(textOf(h.client.calls[0]), /name the entry points/);

    // The run is over: the operator line is the next task again.
    const idle = await waitFor(() => h.pending());
    assert.equal(idle.question, SESSION_PROMPT);
    h.command('abort', { reason: 'quit' });
    assert.equal(await h.done, 0);
});

test('the next task continues the dialog, and /new starts another one', async () => {
    const h = session({ answers: [answerOf('The entry is src/index.js.'), answerOf('It is written in JavaScript.'), answerOf('A new answer.')] });

    await h.answer('what is the entry?');
    await waitFor(() => h.of('session.answer').length >= 1);
    await h.answer('and in what language?');
    await waitFor(() => h.of('session.answer').length >= 2);

    // The second request of the model sees the first question and its answer.
    const second = textOf(h.client.calls[1]);
    assert.match(second, /what is the entry\?/);
    assert.match(second, /The entry is src\/index\.js\./);
    assert.match(second, /and in what language\?/);

    // A new dialog: the thread of the client is forgotten.
    await h.answer('/new');
    const reset = await waitFor(() => h.of('session.reset')[0]);
    assert.ok(reset);
    await h.answer('what is the entry?');
    await waitFor(() => h.of('session.answer').length >= 3);
    const third = textOf(h.client.calls[2]);
    assert.match(third, /what is the entry\?/);
    assert.doesNotMatch(third, /It is written in JavaScript\./);

    h.command('abort', { reason: 'quit' });
    assert.equal(await h.done, 0);
});

test('a command of the session changes the next run, and an unknown command runs nothing', async () => {
    const h = session({ answers: [answerOf('A plan.'), answerOf('unused')] });

    const asked = await h.answer('/modee plan');
    // The unknown command is answered with a note, and the session asks again.
    await waitFor(() => h.of('session.note').some((event) => /no command \/modee/.test(event.message)));
    assert.equal(h.client.calls.length, 0);
    assert.notEqual((await waitFor(() => h.pending())).id, asked.id);

    await h.answer('/mode plan');
    await h.answer('/model test/model');
    await h.answer('plan the work');
    await waitFor(() => h.of('session.answer').length >= 1);

    // A plan asks and does not run: the model has no tools, and one turn is enough.
    assert.equal(h.client.calls.length, 1);
    assert.equal(h.client.calls[0].tools, null);
    assert.equal(h.client.calls[0].model, 'test/model');
    assert.equal(h.of('session.answer')[0].status, 'completed');

    h.command('abort', { reason: 'quit' });
    assert.equal(await h.done, 0);
});

// --- the rights ----------------------------------------------------------------------------------

test('a write asks the operator, and a refusal reaches the model', async () => {
    const h = session({ answers: [
        withCalls('', [{ name: 'write_ready', arguments: {} }]),
        withCalls('', [{ name: 'write_file', arguments: { path: 'refused.txt', content: 'hello' } }]),
        answerOf('I could not write it.'),
    ] });

    await h.answer('write refused.txt');
    const question = await h.answer('no', (frame) => frame.question !== SESSION_PROMPT);
    assert.match(question.question, /Allow write_file \(write\)\?/);

    await waitFor(() => h.of('session.answer').length >= 1);
    // The model is told that the tool was not allowed.
    assert.match(textOf(h.client.calls[2]), /write_file was not allowed/);
    await assert.rejects(readFile(path.join(ROOT, 'refused.txt')));

    h.command('abort', { reason: 'quit' });
    assert.equal(await h.done, 0);
});

test('"always" remembers the tool for the session, and the reading never asks', async () => {
    const h = session({ answers: [
        withCalls('', [{ name: 'write_ready', arguments: {} }]),
        withCalls('', [
            { name: 'write_file', arguments: { path: 'notes.txt', content: 'one' } },
            { name: 'write_file', arguments: { path: 'notes.txt', content: 'two' } },
        ]),
        answerOf('Written twice.'),
    ] });

    await h.answer('write notes.txt twice');
    const question = await h.answer('always', (frame) => frame.question !== SESSION_PROMPT);
    assert.match(question.question, /Allow write_file/);

    // The second write of the same run does not ask: the right was given for the session.
    await waitFor(() => h.of('session.answer').length >= 1);
    const questions = h.frames.filter((frame) => frame.type === 'question' && frame.question !== SESSION_PROMPT);
    assert.equal(questions.length, 1);
    assert.equal(await readFile(path.join(ROOT, 'notes.txt'), 'utf8'), 'two');
    // The gate turn, the write turn and the answer turn.
    assert.equal(h.client.calls.length, 3);

    h.command('abort', { reason: 'quit' });
    assert.equal(await h.done, 0);
});

test('a read goes free, and /approve ask makes it ask', async () => {
    const h = session({ answers: [
        withCalls('', [{ name: 'read_file', arguments: { path: 'README.md' } }]),
        answerOf('It says hello.'),
        withCalls('', [{ name: 'read_file', arguments: { path: 'README.md' } }]),
        answerOf('It says hello.'),
    ] });
    await writeFile(path.join(ROOT, 'README.md'), 'hello\n', 'utf8');

    // The rights of the session: the reading goes free.
    await h.answer('read README.md');
    await waitFor(() => h.of('session.answer').length >= 1);
    assert.equal(h.frames.filter((frame) => frame.type === 'question' && frame.question !== SESSION_PROMPT).length, 0);
    // The model saw the file: the answer of the tool is in the second request.
    assert.match(textOf(h.client.calls[1]), /hello/);

    // The strictest rights: every tool asks, and a word that is not a decision refuses.
    await h.answer('/approve ask');
    await h.answer('read README.md again');
    const question = await h.answer('sure', (frame) => frame.question !== SESSION_PROMPT);
    assert.match(question.question, /Allow read_file \(read\)\?/);
    await waitFor(() => h.of('session.answer').length >= 2);
    assert.match(textOf(h.client.calls[3]), /read_file was not allowed/);
    assert.ok(h.of('session.note').some((event) => /Not a decision/.test(event.message)));

    h.command('abort', { reason: 'quit' });
    assert.equal(await h.done, 0);
});

// --- the interrupt and the quit ------------------------------------------------------------------

/**
 * A turn the test holds: the model answers when the test says so, and a cancelled run
 * ends the wait as the network would.
 * @returns {{ answer: Function, release: Function }}
 */
function heldTurn() {
    let release = () => {};
    let asked = null;
    const answer = (params) => new Promise((resolve, reject) => {
        params.signal?.addEventListener('abort', () => {
            const error = new Error('The run was aborted.');
            error.name = 'AbortError';
            reject(error);
        }, { once: true });
        asked = params;
        release = () => resolve(answerOf('Released.'));
    });
    return { answer, release: () => release(), asked: () => asked };
}

test('Ctrl+C stops the run and the session goes on waiting', async () => {
    const turn = heldTurn();
    const h = session({ answers: [turn.answer, answerOf('unused')] });

    await h.answer('a long work');
    await waitFor(() => turn.asked());
    assert.equal(h.frames.filter((frame) => frame.type === 'status' && frame.status === 'working').length, 1);

    // The interrupt of the operator: no reason on the frame.
    h.command('abort');
    const stopped = await waitFor(() => h.of('session.answer')[0]);
    assert.equal(stopped.status, 'cancelled');

    // The session is alive: the operator line is the next task again.
    const idle = await waitFor(() => h.pending());
    assert.equal(idle.question, SESSION_PROMPT);
    assert.equal(h.frames.filter((frame) => frame.type === 'status' && frame.status === 'idle').length, 2);

    h.command('abort', { reason: 'quit' });
    assert.equal(await h.done, 0);
});

test('/quit during a run stops the run and leaves the session', async () => {
    const turn = heldTurn();
    const h = session({ answers: [turn.answer, answerOf('unused')] });
    await h.answer('a task');
    await waitFor(() => turn.asked());

    h.command('abort', { reason: 'quit' });
    assert.equal(await h.done, 0);
    // The run was stopped, and the session did not ask again.
    assert.equal(h.of('session.answer')[0]?.status, 'cancelled');
    assert.equal(h.frames.filter((frame) => frame.type === 'question').length, 1);
});

test('the session ends when the shell that owns the operator channel is gone', async () => {
    const h = session({ answers: [answerOf('unused')] });
    await waitFor(() => h.pending());
    h.input.close();
    assert.equal(await h.done, 0);
});

test('a line typed while the agent works is taken when the run ends', async () => {
    const turn = heldTurn();
    const h = session({ answers: [turn.answer, answerOf('Second.')] });

    await h.answer('the first task');
    await waitFor(() => turn.asked());
    // There is no question to answer while the run goes on: the shell sends the line as
    // steering, and the session reads it when the run ends.
    h.input.receive(createWorkerFrame(WORKER_FRAME.input, { text: 'the second task' }));
    turn.release();
    await waitFor(() => h.of('session.answer').length >= 2);

    assert.equal(h.of('session.answer')[0].text, 'Released.');
    assert.equal(h.of('session.answer')[1].text, 'Second.');
    assert.match(textOf(h.client.calls[1]), /the second task/);
    assert.equal(h.client.calls.length, 2);

    h.command('abort', { reason: 'quit' });
    assert.equal(await h.done, 0);
});

// --- the real worker -----------------------------------------------------------------------------

test('the worker of the shell opens the session and waits for the first task', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-session-home-'));
    const frames = [];
    const client = createWorkerClient({
        args: ['agent'],
        cwd: ROOT,
        env: { ...process.env, AI_SERVE_HOME: home },
        onFrame: (frame) => frames.push(frame),
    });
    try {
        const idle = await waitFor(() => frames.find((frame) => frame.type === 'question'));
        assert.equal(idle.question, SESSION_PROMPT);
        assert.equal(frames[0].type, 'ready');

        // Nothing runs: no prompt was given to the dashboard, no run ended.
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.equal(frames.some((frame) => frame.type === 'event' && frame.event?.type === 'session.prompt'), false);
        assert.equal(frames.some((frame) => frame.type === 'status' && frame.status === 'working'), false);

        // The quit of the shell ends the session, and the worker leaves cleanly.
        client.send(WORKER_FRAME.command, { name: 'abort', target: null, reason: 'quit' });
        const exit = await client.finished;
        assert.equal(exit.code, 0);
        assert.equal(frames.at(-1).type, 'result');
        assert.equal(frames.at(-1).code, 0);
    } finally {
        client.close();
        await rm(home, { recursive: true, force: true });
    }
});

test('the run of the session leaves the house of the project as every run of the bus does', async () => {
    const h = session({ answers: [
        withCalls('', [{ name: 'write_ready', arguments: {} }]),
        withCalls('', [{ name: 'write_file', arguments: { path: 'made.txt', content: 'made' } }]),
        answerOf('Made.'),
    ] });
    await h.answer('make the file');
    const question = await h.answer('yes', (frame) => frame.question !== SESSION_PROMPT);
    assert.match(question.question, /Allow write_file/);
    const done = await waitFor(() => h.of('session.answer')[0]);
    assert.equal(done.status, 'completed');
    // The files of the run are the last word above the status row.
    const files = await waitFor(() => h.of('files')[0]);
    assert.deepEqual(files.payload.files, ['made.txt']);
    assert.equal(await readFile(path.join(ROOT, 'made.txt'), 'utf8'), 'made');

    h.command('abort', { reason: 'quit' });
    assert.equal(await h.done, 0);
});
