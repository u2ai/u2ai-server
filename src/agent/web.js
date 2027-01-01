/**
 * @file src/agent/web.js
 * @module agent/web
 * @purpose The standard of web work: the rules of setup, markup, styles, scripts and the
 *          consistency between them, plus the detection of a web project.
 *
 *   The same standard that the webdev pipeline ships, brought into the server as rules
 *   the general agent can read and follow:
 *
 *   - `setup` — the structure of the project, the bundler, the compiler of the styles and
 *     the single wiring of the stylesheet into the page;
 *   - `markup` — semantic HTML, accessibility, the page frame and class names as a contract;
 *   - `styles` — tokens, layers, nesting, logical properties, containers, motion, contrast
 *     and the files of the stylesheets;
 *   - `code` — modules, the entry script, states of the interface and the compiler as the
 *     judge;
 *   - `consistency` — the names of the classes, the ids, the tokens, the states and the
 *     wiring that the three sides (DOM, styles, scripts) share.
 *
 *   The rules are binding when the server sees a web project. The full text is read with
 *   the `web_rules` tool; the short brief travels in the instructions of a run.
 *
 * @depends none
 * @usedBy server/agent, roles/index, tools/tools, agent/web-check, agent/web-setup
 * @exports WEB_RULE_KINDS, WEB_RULES, webRuleKinds, webRulesText, webBrief,
 *          isWebProject, webWorkNote
 * @ai.tags web, rules, html, css, scss, setup
 * @ai.hint pure
 */

/** The names of the parts of the web standard. */
export const WEB_RULE_KINDS = Object.freeze(['setup', 'markup', 'styles', 'code', 'consistency']);

/** Aliases the model or a user may name instead of the canonical kind. */
const KIND_ALIASES = Object.freeze({
    setup: 'setup',
    project: 'setup',
    scaffold: 'setup',
    environment: 'setup',
    env: 'setup',
    markup: 'markup',
    html: 'markup',
    dom: 'markup',
    page: 'markup',
    styles: 'styles',
    css: 'styles',
    scss: 'styles',
    sass: 'styles',
    less: 'styles',
    style: 'styles',
    styling: 'styles',
    code: 'code',
    js: 'code',
    javascript: 'code',
    ts: 'code',
    script: 'code',
    scripts: 'code',
    module: 'code',
    modules: 'code',
    consistency: 'consistency',
    contract: 'consistency',
    tokens: 'consistency',
    all: 'all',
});

/** The rules that hold for every file of a web project. */
export const WEB_CORE_RULES = [
    '### The rules that hold for every file',
    '1. **The file is finished.** No placeholder, no `<!-- add more items here -->`, no `/* rest of styles */`, no empty function that only repeats its comment. A file that cannot be finished is not written: say in the report what is missing.',
    '2. **The files are separate.** Markup, styles and scripts live in their own files: `index.html`, a stylesheet (`.scss`/`.css`), and the entry script (`src/main.js` or `.ts`). One file is right only when the project is one file.',
    '3. **No framework that was not asked for.** No CSS framework (Tailwind, Bootstrap), no icon library, no font package unless the task or the project asks for it. The platform of today is enough.',
    '4. **The names say what the thing is.** Class names, tokens, functions and data attributes describe their part (`hero__title`, not `blue-text`; `--color-text`, not `--c-t`). Comments say why, not what.',
    '5. **The names are a contract.** The class names, custom properties, data attributes and state names are shared by the markup, the styles and the scripts. Name them once, name them well, and use the same name in every file. Never rename or drop a name that another file already uses.',
    '6. **Read before you write.** Read the existing files you change; keep their structure, naming and formatting. Change only what has to change.',
    '7. **The platform of today, not the draft of tomorrow.** Allowed: native CSS nesting, cascade layers, `:has()`, container queries, subgrid, `color-mix()`, `oklch()`, `light-dark()`, view transitions, `<dialog>`, `popover`, `text-wrap: balance`, dynamic viewport units. Not allowed: features behind a flag, an origin trial or a draft. Look the platform up with `web_guidance` before relying on a feature you are not sure about.',
    '8. **The compiler is the judge, not the eye.** Never judge syntax by reading it. Compile the styles (`sass` / the build), run `node --check` or the project build, and fix what the compiler says about your own files. Run `web_check` after changing markup, styles or scripts.',
    '9. **Look the platform up before you rely on it.** The `web_rules` tool gives the full standard of this server (setup, markup, styles, code, consistency); `web_guidance` searches the bundled guides of the modern web platform (dialogs, forms, tables, container queries, animations, scroll, accessibility). Use both before writing HTML/CSS/client-side JS.',
    '10. **Never stop at the scaffold.** Setup and the first file are the ground, not the work. Finish every file you name and verify: build, `web_check`, and the page in the browser (`screenshot`).',
].join('\n');

