/**
 * @file src/agent/write-context.js
 * @module agent/write-context
 * @purpose The context that goes to the writer of a back request beside the file itself.
 *
 *   A back request is answered by a narrow model call that sees only the file (or its
 *   region) and the prompt of the main agent. That is enough for a small edit, and not
 *   enough for a hard file: the writer does not know the task of the run, the step of the
 *   plan, the rules of the project or the files the new code has to match (the tokens of
 *   the styles, the markup that carries the classes, the module that imports the file).
 *
 *   So the server gathers that context and sends it with the file:
 *
 *   - the task of the run and the active step of the plan, when there is one;
 *   - what the main agent itself said about this write (`context` of the back request);
 *   - the rules of the project (`AGENTS.md`);
 *   - the related files: the imports of the file (`@use 'tokens'`, `import … from …`,
 *     `src="…"`), the siblings that share its base name (`_hero.scss` ↔ `Hero.astro`),
 *     read inside the root of the run and clipped to the budget.
 *
 *   Every path goes through `agent/access`, so the context never leaves the root and
 *   never opens a secret.
 *
 * @depends node:path, node:fs/promises, agent/access, agent/context
 * @usedBy agent/back-request
 * @exports collectWriteContext, importsOf
 * @ai.tags agent, write, context, back-request
 * @ai.hint io
 */

import path from 'node:path';
import { readFile, readdir, stat } from 'node:fs/promises';
import { resolveInside, isProtectedFileName } from './access.js';
import { discoverAgents } from './context.js';

/** The largest text of one related file that goes into the request. */
const FILE_LIMIT = 4000;

/** The largest text of the rules of the project. */
const RULES_LIMIT = 3000;

/** The largest task of the run. */
const TASK_LIMIT = 1600;

/** The largest explicit context of the main agent. */
const CONTEXT_LIMIT = 4000;

/** The largest file read for the context, in bytes. */
const READ_LIMIT = 512 * 1024;

/** The extensions a relative import may resolve to. */
const EXTENSIONS = ['.scss', '.sass', '.css', '.less', '.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs', '.cjs', '.json', '.svelte', '.vue', '.astro', '.html'];

/**
 * Cut a text to a limit, saying that it was cut.
 * @param {string} text
 * @param {number} limit
 * @returns {string}
 * @ai.hint pure
 */
function clip(text, limit) {
    const value = String(text ?? '');
    if (value.length <= limit) return value;
    return `${value.slice(0, Math.max(1, limit - 1))}…`;
}

/**
 * A positive integer from a config value, or the fallback.
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 * @ai.hint pure
 */
