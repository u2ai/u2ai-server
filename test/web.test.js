/**
 * @file test/web.test.js
 * @module test/web
 * @purpose The web standard of the server: the rules, the bundled modern-web guides, the
 *          deterministic check (markup ↔ styles ↔ scripts) and the deterministic setup.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
    WEB_RULE_KINDS,
    WEB_RULES,
    WEB_BRIEF,
    webRuleKinds,
    webRulesText,
    isWebProject,
    webWorkNote,
} from '../src/agent/web.js';
import {
    markupClasses,
    markupIds,
    anchorIds,
    styleClasses,
    styleIds,
    scriptClasses,
    scriptIds,
    styleReferences,
    checkMarkupStyles,
    checkWebProject,
    checkWiring,
    checkTokens,
    webCheckText,
} from '../src/agent/web-check.js';
import {
    ensureScaffold,
    ensureStyleCompiler,
    detectPackageManager,
    setupReadiness,
    webSetupText,
    skeletonFiles,
    buildManifest,
} from '../src/agent/web-setup.js';
import {
    GUIDANCE_SKILL,
    guideIndex,
    searchGuides,
    readGuide,
    guidanceSearchText,
    guidanceRetrieveText,
    guidanceCatalogText,
} from '../src/agent/guidance.js';
import { TOOL_SPECS, TOOL_NAMES, executeTool, toolAllowed, toolCategory, toolRisk } from '../src/tools/tools.js';
import { createServerAgent } from '../src/server/agent.js';
import { createHub } from '../src/server/u2ai.js';
import { discoverSkills } from '../src/agent/skills.js';

/**
 * A fresh project directory.
 * @returns {Promise<string>}
 */
async function tempProject() {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-web-'));
    await mkdir(path.join(root, 'src', 'scss'), { recursive: true });
    await mkdir(path.join(root, 'assets', 'images'), { recursive: true });
    await mkdir(path.join(root, 'assets', 'icons'), { recursive: true });
    return root;
}

/**
 * A small consistent Vite + SCSS project.
 * @returns {Promise<string>}
 */
async function viteProject() {
    const root = await tempProject();
    await writeFile(path.join(root, 'package.json'), JSON.stringify({
        name: 'demo',
        private: true,
        type: 'module',
        scripts: { dev: 'vite', build: 'vite build' },
        devDependencies: { vite: '^7.0.0', sass: '^1.80.0' },
    }, null, 2), 'utf8');
    await writeFile(path.join(root, 'vite.config.js'), "import { defineConfig } from 'vite';\nexport default defineConfig({});\n", 'utf8');
    await writeFile(path.join(root, 'index.html'), `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Demo</title>
  </head>
  <body>
    <main class="page">
      <a class="brand" href="#hero">Hubfolio</a>
      <button class="menu-toggle" type="button" aria-controls="drop-menu" aria-expanded="false" data-drop-menu-trigger id="menu-toggle">Menu</button>
      <div id="drop-menu" class="drop-menu" data-state="closed" hidden><a class="drop-menu__link" href="#hero">Work</a></div>
      <h1 class="hero__title" id="hero">Brand</h1>
      <img src="assets/images/board.png" width="10" height="10" alt="Board">
    </main>
    <script type="module" src="./src/main.js"></script>
  </body>
</html>
`, 'utf8');
    await writeFile(path.join(root, 'assets', 'images', 'board.png'), 'png', 'utf8');
    await writeFile(path.join(root, 'src', 'main.js'), "import './styles.scss';\nimport { initDropMenu } from './drop-menu.js';\ninitDropMenu(document);\n", 'utf8');
    await writeFile(path.join(root, 'src', 'drop-menu.js'), `export function initDropMenu(root = document) {
  const trigger = root.querySelector('[data-drop-menu-trigger]');
  const menu = root.querySelector('#drop-menu');
  trigger.addEventListener('click', () => {
    menu.hidden = !menu.hidden;
    menu.dataset.state = menu.hidden ? 'closed' : 'open';
    trigger.setAttribute('aria-expanded', String(!menu.hidden));
    document.body.classList.toggle('menu-open', !menu.hidden);
  });
}
`, 'utf8');
    await writeFile(path.join(root, 'src', 'styles.scss'), "@use 'scss/tokens';\n@use 'scss/base';\n", 'utf8');
    await writeFile(path.join(root, 'src', 'scss', '_tokens.scss'), ":root {\n  --color-text: #141414;\n  --real-page-width: 1024px;\n}\n", 'utf8');
    await writeFile(path.join(root, 'src', 'scss', '_base.scss'), `.page { color: var(--color-text); max-inline-size: var(--real-page-width); }
.brand { color: var(--color-text); }
.menu-toggle { color: var(--color-text); }
.drop-menu[hidden] { display: none; }
.drop-menu[data-state="open"] { display: block; }
.drop-menu__link { color: var(--color-text); }
.menu-open { overflow: hidden; }
.hero__title { font-size: 2rem; }
`, 'utf8');
    return root;
}

