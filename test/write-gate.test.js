/**
 * @file test/write-gate.test.js
 * @module test/write-gate
 * @purpose The phased write flow: the write gate (`write_ready` / `ready_write`), the back
 *          request (the narrow model call that writes a file, whole or as a patch), the
 *          state of the file after the write, and the cache of the reads of a run.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createServerAgent } from '../src/server/agent.js';
import { applyHunks, hunksOf, hasHunkHeaders } from '@u2ai/shared/fs-file-state';
import {
    BACK_REQUEST_LIMIT,
    WRITE_READY_NAME,
    WRITE_READY_NAMES,
    WRITE_READY_SPEC,
    backRequestAnswer,
    backRequestInput,
    backRequestInstructions,
    backRequestOf,
    contentOf,
    existingText,
    hardnessOfWrite,
    howOf,
    regionOf,
    runBackRequest,
    strongerModelFor,
    writeContextOf,
    writeModelFor,
} from '../src/agent/back-request.js';
import { collectWriteContext, importsOf } from '../src/agent/write-context.js';

/** A response of the model in the shape of the Responses API. */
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

/** A response of the model that asks for tools. */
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

/** A client that answers by a list and remembers the requests. */
function fakeClient(answers) {
    const calls = [];
    let index = 0;
    return {
        calls,
        responses: {
            async create(params) {
                // The input array is mutated by the agent as the conversation grows: the
                // test keeps a snapshot of the request as it was at the moment of the call.
                calls.push({ ...params, input: JSON.parse(JSON.stringify(params.input ?? null)) });
                const item = answers[Math.min(index, answers.length - 1)];
                index += 1;
                return typeof item === 'function' ? await item(params) : item;
            },
        },
    };
}

/** A hub whose tools work on the real directory: local fs tools are run for real by the agent. */
function realHub() {
    return {
        publish() {},
        async runTool(runId, name, args) {
            const { executeToolRequest } = await import('../src/tools/tools.js');
            return await executeToolRequest(name, args, { root: ROOT, approve: 'all' });
        },
        finish() {},
        async waitInput() { return null; },
    };
}

const ROOT = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-write-gate-'));

test.after(async () => {
    await rm(ROOT, { recursive: true, force: true });
});

test('the gate is known under both names and has no required fields', () => {
    assert.equal(WRITE_READY_NAME, 'write_ready');
    assert.deepEqual([...WRITE_READY_NAMES], ['write_ready', 'ready_write']);
    assert.equal(WRITE_READY_SPEC.name, 'write_ready');
    assert.deepEqual(WRITE_READY_SPEC.parameters.required, []);
    for (const field of ['outputTokens', 'purpose', 'path', 'prompt', 'how', 'from', 'to']) {
        assert.ok(field in WRITE_READY_SPEC.parameters.properties, field);
    }
});

test('a back request is wanted only with both a path and a prompt', () => {
    const full = backRequestOf({ path: 'src/a.js', prompt: 'the button', purpose: 'menu', outputTokens: 400, from: 3, to: 5 });
    assert.equal(full.wanted, true);
    assert.equal(full.path, 'src/a.js');
    assert.equal(full.estimate, 400);
    assert.equal(full.from, 3);
    assert.equal(full.to, 5);
    assert.equal(backRequestOf({ path: 'a.js' }).wanted, false);
    assert.equal(backRequestOf({ prompt: 'do it' }).wanted, false);
    assert.equal(backRequestOf({ path: 'a.js', prompt: 'x', outputTokens: -1, from: 5, to: 2 }).estimate, null);
    assert.equal(backRequestOf({ path: 'a.js', prompt: 'x', from: 5, to: 2 }).to, 0);
    // The stronger model and the context of the write are read from the same call.
    const stronger = backRequestOf({ path: 'a.scss', prompt: 'the hero styles', model: 'stronger', context: 'the markup uses .hero' });
    assert.equal(stronger.stronger, true);
    assert.equal(stronger.model, '');
    assert.equal(stronger.context, 'the markup uses .hero');
    const named = backRequestOf({ path: 'a.scss', prompt: 'x', model: 'openai/gpt-6.2-sol' });
    assert.equal(named.stronger, false);
    assert.equal(named.model, 'openai/gpt-6.2-sol');
});

test('the stronger model is the next member of the family of the run model, in its naming style', () => {
    const config = {
        modelFamilies: { gpt: ['openai/gpt-6.1-terra', 'openai/gpt-6.2-sol'] },
    };
    assert.equal(strongerModelFor('openai/gpt-6.1-terra', config), 'openai/gpt-6.2-sol');
    // The gateway names the models bare: the stronger one is bare too.
    assert.equal(strongerModelFor('gpt-6.1-terra', config), 'gpt-6.2-sol');
    // The last member of the family has no next one.
    assert.equal(strongerModelFor('openai/gpt-6.2-sol', config), null);
    assert.equal(strongerModelFor('vendor/unknown', config), null);
    // The config may pin the model of the stronger write.
    assert.equal(strongerModelFor('openai/gpt-6.1-terra', { ...config, write: { model: 'family:gpt' } }), 'openai/gpt-6.1-terra');
});

