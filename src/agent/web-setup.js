/**
 * @file src/agent/web-setup.js
 * @module agent/web-setup
 * @purpose The deterministic setup of a web project: the scaffold, the style compiler, the
 *          dependency installation and the readiness check.
 *
 *   The same job the webdev stage `setup` does, without a model:
 *
 *   - **the scaffold** writes only the files that are missing: `package.json` (ESM, Node
 *     >=26, scripts dev/build/preview, `vite` + the style compiler in devDependencies),
 *     `vite.config.js`, `index.html`, the entry script (`src/main.js` importing the
 *     stylesheet), the entry stylesheet (`src/styles.scss`) and the rules of the stack
 *     (`.rules/stack.md`, `.rules/files.md`). An existing file is never overwritten.
 *   - **the compiler of the styles** is added to the manifest when the stack is SCSS and
 *     `sass` is not named yet.
 *   - **the install** runs the package manager of the project when `node_modules` is absent
 *     or misses a package of the manifest.
 *   - **the readiness check** says honestly what is missing.
 *
 * @depends node:path, node:fs/promises, @u2ai/shared/house, agent/web-check
 * @usedBy tools/tools, agent/web
 * @exports SCAFFOLD_VERSIONS, FRAMEWORKS, detectPackageManager, manifestMissingPackages,
 *          packageName, skeletonFiles, ensureScaffold, ensureStyleCompiler, applySetup,
 *          installDependencies, setupReadiness, webSetupText
 * @ai.tags web, setup, scaffold, dependencies
 * @ai.hint io
 */

import path from 'node:path';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { writeFileAtomic } from '@u2ai/shared/house';
import { runProgram } from '../tools/terminal.js';
import { checkWebProject, pickEntryScript, pickEntryStyle, detectBundler } from './web-check.js';

/** The versions the scaffold pins in the manifest. */
export const SCAFFOLD_VERSIONS = Object.freeze({
    vite: '^7.0.0',
    sass: '^1.80.0',
    less: '^4.2.0',
    typescript: '^5.6.0',
    react: '^19.0.0',
    'react-dom': '^19.0.0',
    vue: '^3.5.0',
    svelte: '^5.0.0',
    '@vitejs/plugin-react': '^4.3.0',
    '@vitejs/plugin-vue': '^5.2.0',
    '@sveltejs/vite-plugin-svelte': '^5.0.0',
});

/** The frameworks the scaffold knows. */
export const FRAMEWORKS = Object.freeze({
    vanilla: { libs: [], plugins: [], script: 'javascript' },
    react: { libs: ['react', 'react-dom'], plugins: ['@vitejs/plugin-react'], script: 'javascript' },
    vue: { libs: ['vue'], plugins: ['@vitejs/plugin-vue'], script: 'javascript' },
    svelte: { libs: ['svelte'], plugins: ['@sveltejs/vite-plugin-svelte'], script: 'javascript' },
    astro: { libs: ['astro'], plugins: [], script: 'typescript' },
    next: { libs: ['next', 'react', 'react-dom'], plugins: [], script: 'typescript' },
});

/** The lock files that tell the package manager of the project. */
const LOCK_FILES = Object.freeze([
    { file: 'pnpm-lock.yaml', manager: 'pnpm' },
    { file: 'yarn.lock', manager: 'yarn' },
    { file: 'bun.lockb', manager: 'bun' },
    { file: 'bun.lock', manager: 'bun' },
    { file: 'package-lock.json', manager: 'npm' },
    { file: 'npm-shrinkwrap.json', manager: 'npm' },
]);

/** The house mark of the generated skeleton comments. */
const HOUSE_MARK = 'HOUSE:';

/** The kinds the scaffold knows. */
export const WEB_KINDS = Object.freeze(['landing', 'site', 'app', 'component']);

/**
 * A legal npm name, or `app`.
 * @param {string} value
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function packageName(value) {
    const name = String(value ?? '').trim().toLowerCase();
    if (/^[a-z0-9][a-z0-9._-]*$/.test(name) && name.length <= 214) return name;
    return 'app';
}

/**
 * The package manager of the project, by its lock file (or npm when a manifest exists).
 * @param {string} root
 * @returns {Promise<string>} `npm`, `pnpm`, `yarn`, `bun` or `none`
 * @exports
 * @ai.hint io
 */