/** The rules of the setup of a web project. */
export const WEB_SETUP_RULES = [
    '## Setup — the environment, the structure and the wiring',
    '',
    '### Default stack and structure (vanilla, Vite, SCSS)',
    '- `package.json` — the manifest: `"type": "module"`, `engines.node: ">=26"`, scripts `dev` (`vite`), `build` (`vite build`), `preview` (`vite preview`), and `devDependencies` with `vite` and the style compiler (`sass` for SCSS/Sass, `less` for Less).',
    '- `vite.config.js` — the bundler config (`build.target: "esnext"`, `build.cssTarget: "chrome156"`).',
    '- `index.html` — the page at the root of the project.',
    '- `src/main.js` — the entry script loaded by the page as `<script type="module" src="./src/main.js"></script>` (or `/src/main.js`).',
    '- `src/styles.scss` — the entry stylesheet of the project (`.css`/`.less`/`.sass` when the stack says so).',
    '- `src/scss/_tokens.scss`, `_base.scss`, `_rail.scss` … — the partials of the styles (names start with `_`; imported without the underscore).',
    '- `assets/icons/` — SVG icons; `assets/images/` — pictures and cut-outs of the reference; `assets/fonts/` — local fonts.',
    '- **The assets of the reference are made from the reference.** `assets/images/` and `assets/icons/` are derived from the reference picture of this task with `ai_image`/`ai_measure`: crop the box, then for a clean subject remove the background (`background <crop> --subject "<object>" --trim --out <file.png>` or `trim` afterwards); for a crop with overlapping objects or lettering use `edit` with a prompt that names exactly what has to go and where it is and a model with native alpha (`ai-image edit <crop> "remove background from image and chess piece from left-top corner" --background transparent --image-model google/gemini-nano-banana-3 --out <file.png>`, or `bytedance-seed/seedream-5-5`); the local `alpha` contour/flat/key modes are for flat backgrounds only and must not be retried in a loop. Vectorize a shape (`vectorize <crop> --out <file.svg>`) and check every result with `view_image` including the transparent margins. Never copy an asset from another project or from the shared asset library (`~/.ai-assets`, `asset_search`/`asset_use`) to stand in for an element of the reference, and never use an untrimmed copy. The library is only for generic reusable icons and illustrations, and only after checking the source and the look of the asset.',
    '- `node_modules/` — installed dependencies. It is created by the package manager, never by hand.',
    '',
    '### The environment is set up deterministically',
    '- Use `web_setup` to write the missing files of the skeleton, add the style compiler to the manifest and check readiness. It never overwrites an existing file.',
    '- The package manager is a fact of the project: the lock file decides it (`pnpm-lock.yaml` → pnpm, `yarn.lock` → yarn, `bun.lock*` → bun, `package-lock.json` → npm, otherwise npm).',
    '- Install dependencies with `run_command` (`npm install --no-audit --no-fund`, `pnpm install`, `yarn`, `bun install`). Do not hand-edit `package-lock.json` and do not add packages that the task does not need.',
    '- Pin the tools of the stack in `devDependencies`: `vite ^7.0.0`, `sass ^1.80.0`, `less ^4.2.0`, `typescript ^5.6.0`. A version of `*` takes the newest package of the registry and is not a lock.',
    '- Do not run `npm run dev` or `npm run preview` through `run_command`: they never exit. For a live server use `run_background`; for verification run `npm run build` and read the output.',
    '- Readiness means: manifest exists and parses, the lock/manager is known, `node_modules` holds every package of the manifest, `build` script exists, `index.html` exists, the entry script and the entry stylesheet exist, the style compiler is in the manifest, and the styles are wired into the page.',
    '',
    '### The wiring of the styles is one contract',
    '- **Bundler project (Vite and the family): the entry script imports the stylesheet** — `import \'./styles.scss\';` at the top of `src/main.js` (the path is relative to the script). The bundler compiles that import and puts the CSS into the bundle.',
    '- **In a bundler project `index.html` has NO `<link rel="stylesheet">`.** A link to `src/styles.scss` does not work: the browser cannot read SCSS and the bundler compiles a stylesheet only where an import reaches it. The build passes, the page stays unstyled, and no error explains it. A `<link rel="stylesheet" href="styles.scss">` disappears from the build silently.',
    '- Do not link or import the build artifact (`src/styles.css`) as a source in a bundler project: it goes stale.',
    '- **Plain (non-bundled) project: the page links the compiled CSS** (`<link rel="stylesheet" href="./styles.css">`), and the script does not import the SCSS source — a browser cannot read it.',
    '- Sass: `@use` a partial without its underscore and extension (`@use \'scss/tokens\';` for `src/scss/_tokens.scss`); `@use`/`@forward` must come before any rule; every `@use` target must exist on disk or the build fails; never `@use` an ordinary `.css` file (a CSS file is not a Sass module — load it with native CSS `@import` or a `<link>`).',
    '- A partial that nobody `@use`s renders nothing: the entry stylesheet is a non-underscore file that imports the partials in the order of the layers.',
    '- Every path the page points at must exist on disk: assets `assets/icons/*.svg`, `assets/images/*.png`, scripts and styles. Find it with `list_files`/`search_files` before linking it.',
    '',
    '### After setup',
    '- Run `npm run build` (or the project build script) and fix errors; a successful build with no CSS in `dist/` means the stylesheet is not wired.',
    '- Run `web_check`: it reports missing partials, a stylesheet that nobody imports or links, missing assets and class names that the styles and the markup do not share.',
].join('\n');