test('a hard write asks for the stronger model; a small one stays on the run model', () => {
    const config = {
        modelFamilies: { gpt: ['openai/gpt-6.1-terra', 'openai/gpt-6.2-sol'] },
        write: { escalate: true, complexKinds: ['scss', 'svelte'], complexLines: 10, complexWords: ['animation'] },
    };
    // The main agent named the stronger model.
    const named = writeModelFor({ runModel: 'openai/gpt-6.1-terra', stronger: true, config });
    assert.equal(named.model, 'openai/gpt-6.2-sol');
    assert.equal(named.escalated, true);
    // A long SCSS file is hard by itself.
    const long = writeModelFor({ runModel: 'openai/gpt-6.1-terra', path: 'src/styles/_hero.scss', prompt: 'add the layout', current: Array.from({ length: 30 }, () => '.a {}').join('\n'), config });
    assert.equal(long.model, 'openai/gpt-6.2-sol');
    assert.equal(long.escalated, true);
    assert.match(long.reason, /scss/);
    // A word of complexity makes a write hard.
    const worded = writeModelFor({ runModel: 'openai/gpt-6.1-terra', path: 'src/Hero.svelte', prompt: 'add the scroll animation', current: '<div/>', config });
    assert.equal(worded.model, 'openai/gpt-6.2-sol');
    // A small file and a plain task stay on the model of the run.
    const small = writeModelFor({ runModel: 'openai/gpt-6.1-terra', path: 'src/util.js', prompt: 'add a guard', current: 'const a = 1;\n', config });
    assert.equal(small.model, 'openai/gpt-6.1-terra');
    assert.equal(small.escalated, false);
    // A concrete model id for this one write.
    const concrete = writeModelFor({ runModel: 'openai/gpt-6.1-terra', requested: 'openai/gpt-6.2-sol', config });
    assert.equal(concrete.model, 'openai/gpt-6.2-sol');
    assert.equal(concrete.escalated, true);
    // The config may switch the automatic escalation off.
    const off = writeModelFor({ runModel: 'openai/gpt-6.1-terra', path: 'src/_hero.scss', prompt: 'animation', current: 'a\n'.repeat(30), config: { ...config, write: { ...config.write, escalate: false } } });
    assert.equal(off.model, 'openai/gpt-6.1-terra');
    // A model without a stronger relative stays itself.
    const alone = writeModelFor({ runModel: 'vendor/solo', stronger: true, config });
    assert.equal(alone.model, 'vendor/solo');
    assert.equal(alone.escalated, false);
    assert.deepEqual(hardnessOfWrite({ path: 'a.md', prompt: 'write a note', current: 'x', config }).hard, false);
});

