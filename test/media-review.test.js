/**
 * @file test/media-review.test.js
 * @module test/media-review
 * @purpose The exceptional media review tool of the server: a video/animation/picture goes
 *          to openai/gpt-6.3-astra as frames and the report comes back to the agent.
 * @depends node:test, node:assert, tools/tools
 * @ai.tags test, server, media, review, astra
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import sharp from 'sharp';

import { executeTool, TOOL_SPECS, TOOL_NAMES, toolCategory, toolRisk } from '../src/tools/tools.js';

test('review_media is in the catalog as a read tool', () => {
    assert.ok(TOOL_NAMES.includes('review_media'));
    assert.equal(TOOL_SPECS.review_media.category, 'read');
    assert.equal(toolCategory('review_media'), 'read');
    assert.equal(toolRisk('review_media'), 'low');
    assert.match(TOOL_SPECS.review_media.description, /gpt-6\.3-astra/);
    assert.deepEqual(TOOL_SPECS.review_media.parameters.required, ['path']);
});

test('a review sends the frames to gpt-6.3-astra and answers with problems and tasks', async () => {
    const solid = async (value) => await sharp(Buffer.alloc(8 * 8 * 4, value), {
        raw: { width: 8, height: 8, channels: 4 },
    }).png().toBuffer();
    const first = await solid(200);
    const second = await solid(100);
    const gif = await sharp([first, second], { join: { across: 1, animated: true } })
        .gif({ loop: 0, delay: [120, 80] })
        .toBuffer();
    const root = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-review-'));
    const seen = [];
    const client = {
        responses: {
            async create(body) {
                seen.push(body);
                return {
                    id: 'resp_review',
                    status: 'completed',
                    model: body.model,
                    output: [{
                        type: 'message',
                        content: [{
                            type: 'output_text',
                            text: JSON.stringify({
                                summary: 'The frame changes from light to dark.',
                                problems: [{
                                    where: 'frame 1 (120 ms)',
                                    what: 'The contrast drops suddenly.',
                                    why: 'The transition reads as a flash.',
                                    fix: 'Use a smoother transition between the two states.',
                                }],
                                tasks: [{
                                    title: 'Smooth the transition',
                                    detail: 'Check the transition in the page.',
                                    files: ['src/styles.scss'],
                                }],
                            }),
                        }],
                    }],
                    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
                };
            },
        },
    };
    try {
        await writeFile(path.join(root, 'clip.gif'), gif);
        const out = await executeTool('review_media', {
            path: 'clip.gif',
            question: 'Does the transition flash?',
            frames: 2,
        }, { root, config: { tools: {} }, client });
        assert.equal(seen.length, 1);
        assert.equal(seen[0].model, 'openai/gpt-6.3-astra');
        assert.equal(seen[0].schemaName, 'media_review');
        assert.equal(seen[0].tools, null);
        const content = seen[0].input[0].content;
        const images = content.filter((part) => part.type === 'input_image');
        assert.equal(images.length, 2);
        assert.match(images[0].image_url, /^data:image\/png;base64,/);
        assert.match(out.text, /openai\/gpt-6\.3-astra/);
        assert.match(out.text, /contrast drops suddenly/);
        assert.match(out.text, /Smooth the transition/);
        assert.equal(out.data.model, 'openai/gpt-6.3-astra');
        assert.equal(out.data.frames.frames, 2);
        assert.equal(out.data.review.problems.length, 1);
        assert.equal(out.data.review.tasks.length, 1);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