/** The rules of the markup (DOM/HTML). */
export const WEB_MARKUP_RULES = [
    '## Markup — the DOM and the HTML',
    '',
    '### The document and the semantics',
    '- The boilerplate: `<!doctype html>`, `<html lang="...">`, `<meta charset="UTF-8">`, `<meta name="viewport" content="width=device-width, initial-scale=1">`, a non-empty `<title>`.',
    '- **Semantic HTML5.** `<header>`, `<nav>`, `<main>`, `<section>`, `<article>`, `<aside>`, `<footer>`; one `<main>` per page; no `<div>` where an element carries the meaning. A title is a heading (`<h1>`…`<h6>`), a list is `<ul>/<ol>/<li>`, a link is `<a>`, an action is `<button type="button">`.',
    '- The headings form one tree from one `<h1>` down, without a skipped level.',
    '- The tags are closed, the attributes are quoted, boolean attributes have no value. The markup parses without errors in the browser console.',
    '- Nothing of the design is a picture when it is text: headings, labels, pills, buttons and paragraphs are HTML text. Pictures are `<img>` with real `width`/`height` (or SVG in `assets/`).',
    '',
    '### Accessibility (WCAG AA)',
    '- An `alt` on every image: a description of what it shows, or `alt=""` for a decorative image (and `aria-hidden="true"` on decorative icons and emoji-like marks).',
    '- A `<label for>` on every field; an `aria-label` on a control with no visible text (icon buttons, social links, menu toggle).',
    '- ARIA fills a gap that HTML cannot fill, it is not a habit: `aria-expanded` + `aria-controls` on a disclosure, `aria-current` on the active item, `aria-labelledby` on a section, `aria-describedby` for an error of a field.',
    '- The focus is visible: `:focus-visible` with a 2px outline and an offset. Never `outline: none` without another visible focus ring.',
    '- Tap targets are at least 44×44 CSS pixels (`min-block-size: 44px`); text contrast is 4.5:1 and the contrast of the border of a control is 3:1.',
    '- Decorative images are not in the accessibility tree; an image that is the only content of a control is named by the control\'s `aria-label`.',
    '',
    '### The frame of the page',
    '- `body` holds one canvas element with the class `page` (`<main class="page">` or a canvas wrapper), and the page regions are inside it. The markup never repeats layout properties in an inline `style` attribute.',
    '- The class `page` is a contract with the styles: the stylesheet gives it the width of the design (`--real-page-width`) and fits it into the window (`--zoom`); the markup carries the element and the class.',
    '- The body loads the script: `<script type="module" src="./src/main.js"></script>` at the end of `<body>`. In a bundler project the page has no stylesheet `<link>` (the script imports the stylesheet).',
    '- Motion (`src/motion.scss`) is imported when the module exists; do not link a stylesheet the build does not produce.',
    '',
    '### Class names are a contract with the styles and the scripts',
    '- One naming pattern for the project (BEM: `block`, `block__element`, `block--modifier`; or a consistent utility-free scheme). The names say what the part is (`hero__title`, not `big-white-text`).',
    '- Use the names from the brief and the existing styles; do not invent a second naming for the same part. Keep classes that styles already describe — do not rename or drop them.',
    '- The states of the interface are named once and shared: `hidden`, `data-state="open|closed"`, `aria-expanded`, `is-open`, `data-drop-menu-trigger`. The markup writes the attribute, the styles dress the selector, and the script toggles exactly that attribute/class. No state is invented in one file only.',
    '- Hooks for scripts are `data-*` attributes or ids; do not use classes that carry styles as the only hook if the styles may change independently.',
    '- SVG icons come from the project\'s icon set or are written as inline SVG / files in `assets/icons/`; no icon font and no external CDN unless the task asks. An icon on a dark surface bakes in the light colour or inherits `currentColor` when inline.',
    '',
    '### Order of the work and verification',
    '- Unless the task says otherwise, write markup first, then styles, then scripts.',
    '- Every local `src`/`href`/`srcset` that the page points at must exist on disk. Run `web_check` to verify missing files, orphan classes and unused classes.',
    '- The markup has no placeholders, no empty blocks and no commented-out layout.',
].join('\n');