function positive(value, fallback) {
    const number = Number(value);
    return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

/**
 * A path in the form of the root: forward slashes, no leading slash.
 * @param {string} value
 * @returns {string}
 * @ai.hint pure
 */
function posix(value) {
    return String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Read a text file inside the root, or null when it is not a readable text file.
 * @param {string} root
 * @param {string} rel
 * @returns {Promise<{ rel: string, text: string }|null>}
 * @ai.hint io
 */
async function readInside(root, rel) {
    try {
        const inside = await resolveInside(root, rel, { allowRoot: false });
        const info = await stat(inside.abs).catch(() => null);
        if (!info?.isFile() || info.size > READ_LIMIT) return null;
        if (isProtectedFileName(path.basename(inside.rel))) return null;
        const bytes = await readFile(inside.abs);
        if (bytes.subarray(0, 8192).includes(0)) return null;
        return { rel: posix(inside.rel), text: bytes.toString('utf8') };
    } catch {
        return null;
    }
}

/**
 * Whether a path exists as a file inside the root.
 * @param {string} root
 * @param {string} rel
 * @returns {Promise<string|null>} the relative path of the root when the file is there
 * @ai.hint io
 */
async function existing(root, rel) {
    try {
        const inside = await resolveInside(root, rel, { allowRoot: false });
        const info = await stat(inside.abs).catch(() => null);
        return info?.isFile() ? posix(inside.rel) : null;
    } catch {
        return null;
    }
}

/**
 * The references of a file to other files: the imports of Sass, JS/TS, the `require`s
 * and the local `src`/`href` of markup. External URLs and anchors are left out.
 * @param {string} text the text of the file
 * @returns {string[]}
 * @exports
 * @ai.hint pure
 */
export function importsOf(text) {
    const source = String(text ?? '');
    const out = [];
    const seen = new Set();
    const add = (raw) => {
        const value = String(raw ?? '').trim();
        if (!value || /^(?:https?:|data:|mailto:|tel:|#|\/\/)/i.test(value)) return;
        if (seen.has(value)) return;
        seen.add(value);
        out.push(value);
    };
    for (const match of source.matchAll(/@(?:use|forward|import)\s+['"]([^'"]+)['"]/g)) add(match[1]);
    for (const match of source.matchAll(/\bimport\s+(?:[^'"]*\s+from\s+)?['"]([^'"]+)['"]/g)) add(match[1]);
    for (const match of source.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) add(match[1]);
    for (const match of source.matchAll(/\b(?:src|href)\s*=\s*['"]([^'"]+)['"]/g)) add(match[1]);
    return out;
}

/**
 * The candidate paths of a reference of a file.
 * @param {string} targetRel the path of the file that holds the reference
 * @param {string} reference the reference as it is written
 * @returns {string[]}
 * @ai.hint pure
 */
function referenceCandidates(targetRel, reference) {
    const base = String(reference ?? '').split(/[?#]/)[0];
    if (!base) return [];
    const dir = path.posix.dirname(posix(targetRel));
    const raw = base.startsWith('.')
        ? path.posix.normalize(path.posix.join(dir === '.' ? '' : dir, base))
        : path.posix.normalize(path.posix.join(dir === '.' ? '' : dir, base));
    const out = [];
    const add = (candidate) => {
        const value = path.posix.normalize(candidate).replace(/^\/+/, '');
        if (!value || value.startsWith('..')) return;
        if (!out.includes(value)) out.push(value);
    };
    const variants = (value) => {
        add(value);
        const ext = path.posix.extname(value);
        const directory = path.posix.dirname(value);
        const name = path.posix.basename(value);
        if (!ext) {
            for (const extension of EXTENSIONS) add(`${value}${extension}`);
        }
        if (name && !name.startsWith('_')) {
            const prefix = directory === '.' ? '' : `${directory}/`;
            add(`${prefix}_${name}`);
            for (const extension of EXTENSIONS) add(`${prefix}_${name}${extension}`);
        }
        add(`${value}/index`);
        for (const extension of EXTENSIONS) add(`${value}/index${extension}`);
        add(`${value}/_index`);
        for (const extension of EXTENSIONS) add(`${value}/_index${extension}`);
    };
    variants(raw);
    // A bare reference (`@use 'tokens'`, `@use 'mixins/buttons'`) may name a partial in a
    // parent directory of the file, up to the root: try the directories above it.
    if (!base.startsWith('.')) {
        const segments = dir === '.' ? [] : dir.split('/');
        for (let index = segments.length - 1; index >= 0; index -= 1) {
            const prefix = segments.slice(0, index).join('/');
            const joined = prefix ? `${prefix}/${base}` : base;
            variants(path.posix.normalize(joined));
        }
    }
    return out;
}

/**
 * Find the file a reference of a file points to.
 * @param {string} root the root of the run
 * @param {string} targetRel the path of the file that holds the reference
 * @param {string} reference the reference
 * @returns {Promise<string|null>} the relative path of the found file
 * @ai.hint io
 */
async function resolveReference(root, targetRel, reference) {
    for (const candidate of referenceCandidates(targetRel, reference)) {
        const found = await existing(root, candidate);
        if (found) return found;
    }
    return null;
}

/**
 * The files near the target that share its base name: `_hero.scss` ↔ `Hero.astro`,
 * `hero.ts` ↔ `hero.test.ts`. The directory of the file and its parent are looked at.
 * @param {string} root
 * @param {string} rel
 * @returns {Promise<string[]>}
 * @ai.hint io
 */
async function siblingsOf(root, rel) {
    const target = posix(rel);
    const dir = path.posix.dirname(target);
    const name = path.posix.basename(target);
    const stem = name.replace(/\.[^.]+$/, '').replace(/^_/, '').toLowerCase();
    if (!stem) return [];
    const out = [];
    const directories = [dir];
    if (dir !== '.') {
        const parent = path.posix.dirname(dir);
        if (parent !== dir) directories.push(parent);
    }
    for (const directory of directories) {
        const abs = directory === '.' ? root : path.join(root, ...directory.split('/'));
        let entries = [];
        try {
            entries = await readdir(abs, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            if (!entry.isFile()) continue;
            const entryName = entry.name;
            if (entryName === name || isProtectedFileName(entryName)) continue;
            const entryStem = entryName.replace(/\.[^.]+$/, '').replace(/^_/, '').toLowerCase();
            if (entryStem !== stem) continue;
            const candidate = directory === '.' ? entryName : `${directory}/${entryName}`;
            if (!out.includes(candidate)) out.push(candidate);
            if (out.length >= 6) return out;
        }
    }
    return out;
}

/**
 * Collect the context of one write: the task, the plan step, the words of the main agent,
 * the rules of the project and the related files.
 *
 * @param {{ root?: string, rel?: string, task?: string, planStep?: object|null, context?: string,
 *           config?: object|null, maxFiles?: number|null, maxBytes?: number|null }} request
 * @returns {Promise<{ text: string, files: string[] }>}
 * @exports
 * @ai.hint io
 */
export async function collectWriteContext({
    root = process.cwd(),
    rel = '',
    task = '',
    planStep = null,
    context = '',
    config = null,
    maxFiles = null,
    maxBytes = null,
} = {}) {
    const write = config?.write ?? {};
    const fileLimit = positive(maxFiles ?? write.contextFiles, 4);
    const byteLimit = positive(maxBytes ?? write.contextBytes, 12_000);
    const sections = [];

    const saidTask = String(task ?? '').trim();
    if (saidTask) {
        sections.push(`## The task of the run\n${clip(saidTask, TASK_LIMIT)}`);
    }
    if (planStep && typeof planStep === 'object') {
        const rows = ['## The step of the plan'];
        if (planStep.id) rows.push(`- id: ${planStep.id}`);
        if (planStep.title) rows.push(`- title: ${planStep.title}`);
        if (planStep.note) rows.push(`- note: ${planStep.note}`);
        if (Array.isArray(planStep.files) && planStep.files.length) rows.push(`- files: ${planStep.files.join(', ')}`);
        if (rows.length > 1) sections.push(rows.join('\n'));
    }
    const saidContext = String(context ?? '').trim();
    if (saidContext) {
        sections.push(`## What the main agent says about this write\n${clip(saidContext, CONTEXT_LIMIT)}`);
    }

    // The rules of the project: the law of the project goes to the writer too.
    try {
        const rules = await discoverAgents({ cwd: root, home: config?.home ?? null });
        const text = String(rules?.text ?? '').trim();
        if (text) sections.push(`## The rules of the project\n${clip(text, RULES_LIMIT)}`);
    } catch {
        // The rules are a help: a broken read never breaks the write.
    }

    // The related files: the imports of the target first, then the siblings of its name,
    // then the files around that reference the target (the callers — the markup that
    // carries the classes of the stylesheet, the entry that imports the module).
    const files = [];
    const seen = new Set([posix(rel)]);
    const target = await readInside(root, rel);
    if (target) {
        for (const reference of importsOf(target.text)) {
            if (files.length >= fileLimit) break;
            const found = await resolveReference(root, rel, reference);
            if (!found || seen.has(found)) continue;
            seen.add(found);
            files.push(found);
        }
    }
    const targetStem = path.posix.basename(posix(rel)).replace(/\.[^.]+$/, '').replace(/^_/, '').toLowerCase();
    const targetNoExt = posix(rel).replace(/\.[^.]+$/, '');
    const targetNoPartial = targetNoExt.replace(/(^|\/)_/, '$1');
    if (files.length < fileLimit) {
        for (const sibling of await siblingsOf(root, rel)) {
            if (files.length >= fileLimit) break;
            if (seen.has(sibling)) continue;
            seen.add(sibling);
            files.push(sibling);
        }
    }
    if (files.length < fileLimit && targetStem) {
        const dir = path.posix.dirname(posix(rel));
        // The callers live near the target: its own directory, the parent, and the
        // siblings of the parent (the components folder beside the styles folder).
        const directories = [dir];
        const parent = dir === '.' ? null : path.posix.dirname(dir);
        const scanRoot = parent && parent !== '.' ? parent : (parent === '.' ? '.' : null);
        if (parent && parent !== dir && !directories.includes(parent)) directories.push(parent);
        if (scanRoot !== null) {
            const rootAbs = scanRoot === '.' ? root : path.join(root, ...scanRoot.split('/'));
            let subdirs = [];
            try {
                subdirs = await readdir(rootAbs, { withFileTypes: true });
            } catch {
                subdirs = [];
            }
            for (const entry of subdirs) {
                if (!entry.isDirectory()) continue;
                if (/^(?:node_modules|\.git|dist|build|coverage|\.ai|\.backup|vendor)$/i.test(entry.name)) continue;
                const candidate = scanRoot === '.' ? entry.name : `${scanRoot}/${entry.name}`;
                if (!directories.includes(candidate) && directories.length < 8) directories.push(candidate);
            }
        }
        for (const directory of directories) {
            if (files.length >= fileLimit) break;
            const abs = directory === '.' ? root : path.join(root, ...directory.split('/'));
            let entries = [];
            try {
                entries = await readdir(abs, { withFileTypes: true });
            } catch {
                continue;
            }
            for (const entry of entries) {
                if (files.length >= fileLimit) break;
                if (!entry.isFile() || isProtectedFileName(entry.name)) continue;
                const candidate = directory === '.' ? entry.name : `${directory}/${entry.name}`;
                if (seen.has(candidate)) continue;
                const read = await readInside(root, candidate);
                if (!read) continue;
                const references = importsOf(read.text);
                const pointsHere = references.some((reference) => {
                    const base = String(reference ?? '').split(/[?#]/)[0];
                    if (!base) return false;
                    const normalized = path.posix.normalize(base)
                        .replace(/_/g, '')
                        .replace(/\.[^.]+$/, '')
                        .toLowerCase();
                    const direct = normalized === targetStem
                        || normalized.endsWith(`/${targetStem}`)
                        || posix(rel).toLowerCase().includes(normalized)
                        || (targetNoPartial && posix(rel).toLowerCase().includes(normalized));
                    if (direct) return true;
                    // A relative import of a file in the same directory that names the target.
                    if (base.startsWith('.')) {
                        const joined = path.posix.normalize(path.posix.join(directory === '.' ? '' : directory, base))
                            .replace(/_/g, '')
                            .replace(/\.[^.]+$/, '')
                            .toLowerCase();
                        return joined === targetNoPartial.replace(/_/g, '').toLowerCase();
                    }
                    return false;
                });
                if (!pointsHere) continue;
                seen.add(candidate);
                files.push(candidate);
            }
        }
    }

    let budget = byteLimit;
    const blocks = [];
    for (const file of files) {
        if (budget <= 200) break;
        const read = await readInside(root, file);
        if (!read) continue;
        const body = clip(read.text, Math.min(FILE_LIMIT, budget));
        if (!body.trim()) continue;
        budget -= body.length;
        blocks.push(`### ${read.rel}\n${body}`);
    }
    if (blocks.length) {
        sections.push(`## Related files (for the names, the classes and the contracts)\n\n${blocks.join('\n\n')}`);
    }

    return { text: sections.join('\n\n'), files };
}