test('the context of a write carries the task, the step, the rules and the related files', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-write-ctx-'));
    try {
        await mkdir(path.join(dir, 'src', 'styles'), { recursive: true });
        await mkdir(path.join(dir, 'src', 'components'), { recursive: true });
        await writeFile(path.join(dir, 'AGENTS.md'), 'Use the design tokens of the project.\n', 'utf8');
        await writeFile(path.join(dir, 'src', 'styles', '_tokens.scss'), ':root { --color-accent: gold; }\n', 'utf8');
        await writeFile(path.join(dir, 'src', 'styles', '_hero.scss'), '.hero { color: var(--color-accent); }\n', 'utf8');
        await writeFile(path.join(dir, 'src', 'components', 'Hero.astro'), '<section class="hero">Hero</section>\n', 'utf8');
        await writeFile(path.join(dir, 'src', 'components', 'Hero.scss'), '@use "../styles/tokens";\n.hero { padding: 1rem; }\n', 'utf8');
        assert.deepEqual(importsOf('@use "../styles/tokens";\nimport x from "./x.js";\n<img src="a.png">'), ['../styles/tokens', './x.js', 'a.png']);
        const ctx = await collectWriteContext({
            root: dir,
            rel: 'src/components/Hero.scss',
            task: 'restyle the hero with the gold accent',
            planStep: { id: 'styles', title: 'Restyle the hero', files: ['src/components/Hero.scss'] },
            context: 'The hero lives in Hero.astro and uses the classes hero__title.',
            config: { home: null, write: { contextFiles: 4, contextBytes: 8000 } },
        });
        assert.match(ctx.text, /## The task of the run/);
        assert.match(ctx.text, /restyle the hero with the gold accent/);
        assert.match(ctx.text, /## The step of the plan/);
        assert.match(ctx.text, /Restyle the hero/);
        assert.match(ctx.text, /The hero lives in Hero\.astro/);
        assert.match(ctx.text, /## The rules of the project/);
        assert.match(ctx.text, /design tokens/);
        assert.match(ctx.text, /## Related files/);
        assert.match(ctx.text, /--color-accent/);
        assert.match(ctx.text, /Hero\.astro/);
        assert.ok(ctx.files.includes('src/styles/_tokens.scss'));
        assert.ok(ctx.files.includes('src/components/Hero.astro'));
        // The explicit context is kept without the gathered one when the config turns it off.
        const only = await writeContextOf({ root: dir, rel: 'src/components/Hero.scss', context: 'just this', config: { write: { context: false } } });
        assert.equal(only.text, 'just this');
        assert.deepEqual(only.files, []);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('a back request sends the context of the write and reports the model that answered', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-back-ctx-'));
    try {
        await writeFile(path.join(dir, 'a.scss'), '.hero {\n  color: red;\n}\n', 'utf8');
        const client = fakeClient([answerOf('@@ 2-2 @@\n  color: var(--color-accent);')]);
        const result = await runBackRequest({
            client,
            config: {},
            model: 'openai/gpt-6.2-sol',
            runModel: 'openai/gpt-6.1-terra',
            path: 'a.scss',
            prompt: 'use the accent token',
            how: 'patch',
            from: 2,
            to: 2,
            root: dir,
            task: 'restyle the hero',
            context: 'the token is --color-accent',
            planStep: { id: 'styles', title: 'Restyle the hero' },
            write: async () => 'ok',
        });
        assert.equal(result.ok, true);
        assert.equal(result.model, 'openai/gpt-6.2-sol');
        assert.equal(result.escalated, true);
        const input = client.calls[0].input[0].content[0].text;
        assert.match(input, /## The task of the run/);
        assert.match(input, /restyle the hero/);
        assert.match(input, /--color-accent/);
        assert.match(input, /## The step of the plan/);
        assert.match(input, /Restyle the hero/);
        const answer = backRequestAnswer(result);
        assert.match(answer, /by openai\/gpt-6\.2-sol, the stronger model/);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('howOf reads the patch aliases and defaults to whole', () => {
    assert.equal(howOf('patch').mode, 'patch');
    assert.equal(howOf('правка файла').mode, 'patch');
    assert.equal(howOf('').mode, 'whole');
    assert.equal(howOf('whole').mode, 'whole');
});

test('contentOf reads JSON, fenced text and plain text', () => {
    assert.equal(contentOf({ text: '{"content":"const a = 1;"}' }), 'const a = 1;');
    assert.equal(contentOf({ text: '```js\nconst b = 2;\n```' }), 'const b = 2;');
    assert.equal(contentOf({ text: 'plain text\n' }), 'plain text\n');
    assert.equal(contentOf({ text: '   ' }), '');
});

test('an empty back response retries with streaming before writing', async () => {
    const client = fakeClient([answerOf(''), answerOf('const value = 1;')]);
    let written = '';
    const result = await runBackRequest({ client, path: 'new.js', prompt: 'write it', root: ROOT, write: async (rel, text) => { written = text; } });
    assert.equal(result.ok, true);
    assert.equal(written, 'const value = 1;');
    assert.deepEqual(client.calls.map((call) => call.stream), [false, true]);
    assert.ok(client.calls.every((call) => call.includeReasoning === false));
    assert.ok(client.calls.every((call) => call.structuredOutputs === false));
});

test('an incomplete back response never writes partial content', async () => {
    const client = fakeClient([{ ...answerOf('partial'), status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }]);
    let writes = 0;
    const result = await runBackRequest({ client, path: 'new.js', prompt: 'write it', root: ROOT, write: async () => { writes++; } });
    assert.equal(result.ok, false);
    assert.match(result.error, /max_output_tokens/);
    assert.equal(writes, 0);
});

test('regionOf takes the asked range with context, the whole file when it fits, or its head', () => {
    const text = Array.from({ length: 100 }, (_, index) => `line ${index + 1}`).join('\n');
    const range = regionOf(text, { from: 50, to: 52 });
    assert.equal(range.from, 38);
    assert.equal(range.to, 64);
    assert.equal(range.lines[0], 'line 38');
    assert.equal(range.whole, false);
    assert.equal(range.cut, false);
    const whole = regionOf('a\nb', {});
    assert.equal(whole.whole, true);
    const cut = regionOf(Array.from({ length: 2000 }, () => 'x'.repeat(80)).join('\n'), { budget: 1024 });
    assert.equal(cut.cut, true);
    assert.ok(cut.lines.length < 2000);
});

test('the instructions and the input of a patch differ from a whole file', () => {
    const whole = backRequestInstructions({ path: 'a.js', kind: 'js', mode: 'whole' });
    assert.match(whole, /whole text/);
    const patch = backRequestInstructions({ path: 'a.js', kind: 'js', mode: 'patch', from: 10, to: 12 });
    assert.match(patch, /@@ 12-18 @@|@@ 12-18 @@/);
    assert.match(patch, /lines to change are 10-12/);
    const input = backRequestInput({ path: 'a.js', prompt: 'add a guard', current: 'one\ntwo\nthree', mode: 'patch' });
    assert.match(input, /1\| one/);
    assert.match(input, /add a guard/);
});

test('a back request writes a new file whole, and answers with the new state', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-back-whole-'));
    try {
        const client = fakeClient([answerOf('const answer = 42;\n')]);
        const writes = [];
        const result = await runBackRequest({
            client,
            path: 'src/a.js',
            prompt: 'a module with the answer',
            purpose: 'logic',
            root: dir,
            write: async (rel, content) => {
                writes.push({ rel, content });
                return `wrote ${rel}`;
            },
        });
        assert.equal(result.ok, true);
        assert.equal(result.mode, 'whole');
        assert.equal(result.content, 'const answer = 42;\n');
        assert.equal(result.bytes, Buffer.byteLength('const answer = 42;\n'));
        assert.equal(writes.length, 1);
        assert.equal(writes[0].rel, 'src/a.js');
        assert.match(result.state, /The file as it is now/);
        assert.match(result.state, /1\| const answer = 42;/);
        const answer = backRequestAnswer(result);
        assert.match(answer, /Write-ready\. The file src\/a\.js is written/);
        assert.match(answer, /The file as it is now/);
        // The narrow request has no tools and a ceiling of the answer.
        assert.equal(client.calls[0].tools, null);
        assert.equal(client.calls[0].stream, false);
        assert.ok(client.calls[0].maxOutputTokens > 0);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('a unified diff hunk replaces the lines and keeps the rest', () => {
    const text = 'one\ntwo\nthree\nfour\n';
    const hunks = hunksOf('@@ -2,2 +2,2 @@\n two\n-three\n+THREE\n');
    assert.equal(applyHunks(text, hunks), 'one\ntwo\nTHREE\nfour\n');
});

test('a patch keeps CRLF and the final newline', () => {
    const text = 'one\r\ntwo\r\nthree\r\n';
    assert.equal(applyHunks(text, [{ from: 2, to: 2, text: 'TWO' }]), 'one\r\nTWO\r\nthree\r\n');
});

test('a single-line header and a deletion are applied', () => {
    assert.equal(applyHunks('a\nb\nc\n', hunksOf('@@ 2 @@\nB')), 'a\nB\nc\n');
    assert.equal(applyHunks('a\nb\nc\n', hunksOf('@@ 2-2 @@\n')), 'a\nc\n');
    assert.equal(hasHunkHeaders('@@ 2-2 @@\nx'), true);
    assert.equal(hasHunkHeaders('one line'), false);
});

test('a back request of an existing file patches the lines and keeps the rest', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-back-patch-'));
    try {
        await mkdir(path.join(dir, 'src'), { recursive: true });
        await writeFile(path.join(dir, 'src', 'a.js'), 'const one = 1;\nconst two = 2;\nconst three = 3;\n', 'utf8');
        const client = fakeClient([answerOf('@@ 2-2 @@\nconst two = 22;')]);
        const writes = [];
        const result = await runBackRequest({
            client,
            path: 'src/a.js',
            prompt: 'make two 22',
            how: 'patch',
            from: 2,
            to: 2,
            root: dir,
            write: async (rel, content) => {
                writes.push({ rel, content });
                return `wrote ${rel}`;
            },
        });
        assert.equal(result.ok, true);
        assert.equal(result.mode, 'patch');
        assert.deepEqual(result.edits, [{ startLine: 2, endLine: 2, text: 'const two = 22;' }]);
        assert.equal(result.content, 'const one = 1;\nconst two = 22;\nconst three = 3;\n');
        assert.equal(writes[0].content, result.content);
        assert.match(result.state, /2\| const two = 22;/);
        // The file exists: even `whole` becomes a patch of the region.
        const auto = fakeClient([answerOf('@@ 3-3 @@\nconst three = 33;')]);
        const second = await runBackRequest({
            client: auto,
            path: 'src/a.js',
            prompt: 'make three 33',
            root: dir,
            write: async () => 'ok',
        });
        assert.equal(second.mode, 'patch');
        // The first writer did not touch the disk: the file still has two = 2.
        assert.equal(second.content, 'const one = 1;\nconst two = 2;\nconst three = 33;\n');
        // The input of the narrow request carried the numbered lines of the file.
        const input = auto.calls[0].input[0].content[0].text;
        assert.match(input, /1\| const one = 1;/);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('a back request that cannot write keeps the old file and answers why', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-back-fail-'));
    try {
        await writeFile(path.join(dir, 'a.txt'), 'old text\n', 'utf8');
        const client = fakeClient([answerOf('@@ 1-1 @@\nnew text')]);
        const result = await runBackRequest({
            client,
            path: 'a.txt',
            prompt: 'rewrite it',
            root: dir,
            write: async () => { throw new Error('the disk is read-only'); },
        });
        assert.equal(result.ok, false);
        assert.equal(result.error, 'the disk is read-only');
        assert.match(result.state, /The file as it is \(unchanged\)/);
        assert.match(result.state, /1\| old text/);
        const answer = backRequestAnswer(result);
        assert.match(answer, /was not written: the disk is read-only/);
        assert.match(answer, /unchanged/);
        assert.equal(await readFile(path.join(dir, 'a.txt'), 'utf8'), 'old text\n');
        // A model that says nothing is a failure with the old state too.
        const silent = await runBackRequest({
            client: fakeClient([answerOf('   ')]),
            path: 'a.txt',
            prompt: 'rewrite it',
            root: dir,
            write: async () => 'ok',
        });
        assert.equal(silent.ok, false);
        assert.match(silent.error, /no text of the file/);
        assert.match(silent.state, /1\| old text/);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('back patches reject unmarked, invalid and overlapping ranges without calling writer', async () => {
    const current = 'one\ntwo\nthree\n';
    for (const text of ['one line', '@@ 1-999 @@\nshort', '@@ 2-2 @@\nx\n@@ 2-3 @@\ny', '@@ 3-2 @@\nx']) {
        let writes = 0;
        const result = await runBackRequest({ client: fakeClient([answerOf(text)]), path: 'x.txt', prompt: 'edit', current, write: async () => { writes++; } });
        assert.equal(result.ok, false, text);
        assert.equal(writes, 0);
    }
});

test('the existing text of a file is read whole and is empty for a missing file', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-existing-'));
    try {
        await writeFile(path.join(dir, 'a.txt'), 'hello\n', 'utf8');
        assert.equal(await existingText(dir, 'a.txt'), 'hello\n');
        assert.equal(await existingText(dir, 'missing.txt'), '');
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('the gate holds the writing tools until write_ready, then opens them for the next turn', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-gate-turn-'));
    try {
        const client = fakeClient([
            // The inspection turn: actions are advertised, but still guarded.
            withCalls('', [{ name: 'read_file', arguments: { path: 'a.txt' } }]),
            // The model calls a write before the gate: it is not run.
            withCalls('', [{ name: 'write_file', arguments: { path: 'a.txt', content: 'no' } }]),
            // The gate opens alone.
            withCalls('', [{ name: 'write_ready', arguments: { purpose: 'logic', outputTokens: 500 } }]),
            // The write turn: the tools are open, one turn after the gate.
            withCalls('', [{ name: 'write_file', arguments: { path: 'a.txt', content: 'yes' } }]),
            answerOf('done'),
        ]);
        const events = [];
        const hub = realHub();
        const publish = hub.publish;
        hub.publish = (runId, event) => { events.push(event); publish?.(runId, event); };
        // The hub runs the real fs tools on the test directory.
        hub.runTool = async (runId, name, args) => {
            const { executeToolRequest } = await import('../src/tools/tools.js');
            return await executeToolRequest(name, args, { root: dir, approve: 'all' });
        };
        await writeFile(path.join(dir, 'a.txt'), 'hello\n', 'utf8');
        const agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: dir });
        await agent.start(
            { id: 'run-gate', cwd: dir, controller: new AbortController() },
            { type: 'start', command: 'run', prompt: 'change the file', cwd: dir },
        );
        const namesOf = (call) => (call.tools ?? []).map((tool) => tool.name);
        // Turn 1: the model can discover the tools, but cannot execute actions yet.
        assert.ok(namesOf(client.calls[0]).includes('write_ready'));
        assert.ok(namesOf(client.calls[0]).includes('write_file'));
        assert.ok(namesOf(client.calls[0]).includes('run_command'));
        assert.ok(namesOf(client.calls[0]).includes('ai_image'));
        // Turn 2: still closed — the write call is refused with the gate message.
        assert.ok(namesOf(client.calls[1]).includes('write_file'));
        const refused = client.calls[2].input.filter((item) => item.type === 'function_call_output').at(-1);
        assert.match(refused.output, /write gate is closed/);
        // Turn 3: still the closed catalog, the gate is handled by the agent itself.
        assert.ok(namesOf(client.calls[2]).includes('write_file'));
        const gateOut = client.calls[3].input.filter((item) => item.type === 'function_call_output').at(-1);
        assert.match(gateOut.output, /Write-ready\. The writing tools are open/);
        // Turn 4: the tools are open; the craft and the purpose arrived with this turn.
        assert.ok(namesOf(client.calls[4]).includes('write_file'));
        // The gate stays in the catalog: the back requests use it after the gate opens.
        assert.ok(namesOf(client.calls[4]).includes('write_ready'));
        assert.ok(client.calls[4].input.some((item) => item.role === 'user' && JSON.stringify(item.content).includes('## How to write')));
        assert.ok(client.calls[4].input.some((item) => item.role === 'user' && JSON.stringify(item.content).includes('logic')));
        // The write turn has a budget.
        assert.ok(client.calls[4].maxOutputTokens > 0);
        assert.equal(await readFile(path.join(dir, 'a.txt'), 'utf8'), 'yes');
        // The gate event went to the bus.
        const ready = events.filter((event) => event.type === 'write.ready');
        assert.equal(ready.length, 1);
        assert.equal(ready[0].purpose, 'logic');
        assert.equal(ready[0].outputTokens, 500);
        assert.ok(ready[0].maxOutputTokens > 0);
        // The blocks were not sent before the gate.
        for (const call of client.calls.slice(0, 3)) {
            assert.ok(!call.input.some((item) => item.role === 'user' && JSON.stringify(item.content).includes('## How to write')));
        }
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('write_ready patches an existing file through the gate and keeps the rest', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-gate-patch-'));
    try {
        await writeFile(path.join(dir, 'a.txt'), 'one\ntwo\nthree\n', 'utf8');
        const client = fakeClient([
            withCalls('', [{
                name: 'write_ready',
                arguments: { path: 'a.txt', prompt: 'make two 22', how: 'patch', from: 2, to: 2 },
            }]),
            answerOf('@@ 2-2 @@\nconst two = 22;'),
            answerOf('done'),
        ]);
        const events = [];
        const hub = realHub();
        hub.publish = (runId, event) => { events.push(event); };
        hub.runTool = async (runId, name, args) => {
            const { executeToolRequest } = await import('../src/tools/tools.js');
            return await executeToolRequest(name, args, { root: dir, approve: 'all' });
        };
        const agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: dir });
        await agent.start(
            { id: 'run-patch', cwd: dir, controller: new AbortController() },
            { type: 'start', command: 'run', prompt: 'edit the file', cwd: dir },
        );
        // The narrow request sees the numbered lines of the file: the server really read it.
        const narrow = client.calls[1].input[0].content[0].text;
        assert.match(narrow, /1\| one/);
        assert.match(narrow, /2\| two/);
        const result = events.find((event) => event.type === 'back.result');
        assert.equal(result.ok, true);
        assert.equal(result.mode, 'patch');
        assert.deepEqual(result.edits, [{ startLine: 2, endLine: 2, text: 'const two = 22;' }]);
        assert.equal(await readFile(path.join(dir, 'a.txt'), 'utf8'), 'one\nconst two = 22;\nthree\n');
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('a back request refuses to overwrite a file that changed on disk after it was read', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-gate-race-'));
    try {
        const file = path.join(dir, 'a.txt');
        await writeFile(file, 'one\ntwo\nthree\n', 'utf8');
        const client = fakeClient([
            withCalls('', [{
                name: 'write_ready',
                arguments: { path: 'a.txt', prompt: 'make two 22', how: 'patch', from: 2, to: 2 },
            }]),
            async () => {
                // The user edits the file while the narrow model call is in flight.
                await writeFile(file, 'one\ntwo changed by the user\nthree\n', 'utf8');
                return answerOf('@@ 2-2 @@\nconst two = 22;');
            },
            answerOf('done'),
        ]);
        const events = [];
        const hub = realHub();
        hub.publish = (runId, event) => { events.push(event); };
        hub.runTool = async (runId, name, args) => {
            const { executeToolRequest } = await import('../src/tools/tools.js');
            return await executeToolRequest(name, args, { root: dir, approve: 'all' });
        };
        const agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: dir });
        await agent.start(
            { id: 'run-race', cwd: dir, controller: new AbortController() },
            { type: 'start', command: 'run', prompt: 'edit the file', cwd: dir },
        );
        const result = events.find((event) => event.type === 'back.result');
        assert.equal(result.ok, false);
        assert.match(result.error, /changed on disk/);
        // The user's edit is kept.
        assert.equal(await readFile(file, 'utf8'), 'one\ntwo changed by the user\nthree\n');
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('write_ready asks the stronger model of the family for a hard file and sends the context', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-gate-strong-'));
    try {
        await writeFile(path.join(dir, 'AGENTS.md'), 'Use the tokens.\n', 'utf8');
        await writeFile(path.join(dir, 'hero.scss'), Array.from({ length: 90 }, (_, index) => `.hero__item-${index} { color: red; }`).join('\n') + '\n', 'utf8');
        const client = fakeClient([
            withCalls('', [{
                name: 'write_ready',
                arguments: { path: 'hero.scss', prompt: 'restyle the hero', how: 'patch', from: 1, to: 1, context: 'the hero lives in Hero.astro' },
            }]),
            answerOf('@@ 1-1 @@\n.hero__item-0 { color: var(--color-accent); }'),
            answerOf('done'),
        ]);
        const events = [];
        const hub = realHub();
        hub.publish = (runId, event) => { events.push(event); };
        hub.runTool = async (runId, name, args) => {
            const { executeToolRequest } = await import('../src/tools/tools.js');
            return await executeToolRequest(name, args, { root: dir, approve: 'all' });
        };
        const config = {
            model: 'gpt-6.1-terra',
            modelFamilies: { gpt: ['gpt-6.1-terra', 'gpt-6.2-sol'] },
            write: { escalate: true, complexKinds: ['scss'], complexLines: 80 },
        };
        const agent = createServerAgent({ hub, config, client, root: dir });
        await agent.start(
            { id: 'run-strong', cwd: dir, controller: new AbortController() },
            { type: 'start', command: 'run', prompt: 'restyle the hero', cwd: dir },
        );
        // The narrow call is the second request: the stronger model, with the context.
        const narrow = client.calls[1];
        assert.equal(narrow.model, 'gpt-6.2-sol');
        const text = narrow.input[0].content[0].text;
        assert.match(text, /## The task of the run/);
        assert.match(text, /restyle the hero/);
        assert.match(text, /## The rules of the project/);
        assert.match(text, /the hero lives in Hero\.astro/);
        const request = events.find((event) => event.type === 'back.request');
        assert.equal(request.model, 'gpt-6.2-sol');
        assert.equal(request.escalated, true);
        const result = events.find((event) => event.type === 'back.result');
        assert.equal(result.ok, true);
        assert.equal(result.model, 'gpt-6.2-sol');
        assert.equal(result.escalated, true);
        const gateOut = client.calls[2].input.find((item) => item.type === 'function_call_output' && item.call_id === 'call_0');
        assert.match(gateOut.output, /stronger model gpt-6\.2-sol/);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('write_ready with model "stronger" asks the stronger model even for a small file', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-gate-strong-named-'));
    try {
        await writeFile(path.join(dir, 'a.js'), 'const a = 1;\n', 'utf8');
        const client = fakeClient([
            withCalls('', [{
                name: 'write_ready',
                arguments: { path: 'a.js', prompt: 'rename the variable', how: 'patch', from: 1, to: 1, model: 'stronger' },
            }]),
            answerOf('@@ 1-1 @@\nconst answer = 1;'),
            answerOf('done'),
        ]);
        const events = [];
        const hub = realHub();
        hub.publish = (runId, event) => { events.push(event); };
        hub.runTool = async (runId, name, args) => {
            const { executeToolRequest } = await import('../src/tools/tools.js');
            return await executeToolRequest(name, args, { root: dir, approve: 'all' });
        };
        const config = {
            model: 'gpt-6.1-terra',
            modelFamilies: { gpt: ['gpt-6.1-terra', 'gpt-6.2-sol'] },
            write: { escalate: true },
        };
        const agent = createServerAgent({ hub, config, client, root: dir });
        await agent.start(
            { id: 'run-strong-named', cwd: dir, controller: new AbortController() },
            { type: 'start', command: 'run', prompt: 'rename a variable', cwd: dir },
        );
        assert.equal(client.calls[1].model, 'gpt-6.2-sol');
        // The rest of the run stays on the model of the run.
        assert.equal(client.calls[2].model, 'gpt-6.1-terra');
        const request = events.find((event) => event.type === 'back.request');
        assert.equal(request.stronger, true);
        assert.equal(request.escalated, true);
        assert.equal(await readFile(path.join(dir, 'a.js'), 'utf8'), 'const answer = 1;\n');
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('write_ready with path and prompt makes a back request and reports its state', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-gate-back-'));
    try {
        const client = fakeClient([
            withCalls('', [{
                name: 'write_ready',
                arguments: { path: 'src/hello.js', prompt: 'export a greeting', purpose: 'the greeting module', outputTokens: 200 },
            }]),
            answerOf('export const hello = "hello";\n'),
            answerOf('done'),
        ]);
        const events = [];
        const hub = realHub();
        hub.publish = (runId, event) => { events.push(event); };
        hub.runTool = async (runId, name, args) => {
            const { executeToolRequest } = await import('../src/tools/tools.js');
            return await executeToolRequest(name, args, { root: dir, approve: 'all' });
        };
        const agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: dir });
        await agent.start(
            { id: 'run-back', cwd: dir, controller: new AbortController() },
            { type: 'start', command: 'run', prompt: 'make the greeting', cwd: dir },
        );
        // The narrow request is the second call: no tools, the whole text of the file.
        const narrow = client.calls[1];
        assert.equal(narrow.tools, null);
        assert.ok(narrow.maxOutputTokens > 0);
        assert.match(narrow.instructions, /answer with its whole text/);
        assert.equal(await readFile(path.join(dir, 'src', 'hello.js'), 'utf8'), 'export const hello = "hello";\n');
        // The model got the answer with the new state of the file.
        const gateOut = client.calls[2].input.find((item) => item.type === 'function_call_output' && item.call_id === 'call_0');
        assert.match(gateOut.output, /Write-ready\. The file src\/hello\.js is written/);
        assert.match(gateOut.output, /1\| export const hello = "hello";/);
        // The three events of the gate and the back request went to the bus.
        assert.equal(events.filter((event) => event.type === 'write.ready').length, 1);
        const request = events.find((event) => event.type === 'back.request');
        assert.equal(request.path, 'src/hello.js');
        assert.equal(request.prompt, 'export a greeting');
        assert.ok(request.maxOutputTokens > 0);
        const result = events.find((event) => event.type === 'back.result');
        assert.equal(result.ok, true);
        assert.equal(result.path, 'src/hello.js');
        assert.ok(result.bytes > 0);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('write_ready with ready_write alias works and the back request limit is kept', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-gate-limit-'));
    try {
        const calls = [];
        for (let index = 0; index < BACK_REQUEST_LIMIT + 1; index += 1) {
            calls.push(withCalls('', [{ name: 'ready_write', arguments: { path: `f${index}.txt`, prompt: `write ${index}` } }]));
        }
        calls.push(answerOf('done'));
        const client = fakeClient([
            ...calls.flatMap((item) => [item, answerOf(`text ${Math.random()}`)]),
        ]);
        const hub = realHub();
        hub.runTool = async (runId, name, args) => {
            const { executeToolRequest } = await import('../src/tools/tools.js');
            return await executeToolRequest(name, args, { root: dir, approve: 'all' });
        };
        const agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: dir });
        await agent.start(
            { id: 'run-limit', cwd: dir, controller: new AbortController() },
            { type: 'start', command: 'run', prompt: 'write files', cwd: dir, maxTurns: BACK_REQUEST_LIMIT + 4 },
        );
        const outputs = client.calls
            .flatMap((call) => call.input)
            .filter((item) => item.type === 'function_call_output')
            .map((item) => String(item.output));
        // Each back request writes one file; the answer of every call is in the history.
        const unique = [...new Set(outputs)];
        assert.equal(unique.filter((text) => /is written/.test(text)).length, BACK_REQUEST_LIMIT);
        assert.ok(unique.some((text) => /requests per run are the limit/.test(text)));
        // Only the first BACK_REQUEST_LIMIT files are on the disk.
        for (let index = 0; index < BACK_REQUEST_LIMIT; index += 1) {
            assert.match(await readFile(path.join(dir, `f${index}.txt`), 'utf8'), /^text /);
        }
        await assert.rejects(readFile(path.join(dir, `f${BACK_REQUEST_LIMIT}.txt`), 'utf8'));
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('a second read of an unchanged file is answered from the cache, and a write clears it', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-gate-read-'));
    try {
        await writeFile(path.join(dir, 'a.txt'), 'hello\n', 'utf8');
        const client = fakeClient([
            withCalls('', [{ name: 'read_file', arguments: { path: 'a.txt' } }]),
            withCalls('', [{ name: 'read_file', arguments: { path: 'a.txt' } }]),
            withCalls('', [{ name: 'write_ready', arguments: {} }]),
            withCalls('', [{ name: 'write_file', arguments: { path: 'a.txt', content: 'bye\n' } }]),
            withCalls('', [{ name: 'read_file', arguments: { path: 'a.txt' } }]),
            answerOf('done'),
        ]);
        const hub = realHub();
        hub.runTool = async (runId, name, args) => {
            const { executeToolRequest } = await import('../src/tools/tools.js');
            return await executeToolRequest(name, args, { root: dir, approve: 'all' });
        };
        const agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: dir });
        await agent.start(
            { id: 'run-read', cwd: dir, controller: new AbortController() },
            { type: 'start', command: 'run', prompt: 'read and write', cwd: dir },
        );
        const outputs = client.calls
            .flatMap((call) => call.input)
            .filter((item) => item.type === 'function_call_output')
            .map((item) => String(item.output));
        assert.ok(outputs.some((text) => /1\| hello/.test(text)));
        const notes = outputs.filter((text) => /already read/.test(text));
        assert.ok(notes.length >= 1, 'the second read is answered from the cache');
        assert.doesNotMatch(notes[0], /1\| hello/);
        // After the write the read returns the new text.
        assert.ok(outputs.some((text) => /1\| bye/.test(text)));
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
