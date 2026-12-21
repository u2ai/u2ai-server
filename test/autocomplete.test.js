/**
 * @file test/autocomplete.test.js
 * @module test/autocomplete
 * @purpose The Tab-completion: the window of the document, the cursor in the slice, the
 *          refusal of a giant line, the clean-up of the insertion, and the two bridges of
 *          the completion — HTTP and WebSocket.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp } from 'node:fs/promises';

import {
  COMPLETION_INSTRUCTIONS,
  MAX_LINE_BYTES,
  AutocompleteError,
  buildCompletionContext,
  completionPrompt,
  stripCompletion,
  stripDoubledClosers,
  stripModelTokens,
  stripLeadingEchoOfSuffix,
  acceptInsertion,
  fitInsertion,
  completeAtCursor,
  resetCompletionCache,
} from '../src/agent/autocomplete.js';
import { createClient } from '@u2ai/shared/openai-client';
import { createServer } from 'node:http';
import { startServe } from '../src/server/serve.js';
import { attachCompletionSocket } from '../src/server/u2ai.js';
import { createCompletionLimiter } from '../src/agent/completion-limiter.js';
import { EventEmitter } from 'node:events';
import { COMPLETION_WINDOWS, MAX_COMPLETION_CONTEXT_BYTES, MAX_COMPLETION_FRAME_BYTES } from '../src/shared/protocol.js';

test('completion socket contains asynchronous failures and keeps serving', async () => {
  const socket = new EventEmitter();
  const sent = [];
  socket.send = (message) => sent.push(JSON.parse(message));
  let calls = 0;
  attachCompletionSocket(socket, { async onComplete() {
    if (++calls === 1) throw new Error('completion failed asynchronously');
    return { text: 'ok' };
  } });
  const frame = { type: 'complete', id: 'one', content: 'x', cursor: { line: 0, character: 1 }, language: 'js' };
  socket.emit('message', JSON.stringify(frame));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent[0].type, 'error');
  assert.equal(sent[0].id, 'one');
  socket.emit('message', JSON.stringify({ ...frame, id: 'two' }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent[1].text, 'ok');
});

test('closing the completion socket aborts the requests in flight', async () => {
  const socket = new EventEmitter();
  socket.send = () => {};
  const signals = [];
  attachCompletionSocket(socket, { onComplete(frame, { signal }) {
    signals.push(signal);
    return new Promise(() => {});
  } });
  const frame = { type: 'complete', id: 'one', content: 'x', cursor: { line: 0, character: 1 }, language: 'js' };
  socket.emit('message', JSON.stringify(frame));
  await new Promise((resolve) => setImmediate(resolve));
  socket.emit('close');
  assert.equal(signals[0].aborted, true);
});

test('the completion limiter bounds concurrency and drops timed out requests', async () => {
  const limiter = createCompletionLimiter({ maxConcurrent: 1, timeoutMs: 40 });
  const release = [];
  const first = limiter.run((signal) => new Promise((resolve) => release.push({ resolve, signal })));
  assert.equal(limiter.stats().active, 1);
  const busy = await limiter.run(async () => 'never');
  assert.equal(busy.busy, true);
  const failed = await limiter.run(() => { throw new Error('boom'); });
  // The second task was refused while the first one held the slot; the slot is still held.
  assert.equal(failed.busy, true);
  release[0].resolve('ok');
  assert.equal((await first).value, 'ok');
  assert.equal(limiter.stats().active, 0);

  // A request over the deadline is aborted and answered as timed out.
  let aborted = false;
  const timed = await limiter.run((signal) => new Promise((resolve) => {
    signal.addEventListener('abort', () => { aborted = true; }, { once: true });
    setTimeout(() => resolve('late'), 200);
  }));
  assert.equal(timed.timedOut, true);
  assert.equal(aborted, true);
  assert.equal(limiter.stats().active, 0);

  // A failed task is reported as an error, and never becomes an unhandled rejection.
  const error = await limiter.run(async () => { throw new Error('boom'); });
  assert.match(error.error.message, /boom/);
  assert.equal(limiter.stats().active, 0);
});

test('a cancelled completion is not started by the limiter', async () => {
  const limiter = createCompletionLimiter({ maxConcurrent: 2, timeoutMs: 1000 });
  const controller = new AbortController();
  controller.abort();
  let started = false;
  const out = await limiter.run(async () => { started = true; return 'never'; }, { signal: controller.signal });
  assert.equal(out.aborted, true);
  assert.equal(started, false);
  assert.equal(limiter.stats().active, 0);
});

test('completion socket contains synchronous failures and keeps serving', async () => {
  const socket = new EventEmitter();
  const sent = [];
  socket.send = (message) => sent.push(JSON.parse(message));
  let calls = 0;
  attachCompletionSocket(socket, { onComplete() {
    if (++calls === 1) throw new Error('completion failed synchronously');
    return { text: 'ok' };
  } });
  const frame = { type: 'complete', id: 'one', content: 'x', cursor: { line: 0, character: 1 }, language: 'js' };
  socket.emit('message', JSON.stringify(frame));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent[0].type, 'error');
  assert.equal(sent[0].id, 'one');
  socket.emit('message', JSON.stringify({ ...frame, id: 'two' }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent[1].text, 'ok');
});

test('an old completion cannot erase a newer request with the same id', async () => {
  const socket = new EventEmitter();
  socket.send = () => {};
  const requests = [];
  attachCompletionSocket(socket, { onComplete(frame, { signal }) {
    return new Promise((resolve) => requests.push({ resolve, signal }));
  } });
  const frame = { type: 'complete', id: 'same', content: 'x', cursor: { line: 0, character: 1 }, language: 'js' };
  socket.emit('message', JSON.stringify(frame));
  await new Promise((resolve) => setImmediate(resolve));
  socket.emit('message', JSON.stringify(frame));
  await new Promise((resolve) => setImmediate(resolve));
  requests[0].resolve({ text: 'old' });
  await new Promise((resolve) => setImmediate(resolve));
  socket.emit('message', JSON.stringify({ type: 'cancel', id: 'same' }));
  assert.equal(requests[1].signal.aborted, true);
  requests[1].resolve({ text: 'new' });
});

/**
 * A fresh home directory for one test.
 * @returns {Promise<string>}
 */
