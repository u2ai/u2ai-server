/**
 * @file test/skills-install.test.js
 * @module test/skills-install
 * @purpose Tests of the skills of GitHub: the search, the archive and the installation into
 *          the folders of the house. The network is not touched: the archive and the answer
 *          of the search are made here.
 *
 * @depends node:test, node:assert, node:zlib, node:fs/promises, node:os, node:path,
 *          src/tools/skills-install, src/tools/tools
 * @ai.tags test, skills, github, install
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { installSkillPack, readTarGz, searchSkillPacks } from '../src/tools/skills-install.js';
import { TOOL_SPECS, toolAllowed } from '../src/tools/tools.js';

/**
 * A tar archive of the given files, packed with gzip.
 * @param {{ name: string, data: Buffer|string }[]} files
 * @returns {Buffer}
 */
function tarGzOf(files) {
    const blocks = [];
    for (const file of files) {
        const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(String(file.data), 'utf8');
        const header = Buffer.alloc(512);
        header.write(file.name, 0, 100, 'utf8');
        header.write('0000644\0', 100, 8, 'ascii');
        header.write('0000000\0', 108, 8, 'ascii');
        header.write('0000000\0', 116, 8, 'ascii');
        header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
        header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
        header.write('        ', 148, 8, 'ascii');
        header.write('0', 156, 1, 'ascii');
        header.write('ustar\0', 257, 6, 'ascii');
        header.write('00', 263, 2, 'ascii');
        let sum = 0;
        for (const byte of header) sum += byte;
        header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
        blocks.push(header);
        const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
        data.copy(padded);
        blocks.push(padded);
    }
    blocks.push(Buffer.alloc(1024));
    return gzipSync(Buffer.concat(blocks));
}

/** The answer of a fetch that carries the given bytes. */
const answerOf = (bytes) => ({
    ok: true,
    status: 200,
    url: 'https://codeload.github.com/acme/pack/tar.gz/HEAD',
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
});

const PACK = tarGzOf([
    { name: 'pack-main/svelte/SKILL.md', data: '---\nname: svelte\ndescription: Svelte 5 runes\n---\n\n# Svelte\n' },
    { name: 'pack-main/svelte/references/runes.md', data: '$state, $derived\n' },
    { name: 'pack-main/astro/SKILL.md', data: '---\nname: astro\n---\n\n# Astro\n' },
    { name: 'pack-main/README.md', data: 'not a skill\n' },
]);

test('the tools of the skills are in the catalog and behind the flag of the skills', () => {
    assert.equal(TOOL_SPECS.skills_search.category, 'read');
    assert.equal(TOOL_SPECS.skills_search.group, 'skills');
    assert.equal(TOOL_SPECS.skills_install.category, 'write');
    assert.deepEqual(TOOL_SPECS.skills_install.parameters.required, ['source']);
    assert.equal(toolAllowed('skills_search', { tools: { skills: true } }), true);
    assert.equal(toolAllowed('skills_install', { tools: { skills: false } }), false);
});

test('an archive is read: the names and the bytes of its files', () => {
    const entries = readTarGz(PACK);
    const names = entries.map((entry) => entry.name);
    assert.ok(names.includes('pack-main/svelte/SKILL.md'), names.join(', '));
    assert.equal(Buffer.from(entries.find((entry) => entry.name === 'pack-main/astro/SKILL.md').data).toString(), '---\nname: astro\n---\n\n# Astro\n');
});

test('every folder with a SKILL.md is installed into the project', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-skills-'));
    const out = await installSkillPack({ source: 'acme/pack', root, fetchImpl: async () => answerOf(PACK) });
    assert.equal(out.ok, true, out.error);
    assert.deepEqual(out.installed.map((item) => item.name).sort(), ['astro', 'svelte']);
    const skill = await readFile(path.join(root, '.agents', 'skills', 'svelte', 'SKILL.md'), 'utf8');
    assert.match(skill, /Svelte 5 runes/);
    assert.equal(await readFile(path.join(root, '.agents', 'skills', 'svelte', 'references', 'runes.md'), 'utf8'), '$state, $derived\n');
    assert.deepEqual((await readdir(path.join(root, '.agents', 'skills'))).sort(), ['astro', 'svelte']);
});

test('only the named skills are installed, and the rest is named as skipped', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-skills-'));
    const out = await installSkillPack({ source: 'https://github.com/acme/pack', root, skills: ['svelte'], fetchImpl: async () => answerOf(PACK) });
    assert.equal(out.ok, true, out.error);
    assert.deepEqual(out.installed.map((item) => item.name), ['svelte']);
    assert.deepEqual(out.skipped, ['astro']);
});

test('a pack without a SKILL.md is not a pack of skills', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-skills-'));
    const plain = tarGzOf([{ name: 'pack-main/README.md', data: 'nothing here\n' }]);
    const out = await installSkillPack({ source: 'acme/plain', root, fetchImpl: async () => answerOf(plain) });
    assert.equal(out.ok, false);
    assert.match(out.error, /no SKILL\.md/);
});

test('a path that leaves the folder is refused, and so is a wrong source', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-skills-'));
    const evil = tarGzOf([
        { name: 'pack-main/evil/SKILL.md', data: '# evil\n' },
        { name: 'pack-main/evil/../../outside.txt', data: 'no\n' },
    ]);
    const out = await installSkillPack({ source: 'acme/evil', root, fetchImpl: async () => answerOf(evil) });
    assert.equal(out.ok, true, out.error);
    assert.deepEqual(out.installed.map((item) => item.files), [1], 'only the SKILL.md is written');
    const wrong = await installSkillPack({ source: 'not a repository', root, fetchImpl: async () => answerOf(evil) });
    assert.equal(wrong.ok, false);
    assert.match(wrong.error, /not a repository of GitHub/);
});

test('the search answers with the repositories, the best starred first', async () => {
    const found = await searchSkillPacks({
        query: 'svelte agent skills',
        fetchImpl: async (url) => {
            assert.match(String(url), /^https:\/\/api\.github\.com\/search\/repositories\?q=svelte%20agent%20skills/);
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    items: [
                        { name: 'svelte-skills', full_name: 'acme/svelte-skills', description: 'Svelte 5', stargazers_count: 120, html_url: 'https://github.com/acme/svelte-skills', default_branch: 'main', topics: ['svelte'] },
                        { name: 'other', full_name: 'acme/other', description: '', stargazers_count: 3, html_url: 'https://github.com/acme/other' },
                    ],
                }),
            };
        },
    });
    assert.equal(found.ok, true, found.error);
    assert.equal(found.items.length, 2);
    assert.deepEqual(found.items[0], {
        name: 'svelte-skills',
        fullName: 'acme/svelte-skills',
        description: 'Svelte 5',
        stars: 120,
        url: 'https://github.com/acme/svelte-skills',
        branch: 'main',
        updatedAt: '',
        topics: ['svelte'],
    });
    const empty = await searchSkillPacks({ query: '  ' });
    assert.equal(empty.ok, false);
    assert.match(empty.error, /empty/);
});
