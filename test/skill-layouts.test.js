/**
 * @file test/skill-layouts.test.js
 * @module test/skill-layouts
 * @purpose The layouts of the packs of the skills: the folders of the family of the agents,
 *          and the packs that are linked.
 *
 *   The house reads the layout of OpenCode (`.agents/skills`), the layout of OpenClaw
 *   (`skills` in the project and `~/.openclaw/skills`) and the layout of Claude Code.
 *   The installer of the family links the packs to the folders of the agents, and a link
 *   that is not a folder is a pack that nobody sees.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { discoverSkills, skillDirectories } from '../src/agent/skills.js';

test('the house reads the layouts of the family', () => {
    const dirs = skillDirectories('C:/project', { env: { HOME: 'C:/home' } }).map((dir) => dir.replace(/\\/g, '/'));
    assert.ok(dirs.includes('C:/project/.agents/skills'), 'the layout of OpenCode');
    assert.ok(dirs.includes('C:/project/skills'), 'the layout of OpenClaw, in the project');
    assert.ok(dirs.includes('C:/home/.agents/skills'), 'the global layout of the same agents');
    assert.ok(dirs.includes('C:/home/.openclaw/skills'), 'the global layout of OpenClaw');
});

test('the pack of the layout of OpenClaw is found', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-openclaw-'));
    const dir = path.join(root, 'skills', 'my-pack');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'SKILL.md'), '---\nname: my-pack\ndescription: A pack.\n---\nThe body.\n', 'utf8');
    const skills = await discoverSkills(root, { env: { HOME: path.join(root, 'home') } });
    const found = skills.find((skill) => skill.name === 'my-pack');
    assert.ok(found, 'the pack of the layout of OpenClaw is found');
    assert.equal(found.description, 'A pack.');
});

test('a linked pack is a pack too', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-linked-'));
    const source = path.join(root, 'source');
    await mkdir(source, { recursive: true });
    await writeFile(path.join(source, 'SKILL.md'), '---\nname: linked\ndescription: A linked pack.\n---\n', 'utf8');
    const dir = path.join(root, '.agents', 'skills');
    await mkdir(dir, { recursive: true });
    try {
        await symlink(source, path.join(dir, 'linked'), 'junction');
    } catch {
        return; // the machine does not allow the links
    }
    const skills = await discoverSkills(root, { env: { HOME: path.join(root, 'home') } });
    assert.ok(skills.some((skill) => skill.name === 'linked'), 'the linked pack is found');
});