test('the web standard has five parts and every kind is returned', () => {
    assert.deepEqual([...WEB_RULE_KINDS], ['setup', 'markup', 'styles', 'code', 'consistency']);
    for (const kind of WEB_RULE_KINDS) {
        assert.ok(WEB_RULES[kind].length > 200, kind);
        assert.ok(webRulesText([kind]).includes(`part: ${kind}`), kind);
    }
    const all = webRulesText('all');
    for (const kind of WEB_RULE_KINDS) assert.match(all, new RegExp(`part: ${kind}`));
    // The aliases reach the canonical parts.
    assert.deepEqual(webRuleKinds('html, css, js'), ['markup', 'styles', 'code']);
    assert.deepEqual(webRuleKinds(['dom', 'setup']), ['markup', 'setup']);
    // An empty kind is the whole standard.
    assert.deepEqual(webRuleKinds(null), [...WEB_RULE_KINDS]);
    assert.ok(WEB_BRIEF.includes('import'));
});

test('the web standard names the rules the web run failed on', () => {
    // The wiring: import from the script, no link to SCSS in a bundled page.
    assert.match(WEB_RULES.setup, /NO `<link rel="stylesheet">`/);
    assert.match(WEB_RULES.setup, /import/);
    assert.match(WEB_RULES.styles, /@use/);
    assert.match(WEB_RULES.markup, /Semantic HTML5/);
    assert.match(WEB_RULES.markup, /aria-expanded/);
    assert.match(WEB_RULES.styles, /@layer/);
    assert.match(WEB_RULES.styles, /prefers-reduced-motion/);
    assert.match(WEB_RULES.styles, /--real-page-width/);
    assert.match(WEB_RULES.code, /hidden/);
    assert.match(WEB_RULES.consistency, /web_check/);
    // The assets of the reference are made from the reference, not copied from the library.
    assert.match(WEB_RULES.setup, /Never copy an asset from another project/);
    assert.match(WEB_RULES.setup, /background <crop> --subject/);
    assert.match(WEB_BRIEF, /Never substitute an old asset of the shared library/);
});

test('web work is recognized by the card and by the task', () => {
    assert.equal(isWebProject({ kind: 'node-frontend' }, 'fix a test'), true);
    assert.equal(isWebProject({ kind: 'node' }, 'make the landing page responsive'), true);
    assert.equal(isWebProject({ kind: 'node', indexHtml: { path: 'index.html' } }, 'change the header'), true);
    assert.equal(isWebProject({ kind: 'node', packageText: '{"devDependencies":{"vite":"^7.0.0"}}' }, 'fix a bug'), true);
    assert.equal(isWebProject({ kind: 'node', packageText: '{"name":"lib"}' }, 'fix the parser'), false);
});

test('the web note in the instructions names only the tools that exist', () => {
    const withAll = webWorkNote({
        tools: ['web_rules', 'web_guidance', 'web_setup', 'web_check', 'screenshot'],
        card: { kind: 'node-frontend' },
        task: 'make the landing',
    });
    assert.match(withAll, /web_rules/);
    assert.match(withAll, /web_guidance/);
    assert.match(withAll, /web_setup/);
    assert.match(withAll, /web_check/);
    const without = webWorkNote({ tools: ['read_file'], card: { kind: 'node-frontend' }, task: 'x' });
    assert.match(without, /Web project/);
    assert.doesNotMatch(without, /web_check/);
    assert.equal(webWorkNote({ tools: ['web_rules'], card: { kind: 'node' }, task: 'fix the parser' }), '');
    // The note about the pictures names the reference work and the shared library.
    const pictures = webWorkNote({
        tools: ['ai_image', 'asset_search', 'asset_use'],
        card: { kind: 'node-frontend' },
        task: 'make the landing',
    });
    assert.match(pictures, /--trim/);
    assert.match(pictures, /reference picture/);
    assert.match(pictures, /shared asset library/);
});

