/**
 * @file test/browser-record.test.js
 * @module test/browser-record
 * @purpose The recording of a page of the working directory: the tool in the catalog and the
 *          serving of the page of the project for the recording.
 * @depends node:test, node:assert, tools/browser, tools/tools
 * @ai.tags test, server, browser, recording, ego
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';

import { recordPage } from '../src/tools/browser.js';
import { TOOL_NAMES, TOOL_SPECS, toolAllowed } from '../src/tools/tools.js';

async function project() {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-record-'));
    await writeFile(path.join(root, 'index.html'), '<!doctype html><html><body><div style="animation:spin 1s infinite">Page</div></body></html>', 'utf8');
    return {
        root,
        cleanup: async () => { await rm(root, { recursive: true, force: true }); },
    };
}

test('record_page is a read tool of the browser group that records and reviews media', () => {
    assert.ok(TOOL_NAMES.includes('record_page'));
    const spec = TOOL_SPECS.record_page;
    assert.equal(spec.category, 'read');
    assert.equal(spec.group, 'browser');
    assert.equal(spec.risk, 'low');
    assert.match(spec.description, /Ego browser/);
    assert.match(spec.description, /WebM/);
    assert.match(spec.description, /gpt-6\.3-astra/);
    assert.match(spec.description, /Gemini/);
    assert.deepEqual(spec.parameters.required, []);
    for (const key of ['path', 'url', 'output', 'duration_ms', 'width', 'height', 'review', 'model', 'question']) {
        assert.ok(key in spec.parameters.properties, `the argument ${key} is described`);
    }
    assert.equal(toolAllowed('record_page', { tools: { browser: true } }), true);
    assert.equal(toolAllowed('record_page', { tools: { browser: false } }), false);
});

test('the page of the project is served locally and recorded to the default movie', async () => {
    const { root, cleanup } = await project();
    const calls = [];
    try {
        const recorded = await recordPage({
            root,
            config: { browser: { viewport: { width: 800, height: 600 } } },
            durationMs: 1200,
            record: async (request) => {
                calls.push(request);
                return {
                    path: request.output,
                    bytes: 1234,
                    frames: 42,
                    duration: 1200,
                    width: request.width,
                    height: request.height,
                    format: 'webm',
                    engine: 'ego-browser',
                };
            },
        });
        assert.equal(calls.length, 1);
        assert.match(calls[0].url, /^http:\/\/127\.0\.0\.1:\d+\/index\.html$/);
        assert.equal(calls[0].durationMs, 1200);
        assert.equal(calls[0].width, 800);
        assert.equal(calls[0].height, 600);
        assert.match(recorded.rel, /^\.ai\/shots\/page-[a-z0-9]+\.webm$/);
        assert.equal(recorded.path, calls[0].output);
        assert.equal(recorded.format, 'webm');
        assert.equal(recorded.frames, 42);
        assert.equal(recorded.engine, 'ego-browser');
    } finally {
        await cleanup();
    }
});

test('the recording takes an explicit page and output and refuses a non-HTML resource', async () => {
    const { root, cleanup } = await project();
    try {
        await writeFile(path.join(root, 'scene.html'), '<!doctype html><canvas></canvas>', 'utf8');
        let seen = null;
        const recorded = await recordPage({
            root,
            page: 'scene.html',
            output: 'clips/scene',
            width: 640,
            height: 360,
            record: async (request) => {
                seen = request;
                return {
                    path: request.output,
                    bytes: 77,
                    frames: 3,
                    duration: 600,
                    width: 640,
                    height: 360,
                    format: 'webm',
                    engine: 'ego-browser',
                };
            },
        });
        assert.match(seen.url, /^http:\/\/127\.0\.0\.1:\d+\/scene\.html$/);
        assert.equal(recorded.rel, 'clips/scene.webm');
        assert.equal(recorded.path, path.join(root, 'clips', 'scene.webm'));
        await assert.rejects(
            () => recordPage({ root, page: 'scene.css', record: async () => ({}) }),
            /HTML page/,
        );
        await assert.rejects(
            () => recordPage({ root, page: 'missing.html', record: async () => ({}) }),
            /429|not found|404|no page|No page/i,
        );
    } finally {
        await cleanup();
    }
});