export async function detectPackageManager(root) {
    for (const item of LOCK_FILES) {
        const exists = await stat(path.join(root, item.file)).then((info) => info.isFile()).catch(() => false);
        if (exists) return item.manager;
    }
    const manifest = await stat(path.join(root, 'package.json')).then((info) => info.isFile()).catch(() => false);
    return manifest ? 'npm' : 'none';
}

/**
 * Read the manifest of the project.
 * @param {string} root
 * @returns {Promise<{ manifest: object|null, text: string|null, exists: boolean, valid: boolean }>}
 * @ai.hint io
 */
async function readManifest(root) {
    const text = await readFile(path.join(root, 'package.json'), 'utf8').catch(() => null);
    if (text === null) return { manifest: null, text: null, exists: false, valid: false };
    try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { manifest: null, text, exists: true, valid: false };
        return { manifest: parsed, text, exists: true, valid: true };
    } catch {
        return { manifest: null, text, exists: true, valid: false };
    }
}

/**
 * The packages of the manifest that are not on the disk.
 * @param {string} root
 * @param {object|null} manifest
 * @returns {Promise<string[]>}
 * @exports
 * @ai.hint io
 */
export async function manifestMissingPackages(root, manifest) {
    const names = [
        ...Object.keys(manifest?.dependencies ?? {}),
        ...Object.keys(manifest?.devDependencies ?? {}),
    ];
    const missing = [];
    for (const name of names) {
        if (!name) continue;
        const found = await stat(path.join(root, 'node_modules', ...name.split('/')))
            .then((info) => info.isDirectory())
            .catch(() => false);
        if (!found) missing.push(name);
    }
    return missing;
}

/**
 * The extension of a style language.
 * @param {string} language
 * @returns {string}
 * @ai.hint pure
 */
function styleExtension(language) {
    const key = String(language ?? 'scss').trim().toLowerCase();
    if (key === 'sass') return '.sass';
    if (key === 'less') return '.less';
    if (key === 'css') return '.css';
    return '.scss';
}

/**
 * The extension of a script language.
 * @param {string} language
 * @param {string} framework
 * @returns {string}
 * @ai.hint pure
 */
function scriptExtension(language, framework) {
    const ts = String(language ?? 'javascript').trim().toLowerCase() === 'typescript';
    const fw = String(framework ?? 'vanilla').trim().toLowerCase();
    if (fw === 'react') return ts ? '.tsx' : '.jsx';
    return ts ? '.ts' : '.js';
}

/**
 * The manifest of a web project.
 * @param {{ name?: string, framework?: string, styleLanguage?: string, scriptLanguage?: string }} [options]
 * @returns {object}
 * @exports
 * @ai.hint pure
 */
export function buildManifest({ name = 'app', framework = 'vanilla', styleLanguage = 'scss', scriptLanguage = 'javascript' } = {}) {
    const fw = String(framework ?? 'vanilla').trim().toLowerCase();
    const style = String(styleLanguage ?? 'scss').trim().toLowerCase();
    const script = String(scriptLanguage ?? FRAMEWORKS[fw]?.script ?? 'javascript').trim().toLowerCase();
    const web = fw !== 'next' && fw !== 'astro';
    const dependencies = {};
    const devDependencies = {};
    const definition = FRAMEWORKS[fw];
    if (definition) {
        for (const lib of definition.libs) dependencies[lib] = SCAFFOLD_VERSIONS[lib] ?? '*';
        for (const plugin of definition.plugins) devDependencies[plugin] = SCAFFOLD_VERSIONS[plugin] ?? '*';
    }
    if (web) devDependencies.vite = SCAFFOLD_VERSIONS.vite;
    if (web && style === 'scss') devDependencies.sass = SCAFFOLD_VERSIONS.sass;
    if (web && style === 'less') devDependencies.less = SCAFFOLD_VERSIONS.less;
    if (script === 'typescript') devDependencies.typescript = SCAFFOLD_VERSIONS.typescript;
    const manifest = {
        name: packageName(name),
        private: true,
        type: 'module',
        engines: { node: '>=26' },
        scripts: { dev: 'vite', build: 'vite build', preview: 'vite preview' },
    };
    if (Object.keys(dependencies).length) manifest.dependencies = dependencies;
    if (Object.keys(devDependencies).length) manifest.devDependencies = devDependencies;
    return manifest;
}