test('the classes and the ids are read from HTML, SCSS nesting and scripts', () => {
    const html = '<div class="card card--open" id="main"><a href="#about">x</a></div>';
    assert.deepEqual(markupClasses(html), ['card', 'card--open']);
    assert.deepEqual(markupIds(html), ['main']);
    assert.deepEqual(anchorIds(html), ['about']);

    const scss = `.card {
  &__title { color: red; }
  &.is-open { color: blue; }
  @media (min-width: 40rem) { &__link { color: green; } }
}
#main { color: red; }`;
    const classes = styleClasses(scss);
    for (const name of ['card', 'card__title', 'is-open', 'card__link']) assert.ok(classes.includes(name), name);
    assert.deepEqual(styleIds(scss), ['main']);

    const script = `const t = document.querySelector('.menu-toggle');
const m = document.getElementById('drop-menu');
document.body.classList.add('menu-open');
el.closest('.card__item');
`;
    assert.ok(scriptClasses(script).includes('menu-toggle'));
    assert.ok(scriptClasses(script).includes('menu-open'));
    assert.ok(scriptClasses(script).includes('card__item'));
    assert.deepEqual(scriptIds(script), ['drop-menu']);
    assert.deepEqual(styleReferences("@use 'scss/tokens';\n@use 'sass:math';\n@import 'base';"), ['scss/tokens', 'sass:math', 'base']);
});

test('the markup/styles comparison finds orphan and unused classes', () => {
    const out = checkMarkupStyles({
        markup: '<div class="a b"></div><a href="#top" id="top"></a><p id="txt"></p>',
        styles: '.a { color: red; } .c { color: blue; } #top { color: red; } #txt { color: red; }',
        scripts: "el.classList.add('c');",
    });
    assert.deepEqual(out.orphans, ['b']);
    assert.deepEqual(out.scriptOrphans, []);
    // `c` is named by the script: it is used, not unused.
    assert.deepEqual(out.unused, []);
    assert.deepEqual(out.ids.orphans, []);
    // An orphan class is an error of the contract; an id without a rule is only reported.
    assert.equal(out.ok, false);
});

test('web_guidance searches and reads the bundled modern-web guides offline', async () => {
    assert.equal(GUIDANCE_SKILL, 'modern-web-guidance');
    const guides = await guideIndex();
    assert.ok(guides.length > 100, `the bundled catalog holds ${guides.length} guides`);
    const found = await searchGuides('light dismiss dialog', { limit: 5 });
    assert.ok(found.length);
    const guide = await readGuide('light-dismiss-a-dialog');
    assert.ok(guide);
    assert.match(guide.text, /closedby/);
    assert.match(await guidanceCatalogText(), /ui-behaviors/);
    assert.match(await guidanceSearchText('light dismiss dialog'), /light-dismiss-a-dialog|dialog/);
    assert.match(await guidanceRetrieveText(['light-dismiss-a-dialog']), /closedby/);
});

test('the web tools are in the catalog, behind the web flag, and run', async () => {
    for (const name of ['web_guidance', 'web_rules', 'web_setup', 'web_check']) {
        assert.ok(TOOL_NAMES.includes(name), name);
        assert.ok(TOOL_SPECS[name], name);
        assert.equal(TOOL_SPECS[name].group, 'web', name);
    }
    assert.equal(toolCategory('web_guidance'), 'read');
    assert.equal(toolRisk('web_guidance'), 'low');
    assert.equal(toolCategory('web_check'), 'read');
    assert.equal(toolCategory('web_setup'), 'write');
    assert.equal(toolAllowed('web_check', { tools: { web: false } }), false);
    assert.equal(toolAllowed('web_check', {}), true);

    const root = await viteProject();
    const found = await executeTool('web_guidance', { query: 'light dismiss dialog', limit: 3 }, { root });
    assert.match(found.text, /dialog/);
    const rules = await executeTool('web_rules', { kinds: ['styles'] }, { root });
    assert.match(rules.text, /part: styles/);
    assert.doesNotMatch(rules.text, /part: markup/);
    const check = await executeTool('web_check', {}, { root });
    assert.match(check.text, /Web check: OK/);
    assert.equal(check.data.ok, true);
});

test('the bundled skill pack is discovered by the server', async () => {
    const root = await tempProject();
    const home = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-web-home-'));
    const skills = await discoverSkills(root, { env: { HOME: home } });
    assert.ok(skills.some((skill) => skill.name === 'modern-web-guidance'));
});

test('the check of a consistent Vite project is clean', async () => {
    const root = await viteProject();
    const report = await checkWebProject({ root });
    assert.equal(report.ok, true, report.errors.join('\n'));
    assert.equal(report.wiring.bundled, true);
    assert.equal(report.wiring.entryStyle, 'src/styles.scss');
    assert.equal(report.wiring.entryScript, 'src/main.js');
    assert.match(webCheckText(report), /Web check: OK/);
});