async function tempHome() {
  return await mkdtemp(path.join(os.tmpdir(), 'ai-serve-complete-'));
}

/**
 * A document of many lines.
 * @param {number} count the number of the lines
 * @param {number} size the length of every line
 * @returns {string}
 */
function bigDocument(count, size) {
  const rows = [];
  for (let index = 0; index < count; index += 1) {
    rows.push(`line ${index} ${'x'.repeat(size)}`);
  }
  return rows.join('\n');
}

/**
 * A client of the API that answers with one text.
 * @param {string} text
 * @returns {{ client: object, calls: object[] }}
 */
function fakeClient(text) {
  const calls = [];
  return {
    calls,
    client: {
      responses: {
        create: async (params) => {
          calls.push(params);
          return {
            id: 'resp_complete',
            output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
          };
        },
      },
    },
  };
}

/**
 * The answer of an HTTP request of the server.
 * @param {string} url
 * @param {{ method?: string, token?: string, body?: object }} [options]
 * @returns {Promise<{ status: number, json: object }>}
 */
async function request(url, { method = 'GET', token = null, body = null } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body) headers['Content-Type'] = 'application/json';
  const answer = await fetch(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const raw = await answer.text();
  let json = null;
  try { json = JSON.parse(raw); } catch { json = { raw }; }
  return { status: answer.status, json };
}

/**
 * Wait for a frame of a socket.
 * @param {WebSocket} socket
 * @param {number} [timeoutMs]
 * @returns {Promise<string>}
 */
function nextMessage(socket, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('The socket said nothing in time.')), timeoutMs);
    socket.addEventListener('message', (event) => {
      clearTimeout(timer);
      resolve(typeof event.data === 'string' ? event.data : String(event.data));
    }, { once: true });
  });
}