/** The rules of the styles (CSS/SCSS). */
export const WEB_STYLE_RULES = [
    '## Styles — the CSS and SCSS craft',
    '',
    '### Before writing the styles',
    '- Read `index.html` and the existing styles first: you write rules against the real classes, ids, data attributes and states of the markup. Do not write or rename the markup while styling; if markup is needed, change only what the task asks and keep the class names.',
    '- Read `DESIGN.md` / the task brief and the measurements (if present): the tokens, palette, type scale, spacing and geometry are contracts. Explicit task geometry wins; report an intentional override.',
    '- The names of the classes and the ids of the markup are in the markup; the contract of the styles (tokens, class names, states) is what the code is written against. Do not wait for another role: write against the contract names and verify with `web_check`.',
    '',
    '### The cascade is held by layers',
    '- Declare the layers once at the top of the entry stylesheet in priority order: `@layer reset, base, theme, layout, components, utilities;`. Every rule belongs to a layer; an unlayered rule wins everything and is a bug.',
    '- Tokens live in `@layer theme` on `:root`, named once in one file (`src/scss/_tokens.scss`), and every other file uses the names. A rule names a token, never a raw value. A shade of a token comes from `color-mix(in oklch, ...)`, not from a second hex.',
    '- Every new custom property token gets an `@property` declaration at the top (before `:root`): its `syntax`, `inherits` and `initial-value` (`--background-color` as `<color>`, `--zoom` as `<number>`, widths as `<length>`).',
    '- Names are descriptive: `--color-text`, `--space-md`, `--radius-panel`, `--duration-base`; no `--c-t`. A colour that the design names has exactly one name and one value.',
    '- A default that has to lose uses `:where()` (zero specificity) so any component rule beats it.',
    '',
    '### Selectors and nesting',
    '- Native nesting groups the rules of a block: states inside the control (`&:hover`, `&:focus-visible`, `&:active`, `&:disabled`, `&[aria-expanded="true"]`), elements inside the block (`&__title`), variants (`&--wide`). The nesting of SCSS is kept as it is.',
    '- The nesting is not a way to shorten a selector: the parent name stays in the selector and nesting goes deeper only where the relation is real.',
    '- `:not(:last-child)`, `:is()`, `:where()` instead of duplicated fallback rules; `@scope` when the nearest ancestor has to win.',
    '- The state of a control is a rule of its own: `:hover`, `:focus-visible`, `:active`, `:disabled`. Every interactive control (button, link, menu item) has a visible `:focus-visible` ring.',
    '',
    '### Reset and layout',
    '- The reset lives in `@layer reset`: `box-sizing: border-box` on elements, zero margins, `img, svg { display: block; max-inline-size: 100%; block-size: auto; }`, lists without markers when styled as UI, buttons/links inheriting font and colour. Name the elements you reset (`html`, `body`, `h1`, `p`, `ul`); avoid a blanket `* { margin: 0; padding: 0; }` that erases the defaults of every element.',
    '- Logical properties instead of physical ones: `margin-inline-start`, `padding-block`, `inset-inline`, `inline-size`, `block-size`, `inset-block-start/end`. A space that has to flip in RTL does flip.',
    '- Grid for the page and its areas (`grid-template-areas` names the regions), flex for rows. A row of cards is `repeat(auto-fit, minmax(240px, 1fr))`; a grid that lines up with its parent is `subgrid`.',
    '- The component answers to the space it is given, not to the window: `container: card / inline-size` (or `container-type: inline-size`) and `@container card (inline-size > 400px)`. Media queries stay for the page and user preferences.',
    '- Every length has an explicit unit: `rem` for type and spacing, `px` for hairlines and small radii, `clamp()` for fluid type, `dvh` for the mobile viewport height. Unitless zero is fine.',
    '- The text column is 45…75 characters wide (`max-width: 65ch`); use `text-wrap: balance` / `pretty` and `white-space` where suitable. Long words and labels wrap or clip as the design says (`overflow-wrap: anywhere` where needed).',
    '',
    '### Typography',
    '- One family stack token (`--font-family-base`) with real fallbacks; no network font unless the task provides one or it is downloaded locally into `assets/fonts/`.',
    '- Size, weight, line-height, letter-spacing and case come from tokens; fluid sizes use `clamp(min, preferred, max)`.',
    '',
    '### The frame of the page and the scrollbar',
    '- The page has one scrollbar: the document scrolls, the body does not. Never put `overflow-y: auto` / `overflow: auto` on `body` while the document scrolls, and do not give `body` a fixed block-size (two scrollbars / a horizontal one).',
    '- On the scrolling root (`html`): `scrollbar-width: thin; scrollbar-color: contrast-color(var(--background-color)) var(--background-color);` — the surface token is the track, the contrasting colour is the thumb (at least 3:1; strengthen for `prefers-contrast: more`). Legacy `::-webkit-scrollbar` rules go under `@supports not (scrollbar-color: auto)` and reset `scrollbar-width: auto` there.',
    '- The frame contract (`--real-page-width`, `--zoom`): `body { container-type: inline-size; min-block-size: 100dvh; }`; the canvas `.page { container-type: inline-size; inline-size: var(--real-page-width, 1440px); --zoom: calc(100cqi / var(--real-page-width, 1440px)); zoom: var(--zoom, 1); }`; `--real-page-width` is a `<length>` token of the theme layer. `100cqi` is the inline size of the body (the nearest container, already free of the scrollbar), so the canvas fills the window without a horizontal scrollbar and the proportions of the design are kept.',
    '- The narrow screen is not scaled as a whole page: under the mobile breakpoint the canvas becomes fluid (`inline-size: 100%; --zoom: 1; zoom: 1;`) and the layout reflows. Explicit task geometry wins; report an intentional override of this contract.',
    '- Images keep their natural ratio: `object-fit: contain|cover` with `object-position` where the box differs from the picture; explicit `aspect-ratio` and `width`/`height` prevent layout shift. Sizes can be read from the attributes (`calc(attr(width type(<number>)) * 1px)`) or set in the stylesheet.',
    '',
    '### Motion and the modern platform',
    '- Motion is short: 120…200 ms for a hover, 200…300 ms for a panel; durations and curves come from tokens (`--duration-base`, `--ease-standard`).',
    '- Animate `transform`, `opacity` and colour properties; never `transition: all` (name the properties) and never animate `width`/`height`/`top`/`left`/`margin`.',
    '- Every animation has a `@media (prefers-reduced-motion: reduce)` branch that turns it off and keeps the final state.',
    '- Hover motion only where a pointer can hover: `@media (hover: hover) and (pointer: fine)`; touch devices get `:active` instead. Buttons get transitions on `:hover` and `:active`.',
    '- The platform of today: native nesting, layers, `:has()`, container queries, subgrid, `color-mix()`, `oklch()`, `light-dark()`, view transitions, `<dialog>`, `popover`, `text-wrap`, CSS math (`calc()`, `clamp()`, `round()`, `abs()`, `sign()`, `min()`, `max()`), `user-select`, `pointer-events`, `touch-action`. Features behind a flag or a draft are not used; ask `web_guidance` when in doubt.',
    '- For scrollable content use CSS scroll snap where it suits the design (`scroll-snap-type`, `scroll-snap-align`).',
    '',
    '### The files of the styles',
    '- The entry file (no underscore: `src/styles.scss`) imports the partials in layer order: tokens → base/reset → layout → zones → components → motion/utilities. A partial nobody `@use`s renders nothing.',
    '- A partial of Sass starts with `_`; `@use` names it without the underscore and extension. Every `@use` target has to exist on disk before you write the `@use`. Never `@use` an ordinary `.css` file — use native CSS `@import` or a `<link>`.',
    '- Split the styles only when the project has or the task names the partials; a tiny project may keep one stylesheet with commented layers.',
    '- The compiled CSS is the artifact of the build: nobody writes it by hand and nobody links the source `.scss` in the page.',
    '- Compile the styles (`sass src/styles.scss` or `web_check` + the project build) and fix the compiler errors; a file that does not compile is not written.',
    '- No scratch copies (`styles-fixed.scss`, `styles-old.scss`): fix the named file.',
].join('\n');

