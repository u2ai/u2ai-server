/**
 * @file test/openai-fetch.test.js
 * @module test/openai-fetch
 * @purpose The transport of the requests: the deadline of a request, the silence of a
 *          stream and the cancel of the caller.
 *
 *          The deadline of a request is the time to the **first** piece of the answer and
 *          the biggest **gap** between two pieces — not the time of the whole answer. A
 *          reasoning model streams for minutes: the answer that is killed in the middle is
 *          worse than the answer that is slow.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createTransport } from '@u2ai/shared/openai-fetch';

/**
 * The pause between the pieces — and the abort of the request ends it.
 * @param {number} ms the length of the pause
 * @param {AbortSignal|null} signal
 * @returns {Promise<void>}
 */
function pause(ms, signal) {
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            const error = new Error('The request was aborted.');
            error.name = 'AbortError';
            reject(error);
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        if (signal) {
            if (signal.aborted) {
                onAbort();
                return;
            }
            signal.addEventListener('abort', onAbort, { once: true });
        }
    });
}

/**
 * The fake `fetch`: it answers with the stream of the answer.
 *
 * The stream is made **after** the request — so it knows the signal of the request, like
 * the body of a real answer does.
 * @param {(signal: AbortSignal|null) => AsyncIterable<Uint8Array>} make the maker of the body
 * @returns {Function}
 */
function fakeFetch(make) {
    return async (url, options = {}) => ({
        status: 200,
        headers: new Map([['content-type', 'text/event-stream']]),
        body: make(options.signal ?? null),
    });
}

/**
 * Read the whole body of the answer.
 * @param {AsyncIterable<Uint8Array>} body
 * @returns {Promise<string>}
 */
async function readAll(body) {
    let text = '';
    for await (const chunk of body) {
        text += new TextDecoder().decode(chunk);
    }
    return text;
}

test('the answer may be longer than the deadline: the deadline guards the gaps', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = fakeFetch((signal) => (async function* make() {
        for (let index = 0; index < 30; index += 1) {
            yield new TextEncoder().encode(`piece ${index}\n`);
            if (index + 1 < 30) {
                await pause(10, signal);
            }
        }
    })());
    try {
        // The deadline is 40 ms, and the answer takes 300 ms — but the pieces keep
        // coming, and the gap between them is shorter than the deadline.
        const transport = createTransport({ timeoutMs: 40 });
        const res = await transport.request({ url: 'https://example.test/v1/responses' });
        const text = await readAll(res.body);
        assert.equal(text.split('piece').length - 1, 30);
        assert.match(text, /piece 29/);
    } finally {
        globalThis.fetch = original;
    }
});

test('the silence of the stream is a timeout', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = fakeFetch((signal) => (async function* make() {
        yield new TextEncoder().encode('one\n');
        await pause(5_000, signal);
        yield new TextEncoder().encode('two\n');
    })());
    try {
        const transport = createTransport({ timeoutMs: 60 });
        const res = await transport.request({ url: 'https://example.test/v1/responses' });
        await assert.rejects(() => readAll(res.body), (error) => {
            assert.equal(error.code, 'TIMEOUT');
            return true;
        });
    } finally {
        globalThis.fetch = original;
    }
});

test('the caller may cancel the request', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = fakeFetch((signal) => (async function* make() {
        yield new TextEncoder().encode('one\n');
        await pause(5_000, signal);
        yield new TextEncoder().encode('two\n');
    })());
    try {
        const controller = new AbortController();
        const transport = createTransport({ timeoutMs: 60_000 });
        const res = await transport.request({
            url: 'https://example.test/v1/responses',
            signal: controller.signal,
        });
        const reading = readAll(res.body);
        setTimeout(() => controller.abort(), 30);
        await assert.rejects(() => reading, (error) => {
            assert.equal(error.code, 'ABORTED');
            return true;
        });
    } finally {
        globalThis.fetch = original;
    }
});

test('the request that is cancelled before it starts is not sent', async () => {
    const original = globalThis.fetch;
    let called = 0;
    globalThis.fetch = async () => {
        called += 1;
        return { status: 200, headers: new Map(), body: null };
    };
    try {
        const controller = new AbortController();
        controller.abort();
        const transport = createTransport({ timeoutMs: 1_000 });
        await assert.rejects(
            () => transport.request({ url: 'https://example.test/v1/responses', signal: controller.signal }),
            (error) => {
                assert.equal(error.code, 'ABORTED');
                return true;
            },
        );
        assert.equal(called, 0);
    } finally {
        globalThis.fetch = original;
    }
});