test('a small document goes to the model whole', () => {
  const context = buildCompletionContext({
    content: 'const a = 1;\nconst b = 2;\n',
    cursor: { line: 1, character: 0 },
  });
  assert.equal(context.truncated, false);
  assert.equal(context.startLine, 0);
  assert.match(context.focus, /const a = 1;/);
  assert.match(context.focus, /const b = 2;/);
  assert.match(context.prompt, /The \| marks the cursor/);
});

test('the cursor is marked in the slice', () => {
  const context = buildCompletionContext({
    content: 'const a = 1;\nconst b = 2;\n',
    cursor: { line: 1, character: 6 },
  });
  assert.match(context.focus, /const \|b = 2;/);
  assert.equal(context.beforeCursor, 'const ');
  assert.equal(context.afterCursor, 'b = 2;');
});

test('the cursor of the editor is clamped to the text', () => {
  const context = buildCompletionContext({
    content: 'one\ntwo',
    cursor: { line: 99, character: 99 },
  });
  assert.equal(context.cursorLine, 1);
  assert.equal(context.beforeCursor, 'two');
});

test('a big document is cut to the lines around the cursor', () => {
  const content = bigDocument(400, 1000);
  assert.ok(Buffer.byteLength(content, 'utf8') > MAX_COMPLETION_CONTEXT_BYTES);
  const context = buildCompletionContext({
    content,
    cursor: { line: 300, character: 0 },
  });
  assert.equal(context.truncated, true);
  // The window is the first radius that fits into the ceiling of the frame, and the start
  // is as many lines above the cursor as that radius says.
  assert.equal(context.startLine, 300 - context.radius[0]);
  assert.ok(!context.focus.includes('line 0 '));
  assert.match(context.focus, /line 300 /);
  assert.ok(Buffer.byteLength(context.focus, 'utf8') <= MAX_COMPLETION_FRAME_BYTES);
});

test('the window shrinks when the frame does not fit', () => {
  const context = buildCompletionContext({
    content: bigDocument(300, 100),
    cursor: { line: 150, character: 0 },
    maxContextBytes: 1000,
    maxFrameBytes: 1500,
  });
  assert.equal(context.truncated, true);
  assert.ok(context.radius[0] < COMPLETION_WINDOWS[0][0]);
  assert.ok(Buffer.byteLength(context.focus, 'utf8') <= 1500);
  assert.ok(context.startLine > 0);
});

test('a giant line of the cursor is refused', () => {
  const content = `small\n${'x'.repeat(MAX_LINE_BYTES + 10)}\n`;
  assert.throws(
    () => buildCompletionContext({ content, cursor: { line: 1, character: 0 } }),
    (error) => {
      assert.ok(error instanceof AutocompleteError);
      assert.equal(error.code, 'line_too_long');
      return true;
    },
  );
});

test('a giant line away from the cursor is omitted', () => {
  const content = ['one', 'x'.repeat(MAX_LINE_BYTES + 10), 'three'].join('\n');
  const context = buildCompletionContext({
    content,
    cursor: { line: 2, character: 0 },
    maxContextBytes: 10,
  });
  assert.deepEqual(context.omittedLines, [1]);
  assert.match(context.focus, /\[line 2 omitted\]/);
});

test('the prompt names the file and the language', () => {
  const context = buildCompletionContext({
    content: 'one\n',
    cursor: { line: 0, character: 3 },
    path: 'src/index.js',
    language: 'js',
  });
  assert.match(context.prompt, /Focused file: src\/index\.js/);
  assert.match(context.prompt, /Language: js/);
  assert.match(completionPrompt(context, { path: 'src/index.js' }), /Cursor: line 1/);
});

test('the fence of the answer goes away', () => {
  assert.equal(stripCompletion('```js\nconst a = 1;\n```'), 'const a = 1;');
  assert.equal(stripCompletion('const a = 1;'), 'const a = 1;');
  assert.equal(stripCompletion(''), '');
});

