/**
 * @file src/agent/web-check.js
 * @module agent/web-check
 * @purpose The deterministic review of a web project: markup ↔ styles ↔ scripts.
 *
 *   The compiler checks the syntax of one file; it cannot see that a class of the markup
 *   has no rule, that a rule dresses nothing, that a stylesheet `@use`s a partial that was
 *   never written, that the page links `styles.scss` directly (the build passes and the page
 *   has no styles), that a `var(--token)` has no definition, or that an image the page points
 *   at is missing. This module sees those things without a model: it reads the files and
 *   compares names and paths.
 *
 *   The checks are:
 *
 *   - **classes** — classes of the markup without a rule in the styles (`orphans`), rules
 *     that no markup or script uses (`unused`), classes a script toggles that have no rule;
 *   - **ids** — an id that is not an anchor and has no rule, a duplicate id; script hooks
 *     (`#id`, `aria-controls`, `href="#..."`) that the markup does not have;
 *   - **styles** — `@use`/`@forward`/`@import` of a Sass partial that is missing; a custom
 *     property used in `var()` that is defined nowhere; `@use` of an ordinary `.css` file;
 *   - **wiring** — how the styles reach the page: in a bundler project the entry script must
 *     import the stylesheet and the page must not link `.scss`/the build artifact; in a plain
 *     project the page links the compiled CSS and the script does not import SCSS;
 *   - **assets** — a local `src`/`href`/`url()` that does not exist on disk.
 *
 *   The result is a report of `errors` and `warnings` and a short text for the model.
 *
 * @depends node:path, node:fs/promises
 * @usedBy tools/tools, agent/web-setup
 * @exports markupClasses, markupIds, anchorIds, styleClasses, styleIds, scriptClasses,
 *          scriptIds, styleReferences, resolveStyleRef, validateStyleRefs, checkMarkupStyles,
 *          checkWiring, checkAssets, checkTokens, webCheckText, checkWebProject
 * @ai.tags web, styles, markup, check
 * @ai.hint io
 */

import path from 'node:path';
import { readFile, readdir, stat } from 'node:fs/promises';

/** Directories that never hold the sources of the web project. */
const SKIP_DIRS = /^(?:\.git|node_modules|dist|build|coverage|\.next|\.nuxt|\.cache|\.venv|venv|__pycache__|target|\.backup|\.ai|\.ai-agent|\.ai-serve|\.vscode|\.cursor|\.agents)$/i;

/** The extensions of style sources. */
export const STYLE_EXTS = Object.freeze(['.scss', '.sass', '.less', '.css']);

/** The extensions of client scripts. */
export const SCRIPT_EXTS = Object.freeze(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']);

/** The names of the entry stylesheet, from the best to the worst. */
const ENTRY_STYLE_NAMES = Object.freeze(['styles', 'main', 'style', 'index', 'app', 'theme', 'global']);

/** The class in a selector: the name starts with a letter or an underscore. */
const CLASS_IN_SELECTOR = /\.([_a-zA-Z][\w-]*)/g;

/**
 * A list argument: an array of strings or one string.
 * @param {unknown} value
 * @returns {string[]}
 * @ai.hint pure
 */
function asList(value) {
    if (Array.isArray(value)) return value.map((item) => String(item ?? '').trim().replaceAll('\\', '/')).filter(Boolean);
    const one = String(value ?? '').trim().replaceAll('\\', '/');
    return one ? [one] : [];
}

/**
 * Remove the content of the scripts, styles and comments from HTML.
 * @param {string} html
 * @returns {string}
 * @ai.hint pure
 */
function stripHtmlNoise(html) {
    return String(html ?? '')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
        .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ');
}

/**
 * The class names that the markup uses.
 * @param {string} html
 * @returns {string[]} sorted names
 * @exports
 * @ai.hint pure
 */
export function markupClasses(html) {
    const text = stripHtmlNoise(html);
    const found = new Set();
    const pattern = /\sclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
    for (const match of text.matchAll(pattern)) {
        const value = match[1] ?? match[2] ?? match[3] ?? '';
        for (const name of value.split(/\s+/)) if (name) found.add(name);
    }
    return [...found].sort();
}

/**
 * The ids that the markup uses (each name once).
 * @param {string} html
 * @returns {string[]}
 * @exports
 * @ai.hint pure
 */
export function markupIds(html) {
    const text = stripHtmlNoise(html);
    const found = new Set();
    const pattern = /\sid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
    for (const match of text.matchAll(pattern)) {
        const value = (match[1] ?? match[2] ?? match[3] ?? '').trim();
        if (value) found.add(value);
    }
    return [...found].sort();
}

/**
 * Every id occurrence of the markup, duplicates included.
 * @param {string} html
 * @returns {string[]}
 * @ai.hint pure
 */
function markupIdList(html) {
    const text = stripHtmlNoise(html);
    const found = [];
    const pattern = /\sid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
    for (const match of text.matchAll(pattern)) {
        const value = (match[1] ?? match[2] ?? match[3] ?? '').trim();
        if (value) found.push(value);
    }
    return found;
}

/**
 * The ids that are targets of a link (`href="#about"`).
 * @param {string} html
 * @returns {string[]}
 * @exports
 * @ai.hint pure
 */
export function anchorIds(html) {
    const text = stripHtmlNoise(html);
    const found = new Set();
    for (const match of text.matchAll(/\bhref\s*=\s*["']#([^"'#]+)["']/gi)) {
        const name = String(match[1] ?? '').trim();
        if (name) found.add(name);
    }
    return [...found].sort();
}

/**
 * The values of the `aria-controls` attributes of the markup.
 * @param {string} html
 * @returns {string[]}
 * @ai.hint pure
 */
export function ariaControls(html) {
    const text = stripHtmlNoise(html);
    const found = new Set();
    for (const match of text.matchAll(/\baria-controls\s*=\s*["']([^"']+)["']/gi)) {
        for (const name of String(match[1] ?? '').split(/\s+/)) if (name) found.add(name);
    }
    return [...found].sort();
}

/**
 * Strip what is not a selector from a stylesheet: comments, strings, urls.
 * @param {string} text
 * @returns {string}
 * @ai.hint pure
 */
function stripStyleNoise(text) {
    return String(text ?? '')
        .replace(/url\([^)]*\)/gi, 'url()')
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/(^|\s)\/\/[^\n]*/g, '$1')
        .replace(/'[^']*'/g, "''")
        .replace(/"[^"]*"/g, '""');
}

