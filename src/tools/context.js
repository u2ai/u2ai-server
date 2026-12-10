/**
 * @file src/tools/context.js
 * @module tools/context
 * @purpose Read a Node.js or a frontend workspace and name the files a task should touch.
 *
 *   The model does not know the project. This module reads the few files that describe
 *   it — `package.json`, `tsconfig.json` / `jsconfig.json`, the import maps and the root
 *   `index.html` — and turns them into a card: the kind of the workspace, the aliases of
 *   the imports, the entry points, and the files the task mentions.
 *
 *   Every path goes through `agent/access`, so the scan never leaves the root of the run
 *   and never opens a secret.
 *
 * @depends node:path, node:fs/promises, agent/access, shared/format
 * @usedBy agent/context, tools/tools, server/mcp
 * @exports INDEX_HTML_INLINE_BYTES, parseJsonc, extractHtmlEntries, resolveSpecifier,
 *          mergeTaskDraft, formatWorkspace, scanWorkspace
 * @ai.tags workspace, imports, context
 * @ai.hint io
 * @ai.hint legacy-0.2
 */

import path from 'node:path';
import { open, readFile, readdir, stat } from 'node:fs/promises';
import { isProtectedFileName, isForbiddenDirName, resolveInside } from '../agent/access.js';
import { detectWordPress, parseHeader, wordpressSkillNames } from '../agent/wordpress.js';
import { clipMiddle } from '../shared/format.js';

/** The root `index.html` at or under this size goes into the card in full. */
export const INDEX_HTML_INLINE_BYTES = 8192;

/** The largest file the scanner reads. */
const READ_CAP = 256 * 1024;

/** The largest config body that goes into the card. */
const CONTEXT_CAP = 8192;

/** The largest number of files the card names. */
const FILE_CAP = 24;

/** The largest number of the import-map targets the card names. */
const IMPORT_TARGET_CAP = 8;

/** The largest number of the imports of the entry points the card follows. */
const ENTRY_IMPORT_CAP = 8;

/** The extensions a bare specifier may carry. */
const EXTS = ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json'];

/** The task asks for a change, so the mentioned files are the files to edit. */
const EDIT_TASK = /исправ|правк|fix|edit|change|измен|баг|bug|рефактор|добав|implement|генер|generate|созда|собер/i;

/** The task is about the page, so the whole `index.html` goes into the card. */
const PAGE_TASK = /index\.html|importmap|страниц|вёрст|верст|landing|frontend|\bhtml\b/i;

/**
 * The index of the next character that is not whitespace and not a comment.
 * @param {string} source
 * @param {number} index
 * @returns {number}
 * @ai.hint pure
 */
function skipNoise(source, index) {
    let i = index;
    while (i < source.length) {
        if (/\s/.test(source[i])) {
            i += 1;
            continue;
        }
        if (source[i] === '/' && source[i + 1] === '/') {
            while (i < source.length && source[i] !== '\n') i += 1;
            continue;
        }
        if (source[i] === '/' && source[i + 1] === '*') {
            i += 2;
            while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
            i += 2;
            continue;
        }
        break;
    }
    return i;
}

/**
 * Parse JSON that may hold comments and trailing commas. Invalid text is null.
 * @param {string} text
 * @returns {object|null}
 * @exports
 * @ai.hint pure
 */
export function parseJsonc(text) {
    const source = String(text ?? '').replace(/^\uFEFF/, '');
    let out = '';
    let quote = false;
    for (let i = 0; i < source.length; i += 1) {
        const char = source[i];
        if (quote) {
            out += char;
            if (char === '\\') {
                out += source[i + 1] ?? '';
                i += 1;
                continue;
            }
            if (char === '"') quote = false;
            continue;
        }
        if (char === '"') {
            quote = true;
            out += char;
            continue;
        }
        if (char === '/' && source[i + 1] === '/') {
            while (i < source.length && source[i] !== '\n') i += 1;
            continue;
        }
        if (char === '/' && source[i + 1] === '*') {
            i += 2;
            while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
            i += 1;
            continue;
        }
        if (char === ',') {
            const next = skipNoise(source, i + 1);
            if (source[next] === '}' || source[next] === ']') continue;
        }
        out += char;
    }
    try {
        const value = JSON.parse(out);
        return value && typeof value === 'object' ? value : null;
    } catch {
        return null;
    }
}

/**
 * The attribute of a tag.
 * @param {string} attrs
 * @param {string} name
 * @returns {string}
 * @ai.hint pure
 */
function attr(attrs, name) {
    const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(attrs);
    return match?.[1] ?? match?.[2] ?? '';
}