/**
 * The config of the bundler.
 * @param {{ framework?: string }} [options]
 * @returns {string}
 * @ai.hint pure
 */
function viteConfig({ framework = 'vanilla' } = {}) {
    const fw = String(framework ?? 'vanilla').trim().toLowerCase();
    const imports = ["import { defineConfig } from 'vite';"];
    const plugins = [];
    if (fw === 'react') {
        imports.push("import react from '@vitejs/plugin-react';");
        plugins.push('react()');
    } else if (fw === 'vue') {
        imports.push("import vue from '@vitejs/plugin-vue';");
        plugins.push('vue()');
    } else if (fw === 'svelte') {
        imports.push("import { svelte } from '@sveltejs/vite-plugin-svelte';");
        plugins.push('svelte()');
    }
    const lines = [...imports, '', 'export default defineConfig({'];
    if (plugins.length) lines.push(`    plugins: [${plugins.join(', ')}],`);
    lines.push('    build: {', "        target: 'esnext',", "        cssTarget: 'chrome156',", '    },', '});', '');
    return lines.join('\n');
}

/**
 * The entry script of the project: imports the stylesheet and leaves the modules to be added.
 * @param {{ styleFile: string, scriptLanguage?: string, framework?: string }} options
 * @returns {string}
 * @ai.hint pure
 */
function entryScript({ styleFile, scriptLanguage = 'javascript', framework = 'vanilla' }) {
    const fw = String(framework ?? 'vanilla').trim().toLowerCase();
    const ts = String(scriptLanguage ?? 'javascript').trim().toLowerCase() === 'typescript';
    const relative = `./${path.posix.relative('src', styleFile).replace(/^\.\//, '')}`;
    const lines = [
        `import '${relative}';`,
        '',
        `// ${HOUSE_MARK} the stylesheet comes with the script, not with a link in the page.`,
        '// The bundler compiles the stylesheet only where an import reaches it: a',
        '// `<link href="styles.scss">` in the page vanishes from the build silently, and the',
        '// page stays unstyled with a successful build. The import above is the only path',
        '// to the styles.',
        '//',
        '// The modules of the code go here, one responsibility each, and the names they',
        '// export are what the rest of the project uses.',
        '',
    ];
    if (fw === 'react') {
        lines.push("import { createRoot } from 'react-dom/client';", "import { App } from './App';", '', "const root = document.getElementById('app');", 'if (root) createRoot(root).render(<App />);', '');
    } else if (fw === 'vue') {
        lines.push("import { createApp } from 'vue';", "import App from './App.vue';", '', "const root = document.getElementById('app');", 'if (root) createApp(App).mount(root);', '');
    } else if (fw === 'svelte') {
        lines.push("import { mount } from 'svelte';", "import App from './App.svelte';", '', "const root = document.getElementById('app');", 'if (root) mount(App, { target: root });', '');
    } else {
        lines.push('// The behaviour of the page goes here, and the modules it needs are imported here.');
        if (ts) lines.push('export {};');
        lines.push('');
    }
    return lines.join('\n');
}

/**
 * The entry stylesheet of the project: the tokens, the frame of the page and the comments of the house.
 * @param {{ styleLanguage?: string }} [options]
 * @returns {string}
 * @ai.hint pure
 */
