/**
 * @file src/agent/wordpress.js
 * @module agent/wordpress
 * @purpose Recognize a project of WordPress and name the standards that fit it.
 *
 *   The scanner of the house reads Node.js and the frontend. A theme, a plugin and a block
 *   are PHP, and the scanner sees nothing of them: the agent gets an empty card and works
 *   in a project it knows nothing about.
 *
 *   This module closes that gap. It looks at the files that make a project what it is —
 *   the header of the theme in `style.css`, the header of the plugin in the PHP file of the
 *   root, the contract of the block in `block.json`, the core of WordPress in `wp-includes`
 *   — and it names the kind of the project.
 *
 *   The standards of WordPress are not here: they are the **packs** of the official
 *   repository, and the model opens them with `read_skill`. This module only says which
 *   packs fit the project in front of it.
 *
 * @depends node:path, node:fs/promises
 * @usedBy tools/context, server/agent, roles/index
 * @exports WordPressKind, detectWordPress, wordpressSkillNames, isWordPressKind,
 *          parseHeader
 * @ai.tags wordpress, context, skills
 * @ai.hint io
 * @changed 2026-12-10 The house learns to see a theme, a plugin, a block and a site.
 */

import { open, readdir } from 'node:fs/promises';

/**
 * The kinds of a project of WordPress.
 *
 * - `theme` — a theme: the header in `style.css`;
 * - `plugin` — a plugin: the header in the PHP file of the root;
 * - `block` — a plugin of a block: the contract in `block.json`;
 * - `site` — a site: the core of WordPress in `wp-includes`, or the content in `wp-content`.
 */
export const WordPressKind = Object.freeze(['theme', 'plugin', 'block', 'site']);

/** The largest head of a file the detector reads. */
const HEAD_CAP = 8 * 1024;

/** How many PHP files of the root the detector looks at. */
const MAX_PLUGIN_FILES = 3;

/**
 * The packs that fit a kind of a project of WordPress.
 *
 * The order is the order of the work: the router first (it names the workflow), then the
 * triage (it names the kind and the tooling), then the pack of the kind itself.
 */
const SKILLS_OF_KIND = Object.freeze({
    theme: Object.freeze(['wordpress-router', 'wp-project-triage', 'wp-block-themes']),
    plugin: Object.freeze(['wordpress-router', 'wp-project-triage', 'wp-plugin-development']),
    block: Object.freeze(['wordpress-router', 'wp-project-triage', 'wp-block-development']),
    site: Object.freeze(['wordpress-router', 'wp-project-triage']),
});

/**
 * The packs that fit a kind of a project of WordPress.
 * @param {string|null} kind
 * @returns {string[]}
 * @exports
 * @ai.hint pure
 */
export function wordpressSkillNames(kind) {
    const key = String(kind ?? '').trim().toLowerCase();
    return [...(SKILLS_OF_KIND[key] ?? [])];
}

/**
 * Is this kind a kind of WordPress?
 * @param {string|null} kind
 * @returns {boolean}
 * @exports
 * @ai.hint pure
 */
export function isWordPressKind(kind) {
    return WordPressKind.includes(String(kind ?? '').trim().toLowerCase());
}

/**
 * Read the head of a file of the root.
 * @param {string} root
 * @param {string} rel
 * @returns {Promise<string|null>}
 * @ai.hint io
 */
async function readHead(root, rel) {
    let handle = null;
    try {
        handle = await open(`${root}/${rel}`, 'r');
        const buffer = Buffer.alloc(HEAD_CAP);
        const { bytesRead } = await handle.read(buffer, 0, HEAD_CAP, 0);
        return buffer.subarray(0, bytesRead).toString('utf8');
    } catch {
        return null;
    } finally {
        await handle?.close().catch(() => {});
    }
}

/**
 * The header of a theme: the comment WordPress reads to know the theme.
 *
 * The asterisk of the docblock is optional: the header of a plugin is written inside a
 * docblock, and a detector that does not know it sees no plugin in the world.
 */
function isThemeHeader(text) {
    return /^\s*\*?\s*Theme\s+Name\s*:/im.test(text);
}

/**
 * The header of a plugin: the comment WordPress reads to load the plugin.
 */
function isPluginHeader(text) {
    return /^\s*\*?\s*Plugin\s+Name\s*:/im.test(text);
}

/**
 * The names of the entries of a folder.
 * @param {string} root
 * @param {string} rel
 * @returns {Promise<string[]>}
 * @ai.hint io
 */