test('the closer that the buffer holds is not inserted twice', () => {
  assert.equal(stripDoubledClosers('  return 1;\n}', '}'), '  return 1;');
  assert.equal(stripDoubledClosers('  return 1;', '}'), '  return 1;');
  assert.equal(stripDoubledClosers('  return 1;', ''), '  return 1;');
});

test('the insertion keeps only what the buffer does not hold', () => {
  // The model echoed the whole line: the buffer already holds `const ` and ` = 1;`.
  assert.equal(fitInsertion('const a = 1;', 'const ', ' = 1;'), 'a');
  assert.equal(fitInsertion(' const b = 2;', 'const ', ''), ' const b = 2;');
  assert.equal(fitInsertion('value', 'const ', ''), 'value');
});

test('a planning paragraph is not an insertion', () => {
  assert.equal(acceptInsertion('const a = 1;'), 'const a = 1;');
  assert.equal(acceptInsertion('We need to check the cursor and then we should probably write a small helper for it'), '');
});

test('a note about the completion is not an insertion, and markdown may hold prose', () => {
  assert.equal(acceptInsertion('Nothing to insert.'), '');
  assert.equal(acceptInsertion('Empty answer.'), '');
  assert.equal(acceptInsertion('Empty'), '');
  assert.equal(acceptInsertion('The text already has ".querySelector(sel);" after the cursor, so nothing is missing.'), '');
  // Code that happens to be a sentence stays.
  assert.equal(acceptInsertion('const x = 1;'), 'const x = 1;');
  assert.equal(acceptInsertion('return arr.filter(x => x > 0).map(x => String(x).padStart(2, "0"));'), 'return arr.filter(x => x > 0).map(x => String(x).padStart(2, "0"));');
  // A markdown file may legitimately be completed with a sentence.
  assert.equal(acceptInsertion('The command installs the package.', { language: 'markdown' }), 'The command installs the package.');
});

test('the special tokens of the model that leaked into the answer are removed', () => {
  assert.equal(stripModelTokens('\n</｜DSML｜ parameter>'), '\n');
  assert.equal(stripModelTokens('x<|end|>'), 'x');
  assert.equal(stripModelTokens('a</antml|'), 'a');
  assert.equal(stripModelTokens('const x = 1;'), 'const x = 1;');
});

test('a mid-line insertion drops the character that already follows the cursor', () => {
  for (const [insertion, before, after, expected] of [
    ['+', 'const total = a', ' + b;', ''],
    ['|', 'type Id = string', ' | number;', ''],
    [',', 'const obj = { a: 1', ', b: 2 };', ''],
    [')', 'if (ready', ') {', ''],
    ['&&', 'if (a', ' && b) {', ''],
    [' ;', 'const value = getValue()', ';', ''],
    [' ,', 'foo(a', ', b);', ''],
    ['.message', 'console.log(message', ', value);', ''],
    ['(message, value)', 'console.log(message', ', value);', ''],
    ['const total = a + b;', 'const total = a', ' + b;', ''],
    ['const total = a| + b;', 'const total = a', ' + b;', ''],
    ['|', 'const total = a', ' + b;', ''],
  ]) {
    assert.equal(fitInsertion(insertion, before, after), expected, `${JSON.stringify(insertion)} at ${JSON.stringify(before)}|${JSON.stringify(after)}`);
  }
  // Legitimate insertions stay.
  assert.equal(fitInsertion(' || fallback', 'const v = value', ' || other;'), ' || fallback');
  assert.equal(fitInsertion('sorted', 'items', 'ById'), 'sorted');
  assert.equal(fitInsertion('= 2', 'const a =', ' 1;'), '= 2');
  assert.equal(fitInsertion('true', 'if (ready', ') {'), 'true');
  // A whitespace-only answer is not an insertion.
  assert.equal(fitInsertion(' ', 'const a =', ' 1;'), '');
  // A trailing space at the end of the line does not eat the text of the insertion.
  assert.equal(fitInsertion(' b;', 'const total = a +', '  '), ' b;');
});