/** The rules of the client scripts. */
export const WEB_CODE_RULES = [
    '## Code — the scripts and the modules',
    '',
    '### Modules and the entry script',
    '- The entry `src/main.js` (`.ts` when the stack says so) imports the stylesheet first: `import \'./styles.scss\';`, then the modules of the page. The import is relative to the script.',
    '- One responsibility per module (the drop menu, the theme, the fetch of the data). Named exports; the module never reaches into the internals of another module. A module exported as `initDropMenu(root = document)` returns a cleanup function or marks the root as initialised so calling it twice does not duplicate listeners.',
    '- A browser module: no Node.js APIs (`node:fs`, `process`), no CommonJS `require`, no globals beyond the explicit entry. The platform APIs first; an external library only when it earns its weight.',
    '- Run the init after the DOM is ready (`document.addEventListener(\'DOMContentLoaded\', ...)` or a module script at the end of body, which is deferred anyway).',
    '- Follow the project\'s style: quoting, indentation, semicolons, module format, import order, naming. Use `const` by default; name functions and variables after what they do.',
    '',
    '### The states of the interface',
    '- The script toggles exactly the states the markup writes and the styles dress: `hidden` (or a state class/data attribute), `data-state="open|closed"`, `aria-expanded="true|false"`, `aria-hidden`, `is-loading` / `is-error` when the contract names them. Do not invent a second name for a state and do not rename the class the styles use.',
    '- Every interactive control is keyboard operable: Escape closes a menu/dialog and returns focus to the trigger; Tab moves through the links; Enter/Space activate buttons; focus is trapped only in a modal dialog.',
    '- A dropdown/disclosure closes on: trigger click (toggle), a click outside the trigger and the panel, a click on one of its links, Escape (with focus return). A resize to the desktop breakpoint closes the mobile menu. The initial state at load matches the markup (`hidden`, `aria-expanded="false"`).',
    '- Update ARIA attributes together with visibility; never set only one of `hidden`/`aria-expanded`/`data-state`.',
    '',
    '### The quality of the code',
    '- The file is finished: no placeholder, no `// TODO`, no empty handler, no commented-out block. Handle the real states: loading, empty, error, long text, narrow screen.',
    '- Read the file you change before you edit it, and change only what the task asks. Do not rewrite a whole file to change one line; do not reformat untouched code.',
    '- No console errors or unhandled promise rejections. Catch the errors of fetch/async work and show the error state the contract names.',
    '- Remove listeners you add (cleanup) and avoid duplicate handlers on repeated init; use event delegation on a stable container where it fits.',
    '',
    '### Verification',
    '- Run `web_check` after changing the code: it checks the class names, state names, styles wiring, missing files and token usage across markup, styles and scripts.',
    '- Check the syntax with `node --check <file>` for plain JS (or the project build/typecheck for TypeScript), and run the production build (`npm run build`). Read the console and failed requests of the page with `screenshot` when the work is visual.',
    '- The work is done when the compiler passes, `web_check` is clean and the page behaves in the browser — not when the code is typed.',
].join('\n');

