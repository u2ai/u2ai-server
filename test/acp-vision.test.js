/**
 * @file test/acp-vision.test.js
 * @module test/acp-vision
 * @purpose The vision of the house: a picture is not a wall of characters.
 *
 *   The house gives a picture to a model as a data URL, and it recognizes that URL in the
 *   text: the payload is cut out and goes into the request as an image. So a model that
 *   reads such a URL **sees** the picture — the request does not grow by the size of it.
 *
 *   Two things are held here:
 *
 *   - the words the model is given about it (без них модель считает data URL шумом);
 *   - the tool that looks at a picture of the project.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';

import { executeTool, TOOL_SPECS } from '../src/tools/tools.js';
import { VISION_INSTRUCTIONS } from '@u2ai/shared/vision';
import { scrubDataUrls, assetPart } from '@u2ai/shared/data-urls';

/** The bytes of a picture of one pixel. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/**
 * A project with one picture.
 * @returns {Promise<{ root: string, cleanup: Function }>}
 */
async function projectWithPicture() {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-vision-'));
    await writeFile(path.join(root, 'logo.png'), Buffer.from(PNG, 'base64'));
    return { root, cleanup: async () => { await rm(root, { recursive: true, force: true }); } };
}

test('the words of the house tell the model that a data URL is a picture', () => {
    assert.match(VISION_INSTRUCTIONS, /data URL/);
    assert.match(VISION_INSTRUCTIONS, /not text/);
    // The модель должна знать, как получить байты картинки.
    assert.match(VISION_INSTRUCTIONS, /ai-image b64/);
    // The attachment не обязан быть: картинку можно посмотреть самому.
    assert.match(VISION_INSTRUCTIONS, /does not have to attach/);
});

test('the tool that looks at a picture is in the catalog', () => {
    assert.ok(TOOL_SPECS.view_image);
    assert.match(TOOL_SPECS.view_image.description, /picture/);
});

test('the tool that looks at a picture gives the bytes as a data URL', async () => {
    const { root, cleanup } = await projectWithPicture();
    try {
        const answer = await executeTool('view_image', { path: 'logo.png' }, { root, config: null });
        // The data URL в тексте ответа — её дом узнает и отдаст модели как картинку.
        assert.match(answer.text, /data:image\/png;base64,/);
        assert.match(answer.text, /logo\.png/);
        // The тип — по байтам.
        // **Данные — это данные.** `data` — то, что дом знает о инструменте, а не обёртка.
        assert.equal(answer.data.mime, 'image/png');
        assert.ok(answer.data.bytes > 0);
    } finally {
        await cleanup();
    }
});

test('the data URL of the picture is cut out of the text and given as an image', () => {
    // The дом узнаёт data URL в тексте: payload вырезается, а модель получает картинку.
    const { text, assets } = scrubDataUrls(`The picture: data:image/png;base64,${PNG}`);
    assert.equal(assets.length, 1);
    assert.equal(assets[0].kind, 'image');
    assert.ok(!text.includes(PNG));
    const part = assetPart(assets[0]);
    assert.equal(part.type, 'input_image');
    assert.match(part.image_url, /^data:image\/png;base64,/);
});

test('the picture is not looked at outside the root', async () => {
    const { root, cleanup } = await projectWithPicture();
    try {
        await assert.rejects(
            () => executeTool('view_image', { path: '../outside.png' }, { root, config: null }),
            /outside|working directory/,
        );
    } finally {
        await cleanup();
    }
});

test('the picture of the prompt reaches the body of the request of the model', async () => {
    // The живая проверка: тело запроса перехватывается, и в нём должна быть картинка.
    const bodies = [];
    // The клиент теста — тот же путь, что и у агента: `responses.create`.
    const agentClient = {
        config: { model: 'test-model' },
        responses: {
            async create(body) {
                bodies.push(body);
                return {
                    output: [],
                    output_text: 'I see a picture.',
                    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
                    status: 'completed',
                };
            },
        },
    };
    const { createServerAgent } = await import('../src/server/agent.js');
    const agent = createServerAgent({
        hub: { publish: () => {}, runTool: async () => ({ ok: true, output: '', summary: '', changes: [], error: null }) },
        config: { model: 'test-model' },
        root: process.cwd(),
        client: agentClient,
    });
    const answer = await agent.answer({
        prompt: 'What is on the picture?',
        parts: [{ type: 'input_image', image_url: `data:image/png;base64,${PNG}` }],
        tools: [],
    });
    assert.equal(answer.text, 'I see a picture.');
    assert.equal(bodies.length, 1);
    // The картинка — в теле запроса, а не в тексте.
    const content = bodies[0].input[0].content;
    assert.equal(content[0].type, 'input_text');
    assert.match(content[0].text, /What is on the picture\?/);
    const image = content.find((part) => part.type === 'input_image');
    assert.ok(image, 'the request must carry the picture');
    assert.match(image.image_url, /^data:image\/png;base64,/);
});

test('the picture of the prompt does not grow the text of the request', async () => {
    // The base64 не едет в тексте: текст остаётся текстом.
    const bodies = [];
    const agentClient = {
        config: { model: 'test-model' },
        responses: {
            async create(body) {
                bodies.push(body);
                return { output: [], output_text: 'ok', status: 'completed' };
            },
        },
    };
    const { createServerAgent } = await import('../src/server/agent.js');
    const agent = createServerAgent({
        hub: { publish: () => {}, runTool: async () => ({ ok: true, output: '', summary: '', changes: [], error: null }) },
        config: { model: 'test-model' },
        root: process.cwd(),
        client: agentClient,
    });
    await agent.answer({
        prompt: 'look',
        parts: [{ type: 'input_image', image_url: `data:image/png;base64,${PNG}` }],
        tools: [],
    });
    const text = bodies[0].input[0].content[0].text;
    assert.ok(!text.includes(PNG), 'the base64 must not be in the text');
});