test('an insertion that breaks the balance of the line is dropped', () => {
  // The rest of the line already closes the call.
  assert.equal(fitInsertion(');', 'console.log(message', ', value);'), '');
  // The insertion opens a quote the line does not close.
  assert.equal(fitInsertion(": '", 'const x = flag ? one', ' : two;'), '');
  // A ternary that already has its colon does not take another `?`.
  assert.equal(fitInsertion('? ', 'const x = flag ? one', ' : two;'), '');
  // At the end of a line a group may be opened: the next lines close it.
  assert.equal(fitInsertion('(', 'if (a', ''), '(');
});

test('the prompt names the rest of the line when the cursor is in the middle', () => {
  const context = buildCompletionContext({
    content: 'const total = a + b;\n',
    cursor: { line: 0, character: 'const total = a'.length },
  });
  assert.equal(context.midLine, true);
  assert.match(context.prompt, /middle of the line/);
  assert.match(context.prompt, /" \+ b;"/);
  const end = buildCompletionContext({ content: 'const total = a + b;\n', cursor: { line: 0, character: 20 } });
  assert.equal(end.midLine, false);
  assert.doesNotMatch(end.prompt, /middle of the line/);
  assert.equal(completionPrompt(context).includes('middle of the line'), true);
});

/**
 * A fake API that answers the completion of one host.
 * @returns {Promise<{ url: string, requests: object[], stop: Function }>}
 */
async function startFakeApi() {
    const requests = [];
    const server = createServer((request, response) => {
        let body = '';
        request.on('data', (chunk) => { body += chunk; });
        request.on('end', () => {
            let parsed = {};
            try { parsed = body ? JSON.parse(body) : {}; } catch { parsed = {}; }
            requests.push({ url: String(request.url), authorization: request.headers.authorization, body: parsed });
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({
                status: 'completed',
                output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'const b = 2;' }] }],
            }));
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {
        url: `http://127.0.0.1:${server.address()?.port ?? 0}/v1`,
        requests,
        stop() { server.close(); },
    };
}

test('the completion asks its own endpoint with its own key', async () => {
    resetCompletionCache();
    const api = await startFakeApi();
    try {
        const client = await createClient({
            config: {
                model: 'agent-model',
                completion: { model: 'ghost-model' },
                completionBackends: [{ baseURL: api.url, apiKey: 'ghost-key' }],
            },
            env: {},
        });
        const out = await completeAtCursor({
            client,
            config: {
                model: 'agent-model',
                completion: { model: 'ghost-model', effort: 'none' },
                completionBackends: [{ baseURL: api.url, apiKey: 'ghost-key' }],
            },
            frame: { id: 'c1', content: 'const a = 1;\n', cursor: { line: 0, character: 12 }, path: 'src/index.js' },
        });
        assert.equal(out.text, 'const b = 2;');
        assert.equal(api.requests.length, 1, 'the ghost text went to the host of the completion');
        assert.equal(api.requests[0].authorization, 'Bearer ghost-key');
        assert.equal(api.requests[0].body.model, 'ghost-model');
    } finally {
        api.stop();
    }
});

/**
 * A fake API that serves only the chat route — the shape of a local model server.
 * @returns {Promise<{ url: string, requests: object[], stop: Function }>}
 */