function entryStyles({ styleLanguage = 'scss' } = {}) {
    const scss = String(styleLanguage ?? 'scss').trim().toLowerCase() === 'scss' || String(styleLanguage ?? '').trim().toLowerCase() === 'sass';
    const comment = (line) => (scss ? `// ${line}` : `/* ${line} */`);
    const lines = [
        comment(`${HOUSE_MARK} the entry stylesheet. The tokens live once in one file and every other file uses these names.`),
        comment('A name that says what it is: --color-text, not --c-t.'),
        comment('The states of the interface are named once and shared: hidden, data-state="open|closed", aria-expanded, is-loading.'),
        comment('The styles are compiled by the bundler from the import in the entry script; the page has no <link> to .scss.'),
        ':root {',
        '    --color-background: #ffffff;',
        '    --color-text: #141414;',
        '    --font-family-base: system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;',
        '    --real-page-width: 1440px;',
        '}',
        '',
        'body {',
        '    margin: 0;',
        '    container-type: inline-size;',
        '    min-block-size: 100dvh;',
        '    background-color: var(--color-background);',
        '    color: var(--color-text);',
        '    font-family: var(--font-family-base);',
        '}',
        '',
        '.page {',
        '    container-type: inline-size;',
        '    inline-size: min(100%, var(--real-page-width));',
        '    min-block-size: 100dvh;',
        '    margin-inline: auto;',
        '}',
        '',
        '@media (prefers-reduced-motion: reduce) {',
        '    *, *::before, *::after {',
        '        animation-duration: 0.01ms !important;',
        '        animation-iteration-count: 1 !important;',
        '        transition-duration: 0.01ms !important;',
        '        scroll-behavior: auto !important;',
        '    }',
        '}',
        '',
    ];
    return lines.join('\n');
}

/**
 * The page of the project: the canvas inside `body` and the entry script.
 * @param {{ scriptFile: string, framework?: string }} options
 * @returns {string}
 * @ai.hint pure
 */
function entryPage({ scriptFile, framework = 'vanilla' }) {
    const fw = String(framework ?? 'vanilla').trim().toLowerCase();
    const lines = [
        '<!doctype html>',
        '<html lang="en">',
        '  <head>',
        '    <meta charset="UTF-8" />',
        '    <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
        '    <title>The project</title>',
        '  </head>',
        '  <body>',
        '    <!-- The canvas of the design: the styles give it the width of the design and fit it into the window. -->',
    ];
    if (fw === 'react' || fw === 'vue' || fw === 'svelte') {
        lines.push('    <div id="app" class="page"></div>');
    } else {
        lines.push('    <main class="page"></main>');
    }
    lines.push(`    <script type="module" src="./${scriptFile.replace(/^\.\//, '')}"></script>`);
    lines.push('  </body>', '</html>', '');
    return lines.join('\n');
}

/**
 * The stack note of the project (`.rules/stack.md`).
 * @param {{ framework?: string, styleLanguage?: string, scriptLanguage?: string }} [options]
 * @returns {string}
 * @ai.hint pure
 */
function stackRules({ framework = 'vanilla', styleLanguage = 'scss', scriptLanguage = 'javascript' } = {}) {
    const styleName = String(styleLanguage ?? 'scss').trim().toLowerCase() === 'scss' ? 'SCSS'
        : String(styleLanguage ?? '').trim().toLowerCase() === 'less' ? 'Less' : 'CSS';
    const parts = [`Node.js 26, ESM, Vite, ${styleName}, ECMAScript 2026 (chromium, experimental flags off).`];
    const fw = String(framework ?? 'vanilla').trim().toLowerCase();
    if (fw === 'react') parts.push('The interface is React JSX/TSX components with the Vite plugin.');
    else if (fw === 'vue') parts.push('The interface is Vue single-file components (.vue) with the Vite plugin.');
    else if (fw === 'svelte') parts.push('The interface is Svelte components (.svelte) with the Vite plugin.');
    else parts.push('No Node server.');
    if (String(scriptLanguage ?? '').trim().toLowerCase() === 'typescript') parts.push('The modules are TypeScript.');
    return `# Stack\n\n${parts.join(' ')}\n\n- \`src/main.*\` imports the entry stylesheet; the page has no \`<link rel="stylesheet">\` to SCSS.\n- The styles are checked with \`web_check\`; the build with \`npm run build\`.\n`;
}