/** The rules of the shared contract between markup, styles and scripts. */
export const WEB_CONSISTENCY_RULES = [
    '## Consistency — markup, styles and scripts speak one language',
    '',
    '### One name for one thing',
    '- **Classes.** Every class the markup uses has at least one rule in the stylesheets, or is documented as a JS-only hook. Every class the styles describe is used by the markup or by a script (a class only a script adds is valid when the script names it). Both directions are checked by `web_check`.',
    '- **Ids.** Unique on the page. An id that is a target of a link (`href="#about"` → `id="about"`) is an anchor and needs no style rule; any other id used as a selector has a rule.',
    '- **States.** One list of states, the same in the three files: markup attributes (`hidden`, `data-state`, `aria-expanded`, `data-*` hooks), styles selectors (`[hidden]`, `[data-state="open"]`, `[aria-expanded="true"]`, `:hover`, `:focus-visible`, `:active`, `:disabled`), script toggles exactly those. Add a state to the contract before any side uses it.',
    '- **Tokens.** A custom property is defined once (in `:root` of the tokens file or a component scope) and used everywhere by that name; a `var(--name)` with no definition is an error (`web_check` reports it). Do not duplicate a colour or a spacing value as a raw number in another file.',
    '- **Attributes and assets.** The ids the scripts look up and the `aria-controls`/`href="#..."` targets exist in the markup. Every local `src`/`href` of the page and every `url(...)` of the stylesheet exists on disk (or is a data/http URL).',
    '',
    '### One wiring of the styles',
    '- A bundler project: the entry script imports the entry stylesheet; the page does not link `.scss`/`.sass`/`.less` or the build artifact; the build output contains the CSS. A plain project: the page links the compiled CSS and the script does not import SCSS. `web_check` reads `vite.config.*`/`package.json` and reports a mismatch with the exact fix.',
    '- Every `@use`/`@forward` of a Sass file points to a file that exists on disk or a package in `node_modules`; a missing partial is an error, not a build-time surprise for the user.',
    '- The class names in the markup and in the styles are compared by name: after renaming a class in the markup, rename its rule in the styles and its references in the scripts in the same change, then run `web_check`. A class left only in the styles is a rule that dresses nothing.',
    '',
    '### The page frame and the layout contract',
    '- The canvas `.page` exists in the markup and is styled; the frame tokens (`--real-page-width`, `--zoom`) are declared with `@property` and used as the contract says; the narrow layout reflows instead of scaling the whole page.',
    '- At the design width the zones keep the sizes of the reference (measure with the browser when the task has a reference image); on mobile there is no horizontal scroll and the order of the zones follows the design.',
    '- One scrollbar on the document, no horizontal overflow; images keep their ratio; text columns stay readable.',
    '',
    '### How to work without waiting',
    '- There is no other role that will finish the contract for you: write the names you need into the markup/styles/scripts together, or take them from the brief and the existing files.',
    '- If a file the step mentions is missing, write the file that the task names; do not stop because the neighbouring file is not there yet — use the contract names and say in the report what was assumed.',
    '- After any change run `web_check`. Fix every error before you report. Warnings about unused classes or tokens are real unless the class/token is set dynamically by a script (then name the script file in the report).',
].join('\n');