async function startChatOnlyApi() {
    const requests = [];
    const server = createServer((request, response) => {
        let body = '';
        request.on('data', (chunk) => { body += chunk; });
        request.on('end', () => {
            let parsed = {};
            try { parsed = body ? JSON.parse(body) : {}; } catch { parsed = {}; }
            requests.push({ url: String(request.url), authorization: request.headers.authorization, body: parsed });
            if (!String(request.url).endsWith('/chat/completions')) {
                // The responses route is not here: the client must find the other way in.
                response.writeHead(404, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: { message: 'Unknown route /responses' } }));
                return;
            }
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({
                id: 'chat_1',
                model: parsed.model ?? 'local',
                choices: [{ index: 0, message: { role: 'assistant', content: 'const b = 2;' }, finish_reason: 'stop' }],
            }));
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {
        url: `http://127.0.0.1:${server.address()?.port ?? 0}/v1`,
        requests,
        stop() { server.close(); },
    };
}

test('a local server that serves only the chat route still answers the ghost text', async () => {
    resetCompletionCache();
    const api = await startChatOnlyApi();
    try {
        const config = {
            model: 'agent-model',
            completion: { model: 'ghost-model', effort: 'none' },
            completionBackends: [{ baseURL: api.url, apiKey: 'ghost-key' }],
        };
        const client = await createClient({ config, env: {} });
        const out = await completeAtCursor({
            client,
            config,
            frame: { id: 'c1', content: 'const a = 1;\n', cursor: { line: 0, character: 12 }, path: 'src/index.js' },
        });
        assert.equal(out.text, 'const b = 2;');
        assert.ok(api.requests.some((item) => item.url.endsWith('/chat/completions')), 'the chat route answered');
        assert.equal(api.requests.at(-1).authorization, 'Bearer ghost-key');
    } finally {
        api.stop();
    }
});

test('the completion asks the model and cleans the answer', async () => {
  resetCompletionCache();
  const { client, calls } = fakeClient('```js\nconst b = 2;\n```');
  const out = await completeAtCursor({
    client,
    config: { model: 'test-model' },
    frame: { id: 'c1', content: 'const a = 1;\n', cursor: { line: 0, character: 12 }, path: 'src/index.js' },
  });
  assert.equal(out.id, 'c1');
  assert.equal(out.text, 'const b = 2;');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, 'test-model');
  assert.equal(calls[0].instructions, COMPLETION_INSTRUCTIONS);
  assert.match(calls[0].input, /Focused file: src\/index\.js/);
});

test('the completion needs a client', async () => {
  await assert.rejects(() => completeAtCursor({ frame: {} }), /client/);
});

test('the model of the frame wins over the model of the house', async () => {
  resetCompletionCache();
  const { client, calls } = fakeClient('const b = 2;');
  // The editor names the model the user wants for the ghost text: the model of the
  // completion is separate from the model of the agent.
  await completeAtCursor({
    client,
    config: { model: 'agent-model', completion: { model: 'house-model', effort: 'low' } },
    frame: {
      id: 'c1', content: 'const a = 1;\n', cursor: { line: 0, character: 12 },
      model: 'editor-model',
    },
  });
  assert.equal(calls[0].model, 'editor-model');

  const other = fakeClient('const b = 2;');
  await completeAtCursor({
    client: other.client,
    config: { model: 'agent-model', completion: { model: 'house-model', effort: 'low' } },
    frame: { id: 'c2', content: 'const a = 1;\n', cursor: { line: 0, character: 12 } },
  });
  // The frame says nothing: the house asks its own model.
  assert.equal(other.calls[0].model, 'house-model');
});

test('the answer of the completion is capped and the reasoning is off', async () => {
  resetCompletionCache();
  const { client, calls } = fakeClient('const b = 2;');
  await completeAtCursor({
    client,
    config: { model: 'test-model' },
    frame: { id: 'c1', content: 'const a = 1;\n', cursor: { line: 0, character: 12 } },
  });
  // The cap keeps a model from writing a whole file into the ghost text — and paying for
  // it. The reasoning is billed as the answer, so it is off.
  assert.equal(calls[0].maxOutputTokens, 1024);
  assert.equal(calls[0].effort, 'none');
});

test('the same question asked twice is one request', async () => {
  resetCompletionCache();
  const { client, calls } = fakeClient('const b = 2;');
  const frame = { id: 'c1', content: 'const a = 1;\n', cursor: { line: 0, character: 12 } };
  const first = await completeAtCursor({ client, config: { model: 'test-model' }, frame });
  const second = await completeAtCursor({ client, config: { model: 'test-model' }, frame });
  assert.equal(calls.length, 1, 'the second question is answered from the memory of the house');
  assert.equal(second.text, first.text);
  assert.equal(second.cached, true);
});

