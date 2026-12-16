/**
 * @file test/skills-catalogue.test.js
 * @module test/skills-catalogue
 * @purpose The catalogue of the skills reads the head of every pack, and `read_skill`
 *          opens one pack — and not every pack of the house.
 *
 *   The catalogue is a few kilobytes of names, and the packs of a house weigh hundreds of
 *   kilobytes. Reading the whole body of every pack to build the catalogue is the waste
 *   this module refuses to do.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { discoverSkills, readSkill, buildSkillInstructions } from '../src/agent/skills.js';

async function tempDir(prefix = 'ai-serve-catalogue-') {
  return await mkdtemp(path.join(os.tmpdir(), prefix));
}

/** A project with one pack whose body is big. */
async function projectWithPack(name = 'big-pack', body = 'x'.repeat(64 * 1024)) {
  const root = await tempDir();
  const home = await tempDir('ai-serve-catalogue-home-');
  const dir = path.join(root, '.agents', 'skills', name);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: A pack with a big body.\n---\n${body}`,
    'utf8',
  );
  return { root, home };
}

test('the catalogue holds the name and the description of a pack, and not its body', async () => {
  const { root, home } = await projectWithPack();
  const skills = await discoverSkills(root, { env: { HOME: home } });
  const pack = skills.find((skill) => skill.name === 'big-pack');
  assert.ok(pack);
  assert.equal(pack.description, 'A pack with a big body.');
  // The body is not in the catalogue: it comes when the model opens the pack.
  assert.equal(pack.body, undefined);
  assert.match(buildSkillInstructions(skills), /big-pack/);
});

test('the bundled pack of the modern web guidance is in the catalogue', async () => {
  const { root, home } = await projectWithPack();
  const skills = await discoverSkills(root, { env: { HOME: home } });
  const guidance = skills.find((skill) => skill.name === 'modern-web-guidance');
  assert.ok(guidance, 'the bundled pack ships with the server');
  assert.match(guidance.description || '', /modern web/);
});

test('reading a pack gives its body', async () => {
  const { root, home } = await projectWithPack('word-pack', 'The knowledge of the pack.');
  const skill = await readSkill('word-pack', root, { env: { HOME: home } });
  assert.equal(skill.name, 'word-pack');
  assert.match(skill.body, /The knowledge of the pack/);
});

test('a pack that is not there is not a pack', async () => {
  const { root, home } = await projectWithPack();
  assert.equal(await readSkill('nothing', root, { env: { HOME: home } }), null);
  assert.equal(await readSkill('../outside', root, { env: { HOME: home } }), null);
});

test('the catalogue is remembered while the folders do not change', async () => {
  const { root, home } = await projectWithPack('kept-pack');
  const first = await discoverSkills(root, { env: { HOME: home } });
  const second = await discoverSkills(root, { env: { HOME: home } });
  assert.equal(first, second, 'the catalogue of the same folders is the same answer');
});