/** The whole standard, by kind. */
export const WEB_RULES = Object.freeze({
    setup: WEB_SETUP_RULES,
    markup: WEB_MARKUP_RULES,
    styles: WEB_STYLE_RULES,
    code: WEB_CODE_RULES,
    consistency: WEB_CONSISTENCY_RULES,
});

/**
 * Canonical kinds from a list of names, aliases and values.
 * @param {string|string[]|null|undefined} kinds
 * @returns {string[]} the canonical kinds (`all` expands to every kind)
 * @exports
 * @ai.hint pure
 */
export function webRuleKinds(kinds = null) {
    const raw = Array.isArray(kinds)
        ? kinds
        : typeof kinds === 'string'
            ? kinds.split(/[\s,]+/)
            : [];
    const out = [];
    for (const item of raw) {
        const key = KIND_ALIASES[String(item ?? '').trim().toLowerCase()];
        if (!key) continue;
        const list = key === 'all' ? [...WEB_RULE_KINDS] : [key];
        for (const kind of list) if (!out.includes(kind)) out.push(kind);
    }
    return out.length ? out : [...WEB_RULE_KINDS];
}

/**
 * The text of the web standard for the named kinds.
 * @param {string|string[]|null} [kinds] `setup`, `markup`, `styles`, `code`, `consistency`, `all`
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function webRulesText(kinds = null) {
    const list = webRuleKinds(kinds);
    const titles = {
        setup: 'Setup — the environment, the structure and the wiring',
        markup: 'Markup — the DOM and the HTML',
        styles: 'Styles — the CSS and SCSS craft',
        code: 'Code — the scripts and the modules',
        consistency: 'Consistency — markup, styles and scripts speak one language',
    };
    const parts = [
        '# The web work standard',
        'These rules are binding for every file of a web project. Read the part that fits the file you are about to write, follow it, and verify with `web_check`.',
        '',
        WEB_CORE_RULES,
    ];
    for (const kind of list) {
        parts.push('', `<!-- part: ${kind} — ${titles[kind]} -->`, WEB_RULES[kind]);
    }
    return parts.join('\n');
}

/** The short brief that travels in the instructions of a run. */
export const WEB_BRIEF = [
    '### Web work — the short rules',
    '- The class names, the ids, the data attributes, the state names and the design tokens are one contract shared by markup, styles and scripts. Name once, use the same name everywhere, never rename another file\'s name.',
    '- Order: markup → styles → scripts unless the task says otherwise. Write markup with semantic HTML, `alt`/labels/ARIA where needed, and the class hooks the styles will dress.',
    '- Styles: tokens once in one file, cascade layers, native nesting, logical properties, container queries, `rem`/`px`/`clamp()`/`dvh`, one document scrollbar, `prefers-reduced-motion` branch, `:focus-visible` ring on every control. No raw magic values when a token exists.',
    '- Wiring: a bundler project imports the entry stylesheet from the entry script (`import \'./styles.scss\';`) and has NO `<link rel="stylesheet">` to SCSS (a link breaks the styles silently); a plain project links the compiled CSS and does not import SCSS. Every `@use` target and every asset the page references must exist on disk.',
    '- Reference pictures: an element of the reference (hero artwork, badge, logo, cut-out, vector) is derived from THAT reference with `ai_image`/`ai_measure` — crop the box, `background <crop> --subject "<object>" --trim` for a clean subject or `edit <crop> "<what to remove and where>" --background transparent --image-model <google/gemini-nano-banana-3 or bytedance-seed/seedream-5-5>` when the crop holds overlapping objects/lettering, `vectorize` for a shape — and checked with `view_image`. The local `alpha` contour/flat/key modes are for flat backgrounds only; do not loop on them. Never substitute an old asset of the shared library for a reference-derived element, and never use an untrimmed copy.',
    '- Scripts: the entry imports the stylesheet and the modules; one responsibility per module; the script toggles exactly the state attributes/classes the markup writes and the styles dress; Escape/outside-click/focus handling for disclosures; no duplicate listeners; no console errors.',
    '- No placeholders, no `TODO`, no empty handlers. Finish every file you name.',
    '- Verify: compile the styles and the build, run the consistency check, fix its errors, and look at the page in the browser before reporting done.',
].join('\n');

/** The words of a task that mean the work is about a web front end. */
const WEB_TASK = /\b(?:html5?|css|scss|sass|less|dom|svg|landing|web\s?page|webpage|frontend|front-end|markup|responsive|layout|stylesheet|style\s?sheet|vite|tailwind|jsx|tsx|vue|svelte|component|hero|navbar|header|footer|modal|dialog|form|button|menu|dropdown)\b|вёрстк|верстк|стил[ияеь]|разметк|лендинг|лэндинг|страниц|сайт|адаптив|мобильн|компонент|меню|форм[аыу]|кнопк/i;