/**
 * The scripts, the stylesheets, and the import map of one HTML document.
 * @param {string} html
 * @returns {{ scripts: { src: string, module: boolean }[], styles: string[],
 *             importMap: object|null, importMapSrc: string|null }}
 * @exports
 * @ai.hint pure
 */
export function extractHtmlEntries(html) {
    const scripts = [];
    const styles = [];
    let importMap = null;
    let importMapSrc = null;
    const source = String(html ?? '');
    for (const match of source.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
        const attrs = match[1];
        const type = attr(attrs, 'type').toLowerCase();
        const src = attr(attrs, 'src');
        if (type === 'importmap') {
            if (importMap == null && !importMapSrc) {
                if (src) importMapSrc = src;
                else importMap = parseJsonc(match[2]);
            }
            continue;
        }
        if (src) scripts.push({ src, module: type === 'module' });
    }
    for (const match of source.matchAll(/<link\b([^>]*)>/gi)) {
        const rel = attr(match[1], 'rel');
        const href = attr(match[1], 'href');
        if (href && /\bstylesheet\b/i.test(rel)) styles.push(href);
    }
    return { scripts, styles, importMap, importMapSrc };
}

/**
 * The unique items of a list, in the order of the first appearance.
 * @param {string[]} items
 * @returns {string[]}
 * @ai.hint pure
 */
function unique(items) {
    const seen = new Set();
    const out = [];
    for (const item of items) {
        if (!item || seen.has(item)) continue;
        seen.add(item);
        out.push(item);
    }
    return out;
}

/**
 * A project-relative path, or null when it escapes the root or enters a skipped tree.
 * @param {string} rel
 * @returns {string|null}
 * @ai.hint pure
 */
function normalizeRel(rel) {
    if (typeof rel !== 'string') return null;
    const posix = rel.replaceAll('\\', '/');
    if (!posix || posix.includes('\0') || posix.includes('://')) return null;
    const normalized = path.posix.normalize(posix);
    if (!normalized || normalized === '.' || normalized.startsWith('../') || normalized === '..' || path.posix.isAbsolute(normalized)) return null;
    const segments = normalized.split('/');
    if (segments.some((segment) => segment === 'node_modules' || segment === '.git'
        || isProtectedFileName(segment) || isForbiddenDirName(segment))) return null;
    return normalized;
}

/**
 * The candidates of a path without an extension.
 * @param {string} rel
 * @returns {string[]}
 * @ai.hint pure
 */
function withExtensions(rel) {
    const normalized = normalizeRel(rel);
    if (!normalized) return [];
    if (path.posix.extname(normalized)) return [normalized];
    return unique([
        normalized,
        ...EXTS.map((ext) => `${normalized}${ext}`),
        ...EXTS.filter((ext) => ext !== '.json').map((ext) => `${normalized}/index${ext}`),
    ]);
}

/**
 * The text captured by the `*` of a pattern, or an empty string for an exact key.
 * @param {string} pattern
 * @param {string} spec
 * @returns {string|null} null when the pattern misses
 * @ai.hint pure
 */
function matchPattern(pattern, spec) {
    const star = pattern.indexOf('*');
    if (star === -1) return pattern === spec ? '' : null;
    if (pattern.indexOf('*', star + 1) !== -1) return null;
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (!spec.startsWith(prefix) || !spec.endsWith(suffix)) return null;
    if (spec.length < prefix.length + suffix.length) return null;
    return spec.slice(prefix.length, spec.length - suffix.length);
}

/**
 * The targets of a condition map.
 * @param {unknown} value
 * @param {'browser'|'node'} prefer
 * @returns {string[]}
 * @ai.hint pure
 */
function conditionTargets(value, prefer) {
    if (typeof value === 'string') return [value];
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
    const order = prefer === 'browser'
        ? ['browser', 'import', 'default', 'node', 'require']
        : ['import', 'node', 'default', 'require', 'browser'];
    const picked = [];
    for (const key of order) {
        if (typeof value[key] === 'string') picked.push(value[key]);
    }
    if (!picked.length) {
        for (const item of Object.values(value)) {
            if (typeof item === 'string') picked.push(item);
        }
    }
    return picked;
}

/**
 * The targets of the `imports` map of `package.json`.
 * @param {object|null|undefined} map
 * @param {string} spec
 * @param {'browser'|'node'} prefer
 * @returns {string[]}
 * @ai.hint pure
 */
function matchSubpath(map, spec, prefer) {
    if (!map || typeof map !== 'object') return [];
    if (Object.hasOwn(map, spec)) return conditionTargets(map[spec], prefer);
    let best = null;
    let bestLength = -1;
    for (const [key, value] of Object.entries(map)) {
        const captured = matchPattern(key, spec);
        if (captured == null || !key.includes('*')) continue;
        if (key.length > bestLength) {
            bestLength = key.length;
            best = { value, captured };
        }
    }
    if (!best) return [];
    return conditionTargets(best.value, prefer).map((target) => target.replaceAll('*', best.captured));
}