test('an empty place is not asked about', async () => {
  resetCompletionCache();
  const { client, calls } = fakeClient('const b = 2;');
  const out = await completeAtCursor({
    client,
    config: { model: 'test-model' },
    frame: { id: 'c1', content: 'const a = 1;\n\n\n', cursor: { line: 3, character: 0 } },
  });
  assert.equal(calls.length, 0, 'nothing to continue: no request goes out');
  assert.equal(out.text, '');
  assert.equal(out.skipped, true);
});

test('the HTTP bridge needs the token and answers with the text', async () => {
  const home = await tempHome();
  const handle = await startServe({
    home,
    port: 0,
    onComplete: async (frame) => ({ id: frame.id, text: 'const b = 2;' }),
  });
  const body = { id: 'c1', content: 'const a = 1;\n', cursor: { line: 0, character: 12 } };
  const without = await request(`${handle.httpURL}/v1/complete`, { method: 'POST', body });
  assert.equal(without.status, 401);
  assert.equal(without.json.error.code, 'unauthorized');
  const withToken = await request(`${handle.httpURL}/v1/complete`, { method: 'POST', token: handle.token, body });
  assert.equal(withToken.status, 200);
  assert.equal(withToken.json.text, 'const b = 2;');
  await handle.close();
});

test('the WebSocket bridge answers with the completion', async () => {
  const home = await tempHome();
  const handle = await startServe({
    home,
    port: 0,
    onComplete: async (frame) => ({ id: frame.id, text: 'const b = 2;' }),
  });
  const socket = new WebSocket(`ws://127.0.0.1:${handle.port}/v1/complete?token=${handle.token}`);
  const answer = nextMessage(socket);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', () => reject(new Error('The socket did not open.')), { once: true });
  });
  socket.send(JSON.stringify({ type: 'complete', id: 'c1', content: 'const a = 1;\n', cursor: { line: 0, character: 12 } }));
  const frame = JSON.parse(await answer);
  assert.equal(frame.type, 'completion');
  assert.equal(frame.id, 'c1');
  assert.equal(frame.text, 'const b = 2;');
  socket.close();
  await handle.close();
});

test('the WebSocket bridge refuses a socket without the token', async () => {
  const home = await tempHome();
  const handle = await startServe({
    home,
    port: 0,
    onComplete: async () => ({ text: 'never' }),
  });
  const socket = new WebSocket(`ws://127.0.0.1:${handle.port}/v1/complete`);
  const answer = nextMessage(socket);
  const frame = JSON.parse(await answer);
  assert.equal(frame.type, 'error');
  assert.equal(frame.code, 'unauthorized');
  socket.close();
  await handle.close();
});

test('the frame of the completion is checked', async () => {
  const home = await tempHome();
  const handle = await startServe({
    home,
    port: 0,
    onComplete: async () => ({ text: 'never' }),
  });
  const bad = await request(`${handle.httpURL}/v1/complete`, {
    method: 'POST',
    token: handle.token,
    body: { id: 'c1', content: 'x' },
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, 'bad_request');
  await handle.close();
});

test('the limits of the protocol are the ones of the window', () => {
  assert.equal(MAX_COMPLETION_CONTEXT_BYTES, 32_768);
  assert.equal(MAX_COMPLETION_FRAME_BYTES, 65_536);
});

test('a completion that outlives its deadline is aborted by the HTTP bridge', async () => {
  const home = await tempHome();
  let signal = null;
  const handle = await startServe({
    home,
    port: 0,
    config: { completion: { timeoutMs: 60 } },
    onComplete: async (frame, options) => {
      signal = options?.signal ?? null;
      await new Promise((resolve) => {
        if (signal?.aborted) resolve();
        else signal?.addEventListener('abort', resolve, { once: true });
      });
      return { id: frame.id, text: '' };
    },
  });
  const body = { id: 'c1', content: 'const a = 1;\n', cursor: { line: 0, character: 12 } };
  const answer = await request(`${handle.httpURL}/v1/complete`, { method: 'POST', token: handle.token, body });
  assert.equal(answer.status, 200);
  assert.equal(signal?.aborted, true);
  await handle.close();
});