/**
 * Split a selector list by commas outside the brackets.
 * @param {string} text
 * @returns {string[]}
 * @ai.hint pure
 */
function splitSelectors(text) {
    const parts = [];
    let depth = 0;
    let current = '';
    for (const ch of String(text ?? '')) {
        if (ch === '(' || ch === '[') depth += 1;
        else if (ch === ')' || ch === ']') depth -= 1;
        if (ch === ',' && depth <= 0) {
            parts.push(current);
            current = '';
            continue;
        }
        current += ch;
    }
    parts.push(current);
    return parts.map((item) => item.trim()).filter(Boolean);
}

/**
 * Resolve the `&` of the nested selectors against the open blocks.
 * @param {string} prelude
 * @param {string[][]} stack
 * @returns {string[]}
 * @ai.hint pure
 */
function resolveSelectors(prelude, stack) {
    const parts = splitSelectors(prelude);
    const parents = stack.length ? stack[stack.length - 1] : [];
    const out = [];
    for (const part of parts) {
        if (!parents.length) {
            out.push(part);
            continue;
        }
        for (const parent of parents) {
            out.push(part.includes('&') ? part.replace(/&/g, parent) : part);
        }
    }
    return out;
}

/**
 * The class names that the stylesheets describe.
 *
 * Plain selectors (`.card__title`), nested ones (`&__title` inside `.card`) and classes in
 * compound selectors (`.card.is-open`) all count.
 * @param {string} source
 * @returns {string[]}
 * @exports
 * @ai.hint pure
 */
export function styleClasses(source) {
    const text = stripStyleNoise(source);
    const classes = new Set();
    const stack = [];
    let buffer = '';
    let depth = 0;
    let quote = '';
    for (let index = 0; index < text.length; index += 1) {
        const ch = text[index];
        if (quote) {
            if (ch === '\\') { index += 1; continue; }
            if (ch === quote) quote = '';
            continue;
        }
        if (ch === "'" || ch === '"') { quote = ch; buffer += ' '; continue; }
        if (ch === '{') {
            // The prelude may hold declarations of nested SCSS properties: keep the part after ';'.
            const prelude = buffer.split(';').pop() ?? '';
            const selectors = resolveSelectors(prelude, stack);
            const head = prelude.trim();
            const isAtRule = head.startsWith('@');
            if (isAtRule) {
                // An at-rule with a block does not open a selector scope for `&`.
                stack.push(stack.length ? stack[stack.length - 1] : []);
            } else {
                for (const selector of selectors) {
                    for (const match of selector.matchAll(CLASS_IN_SELECTOR)) classes.add(match[1]);
                }
                stack.push(selectors);
            }
            depth += 1;
            buffer = '';
            continue;
        }
        if (ch === '}') {
            stack.pop();
            depth = Math.max(0, depth - 1);
            buffer = '';
            continue;
        }
        if (ch === ';') {
            buffer = '';
            continue;
        }
        buffer += ch;
    }
    return [...classes].sort();
}

/**
 * The id selectors of the stylesheets.
 * @param {string} source
 * @returns {string[]}
 * @exports
 * @ai.hint pure
 */