test('the check reports an orphan class, an unused class and a duplicate id', async () => {
    const root = await viteProject();
    const html = await readFile(path.join(root, 'index.html'), 'utf8');
    await writeFile(path.join(root, 'index.html'), html
        .replace('class="brand"', 'class="brand brand--ghost"') + '\n<div id="hero"></div>\n', 'utf8');
    await writeFile(path.join(root, 'src', 'scss', '_base.scss'), (await readFile(path.join(root, 'src', 'scss', '_base.scss'), 'utf8')) + '\n.ghost {} \n', 'utf8');
    const report = await checkWebProject({ root });
    assert.equal(report.ok, false);
    assert.ok(report.names.orphans.includes('brand--ghost'));
    assert.ok(report.names.unused.includes('ghost'));
    assert.ok(report.names.ids.duplicates.includes('hero'));
    assert.ok(report.warnings.some((item) => /used by neither/i.test(item)), report.warnings.join('\n'));
});

test('the check reports a stylesheet that nobody imports and a page link to SCSS', async () => {
    const root = await viteProject();
    // The script no longer imports the stylesheet; the page links the SCSS source.
    await writeFile(path.join(root, 'src', 'main.js'), "import { initDropMenu } from './drop-menu.js';\ninitDropMenu(document);\n", 'utf8');
    const html = await readFile(path.join(root, 'index.html'), 'utf8');
    await writeFile(path.join(root, 'index.html'), html.replace('</head>', '<link rel="stylesheet" href="./src/styles.scss">\n  </head>'), 'utf8');
    const report = await checkWebProject({ root });
    assert.equal(report.ok, false);
    assert.equal(report.wiring.ok, false);
    const text = report.errors.join('\n');
    assert.match(text, /does not import the stylesheet/);
    assert.match(text, /links .*styles\.scss.* directly/);
});

test('the check reports a missing Sass partial, an undefined token and a missing asset', async () => {
    const root = await viteProject();
    await writeFile(path.join(root, 'src', 'styles.scss'), "@use 'scss/tokens';\n@use 'scss/ghost';\n", 'utf8');
    await writeFile(path.join(root, 'src', 'scss', '_base.scss'), '.brand { color: var(--missing-token); }\n', 'utf8');
    await writeFile(path.join(root, 'src', 'scss', '_tokens.scss'), ":root { --moved: 1px; }\n", 'utf8');
    const html = await readFile(path.join(root, 'index.html'), 'utf8');
    await writeFile(path.join(root, 'index.html'), html.replace('assets/images/board.png', 'assets/images/nope.png'), 'utf8');
    const report = await checkWebProject({ root });
    assert.equal(report.ok, false);
    const text = report.errors.join('\n');
    assert.match(text, /scss\/ghost/);
    assert.match(text, /_ghost\.scss/);
    assert.match(text, /missing-token/);
    assert.match(text, /nope\.png/);
});

test('the check names the classes a script adds and the ids the markup lacks', async () => {
    const root = await viteProject();
    await writeFile(path.join(root, 'src', 'drop-menu.js'), `export function initDropMenu(root = document) {
  const trigger = root.querySelector('[data-drop-menu-trigger]');
  const menu = root.querySelector('#not-there');
  menu.classList.toggle('menu-open-hidden');
}
`, 'utf8');
    const report = await checkWebProject({ root });
    assert.equal(report.ok, false);
    assert.ok(report.names.scriptOrphans.includes('menu-open-hidden'), report.names.scriptOrphans.join(','));
    assert.ok(report.names.ids.missingScriptIds.includes('not-there'));
});

test('the check of the styles wiring follows the bundler', async () => {
    const root = await tempProject();
    await writeFile(path.join(root, 'index.html'), '<link rel="stylesheet" href="./styles.css"><script type="module" src="./main.js"></script>', 'utf8');
    await writeFile(path.join(root, 'styles.css'), '.a { color: red; }\n', 'utf8');
    await writeFile(path.join(root, 'main.js'), "const a = 1;\n", 'utf8');
    const linked = await checkWiring(root, {
        markup: await readFile(path.join(root, 'index.html'), 'utf8'),
        styles: [{ path: 'styles.css', text: await readFile(path.join(root, 'styles.css'), 'utf8') }],
        scripts: [{ path: 'main.js', text: "const a = 1;\n" }],
    });
    assert.equal(linked.ok, true, linked.errors.join('\n'));
    assert.equal(linked.bundled, false);

    const tokens = checkTokens(root, [{ path: 'styles.css', text: '.a { color: var(--x, red); width: var(--y); }\n' }]);
    assert.equal(tokens.undefined.length, 2);
    assert.equal(tokens.undefined.find((item) => item.name === '--x').fallback, true);
    assert.equal(tokens.undefined.find((item) => item.name === '--y').fallback, false);
});