/**
 * The skeleton files of a web project (the ones that are missing get written).
 * @param {{ name?: string, framework?: string, styleLanguage?: string, scriptLanguage?: string, markup?: string, kinds?: string[] }} [options]
 * @returns {Record<string, string>}
 * @exports
 * @ai.hint pure
 */
export function skeletonFiles({
    name = 'app',
    framework = 'vanilla',
    styleLanguage = 'scss',
    scriptLanguage = 'javascript',
    markup = null,
    kinds = null,
} = {}) {
    const fw = String(framework ?? 'vanilla').trim().toLowerCase();
    const style = String(styleLanguage ?? 'scss').trim().toLowerCase();
    const script = String(scriptLanguage ?? FRAMEWORKS[fw]?.script ?? 'javascript').trim().toLowerCase();
    const files = {};
    const ruleKinds = Array.isArray(kinds) ? kinds.map(String) : ['manifest', 'config', 'page', 'entry', 'style', 'rules'];
    const has = (kind) => ruleKinds.includes(kind) || ruleKinds.includes('all');
    const styleFile = `src/styles${styleExtension(style)}`;
    const scriptFile = `src/main${scriptExtension(script, fw)}`;
    const htmlFile = markup && ['jsx', 'tsx', 'vue', 'svelte'].includes(String(markup).toLowerCase()) ? `index.${markup}` : 'index.html';

    if (has('manifest')) files['package.json'] = `${JSON.stringify(buildManifest({ name, framework: fw, styleLanguage: style, scriptLanguage: script }), null, 2)}\n`;
    if (has('config') && fw !== 'next' && fw !== 'astro') files['vite.config.js'] = viteConfig({ framework: fw });
    if (has('style')) files[styleFile] = entryStyles({ styleLanguage: style });
    if (has('entry')) files[scriptFile] = entryScript({ styleFile, scriptLanguage: script, framework: fw });
    if (has('page')) files[htmlFile] = entryPage({ scriptFile, framework: fw });
    if (has('rules')) {
        files['.rules/stack.md'] = stackRules({ framework: fw, styleLanguage: style, scriptLanguage: script });
        files['.rules/files.md'] = '# Files\n\nRead the existing files before you change them. A scaffold writes only the missing paths.\n';
    }
    return files;
}

/**
 * Write the prepared files into the project. A file that exists is never overwritten.
 * @param {string} root
 * @param {Record<string, string>} files
 * @returns {Promise<{ written: string[], skipped: string[] }>}
 * @ai.hint io
 */
async function writePrepared(root, files) {
    const written = [];
    const skipped = [];
    for (const [rel, content] of Object.entries(files)) {
        const abs = path.join(root, ...rel.split('/'));
        const exists = await stat(abs).then(() => true).catch(() => false);
        if (exists) {
            skipped.push(rel);
            continue;
        }
        await mkdir(path.dirname(abs), { recursive: true });
        await writeFile(abs, content, 'utf8');
        written.push(rel);
    }
    return { written, skipped };
}

/**
 * Write the skeleton files that are missing; never overwrites/merges an existing manifest.
 * @param {{ root: string, name?: string, framework?: string, styleLanguage?: string,
 *   scriptLanguage?: string, markup?: string, kinds?: string[] }} request
 * @returns {Promise<{ written: string[], skipped: string[], scaffolded: boolean }>}
 * @exports
 * @ai.hint io
 */
export async function ensureScaffold({
    root,
    name = path.basename(root),
    framework = 'vanilla',
    styleLanguage = 'scss',
    scriptLanguage = 'javascript',
    markup = null,
    kinds = null,
} = {}) {
    const files = skeletonFiles({ name, framework, styleLanguage, scriptLanguage, markup, kinds });
    const result = await writePrepared(root, files);
    return { ...result, scaffolded: result.written.length > 0 };
}

/**
 * Ensure the style compiler is in the manifest (SCSS → `sass`, Less → `less`).
 * @param {{ root: string, styleLanguage?: string, version?: string }} request
 * @returns {Promise<{ added: string|null, manifest: object|null }>}
 * @exports
 * @ai.hint io
 */