export function styleIds(source) {
    const text = stripStyleNoise(source);
    const found = new Set();
    for (const match of text.matchAll(/#([_a-zA-Z][\w-]*)/g)) found.add(match[1]);
    return [...found].sort();
}

/**
 * The custom properties defined in a stylesheet (`--name:`).
 * @param {string} source
 * @returns {string[]}
 * @exports
 * @ai.hint pure
 */
export function definedTokens(source) {
    const text = stripStyleNoise(source);
    const found = new Set();
    for (const match of text.matchAll(/(--[\w-]+)\s*:/g)) found.add(match[1]);
    return [...found].sort();
}

/**
 * The custom properties used in `var(--name)` with whether a fallback was given.
 * @param {string} source
 * @returns {Array<{ name: string, fallback: boolean }>}
 * @exports
 * @ai.hint pure
 */
export function usedTokens(source) {
    const text = stripStyleNoise(source);
    const out = [];
    const seen = new Set();
    for (const match of text.matchAll(/var\(\s*(--[\w-]+)\s*(,)?/g)) {
        const key = `${match[1]}:${match[2] ? '1' : '0'}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ name: match[1], fallback: Boolean(match[2]) });
    }
    return out;
}

/**
 * The classes and ids that client scripts name in selectors and classList calls.
 * @param {string} source
 * @returns {{ classes: string[], ids: string[] }}
 * @exports
 * @ai.hint pure
 */
export function scriptTokens(source) {
    const text = String(source ?? '')
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
    const classes = new Set();
    const ids = new Set();
    const scanSelector = (selector) => {
        const value = String(selector ?? '');
        // Drop attribute selectors and strings inside them before looking for `.class`.
        const clean = value.replace(/\[[^\]]*\]/g, ' ').replace(/'[^']*'|"[^"]*"/g, ' ');
        for (const match of clean.matchAll(CLASS_IN_SELECTOR)) classes.add(match[1]);
        for (const match of clean.matchAll(/#([_a-zA-Z][\w-]*)/g)) ids.add(match[1]);
    };
    for (const match of text.matchAll(/querySelector(?:All)?\(\s*(['"`])([^'"`]+)\1/g)) scanSelector(match[2]);
    for (const match of text.matchAll(/closest\(\s*(['"`])([^'"`]+)\1/g)) scanSelector(match[2]);
    for (const match of text.matchAll(/matches\(\s*(['"`])([^'"`]+)\1/g)) scanSelector(match[2]);
    for (const match of text.matchAll(/getElementById\(\s*(['"`])([^'"`]+)\1/g)) ids.add(match[2]);
    for (const match of text.matchAll(/classList\.(?:add|remove|toggle|replace)\(([^)]*)\)/g)) {
        for (const literal of match[1].matchAll(/(['"`])([A-Za-z_][\w-]*)\1/g)) classes.add(literal[2]);
    }
    // `className = 'a b'` / `setAttribute('class', 'a b')`.
    for (const match of text.matchAll(/\bclassName\s*=\s*(['"`])([^'"`]+)\1/g)) {
        for (const name of match[2].split(/\s+/)) if (name && /^[_a-zA-Z][\w-]*$/.test(name)) classes.add(name);
    }
    for (const match of text.matchAll(/setAttribute\(\s*['"`]class['"`]\s*,\s*(['"`])([^'"`]+)\1/g)) {
        for (const name of match[2].split(/\s+/)) if (name && /^[_a-zA-Z][\w-]*$/.test(name)) classes.add(name);
    }
    return { classes: [...classes].sort(), ids: [...ids].sort() };
}

/**
 * The classes a script names.
 * @param {string} source
 * @returns {string[]}
 * @exports
 * @ai.hint pure
 */
export function scriptClasses(source) {
    return scriptTokens(source).classes;
}

/**
 * The ids a script names (`getElementById`, `#id` in selectors).
 * @param {string} source
 * @returns {string[]}
 * @exports
 * @ai.hint pure
 */
export function scriptIds(source) {
    return scriptTokens(source).ids;
}

/**
 * The stylesheet names that a stylesheet references (`@use`, `@forward`, `@import`).
 * @param {string} content
 * @returns {string[]}
 * @exports
 * @ai.hint pure
 */
export function styleReferences(content) {
    const text = String(content ?? '');
    const out = [];
    const pattern = /@(?:use|forward|import)\s+(?:url\(\s*)?['"]([^'"]+)['"]/gi;
    let match = pattern.exec(text);
    while (match) {
        const name = match[1].trim();
        if (name && !out.includes(name)) out.push(name);
        match = pattern.exec(text);
    }
    return out;
}

/**
 * True when a reference names a file of the project (not a built-in module, url or `.css`).
 * @param {string} ref
 * @returns {boolean}
 * @ai.hint pure
 */
function isFileReference(ref) {
    const name = String(ref ?? '').trim();
    if (!name) return false;
    if (/^[a-z][a-z0-9-]*:/i.test(name)) return false;
    if (name.startsWith('~')) return false;
    if (/^(?:https?:)?\/\//i.test(name) || name.startsWith('data:')) return false;
    if (/\.css$/i.test(name)) return false;
    return true;
}

/**
 * The candidate files of a Sass reference, relative to the root.
 * @param {string} rel the stylesheet that names it
 * @param {string} ref the name as written
 * @returns {string[]}
 * @exports
 * @ai.hint pure
 */
export function styleImportCandidates(rel, ref) {
    const file = String(rel ?? '').replaceAll('\\', '/');
    const dir = path.posix.dirname(file);
    const parent = dir === '.' ? '' : `${dir}/`;
    const name = String(ref ?? '').trim().replaceAll('\\', '/').replace(/^\.\//, '');
    if (!name) return [];
    const base = path.posix.basename(name);
    const folder = path.posix.dirname(name);
    const head = `${parent}${folder === '.' ? '' : `${folder}/`}`;
    const ext = path.posix.extname(base);
    const stem = ext ? base.slice(0, -ext.length) : base;
    const out = [];
    const add = (item) => {
        if (item && !out.includes(item)) out.push(item);
    };
    if (ext) {
        add(`${head}${base}`);
        add(`${head}_${stem}${ext}`);
        return out;
    }
    add(`${head}${stem}.scss`);
    add(`${head}_${stem}.scss`);
    add(`${head}${stem}.sass`);
    add(`${head}_${stem}.sass`);
    add(`${head}${stem}.less`);
    add(`${head}_${stem}.less`);
    add(`${head}${stem}.css`);
    add(`${head}${stem}/_index.scss`);
    add(`${head}${stem}/index.scss`);
    return out;
}

/**
 * Whether a reference resolves inside `node_modules` (a package of the project).
 * @param {string} root
 * @param {string} ref
 * @returns {Promise<boolean>}
 * @ai.hint io
 */
async function isPackageReference(root, ref) {
    const name = String(ref ?? '').trim();
    if (!name) return false;
    const base = path.join(root, 'node_modules', ...name.split('/').filter(Boolean));
    const dir = path.dirname(base);
    const stem = path.basename(base);
    const candidates = [
        base,
        `${base}.scss`, `${base}.sass`, `${base}.css`,
        path.join(dir, `_${stem}.scss`), path.join(dir, `_${stem}.sass`),
        path.join(base, '_index.scss'), path.join(base, 'index.scss'),
    ];
    for (const candidate of candidates) {
        const exists = await stat(candidate).then((info) => info.isFile()).catch(() => false);
        if (exists) return true;
    }
    return false;
}

/**
 * The name of the Sass partial: the file with the leading underscore.
 * @param {string} expected
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function partialName(expected) {
    const name = String(expected ?? '').trim().replaceAll('\\', '/');
    if (!name) return '';
    const dir = path.posix.dirname(name);
    const base = path.posix.basename(name);
    const ext = path.posix.extname(base) || '.scss';
    const stem = base.slice(0, -ext.length).replace(/^_/, '');
    const file = `_${stem}${ext}`;
    return dir === '.' ? file : path.posix.join(dir, file);
}

/**
 * Resolve one Sass reference to an existing file of the project.
 * @param {string} root
 * @param {string} rel
 * @param {string} ref
 * @returns {Promise<{ found: string|null, expected: string, package: boolean, css: boolean }>}
 * @exports
 * @ai.hint io
 */
export async function resolveStyleRef(root, rel, ref) {
    const name = String(ref ?? '').trim();
    const css = /\.css$/i.test(name);
    if (!isFileReference(ref)) return { found: null, expected: name, package: false, css };
    const candidates = styleImportCandidates(rel, ref);
    for (const candidate of candidates) {
        const exists = await stat(path.join(root, ...candidate.split('/'))).then((info) => info.isFile()).catch(() => false);
        if (exists) return { found: candidate, expected: candidates[0] ?? name, package: false, css };
    }
    const pkg = await isPackageReference(root, name);
    if (pkg) return { found: null, expected: candidates[0] ?? name, package: true, css };
    return { found: null, expected: candidates[0] ?? name, package: false, css };
}

/**
 * Check every `@use`/`@forward`/`@import` of the stylesheets against the disk.
 * @param {string} root
 * @param {Array<{ path: string, text: string }>} styles
 * @returns {Promise<{ missing: Array<{ file: string, ref: string, expected: string, partial: string }>,
 *   cssUses: Array<{ file: string, ref: string }> }>}
 * @exports
 * @ai.hint io
 */
export async function validateStyleRefs(root, styles = []) {
    const missing = [];
    const cssUses = [];
    for (const style of styles) {
        for (const ref of styleReferences(style.text)) {
            // A CSS file is never a module of Sass: @use/@forward of a `.css` file fails the build.
            if (/\.css$/i.test(ref)) {
                const resolved = await resolveStyleRef(root, style.path, ref);
                cssUses.push({ file: style.path, ref, exists: Boolean(resolved.found) });
                continue;
            }
            const resolved = await resolveStyleRef(root, style.path, ref);
            if (resolved.package || resolved.found) continue;
            missing.push({ file: style.path, ref, expected: resolved.expected, partial: partialName(resolved.expected) });
        }
    }
    return { missing, cssUses };
}

/**
 * Compare the class names and ids of the markup, the styles and the scripts.
 * @param {{ markup: string, styles: string, scripts?: string }} sources
 * @returns {{ markup: string[], styled: string[], script: string[], orphans: string[],
 *   unused: string[], scriptOrphans: string[], ids: object, unusedIds: string[], ok: boolean }}
 * @exports
 * @ai.hint pure
 */
export function compareNames({ markup = '', styles = '', scripts = '' } = {}) {
    const used = new Set(markupClasses(markup));
    const styled = new Set(styleClasses(styles));
    const byScript = new Set(scriptClasses(scripts));
    // A class dressed by the styles is used when the markup or a script names it.
    const orphans = [...used].filter((name) => !styled.has(name)).sort();
    const unused = [...styled].filter((name) => !used.has(name) && !byScript.has(name)).sort();
    const scriptOrphans = [...byScript].filter((name) => !styled.has(name)).sort();
    const ids = markupIds(markup);
    const anchors = new Set(anchorIds(markup));
    const styledIds = new Set(styleIds(styles));
    const scriptIdSet = new Set(scriptIds(scripts));
    const controls = new Set(ariaControls(markup));
    const idSet = new Set(ids);
    const idList = markupIdList(markup);
    const duplicates = [...new Set(idList.filter((item, index) => idList.indexOf(item) !== index))].sort();
    const idOrphans = ids.filter((name) => !styledIds.has(name) && !anchors.has(name) && !scriptIdSet.has(name) && !controls.has(name)).sort();
    const unusedIds = [...styledIds].filter((name) => !idSet.has(name)).sort();
    const missingControls = [...controls].filter((name) => !idSet.has(name)).sort();
    const missingAnchors = [...anchors].filter((name) => !idSet.has(name)).sort();
    const missingScriptIds = [...scriptIdSet].filter((name) => !idSet.has(name)).sort();
    const ok = !orphans.length && !scriptOrphans.length && !duplicates.length
        && !missingControls.length && !missingAnchors.length && !missingScriptIds.length;
    return {
        markup: [...used].sort(),
        styled: [...styled].sort(),
        script: [...byScript].sort(),
        orphans,
        unused,
        scriptOrphans,
        ids: {
            used: ids,
            anchors: [...anchors].sort(),
            styled: [...styledIds].sort(),
            script: [...scriptIdSet].sort(),
            controls: [...controls].sort(),
            duplicates,
            orphans: idOrphans,
            unused: unusedIds,
            missingControls,
            missingAnchors,
            missingScriptIds,
        },
        unusedIds,
        ok,
    };
}

/**
 * Check the class and id agreement of the markup, the styles and the scripts (pure).
 * @param {{ markup?: string, styles?: string, scripts?: string }} sources
 * @returns {ReturnType<typeof compareNames>}
 * @exports
 * @ai.hint pure
 */
export function checkMarkupStyles({ markup = '', styles = '', scripts = '' } = {}) {
    return compareNames({ markup, styles, scripts });
}

/**
 * Whether the project is built by a bundler (Vite and the family).
 * @param {string} root
 * @returns {Promise<{ bundled: boolean, evidence: string|null }>}
 * @ai.hint io
 */
export async function detectBundler(root) {
    for (const name of ['vite.config.js', 'vite.config.mjs', 'vite.config.ts', 'vite.config.mts', 'vite.config.cjs']) {
        const exists = await stat(path.join(root, name)).then((info) => info.isFile()).catch(() => false);
        if (exists) return { bundled: true, evidence: name };
    }
    const text = await readFile(path.join(root, 'package.json'), 'utf8').catch(() => null);
    if (text === null) return { bundled: false, evidence: null };
    try {
        const pkg = JSON.parse(text);
        const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
        if (deps.vite || deps.astro || deps.next || deps['@sveltejs/kit']) return { bundled: true, evidence: 'package.json' };
    } catch { /* a broken manifest is reported elsewhere */ }
    return { bundled: false, evidence: null };
}

/**
 * The specifiers a script imports (static `import`, `import()` and `require`).
 * @param {string} source
 * @returns {string[]}
 * @exports
 * @ai.hint pure
 */
export function scriptImports(source) {
    const text = String(source ?? '');
    const out = [];
    const patterns = [
        /(?:^|\n)\s*import\s+(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]/g,
        /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
        /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    ];
    for (const pattern of patterns) {
        let match = pattern.exec(text);
        while (match) {
            const item = match[1].trim();
            if (item && !out.includes(item)) out.push(item);
            match = pattern.exec(text);
        }
    }
    return out;
}

/**
 * The path of a local reference relative to the root (posix), or null for external ones.
 * @param {string} baseRel the file that names it
 * @param {string} ref
 * @returns {string|null}
 * @exports
 * @ai.hint pure
 */
export function resolveLocalRef(baseRel, ref) {
    const text = String(ref ?? '').trim();
    if (!text) return null;
    if (/^(?:https?:|mailto:|tel:|data:|javascript:|blob:|#)/i.test(text)) return null;
    if (text.startsWith('//')) return null;
    const clean = text.split(/[?#]/)[0].trim();
    if (!clean) return null;
    const dir = path.posix.dirname(String(baseRel ?? 'index.html').replaceAll('\\', '/'));
    const joined = clean.startsWith('/')
        ? clean.slice(1)
        : path.posix.join(dir === '.' ? '' : dir, clean);
    return path.posix.normalize(joined).replace(/^\.\//, '');
}

/**
 * The local files that the markup points at (`src`, `srcset`, `poster`, stylesheet href,
 * and `<a href>` with a file extension).
 * @param {string} html
 * @returns {Array<{ ref: string, kind: string }>}
 * @exports
 * @ai.hint pure
 */
export function markupAssetRefs(html) {
    const text = String(html ?? '').replace(/<!--[\s\S]*?-->/g, ' ');
    const out = [];
    const add = (ref, kind) => {
        const value = String(ref ?? '').trim();
        if (value && !out.some((item) => item.ref === value)) out.push({ ref: value, kind });
    };
    for (const match of text.matchAll(/<(\w[\w-]*)\b([^>]*)>/gi)) {
        const tag = match[1].toLowerCase();
        const attrs = match[2];
        const get = (name) => {
            const found = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(attrs);
            return (found?.[1] ?? found?.[2] ?? found?.[3] ?? '').trim();
        };
        if (tag === 'script') {
            const src = get('src');
            if (src) add(src, 'script');
            continue;
        }
        if (tag === 'img' || tag === 'source') {
            const src = get('src');
            if (src) add(src, 'image');
            const srcset = get('srcset');
            if (srcset) for (const part of srcset.split(',')) add(part.trim().split(/\s+/)[0], 'image');
            continue;
        }
        if (tag === 'video' || tag === 'audio') {
            const src = get('src');
            if (src) add(src, 'media');
            const poster = get('poster');
            if (poster) add(poster, 'image');
            continue;
        }
        if (tag === 'link') {
            const href = get('href');
            const rel = get('rel').toLowerCase();
            if (href && /\bstylesheet\b/.test(rel)) add(href, 'stylesheet');
            else if (href && /\b(?:icon|preload|modulepreload|manifest)\b/.test(rel)) add(href, 'link');
            continue;
        }
        if (tag === 'a') {
            const href = get('href');
            if (href && /\.(?:html?|php|css|js|mjs|svg|png|jpe?g|webp|gif|ico|pdf|woff2?|ttf)$/i.test(href.split(/[?#]/)[0])) add(href, 'anchor');
        }
    }
    return out;
}

/**
 * The local `url(...)` references of a stylesheet.
 * @param {string} source
 * @returns {string[]}
 * @exports
 * @ai.hint pure
 */
export function styleAssetRefs(source) {
    const text = String(source ?? '').replace(/\/\*[\s\S]*?\*\//g, ' ');
    const out = [];
    for (const match of text.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi)) {
        const ref = String(match[2] ?? '').trim();
        if (ref && !out.includes(ref)) out.push(ref);
    }
    return out;
}

/**
 * Check the asset references of the markup and the stylesheets against the disk.
 * @param {string} root
 * @param {{ markup?: string, htmlRel?: string, styles?: Array<{ path: string, text: string }> }} request
 * @returns {Promise<{ missing: Array<{ file: string, ref: string, resolved: string, kind: string }> }>}
 * @exports
 * @ai.hint io
 */
export async function checkAssets(root, { markup = '', htmlRel = 'index.html', styles = [] } = {}) {
    const missing = [];
    const check = async (file, ref, kind) => {
        const resolved = resolveLocalRef(file, ref);
        if (!resolved) return;
        const exists = await stat(path.join(root, ...resolved.split('/'))).then((info) => info.isFile()).catch(() => false);
        if (!exists) missing.push({ file, ref, resolved, kind });
    };
    for (const item of markupAssetRefs(markup)) await check(htmlRel, item.ref, item.kind);
    for (const style of styles) {
        for (const ref of styleAssetRefs(style.text)) await check(style.path, ref, 'style-url');
    }
    return { missing };
}

/**
 * Check the custom properties used in the stylesheets: a `var(--x)` with no definition is
 * an error; one that relies on a fallback only is a warning.
 * @param {string} root
 * @param {Array<{ path: string, text: string }>} styles
 * @returns {{ defined: string[], undefined: Array<{ file: string, name: string, fallback: boolean }> }}
 * @exports
 * @ai.hint pure
 */
export function checkTokens(root, styles = []) {
    const defined = new Set();
    for (const style of styles) for (const name of definedTokens(style.text)) defined.add(name);
    const undefinedList = [];
    const seen = new Set();
    for (const style of styles) {
        for (const used of usedTokens(style.text)) {
            if (defined.has(used.name)) continue;
            const key = `${style.path}:${used.name}:${used.fallback ? 'f' : 'e'}`;
            if (seen.has(key)) continue;
            seen.add(key);
            undefinedList.push({ file: style.path, name: used.name, fallback: used.fallback });
        }
    }
    // The tokens a record of the design names (`DESIGN.md` / `measurements/tokens.css`) are not
    // definitions: only the stylesheets that really declare them count.
    return { defined: [...defined].sort(), undefined: undefinedList };
}

/**
 * Check how the styles reach the page: entry script imports the stylesheet in a bundler
 * project, the page links the compiled CSS in a plain one.
 * @param {string} root
 * @param {{ markup?: string, htmlRel?: string, styles?: Array<{ path: string, text: string }>,
 *   scripts?: Array<{ path: string, text: string }>, entryScript?: string|null,
 *   entryStyle?: string|null }} request
 * @returns {Promise<{ ok: boolean, bundled: boolean, evidence: string|null, entryScript: string|null,
 *   entryStyle: string|null, imports: string[], links: string[], errors: string[], warnings: string[] }>}
 * @exports
 * @ai.hint io
 */
export async function checkWiring(root, {
    markup = '',
    htmlRel = 'index.html',
    styles = [],
    scripts = [],
    entryScript = null,
    entryStyle = null,
} = {}) {
    const errors = [];
    const warnings = [];
    const bundler = await detectBundler(root);
    const scriptFiles = scripts.map((item) => item.path);
    const styleFiles = styles.map((item) => item.path);
    const styleSet = new Set(styleFiles);
    let foundStyle = entryStyle;
    if (!foundStyle) foundStyle = pickEntryStyle(styleFiles);
    let foundScript = entryScript;
    const refs = markupAssetRefs(markup);
    const linkedScript = refs.find((item) => item.kind === 'script');
    if (!foundScript && linkedScript) foundScript = resolveLocalRef(htmlRel, linkedScript.ref);
    if (!foundScript && scriptFiles.length) foundScript = pickEntryScript(scriptFiles);
    const script = scripts.find((item) => item.path === foundScript) ?? null;
    const imports = script ? scriptImports(script.text) : [];
    const links = refs.filter((item) => item.kind === 'stylesheet').map((item) => item.ref);
    if (!foundScript) errors.push('The page has no entry script (the `<script type="module" src="...">` of the markup is missing or the file is not there).');
    if (!foundStyle) errors.push('The project has no entry stylesheet (for example `src/styles.scss`).');
    const importsStyle = Boolean(foundStyle && foundScript && imports.some((spec) => {
        if (!spec.startsWith('.')) return false;
        const dir = path.posix.dirname(foundScript);
        const target = path.posix.normalize(path.posix.join(dir === '.' ? '' : dir, spec));
        return target === foundStyle;
    }));
    if (bundler.bundled) {
        if (foundStyle && !importsStyle) {
            errors.push(`The project is bundled (${bundler.evidence}), but the entry script ${foundScript ?? '(none)'} does not import the stylesheet ${foundStyle}. Add \`import './${path.posix.relative(path.posix.dirname(foundScript ?? 'src/main.js'), foundStyle)}\` to the script — a bundler compiles a stylesheet only where an import reaches it.`);
        }
        for (const href of links) {
            const resolved = resolveLocalRef(htmlRel, href) ?? href;
            if (/\.(?:scss|sass|less)$/i.test(resolved) || styleSet.has(resolved)) {
                errors.push(`The page links \`${href}\` directly in a bundled project: a browser cannot read ${path.posix.extname(resolved) || 'the source'} and the bundler compiles a stylesheet only from an import — the styles silently do not reach the page. Remove the \`<link rel="stylesheet">\` and import \`${foundStyle ?? 'the stylesheet'}\` from ${foundScript ?? 'the entry script'}.`);
            } else if (/\.css$/i.test(resolved) && !(await stat(path.join(root, ...resolved.split('/'))).then((info) => info.isFile()).catch(() => false))) {
                warnings.push(`The page links \`${href}\`, which does not exist on disk.`);
            }
        }
    } else {
        const linkedStyle = links.some((href) => {
            const resolved = resolveLocalRef(htmlRel, href) ?? href;
            return /\.css$/i.test(resolved);
        });
        if (linkedStyle) {
            for (const href of links) {
                const resolved = resolveLocalRef(htmlRel, href) ?? href;
                if (/\.(?:scss|sass|less)$/i.test(resolved)) {
                    errors.push(`The page links the source stylesheet \`${href}\`: a browser cannot read ${path.posix.extname(resolved)}. Compile it to CSS and link the compiled file, or add a bundler.`);
                }
            }
            if (importsStyle) errors.push(`The entry script ${foundScript} imports the stylesheet ${foundStyle} in a non-bundled project: the browser cannot read it. Link the compiled CSS from the page instead.`);
        } else if (importsStyle) {
            warnings.push(`The entry script imports \`${foundStyle}\`, but the project has no bundler: the browser cannot load ${path.posix.extname(foundStyle)} directly. Compile the styles to CSS and link the compiled file, or add Vite.`);
        } else {
            errors.push('The stylesheet does not reach the page: there is no bundler to compile an import and the page links no CSS. Add a bundler (Vite) with an import in the entry script, or link the compiled CSS from the page.');
        }
    }
    return {
        ok: errors.length === 0,
        bundled: bundler.bundled,
        evidence: bundler.evidence,
        entryScript: foundScript,
        entryStyle: foundStyle,
        imports,
        links,
        errors,
        warnings,
    };
}

/**
 * The entry stylesheet among the style files: a non-partial file, the conventional name first.
 * @param {string[]} files
 * @returns {string|null}
 * @exports
 * @ai.hint pure
 */
export function pickEntryStyle(files = []) {
    const list = (Array.isArray(files) ? files : []).filter((file) => file && !path.posix.basename(file).startsWith('_'));
    if (!list.length) return null;
    const rank = (file) => {
        const name = path.posix.basename(file).replace(/\.(?:scss|sass|less|css)$/i, '').toLowerCase();
        const index = ENTRY_STYLE_NAMES.indexOf(name);
        return index === -1 ? ENTRY_STYLE_NAMES.length : index;
    };
    return [...list].sort((a, b) => (rank(a) - rank(b))
        || a.split('/').length - b.split('/').length
        || a.localeCompare(b))[0];
}

/**
 * The entry script among the script files:
 * @param {string[]} files
 * @returns {string|null}
 * @exports
 * @ai.hint pure
 */
export function pickEntryScript(files = []) {
    const list = (Array.isArray(files) ? files : []).filter((file) => file && /\.(?:m?js|cjs|ts|tsx|jsx)$/i.test(file));
    if (!list.length) return null;
    const score = (file) => {
        const base = path.posix.basename(file).replace(/\.(?:m?js|cjs|ts|tsx|jsx)$/i, '').toLowerCase();
        if (base === 'main' || base === 'index' || base === 'app') return 0;
        if (/vite\.config|postcss|tailwind|eslint|prettier|stylelint|playwright|vitest|jest/i.test(base)) return 9;
        return 2;
    };
    return [...list].sort((a, b) => (score(a) - score(b))
        || a.split('/').length - b.split('/').length
        || a.localeCompare(b))[0];
}

/**
 * Walk the source files of a project (skipping the noisy directories).
 * @param {string} root
 * @param {{ match: (name: string) => boolean, limit?: number, depth?: number, dirs?: string[] }} options
 * @returns {Promise<string[]>} posix paths relative to the root
 * @exports
 * @ai.hint io
 */
export async function walkSources(root, { match, limit = 300, depth = 6, dirs = [] } = {}) {
    const found = [];
    const walk = async (parts, level) => {
        if (found.length >= limit || level > depth) return;
        const current = path.join(root, ...parts);
        const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
            if (found.length >= limit) return;
            if (entry.isDirectory()) {
                if (SKIP_DIRS.test(entry.name)) continue;
                await walk([...parts, entry.name], level + 1);
                continue;
            }
            if (!entry.isFile()) continue;
            if (!match(entry.name)) continue;
            found.push(path.posix.join(...parts, entry.name));
        }
    };
    if (dirs.length) {
        for (const dir of dirs) {
            const clean = String(dir ?? '').replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
            if (clean) await walk(clean.split('/'), 1);
        }
    } else {
        await walk([], 0);
    }
    return found.sort();
}

/**
 * Read a project file as text (empty string when it is missing).
 * @param {string} root
 * @param {string} rel
 * @returns {Promise<string>}
 * @ai.hint io
 */
async function readRel(root, rel) {
    return await readFile(path.join(root, ...String(rel).split('/')), 'utf8').catch(() => '');
}

/**
 * The full deterministic check of a web project.
 *
 * @param {{ root: string, markup?: string|string[], styles?: string|string[],
 *   scripts?: string|string[], entryScript?: string|null, entryStyle?: string|null }} request
 * @returns {Promise<{ ok: boolean, errors: string[], warnings: string[],
 *   markup: string[], styles: Array<{ path: string, text: string }>,
 *   scripts: Array<{ path: string, text: string }>, names: object, wiring: object,
 *   styleRefs: object, tokens: object, assets: object }>}
 * @exports
 * @ai.hint io
 */
export async function checkWebProject({
    root,
    markup = [],
    styles = [],
    scripts = [],
    entryScript = null,
    entryStyle = null,
} = {}) {
    const errors = [];
    const warnings = [];
    let markupFiles = asList(markup);
    if (!markupFiles.length) {
        const html = await walkSources(root, { match: (name) => /\.html?$/i.test(name), depth: 2, limit: 20 });
        markupFiles = html.length ? html : ['index.html'];
    }
    let styleFiles = asList(styles);
    if (!styleFiles.length) {
        styleFiles = await walkSources(root, { match: (name) => STYLE_EXTS.some((ext) => name.toLowerCase().endsWith(ext)) });
    }
    let scriptFiles = asList(scripts);
    if (!scriptFiles.length) {
        scriptFiles = await walkSources(root, {
            match: (name) => SCRIPT_EXTS.some((ext) => name.toLowerCase().endsWith(ext)) && !/\.(?:config|d)\.[cm]?[jt]s$/i.test(name) && !/^(?:vite|postcss|tailwind|eslint|prettier|stylelint|playwright|vitest|jest)\.config\./i.test(name),
        });
    }
    const markupTexts = [];
    for (const rel of markupFiles) {
        const text = await readRel(root, rel);
        if (!text) {
            if (rel === 'index.html') warnings.push('The project has no index.html.');
            continue;
        }
        markupTexts.push({ path: rel, text });
    }
    const styleTexts = [];
    for (const rel of styleFiles) {
        const text = await readRel(root, rel);
        if (text) styleTexts.push({ path: rel, text });
    }
    const scriptTexts = [];
    for (const rel of scriptFiles) {
        const text = await readRel(root, rel);
        if (text) scriptTexts.push({ path: rel, text });
    }
    const allMarkup = markupTexts.map((item) => item.text).join('\n');
    const allStyles = styleTexts.map((item) => item.text).join('\n');
    const allScripts = scriptTexts.map((item) => item.text).join('\n');

    const names = checkMarkupStyles({ markup: allMarkup, styles: allStyles, scripts: allScripts });
    if (names.orphans.length) {
        errors.push(`Classes used by the markup but described by no style rule: ${names.orphans.join(', ')}. Add the rules (or remove the class if it is not needed).`);
    }
    if (names.scriptOrphans.length) {
        errors.push(`Classes that a script names but no style rule describes: ${names.scriptOrphans.join(', ')}.`);
    }
    if (names.ids.orphans.length) {
        warnings.push(`Ids of the markup that have no style rule and are not anchors/controls: ${names.ids.orphans.join(', ')}.`);
    }
    if (names.ids.duplicates.length) errors.push(`Duplicate ids in the markup: ${names.ids.duplicates.join(', ')}.`);
    if (names.ids.missingControls.length) errors.push(`aria-controls names ids that the markup does not have: ${names.ids.missingControls.join(', ')}.`);
    if (names.ids.missingAnchors.length) errors.push(`Links point at anchors that the markup does not have: ${names.ids.missingAnchors.join(', ')}.`);
    if (names.ids.missingScriptIds.length) errors.push(`Scripts look up ids that the markup does not have: ${names.ids.missingScriptIds.join(', ')}.`);
    if (names.unused.length) warnings.push(`Classes described by the styles and used by neither the markup nor a script: ${names.unused.join(', ')}.`);
    if (names.unusedIds.length) warnings.push(`Id selectors of the styles not present in the markup: ${names.unusedIds.join(', ')}.`);

    const styleRefs = await validateStyleRefs(root, styleTexts);
    for (const item of styleRefs.missing) {
        errors.push(`${item.file} references \`${item.ref}\`, which does not exist: create \`${item.partial}\` or fix the reference.`);
    }
    for (const item of styleRefs.cssUses) {
        errors.push(`${item.file} uses @use/@forward/@import on \`${item.ref}\`: an ordinary CSS file is not a module of Sass. Load it with native CSS @import or a <link> (bypassing the compiler), or rename the file to .scss.`);
    }

    const tokens = checkTokens(root, styleTexts);
    for (const item of tokens.undefined) {
        if (item.fallback) warnings.push(`${item.file} uses var(${item.name}) which is not defined in the project (a fallback is given).`);
        else errors.push(`${item.file} uses var(${item.name}) which is defined nowhere in the stylesheets.`);
    }

    const primaryHtml = markupTexts.find((item) => item.path === 'index.html')?.text
        ?? markupTexts[0]?.text ?? '';
    const htmlRel = markupTexts.find((item) => item.path === 'index.html')?.path ?? markupTexts[0]?.path ?? 'index.html';
    const wiring = await checkWiring(root, {
        markup: primaryHtml,
        htmlRel,
        styles: styleTexts,
        scripts: scriptTexts,
        entryScript,
        entryStyle,
    });
    errors.push(...wiring.errors);
    warnings.push(...wiring.warnings);

    const assets = await checkAssets(root, { markup: allMarkup, htmlRel, styles: styleTexts });
    for (const item of assets.missing) {
        errors.push(`${item.file} references \`${item.ref}\` (${item.kind}), but \`${item.resolved}\` does not exist on disk.`);
    }

    return {
        ok: errors.length === 0,
        errors,
        warnings,
        markup: markupFiles,
        styles: styleTexts,
        scripts: scriptTexts,
        names,
        wiring,
        styleRefs,
        tokens,
        assets,
    };
}

/**
 * The short text of a web check report for the model.
 * @param {object} report the answer of `checkWebProject`
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function webCheckText(report = {}) {
    const lines = [];
    const errors = Array.isArray(report.errors) ? report.errors : [];
    const warnings = Array.isArray(report.warnings) ? report.warnings : [];
    lines.push(`Web check: ${errors.length ? 'FAILED' : 'OK'} — ${errors.length} error(s), ${warnings.length} warning(s).`);
    if (errors.length) lines.push('', 'Errors (fix them before you report done):', ...errors.map((item) => `- ${item}`));
    if (warnings.length) lines.push('', 'Warnings:', ...warnings.map((item) => `- ${item}`));
    const wiring = report.wiring ?? {};
    lines.push('', 'Styles wiring:');
    lines.push(`- bundler: ${wiring.bundled ? `yes (${wiring.evidence})` : 'no'}`);
    lines.push(`- entry script: ${wiring.entryScript ?? '(none)'}; entry stylesheet: ${wiring.entryStyle ?? '(none)'}`);
    lines.push(`- page stylesheet links: ${wiring.links?.length ? wiring.links.join(', ') : '(none)'}`);
    if (report.names) {
        lines.push('', `Names: classes markup=${report.names.markup?.length ?? 0}, styled=${report.names.styled?.length ?? 0}, scripts=${report.names.script?.length ?? 0}; ids=${report.names.ids?.used?.length ?? 0}.`);
        if (report.names.orphans?.length) lines.push(`- classes in markup without rule: ${report.names.orphans.join(', ')}`);
        if (report.names.unused?.length) lines.push(`- style classes unused: ${report.names.unused.join(', ')}`);
    }
    return lines.join('\n');
}