/**
 * The targets of an HTML import map: an exact key or the longest prefix that ends with `/`.
 * @param {object|null|undefined} imports
 * @param {string} spec
 * @param {'browser'|'node'} prefer
 * @returns {string[]}
 * @ai.hint pure
 */
function matchImportMap(imports, spec, prefer) {
    if (!imports || typeof imports !== 'object') return [];
    if (Object.hasOwn(imports, spec)) return conditionTargets(imports[spec], prefer);
    let best = null;
    for (const [key, value] of Object.entries(imports)) {
        if (!key.endsWith('/') || !spec.startsWith(key)) continue;
        if (!best || key.length > best.key.length) best = { key, value };
    }
    if (!best) return [];
    const rest = spec.slice(best.key.length);
    return conditionTargets(best.value, prefer).map((target) => `${target.endsWith('/') ? target : `${target}/`}${rest}`);
}

/**
 * The targets of the `paths` map of a tsconfig.
 * @param {object|null|undefined} paths
 * @param {string} spec
 * @returns {string[]}
 * @ai.hint pure
 */
function matchPaths(paths, spec) {
    if (!paths || typeof paths !== 'object') return [];
    const keys = Object.keys(paths).sort((left, right) => right.length - left.length);
    for (const key of keys) {
        const captured = matchPattern(key, spec);
        if (captured == null) continue;
        const targets = Array.isArray(paths[key]) ? paths[key] : [];
        return targets.filter((target) => typeof target === 'string').map((target) => target.replaceAll('*', captured));
    }
    return [];
}

/**
 * A path joined with the `baseUrl` of a tsconfig.
 * @param {string|null|undefined} baseUrl
 * @param {string} spec
 * @returns {string}
 * @ai.hint pure
 */
function joinBase(baseUrl, spec) {
    const base = typeof baseUrl === 'string' ? baseUrl.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, '') : '';
    if (!base || base === '.') return spec;
    return path.posix.join(base, spec);
}

/**
 * Turn one specifier into project-relative candidates. The caller checks the existence.
 * @param {string} spec
 * @param {{ from?: string, baseUrl?: string|null, paths?: object|null, imports?: object|null,
 *           importMap?: object|null, prefer?: 'browser'|'node' }} [rules]
 * @returns {string[]}
 * @exports
 * @ai.hint pure
 */
export function resolveSpecifier(spec, rules = {}) {
    const raw = String(spec ?? '').trim();
    if (!raw || raw.includes('://') || raw.startsWith('//') || /^[A-Za-z]:[\\/]/.test(raw)) return [];
    const bare = raw.startsWith('/') ? raw.slice(1) : raw;
    const prefer = rules.prefer === 'node' ? 'node' : 'browser';
    if (bare.startsWith('.')) {
        const fromDir = rules.from ? path.posix.dirname(rules.from) : '';
        return withExtensions(path.posix.join(fromDir, bare));
    }
    const candidates = [];
    /**
     * @param {string} target
     * @returns {void}
     * @ai.hint pure
     */
    const pushTarget = (target) => {
        if (typeof target !== 'string' || target.includes('://')) return;
        const relative = target.startsWith('/') ? target.slice(1) : target;
        candidates.push(...withExtensions(relative));
    };
    if (bare.startsWith('#')) {
        for (const target of matchSubpath(rules.imports, bare, prefer)) pushTarget(target);
        return unique(candidates);
    }
    const mapImports = rules.importMap?.imports ?? null;
    for (const target of matchImportMap(mapImports, bare, prefer)) pushTarget(target);
    for (const target of matchPaths(rules.paths, bare)) pushTarget(joinBase(rules.baseUrl, target));
    if (bare.includes('/') || bare.startsWith('@')) candidates.push(...withExtensions(bare));
    if (!candidates.length && bare.includes('/') && !bare.startsWith('@')) candidates.push(...withExtensions(joinBase(rules.baseUrl, bare)));
    return unique(candidates);
}

/**
 * The specifiers the task mentions.
 * @param {string} task
 * @returns {string[]}
 * @ai.hint pure
 */
