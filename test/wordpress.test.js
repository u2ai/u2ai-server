/**
 * @file test/wordpress.test.js
 * @module test/wordpress
 * @purpose The house sees a project of WordPress: the kind of it, the header of it, the
 *          manifest of it, and the packs that carry the standards of the kind.
 *
 *   The scanner of the house reads Node.js and the frontend. A theme, a plugin and a block
 *   are PHP, and before this the card of the workspace was empty for them: the agent
 *   worked in a project it knew nothing about.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { detectWordPress, parseHeader, wordpressSkillNames } from '../src/agent/wordpress.js';
import { scanWorkspace, formatWorkspace } from '../src/tools/context.js';
import { collectRoleContext } from '../src/agent/context.js';

async function tempProject(prefix = 'ai-serve-wp-') {
  return await mkdtemp(path.join(os.tmpdir(), prefix));
}

/** A theme with the header of a theme. */
async function themeProject() {
  const root = await tempProject();
  await writeFile(
    path.join(root, 'style.css'),
    '/*\nTheme Name: Coffee Shop\nVersion: 0.1.0\nRequires at least: 6.7\nRequires PHP: 7.4\nText Domain: coffee-shop\n*/\n',
    'utf8',
  );
  await writeFile(path.join(root, 'functions.php'), '<?php\n', 'utf8');
  await writeFile(
    path.join(root, 'composer.json'),
    JSON.stringify({ name: 'u2ai/coffee-shop', require: { php: '>=7.4' } }, null, 4),
    'utf8',
  );
  return root;
}

/** A plugin with the header of a plugin. */
async function pluginProject() {
  const root = await tempProject();
  await writeFile(
    path.join(root, 'coffee-shop.php'),
    '<?php\n/**\n * Plugin Name: Coffee Shop\n * Version: 0.1.0\n * Text Domain: coffee-shop\n */\n',
    'utf8',
  );
  return root;
}

test('a theme is a theme by its header', async () => {
  const root = await themeProject();
  const found = await detectWordPress(root);
  assert.equal(found?.kind, 'theme');
  assert.ok(found.files.includes('style.css'));
  assert.ok(found.files.includes('functions.php'));
});

test('a stylesheet without the header is not a theme', async () => {
  const root = await tempProject();
  await writeFile(path.join(root, 'style.css'), 'body { color: red; }\n', 'utf8');
  assert.equal(await detectWordPress(root), null);
});

test('a plugin is a plugin by its header', async () => {
  const root = await pluginProject();
  assert.equal((await detectWordPress(root))?.kind, 'plugin');
});

test('a block is a block by its contract', async () => {
  const root = await tempProject();
  await writeFile(path.join(root, 'block.json'), '{"apiVersion":3,"name":"a/a"}\n', 'utf8');
  assert.equal((await detectWordPress(root))?.kind, 'block');
});

test('a site is a site by the core of WordPress', async () => {
  const root = await tempProject();
  await mkdir(path.join(root, 'wp-includes'), { recursive: true });
  await writeFile(path.join(root, 'wp-load.php'), '<?php\n', 'utf8');
  assert.equal((await detectWordPress(root))?.kind, 'site');
});

test('a folder of nothing is not a project of WordPress', async () => {
  const root = await tempProject();
  await writeFile(path.join(root, 'index.js'), 'export {};\n', 'utf8');
  assert.equal(await detectWordPress(root), null);
});

test('the header of WordPress is read without the asterisk of the docblock', () => {
  const header = parseHeader(' * Plugin Name: Coffee Shop\n * Version: 0.1.0\n');
  assert.equal(header['Plugin Name'], 'Coffee Shop');
  assert.equal(header.Version, '0.1.0');
});

test('the card of a theme names the kind, the header and the manifest', async () => {
  const root = await themeProject();
  const card = await scanWorkspace(root, {});
  assert.equal(card.kind, 'wordpress-theme');
  assert.equal(card.wordpressHeader['Theme Name'], 'Coffee Shop');
  assert.equal(card.wordpressHeader['Text Domain'], 'coffee-shop');
  assert.match(card.composerText, /coffee-shop/);

  const text = formatWorkspace(card);
  assert.match(text, /Workspace: wordpress-theme/);
  assert.match(text, /The text domain of the project is "coffee-shop"/);
  assert.match(text, /The project needs PHP 7\.4/);
  assert.match(text, /composer\.json:/);
});

test('the card names only the packs that are installed', async () => {
  const root = await themeProject();
  const withAll = await scanWorkspace(root, {});
  assert.deepEqual(withAll.wordpressSkills, wordpressSkillNames('theme'));

  const withNone = await scanWorkspace(root, { skills: [] });
  assert.deepEqual(withNone.wordpressSkills, []);

  const withOne = await scanWorkspace(root, { skills: ['wordpress-router'] });
  assert.deepEqual(withOne.wordpressSkills, ['wordpress-router']);
});

test('the card of a plugin names the plugin and its files', async () => {
  const root = await pluginProject();
  const card = await scanWorkspace(root, {});
  assert.equal(card.kind, 'wordpress-plugin');
  assert.equal(card.wordpressHeader['Plugin Name'], 'Coffee Shop');
  assert.ok(card.files.some((file) => file.path === 'coffee-shop.php'));
});

test('the context of a role carries the card of the project', async () => {
  const root = await themeProject();
  const context = await collectRoleContext({ root, task: 'add a template' });
  assert.match(context.text, /Workspace: wordpress-theme/);
  assert.match(context.text, /Theme Name: Coffee Shop/);
});

test('the standards of the kind are named by their own names', () => {
  assert.ok(wordpressSkillNames('theme').includes('wp-block-themes'));
  assert.ok(wordpressSkillNames('plugin').includes('wp-plugin-development'));
  assert.ok(wordpressSkillNames('block').includes('wp-block-development'));
  assert.deepEqual(wordpressSkillNames('node'), []);
});
