/**
 * @file test/fetch.test.js
 * @module test/fetch
 * @purpose Tests of the reading of an address (`fetch_url`) and of the preview of a picture
 *          for the panel. The addresses are served by a server of the machine itself: the
 *          tests of the package stay offline.
 *
 * @depends node:test, node:assert, node:http, src/tools/fetch, src/tools/preview, src/tools/tools
 * @ai.tags test, fetch, preview, tools
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { fetchUrl, FETCH_LIMIT } from '../src/tools/fetch.js';
import { picturePreview, PREVIEW_LIMIT } from '../src/tools/preview.js';
import { TOOL_SPECS, executeTool } from '../src/tools/tools.js';

/**
 * A server of the machine for the time of one test.
 * @param {(req: object, res: object) => void} handler
 * @param {(base: string) => Promise<unknown>} body
 * @returns {Promise<unknown>}
 */
async function withServer(handler, body) {
    const server = http.createServer(handler);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
        return await body(`http://127.0.0.1:${port}`);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

test('the tool of the address is a read tool of the network', () => {
    assert.equal(TOOL_SPECS.fetch_url.category, 'read');
    assert.equal(TOOL_SPECS.fetch_url.group, 'net');
    assert.equal(TOOL_SPECS.fetch_url.risk, 'low');
    assert.deepEqual(TOOL_SPECS.fetch_url.parameters.required, ['url']);
});

test('an HTML page is read as its text', async () => {
    await withServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><head><style>p{color:red}</style><script>var a = 1;</script></head>'
            + '<body><h1>Svelte</h1><p>Runes are <b>signals</b>.</p></body></html>');
    }, async (base) => {
        const read = await fetchUrl({ url: `${base}/docs` });
        assert.equal(read.ok, true, read.error);
        assert.equal(read.status, 200);
        assert.match(read.text, /Svelte/);
        assert.match(read.text, /Runes are signals/);
        assert.doesNotMatch(read.text, /<h1>|color:red|var a = 1/);
    });
});

test('a JSON document is printed as it is', async () => {
    await withServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"name":"astro","version":5}');
    }, async (base) => {
        const read = await fetchUrl({ url: base });
        assert.equal(read.ok, true, read.error);
        assert.deepEqual(JSON.parse(read.text), { name: 'astro', version: 5 });
    });
});

test('a binary answer is refused with a word about it', async () => {
    await withServer((req, res) => {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    }, async (base) => {
        const read = await fetchUrl({ url: base });
        assert.equal(read.ok, false);
        assert.match(read.error, /not a text/);
    });
});

test('an answer that is not 2xx is a refusal with the status', async () => {
    await withServer((req, res) => {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('nope');
    }, async (base) => {
        const read = await fetchUrl({ url: `${base}/missing` });
        assert.equal(read.ok, false);
        assert.equal(read.status, 404);
        assert.match(read.error, /404/);
    });
});

test('the answer is cut at the limit', async () => {
    await withServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('x'.repeat(5000));
    }, async (base) => {
        const read = await fetchUrl({ url: base, maxBytes: 1024 });
        assert.equal(read.ok, true);
        assert.equal(read.truncated, true);
        assert.equal(read.bytes, 5000);
        assert.match(read.text, /the answer is cut at 1024 bytes/);
    });
});

test('an address that is not http is refused, and a missing one too', async () => {
    const file = await fetchUrl({ url: 'file:///etc/passwd' });
    assert.equal(file.ok, false);
    assert.match(file.error, /Only http and https/);
    const none = await fetchUrl({ url: '  ' });
    assert.equal(none.ok, false);
    assert.match(none.error, /address is missing/);
    const wrong = await fetchUrl({ url: 'not an address' });
    assert.equal(wrong.ok, false);
    assert.equal(FETCH_LIMIT, 512 * 1024);
});

test('the tool reads an address and answers with the text of it', async () => {
    await withServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('the documentation of the framework');
    }, async (base) => {
        const out = await executeTool('fetch_url', { url: `${base}/page` }, { root: process.cwd() });
        assert.match(out.text, /the documentation of the framework/);
        assert.match(out.text, /\/page — 200/);
        assert.equal(out.data.status, 200);
        await assert.rejects(() => executeTool('fetch_url', {}, { root: process.cwd() }), /url/);
    });
});

test('a picture gets a small preview for the panel', async () => {
    const { default: sharp } = await import('sharp');
    const png = await sharp({
        create: { width: 1200, height: 800, channels: 3, background: { r: 40, g: 90, b: 160 } },
    }).png().toBuffer();
    const preview = await picturePreview(png, 'hero.png');
    assert.ok(preview, 'the preview is made');
    assert.equal(preview.mime, 'image/jpeg');
    assert.equal(preview.path, 'hero.png');
    assert.ok(preview.width > 0 && preview.width <= 640, 'it is cut to the side');
    assert.ok(preview.data.length <= PREVIEW_LIMIT, 'it fits a string of a frame');
    assert.equal(Buffer.from(preview.data, 'base64').length, preview.bytes);
    // The bytes of a picture that is not one: no preview, and no crash.
    assert.equal(await picturePreview(Buffer.from('not a picture'), 'x.png'), null);
});