function mentionedSpecs(task) {
    const text = String(task ?? '').replaceAll('\\', '/');
    const found = [];
    const pattern = /(?:^|[^\w./#-])([@#][\w./-]*[\w]|\.{1,2}\/[\w./-]+|(?:[\w.-]+\/)+[\w.-]+(?:\.[\w]+)?)/g;
    for (const match of text.matchAll(pattern)) {
        const token = match[1];
        if (token.split('/').includes('..')) continue;
        found.push(token);
    }
    return unique(found);
}

/**
 * The specifiers a source file imports.
 * @param {string} text
 * @returns {string[]}
 * @ai.hint pure
 */
function importSpecifiers(text) {
    const specs = [];
    const patterns = [
        /\bfrom\s+(['"])([^'"]+)\1/g,
        /\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/g,
        /\bimport\s+(['"])([^'"]+)\1/g,
        /\brequire\(\s*(['"])([^'"]+)\1\s*\)/g,
    ];
    for (const pattern of patterns) {
        for (const match of String(text ?? '').matchAll(pattern)) specs.push(match[2]);
    }
    return unique(specs);
}

/**
 * A map of an import map: the `imports` and the `scopes` of it.
 * @param {unknown} value
 * @returns {{ imports: object, scopes: object|null }|null}
 * @ai.hint pure
 */
function asImportMap(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const keys = Object.keys(value);
    if (!keys.length) return null;
    if (keys.every((key) => key === 'imports' || key === 'scopes' || key === 'integrity')) {
        if (!value.imports || typeof value.imports !== 'object' || Array.isArray(value.imports)) return null;
        return { imports: value.imports, scopes: value.scopes && typeof value.scopes === 'object' ? value.scopes : null };
    }
    return { imports: value, scopes: null };
}

/**
 * The merge of the files of the card and the files the plan names.
 * @param {object|null|undefined} draft
 * @param {{ path: string, role: string, reason: string }[]|null|undefined} files
 * @returns {{ edit: object[], read: object[], scan: object[] }}
 * @exports
 * @ai.hint pure
 */
export function mergeTaskDraft(draft, files) {
    const edit = [];
    const read = [];
    const scan = [];
    const seen = new Set();
    /**
     * @param {{ path?: string, role?: string, reason?: string }} item
     * @returns {void}
     * @ai.hint pure
     */
    const take = (item) => {
        if (!item || typeof item.path !== 'string' || seen.has(item.path)) return;
        if (item.role !== 'edit' && item.role !== 'read' && item.role !== 'scan') return;
        seen.add(item.path);
        const mark = { path: item.path, role: item.role, reason: typeof item.reason === 'string' ? item.reason : '' };
        if (mark.role === 'edit') edit.push(mark);
        else if (mark.role === 'read') read.push(mark);
        else scan.push(mark);
    };
    for (const item of files ?? []) take(item);
    for (const item of [...(draft?.edit ?? []), ...(draft?.read ?? []), ...(draft?.scan ?? [])]) take(item);
    return { edit: edit.slice(0, 12), read: read.slice(0, 20), scan: scan.slice(0, 40) };
}

/**
 * The prompt block of the card. The config bodies are cut. An empty card is an empty string.
 * @param {object|null|undefined} card
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function formatWorkspace(card) {
    if (!card) return '';
    const lines = [`Workspace: ${card.kind}`];
    if (card.notes?.length) {
        lines.push('', 'Notes:');
        for (const note of card.notes) lines.push(`- ${note}`);
    }
    if (card.packageText) lines.push('', 'package.json:', clipMiddle(card.packageText, CONTEXT_CAP));
    if (card.composerText) lines.push('', 'composer.json:', clipMiddle(card.composerText, CONTEXT_CAP));
    if (card.wordpressHeader && Object.keys(card.wordpressHeader).length) {
        lines.push('', 'The header of WordPress:');
        for (const [key, value] of Object.entries(card.wordpressHeader)) lines.push(`- ${key}: ${value}`);
    }
    if (card.wordpressSkills?.length) {
        lines.push('', 'The standards of this project are in the skills. Read them with `read_skill` before the work:');
        for (const name of card.wordpressSkills) lines.push(`- ${name}`);
    }
    if (card.folders?.length) {
        lines.push('', 'The folders of the project:');
        for (const name of card.folders) lines.push(`- ${name}`);
    }
    if (card.configFile && card.configText) lines.push('', `${card.configFile}:`, clipMiddle(card.configText, CONTEXT_CAP));
    lines.push('', 'Aliases:');
    let aliases = 0;
    if (card.paths && typeof card.paths === 'object') {
        for (const [key, targets] of Object.entries(card.paths)) {
            if (!Array.isArray(targets)) continue;
            aliases += 1;
            lines.push(`- ${key} → ${targets.filter((target) => typeof target === 'string').join(', ')}`);
        }
    }
    for (const item of card.importMaps ?? []) {
        for (const [key, target] of Object.entries(item.map?.imports ?? {})) {
            aliases += 1;
            const shown = typeof target === 'string' ? target : JSON.stringify(target);
            lines.push(`- ${key} → ${shown} (${item.source})`);
        }
    }
    if (!aliases) lines.push('- (none)');
    for (const item of card.importMaps ?? []) {
        lines.push('', `Import map (${item.source}):`, clipMiddle(JSON.stringify(item.map, null, 2), CONTEXT_CAP));
    }
    if (card.indexHtml) {
        const html = card.indexHtml;
        lines.push('', 'index.html entries:');
        if (!html.scripts.length && !html.styles.length) lines.push('- (none)');
        for (const script of html.scripts) lines.push(`- script${script.module ? ' module' : ''} ${script.src}`);
        for (const href of html.styles) lines.push(`- style ${href}`);
        if (html.included && html.text) lines.push('', 'index.html:', clipMiddle(html.text, CONTEXT_CAP));
        else lines.push('', `The body of index.html is omitted (${html.bytes} bytes).`);
    }
    lines.push('', 'Scanner files:');
    if (!card.files?.length) lines.push('- (none)');
    else for (const file of card.files) lines.push(`- ${file.role} ${file.path} — ${file.reason}`);
    return lines.join('\n');
}

/**
 * Read one file of the root, with the limit of the scanner.
 * @param {string} root
 * @param {string} rel
 * @returns {Promise<{ text: string, bytes: number }|null>}
 * @ai.hint io
 */
async function readTextFile(root, rel) {
    const normalized = normalizeRel(rel);
    if (!normalized) return null;
    let abs;
    try {
        ({ abs } = await resolveInside(root, normalized, { allowRoot: false }));
    } catch {
        return null;
    }
    const info = await stat(abs).catch(() => null);
    if (!info?.isFile()) return null;
    try {
        if (info.size <= READ_CAP) {
            const text = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(abs));
            return { text, bytes: info.size };
        }
        const handle = await open(abs, 'r');
        try {
            const buffer = Buffer.alloc(READ_CAP);
            const { bytesRead } = await handle.read(buffer, 0, READ_CAP, 0);
            return { text: new TextDecoder('utf-8', { fatal: false }).decode(buffer.subarray(0, bytesRead)), bytes: info.size };
        } finally {
            await handle.close();
        }
    } catch {
        return null;
    }
}

/**
 * The export targets of a `package.json`.
 * @param {object|null} pkg
 * @returns {string[]}
 * @ai.hint pure
 */
function packageEntries(pkg) {
    if (!pkg) return [];
    const out = [];
    for (const key of ['module', 'main', 'browser']) {
        if (typeof pkg[key] === 'string') out.push(pkg[key]);
    }
    collectExportFiles(pkg.exports, out, 0);
    return out;
}

/**
 * The export targets of the `exports` field.
 * @param {unknown} value
 * @param {string[]} out
 * @param {number} depth
 * @returns {void}
 * @ai.hint pure
 */
function collectExportFiles(value, out, depth) {
    if (depth > 4 || out.length >= 16) return;
    if (typeof value === 'string') {
        out.push(value);
        return;
    }
    if (!value || typeof value !== 'object') return;
    for (const item of Object.values(value)) collectExportFiles(item, out, depth + 1);
}

/**
 * The card of a project of WordPress: the header, the files and the notes.
 *
 * The header of the theme or of the plugin is the contract with WordPress: the version,
 * the text domain, the version of PHP it needs. The model has to see it before it writes
 * a line of PHP — a plugin that names another text domain is a plugin that cannot be
 * translated.
 *
 * @param {string} root
 * @param {{ kind: string, files: string[] }} detection
 * @param {object|null} composer the parsed `composer.json`
 * @returns {Promise<{ notes: string[], files: object[], header: Record<string, string> }>}
 * @ai.hint io
 */
async function wordPressCard(root, detection, composer) {
    const notes = [];
    const files = [];
    const header = {};
    const dir = detection.dir ?? '';
    const prefix = dir ? `${dir}/` : '';

    // The header: the theme reads it from `style.css`, the plugin from its own file.
    const headerFile = detection.kind === 'theme'
        ? 'style.css'
        : detection.files.find((name) => name.endsWith('.php'));
    if (headerFile) {
        const head = await readTextFile(root, `${prefix}${headerFile}`);
        if (head) {
            const parsed = parseHeader(head.text);
            for (const key of ['Theme Name', 'Plugin Name', 'Version', 'Requires at least', 'Requires PHP', 'Text Domain', 'License']) {
                if (parsed[key]) header[key] = parsed[key];
            }
        }
    }
    if (dir) {
        notes.push(`The ${detection.kind} of the project is in the folder "${dir}".`);
    }
    if (header['Requires PHP']) notes.push(`The project needs PHP ${header['Requires PHP']}.`);
    if (header['Text Domain']) notes.push(`The text domain of the project is "${header['Text Domain']}".`);
    if (header['Requires at least']) notes.push(`The project needs WordPress ${header['Requires at least']} or newer.`);
    if (composer?.require?.php) notes.push(`composer.json asks for PHP ${composer.require.php}.`);

    for (const name of detection.files) {
        files.push({ path: `${prefix}${name}`, role: 'read', reason: 'a file of the project of WordPress' });
    }
    // The templates of the root of a theme: they are the files the work touches.
    const names = await readdir(path.join(root, ...(dir ? dir.split('/') : [])), { withFileTypes: true }).catch(() => []);
    for (const entry of names) {
        if (!entry.isFile() || !entry.name.endsWith('.php')) continue;
        const rel = `${prefix}${entry.name}`;
        if (files.some((file) => file.path === rel)) continue;
        if (files.length >= 24) break;
        files.push({ path: rel, role: 'read', reason: 'a template of the theme' });
    }

    // The documents of the root: the design of the project lives in them, and the model
    // has to read them before it writes a line. A link counts as a document too — `DESIGN.md`
    // is very often a link to the file of the design.
    const docs = await rootDocuments(root);
    for (const doc of docs) {
        if (files.some((file) => file.path === doc)) continue;
        files.push({ path: doc, role: 'read', reason: 'a document of the project' });
    }
    if (docs.length) {
        notes.push(`The documents of the project: ${docs.join(', ')}. Read them before the work.`);
    }

    return { notes, files, header };
}

/**
 * The documents of the root of the project: the files that tell the model what the
 * project is.
 *
 * A link is a document as well: the design of a project is very often `DESIGN.md` — a link
 * to the file of the design, so that the name stays the same in every place.
 *
 * @param {string} root
 * @returns {Promise<string[]>}
 * @ai.hint io
 */
async function rootDocuments(root) {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    return entries
        .filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && /\.(md|mdx|txt|rst)$/i.test(entry.name))
        .map((entry) => entry.name);
}

/**
 * The card of a project that is neither a package of npm nor a frontend.
 *
 * The card is never empty. A project of PHP, a project of a design, a project of anything
 * has files — and the model has to see **what** they are before it asks what the task is.
 *
 * The files of the root come first, and the docs among them come before the rest: the
 * design of the project is in its `DESIGN.md`, and the model has to read it before it
 * writes a line.
 *
 * @param {string} root
 * @returns {Promise<{ notes: string[], files: object[], dirs: string[] }|null>}
 * @ai.hint io
 */
async function genericCard(root) {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    if (!entries.length) return null;
    const notes = [];
    const files = [];
    const dirs = [];

    const isDoc = (name) => /\.(md|mdx|txt|rst)$/i.test(name);
    const isSource = (name) => /\.(php|js|mjs|cjs|ts|tsx|jsx|css|scss|less|html|py|rs|go|java|rb|sh|ps1|json|ya?ml)$/i.test(name);

    for (const entry of entries) {
        if (entry.isDirectory()) {
            if (!entry.name.startsWith('.') && !entry.name.startsWith('node_modules')) { dirs.push(entry.name); }
            continue;
        }
        if (!entry.isFile() && !entry.isSymbolicLink()) continue;
        if (files.length >= FILE_CAP) break;
        const reason = isDoc(entry.name)
            ? 'a document of the project'
            : isSource(entry.name)
                ? 'a source of the project'
                : 'a file of the project';
        files.push({ path: entry.name, role: 'read', reason });
    }

    const docs = files.filter((file) => isDoc(file.path)).map((file) => file.path);
    if (docs.length) {
        notes.push(`The documents of the project: ${docs.join(', ')}. Read them before the work.`);
    }
    if (dirs.length) {
        notes.push(`The folders of the project: ${dirs.join(', ')}.`);
    }
    notes.push('The project has no manifest of npm: it is not a package of Node.js.');
    return { notes, files, dirs };
}

/**
 * Read `package.json`, `tsconfig.json` or `jsconfig.json`, the import maps, and the root
 * `index.html`.
 *
 * The answer is null when the directory is not a Node.js and not a frontend workspace.
 * @param {string} root
 * @param {{ task?: string }} [options]
 * @returns {Promise<object|null>}
 * @exports
 * @ai.hint io
 */
export async function scanWorkspace(root, { task = '', skills = null } = {}) {
    const packageFile = await readTextFile(root, 'package.json');
    const tsconfigFile = await readTextFile(root, 'tsconfig.json');
    const jsconfigFile = tsconfigFile ? null : await readTextFile(root, 'jsconfig.json');
    const indexFile = await readTextFile(root, 'index.html');
    // WordPress: a theme, a plugin and a block have no manifest of npm, and the card of
    // the workspace must not be empty for them.
    const wordpress = await detectWordPress(root);
    if (!packageFile && !tsconfigFile && !jsconfigFile && !indexFile && !wordpress) {
        // The card is never empty: a project of PHP, a project of a design — anything has
        // files, and the model has to see them before it asks what the task is.
        const generic = await genericCard(root);
        if (!generic) return null;
        return {
            kind: 'project',
            packageText: null,
            configFile: null,
            configText: null,
            paths: null,
            baseUrl: null,
            importMaps: [],
            indexHtml: null,
            files: generic.files,
            notes: generic.notes,
            composerText: null,
            wordpressHeader: null,
            wordpressSkills: [],
            folders: generic.dirs,
        };
    }

    const notes = [];
    const pkg = packageFile ? parseJsonc(packageFile.text) : null;
    if (packageFile && !pkg) notes.push('package.json is not valid JSON.');
    const configFile = tsconfigFile ? 'tsconfig.json' : jsconfigFile ? 'jsconfig.json' : null;
    const configRead = tsconfigFile ?? jsconfigFile;
    const configJson = configRead ? parseJsonc(configRead.text) : null;
    if (configRead && !configJson) notes.push(`${configFile} is not valid JSON.`);

    // The card of WordPress: the manifest of composer, the header of the theme or of the
    // plugin, and the files the project consists of.
    const composerFile = await readTextFile(root, 'composer.json');
    const composer = composerFile ? parseJsonc(composerFile.text) : null;
    if (composerFile && !composer) notes.push('composer.json is not valid JSON.');
    const wordpressCard = wordpress ? await wordPressCard(root, wordpress, composer) : null;
    if (wordpressCard) notes.push(...wordpressCard.notes);

    let paths = configJson?.compilerOptions?.paths ?? null;
    let baseUrl = configJson?.compilerOptions?.baseUrl ?? null;
    const extendsPath = typeof configJson?.extends === 'string' && configJson.extends.startsWith('.')
        ? normalizeRel(configJson.extends.replace(/^\.\//, ''))
        : null;
    if (extendsPath && (paths == null || baseUrl == null)) {
        const base = await readTextFile(root, extendsPath);
        const baseJson = base ? parseJsonc(base.text) : null;
        const baseOptions = baseJson?.compilerOptions && typeof baseJson.compilerOptions === 'object' ? baseJson.compilerOptions : {};
        if (paths == null && baseOptions.paths) paths = baseOptions.paths;
        if (baseUrl == null && baseOptions.baseUrl != null) baseUrl = baseOptions.baseUrl;
    }
    if (paths && (typeof paths !== 'object' || Array.isArray(paths))) paths = null;

    const hasIndex = Boolean(indexFile);
    const hasPackage = Boolean(packageFile);
    const kind = wordpress
        ? `wordpress-${wordpress.kind}`
        : hasPackage && hasIndex ? 'node-frontend' : hasIndex || (!hasPackage && configFile) ? 'frontend' : 'node';
    const prefer = kind === 'node' ? 'node' : 'browser';
    const importMaps = [];
    const packageMap = asImportMap(pkg?.imports);
    if (packageMap) importMaps.push({ source: 'package.json', map: packageMap });
    let html = null;
    if (indexFile) {
        const entries = extractHtmlEntries(indexFile.text);
        let importMap = entries.importMap ? asImportMap(entries.importMap) : null;
        if (!importMap && entries.importMapSrc && !entries.importMapSrc.includes('://')) {
            let linkedRel = entries.importMapSrc.replace(/^\.\//, '');
            if (linkedRel.startsWith('/') && !linkedRel.startsWith('//')) linkedRel = linkedRel.slice(1);
            const linked = await readTextFile(root, linkedRel);
            const parsed = linked ? asImportMap(parseJsonc(linked.text)) : null;
            if (parsed) importMap = parsed;
        }
        if (importMap) importMaps.push({ source: 'index.html', map: importMap });
        const included = indexFile.bytes <= INDEX_HTML_INLINE_BYTES || PAGE_TASK.test(String(task ?? ''));
        html = {
            path: 'index.html',
            bytes: indexFile.bytes,
            included,
            text: included ? indexFile.text : null,
            scripts: entries.scripts,
            styles: entries.styles,
        };
    }

    const htmlMap = importMaps.find((item) => item.source === 'index.html')?.map ?? null;
    const rules = { baseUrl, paths, imports: packageMap?.imports ?? null, importMap: htmlMap, prefer };
    const exists = new Map();
    /**
     * @param {string} rel
     * @returns {Promise<boolean>}
     * @ai.hint io
     */
    const fileExists = async (rel) => {
        if (exists.has(rel)) return exists.get(rel);
        const info = await stat(path.join(root, ...rel.split('/'))).catch(() => null);
        const ok = Boolean(info?.isFile());
        exists.set(rel, ok);
        return ok;
    };
    /**
     * @param {string} spec
     * @param {string} [from]
     * @returns {Promise<string|null>}
     * @ai.hint io
     */
    const firstExisting = async (spec, from) => {
        for (const candidate of resolveSpecifier(spec, { ...rules, from })) {
            if (await fileExists(candidate)) return candidate;
        }
        return null;
    };

    const files = [];
    /**
     * @param {{ path: string, role: string, reason: string }} item
     * @returns {void}
     * @ai.hint pure
     */
    const addFile = (item) => {
        const found = files.find((file) => file.path === item.path);
        if (!found) {
            if (files.length < FILE_CAP) files.push(item);
            return;
        }
        if (found.role !== 'edit' && item.role === 'edit') {
            found.role = 'edit';
            found.reason = item.reason;
        }
    };

    const editing = EDIT_TASK.test(String(task ?? ''));
    for (const spec of mentionedSpecs(task)) {
        const found = await firstExisting(spec);
        if (!found) continue;
        addFile({ path: found, role: editing ? 'edit' : 'read', reason: 'mentioned in the task' });
    }
    if (html && /index\.html/i.test(String(task ?? ''))) addFile({ path: 'index.html', role: 'edit', reason: 'the root index.html' });

    // The files of the project of WordPress: the templates and the manifests of the theme
    // or of the plugin are the files the work touches.
    if (wordpressCard) {
        for (const item of wordpressCard.files) addFile(item);
    }

    const entries = [];
    for (const spec of packageEntries(pkg)) {
        const found = await firstExisting(spec);
        if (found) entries.push(found);
    }
    for (const script of html?.scripts ?? []) {
        const found = await firstExisting(script.src);
        if (found) entries.push(found);
    }
    for (const href of html?.styles ?? []) {
        const found = await firstExisting(href);
        if (found) entries.push(found);
    }
    for (const entry of unique(entries)) addFile({ path: entry, role: 'read', reason: 'an entry point' });

    let followed = 0;
    for (const entry of unique(entries)) {
        if (followed >= ENTRY_IMPORT_CAP) break;
        const body = await readTextFile(root, entry);
        if (!body) continue;
        for (const spec of importSpecifiers(body.text)) {
            if (followed >= ENTRY_IMPORT_CAP) break;
            const found = await firstExisting(spec, entry);
            if (!found || found === entry) continue;
            addFile({ path: found, role: 'read', reason: 'an import of an entry point' });
            followed += 1;
        }
    }

    let targets = 0;
    for (const item of importMaps) {
        for (const target of Object.values(item.map.imports ?? {})) {
            if (targets >= IMPORT_TARGET_CAP) break;
            const values = conditionTargets(target, prefer);
            for (const value of values) {
                const found = await firstExisting(value);
                if (!found) continue;
                addFile({ path: found, role: 'read', reason: 'a target of an import map' });
                targets += 1;
                break;
            }
        }
    }

    return {
        kind,
        packageText: packageFile?.text ?? null,
        configFile,
        configText: configRead?.text ?? null,
        paths,
        baseUrl: typeof baseUrl === 'string' ? baseUrl : null,
        importMaps,
        indexHtml: html,
        files,
        notes,
        // WordPress: the manifest of composer, the header of the theme or of the plugin,
        // and the packs that carry the standards of the kind.
        composerText: composerFile?.text ?? null,
        wordpressHeader: wordpressCard?.header ?? null,
        wordpressSkills: wordpress ? fittedSkills(wordpress.kind, skills) : [],
    };
}

/**
 * The packs of the standards of a kind of WordPress that are installed.
 *
 * The list of the packs of the kind is known, but a pack that is not installed cannot be
 * opened — and a card that names a pack that is not there sends the model after a file
 * that does not exist. So the card names only the packs that are there.
 *
 * @param {string} kind
 * @param {string[]|null} installed the names of the installed packs; null = unknown
 * @returns {string[]}
 * @ai.hint pure
 */
function fittedSkills(kind, installed) {
    const wanted = wordpressSkillNames(kind);
    if (!Array.isArray(installed)) return wanted;
    const set = new Set(installed.map((name) => String(name ?? '')));
    return wanted.filter((name) => set.has(name));
}