test('the setup scaffolds a project that is missing everything, then is ready after the wiring', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-web-setup-'));
    const scaffold = await ensureScaffold({ root, name: 'New-Measure' });
    assert.equal(scaffold.scaffolded, true);
    assert.ok(scaffold.written.includes('package.json'));
    assert.ok(scaffold.written.includes('index.html'));
    assert.ok(scaffold.written.includes('src/main.js'));
    assert.ok(scaffold.written.includes('src/styles.scss'));
    assert.ok(scaffold.written.includes('vite.config.js'));
    assert.ok(scaffold.written.includes('.rules/stack.md'));
    const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
    assert.equal(manifest.type, 'module');
    assert.equal(manifest.scripts.build, 'vite build');
    assert.equal(manifest.devDependencies.vite, '^7.0.0');
    assert.equal(manifest.devDependencies.sass, '^1.80.0');
    const main = await readFile(path.join(root, 'src', 'main.js'), 'utf8');
    assert.match(main, /import '\.\/styles\.scss';/);
    assert.equal(await detectPackageManager(root), 'npm');

    // The scaffold never overwrites.
    const second = await ensureScaffold({ root, name: 'New-Measure' });
    assert.equal(second.scaffolded, false);
    assert.ok(second.skipped.includes('index.html'));

    // The readiness reports the missing installation honestly.
    const readiness = await setupReadiness(root);
    const modules = readiness.checks.find((item) => item.id === 'node_modules');
    assert.equal(modules.ok, false);
    assert.equal(readiness.checks.find((item) => item.id === 'wiring').ok, true);
    assert.equal(readiness.checks.find((item) => item.id === 'web-check').ok, true);
    assert.match(webSetupText({ written: scaffold.written, readiness }), /Readiness: NOT READY/);
});

test('the compiler of the styles is added to the manifest once', async () => {
    const root = await tempProject();
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'demo', type: 'module', scripts: { dev: 'vite', build: 'vite build' }, devDependencies: { vite: '^7.0.0' } }, null, 2), 'utf8');
    const added = await ensureStyleCompiler({ root, styleLanguage: 'scss' });
    assert.match(added.added ?? '', /^sass@/);
    const again = await ensureStyleCompiler({ root, styleLanguage: 'scss' });
    assert.equal(again.added, null);
    const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
    assert.equal(manifest.devDependencies.sass, '^1.80.0');
});

test('the scaffold has framework extensions', () => {
    const files = skeletonFiles({ framework: 'react', scriptLanguage: 'typescript', kinds: ['manifest', 'entry', 'page'] });
    assert.ok(files['package.json'].includes('@vitejs/plugin-react'));
    assert.ok(files['src/main.tsx'].includes("import './styles.scss';"));
    const vue = buildManifest({ framework: 'vue' });
    assert.ok(vue.dependencies.vue);
    assert.ok(vue.devDependencies['@vitejs/plugin-vue']);
});

test('the run of the server carries the web note and the guidance catalogue', async () => {
    const root = await viteProject();
    const calls = [];
    const answers = [{
        id: 'resp_1',
        status: 'completed',
        model: 'test-model',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }],
        output_text: 'done',
    }];
    const client = {
        responses: {
            async create(params) {
                calls.push(params);
                return answers[0];
            },
        },
    };
    const events = [];
    const hub = {
        events,
        publish(runId, event) { events.push(event); },
        async runTool() { return { ok: true, output: '', summary: 'done', changes: [], error: null }; },
        finish() {},
        async waitInput() { return null; },
    };
    const agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root });
    await agent.start(
        { id: 'run-web', cwd: '', controller: new AbortController() },
        { type: 'start', command: 'run', prompt: 'Make the landing page responsive', cwd: root },
    );
    assert.match(calls[0].instructions, /Web project/);
    assert.match(calls[0].instructions, /web_rules/);
    assert.match(calls[0].instructions, /web_guidance/);
    assert.match(calls[0].instructions, /modern-web-guidance/);
    // The web tools are offered to the model of the run.
    const names = (calls[0].tools ?? []).map((tool) => tool.name);
    for (const name of ['web_rules', 'web_guidance', 'web_check', 'write_ready']) {
        assert.ok(names.includes(name), `the tool ${name} is offered`);
    }
    // The action is discoverable, while execution remains guarded by the write gate.
    assert.ok(names.includes('web_setup'));
});