/** The package markers of a web front end. */
const WEB_PACKAGE = /"(?:vite|sass|less|tailwindcss|astro|next|react|react-dom|vue|svelte|@sveltejs\/vite-plugin-svelte|@vitejs\/plugin-(?:react|vue|svelte))"\s*:|"scripts"\s*:\s*\{[^}]*"(?:dev|build|preview)"\s*:\s*"(?:vite|[^"]*(?:vite|astro|next|svelte|vue)[^"]*)"/i;

/** The file markers of a web front end. */
const WEB_FILE = /\.(?:html?|scss|sass|less|css)$/i;

/**
 * Whether the project (or the task, when the project card is empty) is web work.
 * @param {object|null} card the card of the workspace (`scanWorkspace`)
 * @param {string} [task] the task text
 * @returns {boolean}
 * @exports
 * @ai.hint pure
 */
export function isWebProject(card = null, task = '') {
    const kind = String(card?.kind ?? '').trim().toLowerCase();
    if (kind === 'frontend' || kind === 'node-frontend' || kind === 'wordpress' || kind.startsWith('wordpress-')) return true;
    if (card?.indexHtml) return true;
    if (Array.isArray(card?.files) && card.files.some((file) => WEB_FILE.test(String(file?.path ?? '')))) return true;
    if (typeof card?.packageText === 'string' && WEB_PACKAGE.test(card.packageText)) return true;
    if (Array.isArray(card?.folders) && card.folders.some((name) => /^(?:src|assets|public)$/i.test(String(name ?? '')))) {
        if (WEB_FILE.test(String(task ?? ''))) return true;
    }
    return WEB_TASK.test(String(task ?? ''));
}

/**
 * The web note of a run: the short brief plus the hints about the tools that are really
 * published in this run. An empty string when the work is not web work.
 *
 * @param {{ tools?: string[], card?: object|null, task?: string }} [options]
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function webWorkNote({ tools = [], card = null, task = '' } = {}) {
    if (!isWebProject(card, task)) return '';
    const list = Array.isArray(tools) ? tools.map(String) : [];
    const has = (name) => list.includes(name);
    const hints = [];
    if (has('web_rules')) {
        hints.push('- Before writing a file, call `web_rules` with the part that fits it: `setup`, `markup`, `styles`, `code`, `consistency` (or `all`) and follow the rules of that part.');
    }
    if (has('web_guidance')) {
        hints.push('- Before writing a dialog, form, table, animation, scroll or layout, call `web_guidance` with a short query (for example `light dismiss dialog`, `responsive data table`) and read the matching guide with `ids`; the guides ship with the server (offline).');
    }
    if (has('web_setup')) {
        hints.push('- Use `web_setup` to scaffold a missing web skeleton, add the style compiler and check readiness; it never overwrites existing files. Use `run_command` with the project package manager to install dependencies, and `npm run build` to verify the build (never `npm run dev` in `run_command`).');
    }
    if (has('web_check')) {
        hints.push('- After changing markup, styles or scripts, call `web_check`. Fix every error it reports (orphan/unused classes, missing partials, wrong styles wiring, missing assets, undefined tokens) before you report done.');
    }
    if (has('screenshot')) {
        hints.push('- Look at the finished page with `screenshot` (and `view_image` if the task has a reference picture): a layout that compiles can still be broken.');
    }
    if (has('ai_image')) {
        hints.push('- Pictures and icons of the page go through `ai_image`: read the flags first (`ai_image` with command `help` and args `["edit"]`, `["background"]`, `["crop"]`, `["trim"]`, `["vectorize"]` …), name the output with `--out`, and look at the result with `view_image`. For an element of the reference picture: crop the box from the reference; for a crop with overlapping objects or lettering use `edit` with a prompt that names exactly what has to go and where it is, `--background transparent` and a model with native alpha (`ai-image edit <crop> "remove background from image and chess piece from left-top corner" --background transparent --image-model google/gemini-nano-banana-3 --out <file.png>`, or `bytedance-seed/seedream-5-5`); trim the transparent margins and check the result. The local `alpha` contour/flat/key modes are for flat backgrounds only — do not loop on them; after one failed cut-out switch to `edit` with an explicit prompt and do not repeat the same command. Never use an old asset of the shared library instead of a reference-derived element.');
    }
    if (has('asset_search') || has('asset_use')) {
        hints.push('- The shared asset library (`~/.ai-assets`) is shared across projects: use `asset_search`/`asset_use` only for generic reusable icons or illustrations, check the source and look at the asset before using it, copy it into the project, and never use it instead of artwork cut from the reference of this task.');
    }
    const lines = ['# Web project', 'This task works on a web front end; the following rules are binding.', '', WEB_BRIEF];
    if (hints.length) lines.push('', '### Tools of the web work', ...hints);
    return lines.join('\n');
}
