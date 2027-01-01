/**
 * @file test/external.test.js
 * @module test/external
 * @purpose The external CLIs of the house: where they are looked for and how they run.
 *
 *   The pictures of the house are made by `ai-image` (@u2ai/images), and the screens are
 *   taken apart by `ai-decompose` (@u2ai/decomposer). The server calls them; it does not
 *   reimplement them.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, chmod } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
    EXTERNAL_CLIS,
    externalCliCandidates,
    resolveExternalCli,
    runExternalCli,
} from '../src/tools/external.js';
import { TOOL_SPECS, TOOL_NAMES, executeTool, toolAllowed } from '../src/tools/tools.js';

test('the external CLIs of the house are named', () => {
    assert.ok(EXTERNAL_CLIS['ai-image'], 'the pictures are made by ai-image');
    assert.equal(EXTERNAL_CLIS['ai-image'].package, '@u2ai/image');
    assert.equal(EXTERNAL_CLIS['ai-image'].env, 'AI_IMAGE_BIN');
    assert.ok(EXTERNAL_CLIS['ai-decompose'], 'the screens are taken apart by ai-decompose');
});

test('the binary is looked for in the variable of the system first', () => {
    const candidates = externalCliCandidates('ai-image', {
        root: '/root',
        env: { AI_IMAGE_BIN: '/somewhere/ai-image' },
    });
    assert.equal(candidates[0], path.resolve('/somewhere/ai-image'));
    assert.ok(candidates.some((item) => item.includes(path.join('u2ai-images', 'bin', 'ai-image.js'))));
    assert.ok(candidates.some((item) => item.includes(path.join('node_modules', '@u2ai', 'image'))));
});

test('a .js entry is run with the same node that runs the server', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-ext-'));
    const script = path.join(root, 'fake.js');
    await writeFile(script, 'console.log("the picture is made");', 'utf8');
    const found = await resolveExternalCli('ai-image', {
        root,
        env: { AI_IMAGE_BIN: script },
    });
    assert.equal(found.command, process.execPath);
    assert.deepEqual(found.args, [script]);

    const out = await runExternalCli('ai-image', ['generate', 'a cat'], { root, env: { AI_IMAGE_BIN: script } });
    assert.equal(out.code, 0);
    assert.match(out.stdout, /the picture is made/);
});

test('a CLI that is not installed says so', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-ext-'));
    await assert.rejects(
        () => runExternalCli('ai-image', ['generate'], { root, env: { PATH: '' } }),
        /not installed/,
    );
});

test('the tool of the pictures is in the catalog of the server', () => {
    assert.ok(TOOL_NAMES.includes('ai_image'));
    const spec = TOOL_SPECS.ai_image;
    assert.equal(spec.category, 'write', 'the pictures are written into the working directory');
    assert.equal(spec.group, 'images');
    assert.ok(spec.parameters.properties.command, 'the command of ai-image is named');
    assert.ok(spec.parameters.properties.args, 'the arguments of the command are named');
});

test('the tool of the pictures is switched off with the flag of the group', () => {
    assert.equal(toolAllowed('ai_image', { tools: {} }), true);
    assert.equal(toolAllowed('ai_image', { tools: { images: false } }), false);
});

test('the tool of the pictures calls the CLI of the house', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-ext-'));
    const script = path.join(root, 'fake.js');
    await writeFile(script, [
        'console.log(JSON.stringify({ type: "event", kind: "info", text: "the picture is made" }));',
        'console.log(JSON.stringify({ type: "result", status: "ok", files: ["pictures/cat.png"] }));',
    ].join('\n'), 'utf8');
    const previous = process.env.AI_IMAGE_BIN;
    process.env.AI_IMAGE_BIN = script;
    try {
        const out = await executeTool('ai_image', {
            command: 'generate',
            args: ['a cat in space', '--size', '1024x1024'],
        }, { root });
        assert.match(out.text, /the picture is made/);
        // The model has to know where the picture lies.
        assert.deepEqual(out.data.files, ['pictures/cat.png']);
        assert.match(out.text, /pictures\/cat\.png/);
        assert.equal(out.data.command, 'generate');
    } finally {
        if (previous === undefined) delete process.env.AI_IMAGE_BIN;
        else process.env.AI_IMAGE_BIN = previous;
    }
});

test('the help of the pictures is read without the machine flag', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-ext-'));
    const script = path.join(root, 'fake.js');
    await writeFile(script, [
        'const args = process.argv.slice(2);',
        'if (args.includes("--json")) { process.stderr.write("no flag"); process.exit(2); }',
        'console.log("ai-image background — remove the background of a picture.");',
        'console.log(args.join(" "));',
    ].join('\n'), 'utf8');
    const previous = process.env.AI_IMAGE_BIN;
    process.env.AI_IMAGE_BIN = script;
    try {
        const out = await executeTool('ai_image', { command: 'help', args: ['background'] }, { root });
        assert.match(out.text, /ai-image background/);
        assert.match(out.text, /help background/);
        assert.doesNotMatch(out.text, /--json/);
        const direct = await executeTool('ai_image', { command: 'background', args: ['--help'] }, { root });
        assert.doesNotMatch(direct.text, /--json/);
    } finally {
        if (previous === undefined) delete process.env.AI_IMAGE_BIN;
        else process.env.AI_IMAGE_BIN = previous;
    }
});

test('the tool of the pictures tells the model to read the help first', () => {
    const text = TOOL_SPECS.ai_image.description;
    assert.match(text, /command "help"/);
    assert.match(text, /--out/);
    assert.match(text, /background/);
    // The reference-derived asset is made from the reference and trimmed, not taken from the library.
    assert.match(text, /--trim/);
    assert.match(text, /reference/);
    assert.match(text, /Never substitute an old asset of the shared library/);
    // The edit route for a crop with overlapping objects and lettering is named.
    assert.match(text, /--background transparent/);
    assert.match(text, /chess piece from left-top corner/);
    assert.match(text, /do not loop on them/);
    // The shared library names its provenance and its limit.
    assert.match(TOOL_SPECS.asset_search.description, /shared by every project/);
    assert.match(TOOL_SPECS.asset_search.description, /source and the date/);
    assert.match(TOOL_SPECS.asset_use.description, /never link a library path/);
});

test('a cut-out of the pictures is trimmed or the model is told', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-ext-'));
    const script = path.join(root, 'fake.js');
    await writeFile(script, 'console.log(JSON.stringify({ type: "result", status: "ok", files: ["cut.png"] }));', 'utf8');
    const previous = process.env.AI_IMAGE_BIN;
    process.env.AI_IMAGE_BIN = script;
    try {
        const out = await executeTool('ai_image', { command: 'background', args: ['source.png', '--subject', 'piece', '--out', 'cut.png'] }, { root });
        assert.match(out.text, /cut\.png/);
        assert.match(out.text, /trim/i);
        const trimmed = await executeTool('ai_image', { command: 'background', args: ['source.png', '--trim', '--out', 'cut.png'] }, { root });
        assert.doesNotMatch(trimmed.text, /not trimmed yet/);
    } finally {
        if (previous === undefined) delete process.env.AI_IMAGE_BIN;
        else process.env.AI_IMAGE_BIN = previous;
    }
});

test('a CLI that fails is an answer, not a crash of the run', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-ext-'));
    const script = path.join(root, 'fake.js');
    await writeFile(script, 'process.stderr.write("no money\\n"); process.exit(3);', 'utf8');
    const previous = process.env.AI_IMAGE_BIN;
    process.env.AI_IMAGE_BIN = script;
    try {
        await assert.rejects(
            () => executeTool('ai_image', { command: 'generate', args: ['a cat'] }, { root }),
            /exited with code 3/,
        );
    } finally {
        if (previous === undefined) delete process.env.AI_IMAGE_BIN;
        else process.env.AI_IMAGE_BIN = previous;
    }
});
