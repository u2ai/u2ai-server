/**
 * @file test/mcp-http.test.js
 * @module test/mcp-http
 * @purpose The transport of MCP over HTTP: the header of the request and the answer of the
 *          server of WordPress.
 *
 *   The server of WordPress (the adapter and the Easy MCP AI) speaks the **Streamable
 *   HTTP**: it answers a stream of events, and a request that asks for the JSON alone is
 *   refused by it.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createFetchTransport, parseHttpAnswer } from '../src/client/fetch.js';

test('the answer of the server is read from the stream of events', () => {
    const body = [
        'event: message',
        'data: {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18"}}',
        '',
        'event: message',
        'data: {"jsonrpc":"2.0","id":2,"result":{"tools":[]}}',
        '',
    ].join('\n');
    const parsed = parseHttpAnswer(body, 'text/event-stream', 2);
    assert.equal(parsed.id, 2);
    assert.deepEqual(parsed.result.tools, []);
});

test('the answer of the plain JSON is read as it is', () => {
    const parsed = parseHttpAnswer('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}', 'application/json', 1);
    assert.equal(parsed.result.ok, true);
});

test('an empty answer is nothing', () => {
    assert.equal(parseHttpAnswer('', 'application/json', 1), null);
    assert.equal(parseHttpAnswer('not json', 'application/json', 1), null);
});

test('the request asks for the stream of events too', async () => {
    const asked = [];
    const transport = createFetchTransport({
        url: 'http://127.0.0.1:8080/wp-json/easy-mcp-ai/v1/mcp',
        token: 'the-token',
        fetchImpl: async (url, options) => {
            asked.push({ url, options });
            return {
                ok: true,
                status: 200,
                headers: { get: () => 'application/json' },
                text: async () => '{"jsonrpc":"2.0","id":1,"result":{"ok":true}}',
            };
        },
    });
    const answer = await transport.send({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    assert.equal(answer.result.ok, true);
    const headers = asked[0].options.headers;
    assert.match(headers.Accept, /application\/json/);
    assert.match(headers.Accept, /text\/event-stream/);
    assert.equal(headers.Authorization, 'Bearer the-token');
});

test('the answer of a server that refuses is an error with its own words', async () => {
    const transport = createFetchTransport({
        url: 'http://127.0.0.1:8080/wp-json/easy-mcp-ai/v1/mcp',
        fetchImpl: async () => ({
            ok: false,
            status: 401,
            headers: { get: () => 'application/json' },
            text: async () => '{"error":{"message":"The token is not valid."}}',
        }),
    });
    await assert.rejects(
        () => transport.send({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
        /The token is not valid/,
    );
});