async function namesOf(root, rel) {
    const entries = await readdir(`${root}/${rel}`, { withFileTypes: true }).catch(() => []);
    return entries.map((entry) => entry.name);
}

/**
 * The names of the **folders** of a folder.
 *
 * The theme of a repository lives in a folder of its own, and the folder is where the
 * answer is looked for.
 * @param {string} root
 * @returns {Promise<string[]>}
 * @ai.hint io
 */
async function folderNamesOf(root) {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    return entries
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
        .map((entry) => entry.name);
}

/**
 * What this folder is, in the terms of WordPress.
 * @param {string} base the root of the run
 * @param {string} rel the folder, relative to the root ('' — the root itself)
 * @returns {Promise<{ kind: string, files: string[] }|null>}
 * @ai.hint io
 */
async function detectAt(base, rel) {
    const folder = rel ? `${base}/${rel}` : base;
    const names = await namesOf(base, rel);
    if (!names.length) return null;

    // The core of a site: `wp-includes` beside the entry of WordPress.
    if (names.includes('wp-includes') && (names.includes('wp-load.php') || names.includes('wp-settings.php'))) {
        return { kind: 'site', files: ['wp-includes'] };
    }
    // A site: the folder of the content is the marker of a WordPress that is installed.
    if (names.includes('wp-content')) {
        return { kind: 'site', files: ['wp-content'] };
    }

    // A block: the contract of the block is a file of its own.
    if (names.includes('block.json')) {
        return { kind: 'block', files: ['block.json'] };
    }

    // A theme: the header of the theme lives in `style.css`.
    if (names.includes('style.css')) {
        const head = await readHead(folder, 'style.css');
        if (head && isThemeHeader(head)) {
            const files = ['style.css'];
            for (const name of ['functions.php', 'theme.json', 'templates', 'parts']) {
                if (names.includes(name)) files.push(name);
            }
            return { kind: 'theme', files };
        }
    }

    // A plugin: the header of the plugin lives in the PHP file of the root.
    const phpFiles = names.filter((name) => name.endsWith('.php') && !name.startsWith('.')).slice(0, MAX_PLUGIN_FILES);
    for (const name of phpFiles) {
        const head = await readHead(folder, name);
        if (head && isPluginHeader(head)) {
            const files = [name];
            for (const other of ['readme.txt', 'composer.json', 'includes', 'assets', 'block.json']) {
                if (names.includes(other)) files.push(other);
            }
            return { kind: 'plugin', files };
        }
    }

    return null;
}

/**
 * What this project is, in the terms of WordPress.
 *
 * The answer is `null` for a folder that is not a project of WordPress — and that is the
 * common answer. The check is cheap: the names of the files answer most of the time, and
 * a file is read only when the names do not.
 *
 * **The theme is often in a folder of its own.** The repository of a theme holds the theme
 * in a subfolder (`making-software/`, `theme/`, `wp-content/themes/x/`), and the root of
 * the repository holds the design, the tools and the previews. So the folders of the root
 * are looked at as well — and the answer names the folder of the theme, because the model
 * has to know where the theme lives.
 *
 * @param {string} root the root of the run
 * @returns {Promise<{ kind: string, files: string[], dir: string }|null>}
 * @exports
 * @ai.hint io
 */
export async function detectWordPress(root) {
    const base = String(root ?? '').replace(/[\\/]+$/, '');
    if (!base) return null;

    const own = await detectAt(base, '');
    if (own) return { ...own, dir: '' };

    for (const name of await folderNamesOf(base)) {
        const found = await detectAt(base, name);
        if (found) return { ...found, dir: name };
    }
    return null;
}

/**
 * The header of a file of WordPress: the pairs of the comment at the top.
 *
 * The header is a list of `Key: value` lines, and the keys are the ones WordPress reads:
 * `Theme Name`, `Version`, `Requires at least`, `Requires PHP`, `Text Domain`, `License`.
 * The lines of a docblock carry an asterisk, and the asterisk is not part of the key.
 *
 * @param {string} text
 * @returns {Record<string, string>}
 * @exports
 * @ai.hint pure
 */
export function parseHeader(text) {
    const out = {};
    for (const line of String(text ?? '').split(/\r?\n/)) {
        const match = /^\s*\*?\s*([A-Za-z][A-Za-z ]{1,30}?)\s*:\s*(.+?)\s*$/.exec(line);
        if (!match) continue;
        const key = match[1].trim();
        if (key in out) continue;
        out[key] = match[2].trim();
    }
    return out;
}