export async function ensureStyleCompiler({ root, styleLanguage = 'scss', version = null } = {}) {
    const language = String(styleLanguage ?? 'scss').trim().toLowerCase();
    const compiler = language === 'less' ? 'less' : (language === 'scss' || language === 'sass') ? 'sass' : null;
    if (!compiler) return { added: null, manifest: null };
    const { manifest, exists, valid } = await readManifest(root);
    if (!exists || !valid || !manifest) return { added: null, manifest: null };
    const dev = manifest.devDependencies && typeof manifest.devDependencies === 'object' ? manifest.devDependencies : {};
    const prod = manifest.dependencies && typeof manifest.dependencies === 'object' ? manifest.dependencies : {};
    if (dev[compiler] || prod[compiler]) return { added: null, manifest };
    const versionOf = version ?? SCAFFOLD_VERSIONS[compiler] ?? '*';
    manifest.devDependencies = { ...dev, [compiler]: versionOf };
    await writeFileAtomic(path.join(root, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    return { added: `${compiler}@${versionOf} (dev)`, manifest };
}

/**
 * Apply a structured setup answer: dependencies, scripts and files (only what is missing).
 * @param {{ root: string, data?: object, overwrite?: boolean }} request
 * @returns {Promise<{ manifest: object|null, manifestChanged: boolean, dependencies: string[],
 *   scripts: string[], files: string[], warnings: string[] }>}
 * @exports
 * @ai.hint io
 */
export async function applySetup({ root, data = {}, overwrite = false } = {}) {
    const warnings = [];
    const dependencies = [];
    const scripts = [];
    const files = [];
    const { manifest, exists, valid } = await readManifest(root);
    let next = manifest ? structuredClone(manifest) : null;
    if (!exists) {
        next = { name: packageName(path.basename(root)), private: true, type: 'module', engines: { node: '>=26' }, scripts: {}, dependencies: {}, devDependencies: {} };
    } else if (!valid) {
        warnings.push('package.json is not valid JSON: the manifest is left untouched.');
    }
    if (next) {
        for (const item of Array.isArray(data.dependencies) ? data.dependencies : []) {
            const lib = String(item?.name ?? item ?? '').trim();
            const version = typeof item?.version === 'string' && item.version.trim() ? item.version.trim() : null;
            if (!lib) continue;
            if (!version) {
                warnings.push(`Dependency "${lib}" names no version and is skipped.`);
                continue;
            }
            const dev = item?.dev !== false;
            const bucket = dev ? 'devDependencies' : 'dependencies';
            next[bucket] = next[bucket] ?? {};
            if (!next[bucket][lib]) {
                next[bucket][lib] = version;
                dependencies.push(`${lib}@${version} (${dev ? 'dev' : 'prod'})`);
            }
        }
        for (const item of Array.isArray(data.scripts) ? data.scripts : []) {
            const name = String(item?.name ?? '').trim();
            const command = String(item?.command ?? '').trim();
            if (!name || !command) continue;
            next.scripts = next.scripts ?? {};
            if (next.scripts[name] && !overwrite) continue;
            next.scripts[name] = command;
            scripts.push(`${name}: ${command}`);
        }
    }
    for (const item of Array.isArray(data.files) ? data.files : []) {
        const rel = String(item?.path ?? '').trim().replaceAll('\\', '/');
        const content = typeof item?.content === 'string' ? item.content : null;
        if (!rel || content === null) continue;
        if (rel === 'package.json') {
            try {
                const parsed = JSON.parse(content);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    const merged = { ...parsed, ...(next ?? {}) };
                    merged.scripts = { ...(parsed.scripts ?? {}), ...(next?.scripts ?? {}) };
                    merged.dependencies = { ...(parsed.dependencies ?? {}), ...(next?.dependencies ?? {}) };
                    merged.devDependencies = { ...(parsed.devDependencies ?? {}), ...(next?.devDependencies ?? {}) };
                    next = merged;
                    files.push(rel);
                }
            } catch {
                warnings.push('The file package.json of the setup is not valid JSON and is skipped.');
            }
            continue;
        }
        const abs = path.join(root, ...rel.split('/'));
        const existsFile = await stat(abs).then(() => true).catch(() => false);
        if (existsFile && !overwrite) {
            warnings.push(`File ${rel} is not written: it already exists (overwrite=false).`);
            continue;
        }
        await mkdir(path.dirname(abs), { recursive: true });
        await writeFileAtomic(abs, content);
        files.push(rel);
    }
    let manifestChanged = false;
    if (next && (dependencies.length || scripts.length || !exists)) {
        const after = `${JSON.stringify(next, null, 2)}\n`;
        const before = await readFile(path.join(root, 'package.json'), 'utf8').catch(() => null);
        if (before !== after) {
            await writeFileAtomic(path.join(root, 'package.json'), after);
            manifestChanged = true;
        }
    }
    return { manifest: next, manifestChanged, dependencies, scripts, files, warnings };
}

/**
 * Install the dependencies of the project with the package manager of the project.
 * @param {{ root: string, manager?: string, env?: object, timeoutMs?: number, force?: boolean }} request
 * @returns {Promise<{ ran: boolean, ok: boolean, manager: string, text: string, reason: string|null }>}
 * @exports
 * @ai.hint io
 */
export async function installDependencies({
    root,
    manager = 'npm',
    env = process.env,
    timeoutMs = 600_000,
    force = false,
} = {}) {
    const name = ['npm', 'pnpm', 'yarn', 'bun'].includes(String(manager ?? '').trim().toLowerCase())
        ? String(manager).trim().toLowerCase()
        : 'npm';
    const modules = await stat(path.join(root, 'node_modules')).then((info) => info.isDirectory()).catch(() => false);
    if (modules && !force) {
        const { manifest } = await readManifest(root);
        const missing = await manifestMissingPackages(root, manifest);
        if (!missing.length) {
            return { ran: false, ok: true, manager: name, text: 'node_modules exists and holds every package: no install needed.', reason: null };
        }
    }
    const args = name === 'npm' ? ['install', '--no-audit', '--no-fund']
        : name === 'pnpm' ? ['install']
            : name === 'yarn' ? ['install']
                : ['install'];
    const result = await runProgram({ file: name, args, cwd: root, root, env, timeoutMs });
    const text = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
    const reason = result.error
        ?? (result.timedOut ? 'the package manager did not finish in time' : (result.exitCode ? `exit code ${result.exitCode}` : null));
    return { ran: true, ok: result.exitCode === 0 && !result.error && !result.timedOut, manager: name, text: text.slice(0, 8 * 1024), reason };
}

/**
 * The readiness of a web project: manifest, manager, modules, scripts, entry page, entry
 * script, entry stylesheet, compiler, wiring and the consistency check.
 * @param {string} root
 * @returns {Promise<{ ok: boolean, checks: Array<{ id: string, ok: boolean, message: string }> }>}
 * @exports
 * @ai.hint io
 */
export async function setupReadiness(root) {
    const checks = [];
    const check = (id, ok, message) => checks.push({ id, ok: Boolean(ok), message });
    const { manifest, exists, valid } = await readManifest(root);
    check('manifest', exists, exists ? 'package.json exists.' : 'package.json is missing.');
    check('manifest-json', valid, valid ? 'package.json is valid JSON.' : 'package.json does not parse.');
    const manager = await detectPackageManager(root);
    check('package-manager', manager !== 'none', `Package manager: ${manager}.`);
    const modules = await stat(path.join(root, 'node_modules')).then((info) => info.isDirectory()).catch(() => false);
    const missing = manifest ? await manifestMissingPackages(root, manifest) : [];
    check('node_modules', modules && !missing.length, !modules
        ? 'node_modules is missing: the dependencies are not installed.'
        : missing.length ? `node_modules misses the packages: ${missing.join(', ')}.` : 'node_modules holds every package of the manifest.');
    const scripts = manifest?.scripts && typeof manifest.scripts === 'object' ? Object.keys(manifest.scripts) : [];
    check('scripts', scripts.includes('build'), scripts.length ? `Scripts: ${scripts.join(', ')}.` : 'There are no scripts.');
    for (const name of ['index.html']) {
        const existsPage = await stat(path.join(root, name)).then((info) => info.isFile()).catch(() => false);
        check('entry', existsPage, existsPage ? `${name} exists.` : `${name} is missing.`);
    }
    const bundler = await detectBundler(root);
    const styleFiles = (await walkSafe(root, /\.(?:scss|sass|less|css)$/i));
    const scriptFiles = (await walkSafe(root, /\.(?:m?js|cjs|ts|tsx|jsx)$/i, true));
    const entryStyle = pickEntryStyle(styleFiles);
    const entryScript = pickEntryScript(scriptFiles);
    check('entry-style', Boolean(entryStyle), entryStyle ? `Entry stylesheet: ${entryStyle}.` : 'There is no entry stylesheet (for example src/styles.scss).');
    check('entry-script', Boolean(entryScript), entryScript ? `Entry script: ${entryScript}.` : 'There is no entry script (for example src/main.js).');
    const style = entryStyle ? path.posix.extname(entryStyle).slice(1) : '';
    const compilerName = style === 'scss' || style === 'sass' ? 'sass' : style === 'less' ? 'less' : null;
    if (compilerName) {
        const deps = { ...(manifest?.dependencies ?? {}), ...(manifest?.devDependencies ?? {}) };
        check('style-compiler', Boolean(deps[compilerName]), deps[compilerName] ? `The style compiler is declared: ${compilerName} ${deps[compilerName]}.` : `The style compiler ${compilerName} is not in the manifest.`);
    }
    const report = await checkWebProject({ root }).catch((error) => ({ ok: false, errors: [String(error?.message ?? error)], warnings: [] }));
    check('wiring', report.wiring?.ok !== false, report.wiring?.ok === false
        ? (report.wiring.errors?.[0] ?? 'The styles do not reach the page.')
        : 'The stylesheet wiring is consistent with the bundler.');
    check('web-check', report.ok, report.ok
        ? 'The markup, styles and scripts agree (web_check is clean).'
        : `${report.errors?.length ?? 0} web-check error(s): ${(report.errors ?? []).slice(0, 2).join(' ')}`);
    check('bundler', bundler.bundled, bundler.bundled ? `Bundler: ${bundler.evidence}.` : 'There is no bundler config; a plain project links the compiled CSS.');
    return { ok: checks.every((item) => item.ok), checks };
}

/**
 * Walk the source files for a readiness check.
 * @param {string} root
 * @param {RegExp} pattern
 * @param {boolean} [skipConfig]
 * @returns {Promise<string[]>}
 * @ai.hint io
 */
async function walkSafe(root, pattern, skipConfig = false) {
    const { walkSources } = await import('./web-check.js');
    return await walkSources(root, {
        match: (name) => pattern.test(name) && !(skipConfig && /(?:config|d)\.[cm]?[jt]s$/i.test(name)),
    });
}

/**
 * The short text of a setup report for the model.
 * @param {{ written?: string[], skipped?: string[], added?: string|null, install?: object|null,
 *   readiness?: { ok: boolean, checks: Array<{ id: string, ok: boolean, message: string }> } }} report
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function webSetupText(report = {}) {
    const lines = [];
    if (report.written?.length) lines.push(`Written: ${report.written.join(', ')}.`);
    if (report.skipped?.length) lines.push(`Kept (already existed): ${report.skipped.join(', ')}.`);
    if (report.added) lines.push(`Added to the manifest: ${report.added}.`);
    if (report.install) {
        lines.push(report.install.ran
            ? `Install (${report.install.manager}): ${report.install.ok ? 'done' : `failed — ${report.install.reason ?? 'unknown'}`}.`
            : `Install: not needed (${report.install.text}).`);
    }
    if (report.readiness) {
        lines.push('', `Readiness: ${report.readiness.ok ? 'READY' : 'NOT READY'}.`);
        for (const check of report.readiness.checks ?? []) {
            lines.push(`- [${check.ok ? 'ok' : 'FAIL'}] ${check.id}: ${check.message}`);
        }
    }
    if (!lines.length) lines.push('Nothing to set up: the project already has the skeleton.');
    return lines.join('\n');
}
