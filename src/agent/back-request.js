/**
 * @file src/agent/back-request.js
 * @module agent/back-request
 * @purpose The phased write flow of the agent: the write gate (`write_ready` / `ready_write`)
 *          and the back request — the role names a file and what it must contain, the
 *          server asks the model in a narrow request and writes the result to the disk.
 *
 *   Writing is the most expensive part of the work: the whole dialog, every read and every
 *   tool output sit in the request of the write turn. The narrow request for one file costs
 *   a fraction of that, and the text of the file never passes through the context of the
 *   main agent — it goes from the model straight to the disk.
 *
 *   The gate is also the phase boundary: before the gate the model inspects the project
 *   with the read tools; the gate opens the writing tools for the next turn and brings the
 *   craft of the write and the guides of the purpose at the moment of writing.
 *
 *   The patch mode: when the file already exists the model answers with hunks
 *   (`@@ 12-18 @@` and the new text of the lines), the server applies them to the file and
 *   writes the result. The rest of the file is never sent and never rewritten.
 *
 * @depends node:fs/promises, openai/responses, fs/file-state, agent/access, agent/web,
 *          agent/guidance
 * @usedBy server/agent
 * @exports WRITE_READY_NAME, WRITE_READY_NAMES, WRITE_READY_SPEC, BACK_REQUEST_LIMIT,
 *          WRITE_CRAFT, backRequestOf, howOf, languageOf, contentOf, regionOf,
 *          existingText, backRequestInstructions, backRequestInput, writeCraftText,
 *          purposeGuides, purposeBlock, runBackRequest, backRequestAnswer,
 *          strongerModelFor, hardnessOfWrite, writeModelFor, writeContextOf
 * @ai.tags agent, write, gate, back-request
 * @ai.hint io
 */

import { readFile } from 'node:fs/promises';
import { parseResponse, textPart } from '@u2ai/shared/openai-responses';
import { applyHunks, hasHunkHeaders, hunksOf, fragmentOf, stateBlock } from '@u2ai/shared/fs-file-state';
import { isExceptionalModel, writeBudgetFor } from '@u2ai/shared/model';
import { resolveModelRef, familyLadder } from '@u2ai/shared/model-refs';
import { resolveInside } from './access.js';
import { webRulesText } from './web.js';
import { searchGuides, readGuide } from './guidance.js';
import { collectWriteContext } from './write-context.js';

/** The name of the write gate tool. */
export const WRITE_READY_NAME = 'write_ready';

/** The names the write gate answers to (the alias is the same gate). */
export const WRITE_READY_NAMES = Object.freeze([WRITE_READY_NAME, 'ready_write']);

/** How many back requests one run may make. */
export const BACK_REQUEST_LIMIT = 3;

/** The largest file the server keeps in memory to apply a patch to. */
const BASE_LIMIT = 8 * 1024 * 1024;

/** The ceiling of a piece of the file that goes to the model under a patch. */
const REGION_LIMIT = 24 * 1024;

/** How many lines around the changed place go into the piece. */
const REGION_CONTEXT = 12;

/** The largest guide text that goes into the narrow request. */
const GUIDE_LIMIT = 4200;

/**
 * The specification of the write gate tool, as the model sees it.
 * It is not in the catalog of the server: it exists only in a run whose write gate is
 * armed, and it is handled by the agent itself.
 * @type {Readonly<object>}
 * @exports
 */
export const WRITE_READY_SPEC = Object.freeze({
    type: 'function',
    name: WRITE_READY_NAME,
    description: 'WRITE GATE — not delegation. Call this exact tool name (alias `ready_write`) after the inspection to unlock your own file-writing and action tools on the next turn. It writes no files by itself and starts no other agent. '
        + 'You may name `outputTokens`: how many output tokens the write is expected to take — it sizes the budget of the write. '
        + 'You may name `purpose`: what this write is for, in your own words ("a dialog that pairs a device", "a card grid of the home screen") — the run brings the standards of that purpose with the write. '
        + 'You may name `path` and `prompt` together and the run writes that file for you in a narrow request without tools: a new file is written whole; an existing file is patched (only the changed lines are answered and applied to the rest of the file, which is sent to the model as numbered lines). '
        + 'Use `how: "patch"` with `from` and `to` when only a part of an existing file changes and you know the lines: the server shows the model that region only. The answer format of a patch is `@@ from-to @@` followed by the new text of those lines, or a standard unified diff. '
        + 'For a hard file (a complex stylesheet or component, a large file, a rewrite) pass `model: "stronger"` — the write is then answered by the stronger model of the family of the run model (for example the next GPT for a GPT run), or name a concrete model id for that one write. '
        + 'Pass `context` with what the writer must know about this file (where it is used, which neighbours it must match, what the task needs); the server also adds the task, the current plan step, the project rules and the related files by itself.',
    parameters: {
        type: 'object',
        properties: {
            outputTokens: {
                type: 'integer',
                description: 'The estimate of the size of the write, in output tokens. Leave it out if you do not know: the write then gets the whole budget.',
            },
            purpose: {
                type: 'string',
                description: 'What this write is for, in a few words: the purpose of the file, not its name. The run answers with the standards and the guides of this purpose.',
            },
            path: {
                type: 'string',
                description: 'The path of one file of the project, relative to the root. Name it together with `prompt` and the run writes that file for you.',
            },
            prompt: {
                type: 'string',
                description: 'What the file must contain, in your own words: the task of this file, the rules it must follow and what it has to do. The run asks the model for the text of the file and writes it on the disk under that path.',
            },
            how: {
                type: 'string',
                description: 'How the write will be done: `whole` for a new file, `patch` for an existing file. A new file is always written whole; an existing file is always patched.',
            },
            from: {
                type: 'integer',
                description: 'The first line of the existing file that changes, when you know it. The server sends the model that place of the file, not the whole file.',
            },
            to: {
                type: 'integer',
                description: 'The last line of the existing file that changes, when you know it. Name it together with `from`.',
            },
            model: {
                type: 'string',
                description: 'The model for this one narrow write: `stronger` asks the stronger model of the family of the run model (for a complex stylesheet, component or a large file), or a concrete model id; leave it out to keep the model of the run. The server also picks the stronger model by itself for a hard write (config `write.escalate`).',
            },
            context: {
                type: 'string',
                description: 'What the narrow writer must know about this write and cannot see in the file: where the file is used, which neighbours or tokens it must match, what the task needs. The server adds the task, the plan step, the project rules and the related files by itself.',
            },
        },
        required: [],
        additionalProperties: false,
    },
    category: 'write',
    risk: 'low',
});

/** The rule of the write gate that goes into the instructions of a gated run. */
export const WRITE_GATE_NOTE = [
    '## The write gate',
    'Before writing files or running commands, inspect the project with the read tools. When you are ready to act, call `write_ready` (alias `ready_write`) — alone or together with your reads; it opens the writing and command tools for your next turn.',
    'The cheapest way to write a file is a back request: call `write_ready` with `path` and `prompt` (and `purpose`, `outputTokens`, `context`; `how: "patch"` with `from`/`to` when the file exists and only a part changes) — the server asks the model for the text of the file in a narrow request without tools, applies it and writes it to the disk, and answers with the new state of the file (or the unchanged file and the reason when it failed). The text of the file never passes through your context. A new file is written whole; an existing file is patched: the model answers with `@@ from-to @@` line ranges (or a unified diff), never with the whole file. For a hard write name `model: "stronger"` (or a concrete model id) — the write is answered by the stronger model of the family of the run model; the server also picks it itself for a complex file when `write.escalate` is on. Put what the writer must know about the place in `context`.',
    'After the gate is open, write the remaining files in one turn (several calls together), then verify the result (build, checks, the page in the browser).',
].join('\n');

/** The short craft of the write that comes to the model when the gate opens. */
export const WRITE_CRAFT = [
    '## How to write',
    '- **The files are yours to write.** Writing, patching and formatting the ordinary files of the project is the work you were given: do it, do not ask for permission.',
    '- **Back requests are for whole new files and for patches of existing ones.** A new file (`path` + `prompt`) is written whole. An existing file is patched: pass `how: "patch"` with `from`/`to` of the place (or read the numbered lines yourself) — the model gets that region of the file and answers with `@@ from-to @@` and the changed lines. If a patch fails, read the exact lines of the file and use `replace_in_file` — never replace a whole existing file with a fragment.',
    '- **A hard write gets a stronger model.** For a complex stylesheet, a component or a large file, pass `model: "stronger"` (or the id of a concrete model) with the back request: that one narrow write is answered by the stronger model of the family of the run model, with the same task and the same context; the rest of the run stays on its model. The server also escalates by itself for a hard file. Put in `context` what the writer must know about the place (its neighbours, tokens and callers).',
    '- **Write the remaining files in one turn.** Several `write_file` / `replace_in_file` calls in one turn are allowed and cheaper than one turn per file.',
    '- **The file is finished.** No placeholder, no "the rest is left as an exercise", no empty function that only repeats its comment, no TODO. A file that cannot be finished is not written: say in the report what is missing.',
    '- **Change only what has to change.** Never rewrite a whole file to change one line: use `replace_in_file`, or a back request with `how: "patch"` and the lines of the place.',
    '- **A failed write is a reason to reconsider, not to abandon.** If the write check refuses the text or a patch does not fit, read the failure and the state of the file in the answer, fix the cause and try a different way (the exact lines, a smaller patch, `write_file` or `replace_in_file`). Do not stop the task because one write failed.',
    '- **Compressed and encoded files.** A `.gz`/`.svgz`, `.br`, `.bz`/`.bz2` or `.zip` is read with `read_archive` and written with `write_archive` (it is unpacked and packed back). Inline base64/data URLs are read with `read_base64` and changed with `edit_base64`; `decode_text` decodes URI/URL/base64/hex/HTML entities.',
    '- **Keep the style of the project:** its naming, its formatting, its module format, its comments. Read the existing files you change before you write.',
    '- **Web files follow the web standard:** markup is semantic and accessible, styles use the tokens and the cascade layers of the project, scripts are modules of the browser. Run `web_check` after changing markup, styles or scripts.',
    '- **Verify before you report done:** the build, the checks, the page in the browser. The files on the disk are the truth.',
].join('\n');

/**
 * The fields of a back request that the write gate knows.
 * @type {ReadonlyArray<string>}
 */
export const BACK_REQUEST_FIELDS = Object.freeze(['prompt', 'path', 'purpose', 'outputTokens', 'from', 'to', 'model', 'context']);

/**
 * What the model said at the write gate.
 *
 * The gate is the intent: the model says what it is going to write, and how. A back
 * request is a request: "here is the file, here is what it must contain". Without both a
 * path and a prompt there is no request, and the gate only opens.
 *
 * `model` names the model of this one narrow write: the word `stronger` (the stronger
 * model of the family of the run model), or a concrete model id. `context` is what the
 * writer must know about the place and cannot see in the file itself.
 *
 * @param {object} [arguments_] the arguments of the call
 * @returns {{ prompt: string, path: string, purpose: string, how: string, estimate: number|null,
 *   from: number, to: number, model: string, context: string, stronger: boolean, wanted: boolean }}
 * @exports
 * @ai.hint pure
 */
export function backRequestOf(arguments_ = null) {
    const args = arguments_ && typeof arguments_ === 'object' ? arguments_ : {};
    const prompt = String(args?.prompt ?? '').trim();
    const path = String(args?.path ?? '').trim();
    const purpose = String(args?.purpose ?? '').trim();
    const how = String(args?.how ?? '').trim();
    const raw = Number(args?.outputTokens);
    const estimate = Number.isFinite(raw) && raw > 0 ? raw : null;
    const from = Number.isSafeInteger(Number(args?.from)) && Number(args.from) > 0 ? Number(args.from) : 0;
    const to = Number.isSafeInteger(Number(args?.to)) && Number(args.to) >= from ? Number(args.to) : 0;
    const model = String(args?.model ?? '').trim();
    const context = String(args?.context ?? '').trim();
    const stronger = /^(?:stronger|strong|best|hard|senior|escalate|повыше|сильнее)$/i.test(model);
    return {
        prompt, path, purpose, how, estimate, from, to,
        model: stronger ? '' : model,
        context,
        stronger,
        wanted: Boolean(prompt && path),
    };
}

/**
 * How the write will be done: the mode and the text.
 *
 * @param {string} how what the model said
 * @returns {{ mode: 'whole'|'patch', text: string }}
 * @exports
 * @ai.hint pure
 */
export function howOf(how = '') {
    const said = String(how ?? '').trim();
    if (/^(patch|правка|патч|кусок|часть)/i.test(said)) {
        return { mode: 'patch', text: said };
    }
    return { mode: 'whole', text: said };
}

/**
 * The language of a file by its extension.
 * @param {string} rel the path of the file
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function languageOf(rel = '') {
    const name = String(rel ?? '').trim().toLowerCase();
    const ext = name.slice(name.lastIndexOf('.') + 1);
    const known = {
        html: 'html', htm: 'html', css: 'css', scss: 'scss', sass: 'sass', less: 'less',
        js: 'js', mjs: 'js', cjs: 'js', jsx: 'jsx', ts: 'ts', tsx: 'tsx', json: 'json',
        md: 'md', svg: 'svg', vue: 'vue', svelte: 'svelte', yaml: 'yaml', yml: 'yaml',
        php: 'php', xml: 'xml', txt: 'txt',
    };
    return known[ext] ?? ext ?? '';
}

/**
 * The text of the file from the answer of the model.
 *
 * The answer is not required to be JSON: the server decides what came. A JSON object
 * with a `content`/`file`/`text`/`code` field gives that field; a fenced block gives its
 * body; a plain text gives itself.
 *
 * @param {object} answer the parsed answer of the model
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function contentOf(answer = null) {
    const raw = String(answer?.text ?? '');
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('{')) {
        try {
            const parsed = JSON.parse(trimmed);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                for (const key of ['content', 'file', 'text', 'code']) {
                    const value = parsed[key];
                    if (typeof value === 'string' && value.trim()) return value;
                }
            }
        } catch {
            // Not JSON: the answer goes as text.
        }
    }
    const fence = /```[a-z0-9+#-]*\s*\n([\s\S]*?)```/i.exec(trimmed);
    if (fence) return fence[1].replace(/\n+$/, '');
    return raw;
}

/**
 * The part of the file that the server sends to the model for a patch.
 *
 * @param {string} text the whole text of the file
 * @param {{ from?: number, to?: number, budget?: number, around?: number }} [options]
 * @returns {{ from: number, to: number, total: number, lines: string[], whole: boolean, cut: boolean }}
 * @exports
 * @ai.hint pure
 */
export function regionOf(text, { from = 0, to = 0, budget = REGION_LIMIT, around = REGION_CONTEXT } = {}) {
    const all = String(text ?? '').split(/\r?\n/);
    const total = all.length;
    const limit = Math.max(512, Number(budget) || REGION_LIMIT);
    const pad = Math.max(0, Number(around) || 0);
    const askedFrom = Number.isSafeInteger(from) && from > 0 ? from : 0;
    const askedTo = Number.isSafeInteger(to) && to >= askedFrom ? to : 0;
    if (askedFrom > 0) {
        const anchor = Math.min(askedFrom, total);
        const first = Math.max(1, anchor - pad);
        const last = Math.min(total, Math.max(anchor, askedTo) + pad);
        return { from: first, to: last, total, lines: all.slice(first - 1, last), whole: false, cut: false };
    }
    const bytes = Buffer.byteLength(all.join('\n'), 'utf8');
    if (bytes <= limit) {
        return { from: 1, to: total, total, lines: all, whole: true, cut: false };
    }
    let kept = all;
    let size = bytes;
    while (size > limit && kept.length > 1) {
        kept = kept.slice(0, Math.max(1, Math.floor(kept.length * (limit / size) * 0.9)));
        size = Buffer.byteLength(kept.join('\n'), 'utf8');
    }
    return { from: 1, to: kept.length, total, lines: kept, whole: false, cut: true };
}

/**
 * The current text of the file, when the file exists.
 *
 * @param {string} root the root of the project
 * @param {string} path the path of the file
 * @returns {Promise<string>} the text, or an empty string when the file does not exist
 * @exports
 * @ai.hint io
 */
export async function existingText(root, path = '') {
    const rel = String(path ?? '').trim();
    if (!rel) return '';
    try {
        const { abs } = await resolveInside(root, rel, { allowRoot: false });
        const bytes = await readFile(abs);
        if (bytes.length > BASE_LIMIT) return '';
        // The whole text: a patch is applied to this copy and written back, so a cut copy
        // would cut the file. The model receives only the region of it (see `regionOf`).
        return bytes.toString('utf8');
    } catch {
        // The file is not there yet: a normal case, not a failure.
        return '';
    }
}

/**
 * The bare name of a model: the id without the vendor prefix (`openai/gpt-6.2-sol` →
 * `gpt-6.2-sol`). A gateway may serve a model under its bare name while another serves
 * it prefixed; the family of the house names the prefixed form.
 * @param {string} model
 * @returns {string}
 * @ai.hint pure
 */
function bareModel(model) {
    const text = String(model ?? '').trim();
    const cut = text.indexOf('/');
    return cut >= 0 ? text.slice(cut + 1) : text;
}

/**
 * Put a model of the family in the naming style of the run model.
 *
 * The family of the house names `openai/gpt-6.1-terra` and `openai/gpt-6.2-sol`; a gateway
 * like epicai serves the bare names (`gpt-6.1-terra`, `gpt-6.2-sol`). The stronger model
 * is named the way the run model is named on the host of the run.
 * @param {string} runModel the model of the run
 * @param {string} candidate the member of the family
 * @returns {string}
 * @ai.hint pure
 */
function inStyleOf(runModel, candidate) {
    const run = String(runModel ?? '').trim();
    const next = String(candidate ?? '').trim();
    if (!run || !next) return next;
    const runBare = bareModel(run);
    const nextBare = bareModel(next);
    if (run === runBare) return nextBare;
    const vendor = run.slice(0, run.indexOf('/'));
    return next.includes('/') ? next : `${vendor}/${nextBare}`;
}

/**
 * The stronger model of the family of the run model: the next member of the family after
 * it (`openai/gpt-6.1-terra` → `openai/gpt-6.2-sol`). The `write.model` of the config wins
 * when it is set.
 *
 * @param {string|null} runModel the model of the run
 * @param {object|null} [config]
 * @param {{ effort?: string|null }} [options]
 * @returns {string|null} the stronger model, or null when the family has no next member
 * @exports
 * @ai.hint pure
 */
export function strongerModelFor(runModel, config = null, { effort = null } = {}) {
    const configured = config?.write?.model;
    if (typeof configured === 'string' && configured.trim()) {
        return resolveModelRef(configured.trim(), config, { effort }) ?? configured.trim();
    }
    const run = String(runModel ?? '').trim();
    if (!run) return null;
    const families = config?.modelFamilies;
    if (families && typeof families === 'object') {
        const wantedBare = bareModel(run);
        for (const list of Object.values(families)) {
            if (!Array.isArray(list)) continue;
            const members = list.map((item) => String(item ?? '').trim()).filter(Boolean);
            const at = members.findIndex((item) => item === run || bareModel(item) === wantedBare);
            if (at < 0) continue;
            // The exceptional model is not the next rung of the ordinary escalation: a
            // hard write stays inside the family until a caller names Astra explicitly.
            const next = members.slice(at + 1).find((item) => !isExceptionalModel(item));
            if (!next) continue;
            return inStyleOf(run, next);
        }
    }
    const ladder = familyLadder(config, run);
    if (ladder.length) return inStyleOf(run, ladder.find((item) => !isExceptionalModel(item)) ?? '');
    return null;
}

/**
 * Whether a write looks hard enough for the stronger model: a file of one of the
 * `complexKinds` that is long enough, or a prompt/purpose in the words of complexity.
 *
 * @param {{ path?: string, prompt?: string, purpose?: string, current?: string, lines?: number|null,
 *           config?: object|null }} request
 * @returns {{ hard: boolean, reason: string }}
 * @exports
 * @ai.hint pure
 */
export function hardnessOfWrite({ path = '', prompt = '', purpose = '', current = '', lines = null, config = null } = {}) {
    const write = config?.write ?? {};
    const ext = String(path ?? '').trim().toLowerCase().split('.').pop() ?? '';
    const kinds = Array.isArray(write.complexKinds) ? write.complexKinds.map((item) => String(item).toLowerCase()) : [];
    const count = Number.isSafeInteger(lines) && lines >= 0 ? lines : String(current ?? '').split(/\r?\n/).length;
    const minLines = Number.isSafeInteger(write.complexLines) && write.complexLines > 0 ? write.complexLines : 80;
    const text = `${purpose ?? ''} ${prompt ?? ''}`.toLowerCase();
    const words = Array.isArray(write.complexWords) ? write.complexWords.map((item) => String(item).toLowerCase()).filter(Boolean) : [];
    const hit = words.find((word) => text.includes(word));
    if (kinds.includes(ext) && count >= minLines) {
        return { hard: true, reason: `a long ${ext} file (${count} lines)` };
    }
    if (hit) {
        return { hard: true, reason: `the task names «${hit}»` };
    }
    if (count >= Math.max(minLines * 2, 1) && kinds.includes(ext)) {
        return { hard: true, reason: `a long ${ext} file (${count} lines)` };
    }
    return { hard: false, reason: '' };
}

/**
 * The model of one back request: the model the main agent named, or the stronger model of
 * the family when the agent asked for `stronger` or when the write is hard and the config
 * escalates. The run model stays the fallback.
 *
 * @param {{ runModel?: string|null, requested?: string, stronger?: boolean, path?: string,
 *           prompt?: string, purpose?: string, current?: string, lines?: number|null,
 *           config?: object|null, effort?: string|null }} request
 * @returns {{ model: string|null, escalated: boolean, reason: string }}
 * @exports
 * @ai.hint pure
 */
export function writeModelFor({
    runModel = null,
    requested = '',
    stronger = false,
    path = '',
    prompt = '',
    purpose = '',
    current = '',
    lines = null,
    config = null,
    effort = null,
} = {}) {
    const run = String(runModel ?? '').trim() || null;
    const named = String(requested ?? '').trim();
    if (named) {
        const resolved = resolveModelRef(named, config, { effort }) ?? named;
        return { model: resolved, escalated: Boolean(run && resolved !== run), reason: 'named by the main agent' };
    }
    const write = config?.write ?? {};
    if (stronger) {
        const next = strongerModelFor(run, config, { effort });
        if (next) return { model: next, escalated: Boolean(run && next !== run), reason: 'stronger asked by the main agent' };
        return { model: run, escalated: false, reason: 'no stronger model in the family' };
    }
    if (write.escalate === false) {
        return { model: run, escalated: false, reason: '' };
    }
    const hard = hardnessOfWrite({ path, prompt, purpose, current, lines, config });
    if (!hard.hard) {
        return { model: run, escalated: false, reason: '' };
    }
    const next = strongerModelFor(run, config, { effort });
    if (next && next !== run) {
        return { model: next, escalated: true, reason: hard.reason };
    }
    return { model: run, escalated: false, reason: hard.reason };
}

/**
 * The text of the context of one write: the task of the run, the plan step, the words of
 * the main agent, the rules of the project and the related files.
 *
 * @param {{ root?: string, rel?: string, task?: string, planStep?: object|null, context?: string,
 *           config?: object|null, recentChanges?: string[]|null }} request
 * @returns {Promise<{ text: string, files: string[] }>}
 * @exports
 * @ai.hint io
 */
export async function writeContextOf({
    root = process.cwd(),
    rel = '',
    task = '',
    planStep = null,
    context = '',
    config = null,
    recentChanges = null,
} = {}) {
    if (config?.write?.context === false) {
        return { text: String(context ?? '').trim(), files: [] };
    }
    const gathered = await collectWriteContext({ root, rel, task, planStep, context, config });
    const changed = Array.isArray(recentChanges) ? recentChanges.filter(Boolean).slice(0, 12) : [];
    if (changed.length) {
        gathered.text += `\n\n## Files already changed in this run\n${changed.join('\n')}`;
    }
    return gathered;
}

/**
 * The instructions of the narrow request: write one file and answer with its text.
 *
 * @param {{ path?: string, kind?: string|null, craft?: string, guides?: string, mode?: string,
 *           from?: number, to?: number }} request
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function backRequestInstructions({ path = '', kind = null, craft = '', guides = '', mode = 'whole', from = 0, to = 0 } = {}) {
    const lines = [
        'You write one file of a project and answer with its whole text.',
        '',
        '- The answer **is** the text of the file: no preamble, no explanation, no markdown',
        '  fence around it, no note about what you did. The host writes the answer on the disk',
        '  under the exact path it gave you.',
    ];
    if (mode === 'patch') {
        lines.length = 0;
        lines.push(
            'You change part of one file of a project and answer with the changed part.',
            '',
            '- The answer is the **new text of the lines you replace** — nothing else:',
            '  no preamble, no explanation, no markdown fence around it.',
            '- Begin the answer with the range of the lines you replace: `@@ 12-18 @@`, and',
            '  then the new text of those lines. Several ranges are allowed: one `@@` header',
            '  per range, the ranges in the order of the file.',
            '- The line numbers are the numbers shown in the file above (the numbers of the',
            '  file, not of the piece). Replace a range with the complete new text of that',
            '  range; to add lines, include them in the new text of the range, and to delete',
            '  lines, answer with the header and no text under it.',
            '- A standard unified diff (`@@ -12,3 +12,4 @@` with ` `, `-` and `+` lines) is',
            '  accepted too: the lines marked ` ` and `-` must be the exact lines of the file.',
            '- The host applies the ranges to the file: the lines you did not name stay as',
            '  they are. Do not answer with the whole file — only with the changed lines.',
        );
        if (from > 0) {
            lines.push('', `- The lines to change are ${from}-${to || from}.`);
        }
    }
    if (path) lines.push('', `- The file is \`${path}\`${kind ? ` (${kind})` : ''}.`);
    if (craft) lines.push('', craft);
    if (guides) lines.push('', guides);
    return lines.join('\n');
}

/**
 * The input of the narrow request: the file, what it must contain, and what is there.
 *
 * @param {{ path?: string, prompt?: string, current?: string, mode?: string,
 *           from?: number, to?: number }} request
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function backRequestInput({ path = '', prompt = '', current = '', mode = 'whole', from = 0, to = 0, context = '' } = {}) {
    const lines = ['## The file', `- path: ${path}`];
    lines.push('', '## What the file must contain', prompt);
    if (context) {
        lines.push('', context);
    }
    if (current) {
        if (mode === 'patch') {
            const region = regionOf(current, { from, to });
            lines.push('', '## The file as it is now');
            if (region.cut) {
                lines.push('', `(the file is longer than this: it has ${region.total} lines, and only the lines ${region.from}-${region.to} are shown)`);
            } else if (!region.whole) {
                lines.push('', `(only the lines ${region.from}-${region.to} of ${region.total} are shown; the line numbers are the numbers of the file)`);
            }
            lines.push('', 'The lines of the file, with their numbers:');
            const width = String(region.to).length;
            lines.push('');
            lines.push(region.lines.map((line, index) => `${String(region.from + index).padStart(width)}| ${line}`).join('\n'));
        } else {
            lines.push('', '## The file as it is now');
            lines.push('', 'Change only what has to change.');
            lines.push('', current);
        }
    }
    return lines.join('\n');
}

/**
 * The craft of the write for a file: the rules of its kind.
 *
 * @param {{ path?: string }} [request]
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function writeCraftText({ path = '' } = {}) {
    const ext = String(path ?? '').trim().toLowerCase().split('.').pop() ?? '';
    const lines = [
        '## How to write the file',
        '- The file is complete and finished: no placeholder, no TODO, no empty handler that only repeats its comment.',
        '- Keep the style of the project: its naming, formatting, module format and comments.',
        '- The text is the file and nothing else: no markdown fence around the whole answer unless the file itself is markdown.',
    ];
    if (['html', 'htm', 'vue', 'svelte', 'jsx', 'tsx'].includes(ext)) {
        lines.push(
            '- Markup: semantic HTML5, one `<main>`, a heading tree without skipped levels, `alt` on every image, `<label for>` on every field, `aria-label` on controls without visible text, `:focus-visible` ring on every control.',
            '- The class names, ids, data attributes and states are the contract shared with the styles and the scripts: use the names the project uses.',
        );
    } else if (['css', 'scss', 'sass', 'less'].includes(ext)) {
        lines.push(
            '- Styles: use the tokens of the project (`var(--token)`), never raw magic values when a token exists; keep the cascade layers, native nesting and logical properties; `:focus-visible`, `@media (prefers-reduced-motion: reduce)`, container queries where they fit.',
            '- Write rules against the real classes, ids, data attributes and states of the markup: every class in the markup has a rule, every rule dresses a class that exists.',
        );
    } else if (['js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx'].includes(ext)) {
        lines.push(
            '- Code: browser modules, one responsibility per module, named exports, no Node.js APIs in a browser module (`node:fs`, `process`), no CommonJS `require`. Follow the project module format.',
            '- The script toggles exactly the state attributes/classes the markup writes and the styles dress (`hidden`, `aria-expanded`, `data-state`); keyboard and Escape handling for disclosures; no duplicate listeners.',
        );
    } else if (ext === 'json') {
        lines.push('- JSON: valid JSON, two-space indent, trailing newline, no comments.');
    }
    return lines.join('\n');
}

/** Map a file kind to the parts of the web standard. */
function ruleKindsFor(purpose = '', path = '') {
    const text = `${purpose} ${path}`.toLowerCase();
    const ext = String(path ?? '').toLowerCase().split('.').pop() ?? '';
    const kinds = new Set();
    if (/dialog|modal|form|markup|html|dom|page|structure|landing|a11y|accessib/.test(text) || ['html', 'htm', 'vue', 'svelte'].includes(ext)) kinds.add('markup');
    if (/style|css|scss|sass|less|theme|token|color|colour|typography|font|motion|animation|transition|layout|grid|flex|responsive|breakpoint/.test(text) || ['css', 'scss', 'sass', 'less'].includes(ext)) kinds.add('styles');
    if (/script|code|logic|module|javascript|typescript|state|store|js\b|ts\b|jsx|tsx/.test(text) || ['js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx'].includes(ext)) kinds.add('code');
    if (/setup|scaffold|project|vite|package|config|build/.test(text) || ['package.json'].includes(ext)) kinds.add('setup');
    if (/consisten|wiring|check/.test(text)) kinds.add('consistency');
    if (!kinds.size) kinds.add('consistency');
    return [...kinds];
}

/**
 * The guides of the purpose of the write: the parts of the web standard and the bundled
 * modern-web guides that answer the purpose.
 *
 * @param {string} [purpose]
 * @param {{ path?: string, limit?: number }} [options]
 * @returns {Promise<string>} the guides, or an empty string when nothing fits
 * @exports
 * @ai.hint io
 */
export async function purposeGuides(purpose = '', { path = '', limit = 2 } = {}) {
    const said = String(purpose ?? '').trim();
    const blocks = [];
    try {
        const kinds = ruleKindsFor(said, path);
        if (kinds.length) blocks.push(webRulesText(kinds));
    } catch {
        // The rules are a help; a failure to build them never breaks the write.
    }
    const query = `${said} ${path ? path.split(/[\\/]/).pop() ?? '' : ''}`.trim();
    if (query) {
        try {
            const found = await searchGuides(query, { limit: Math.max(1, Math.min(3, Number(limit) || 2)) });
            for (const item of found.slice(0, limit)) {
                const guide = await readGuide(item.id, { category: item.category });
                if (!guide?.text) continue;
                const body = guide.text.trim();
                blocks.push(`### ${guide.id} (${guide.category}) — ${guide.title}\n\n${body.length > GUIDE_LIMIT ? `${body.slice(0, GUIDE_LIMIT)}\n…` : body}`);
            }
        } catch {
            // The guides are offline; a broken index is not a failed write.
        }
    }
    return blocks.join('\n\n');
}

/**
 * The block of the purpose for the main model: what the write is for and its guides.
 *
 * @param {{ purpose?: string, guides?: string }} [request]
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function purposeBlock({ purpose = '', guides = '' } = {}) {
    const said = String(purpose ?? '').trim();
    const text = String(guides ?? '').trim();
    if (!said && !text) return '';
    const lines = [];
    if (said) lines.push(`## The purpose of this write\n${said}`);
    if (text) {
        lines.push('', '## The guides of this purpose', '', 'These are the standards that answer the purpose above. Follow them in this write.', '', text);
    }
    return lines.join('\n');
}

/**
 * Run a back request: the model writes one file in a narrow request without tools, the
 * server writes the answer to the disk through the given writer.
 *
 * @param {{ client?: object|null, config?: object|null, model?: string|null, effort?: string|null,
 *           path?: string, prompt?: string, purpose?: string, how?: string, estimate?: number|null,
 *           budget?: number|null, from?: number, to?: number, write?: Function|null, root?: string,
 *           current?: string|null, signal?: AbortSignal|null, notify?: Function|null,
 *           context?: string|null, task?: string|null, planStep?: object|null,
 *           recentChanges?: string[]|null }} request
 * @returns {Promise<{ ok: boolean, path: string, content: string, bytes: number, answer: string,
 *   error: string|null, mode: string, edits: Array<{ startLine: number, endLine: number, text: string }>|null,
 *   state: string, model: string|null, escalated: boolean, contextFiles: string[] }>}
 * @exports
 * @ai.hint io
 */
export async function runBackRequest({
    client = null,
    config = {},
    model = null,
    effort = null,
    path = '',
    prompt = '',
    purpose = '',
    how = '',
    estimate = null,
    budget = null,
    from = 0,
    to = 0,
    write = null,
    root = process.cwd(),
    current: currentText = null,
    signal = null,
    notify = null,
    context: extraContext = null,
    task = null,
    planStep = null,
    recentChanges = null,
    runModel = null,
} = {}) {
    const rel = String(path ?? '').trim();
    const ask = String(prompt ?? '').trim();
    const mode = howOf(how);
    const failed = (error, content = '', previous = '', edits = null) => ({
        ok: false,
        path: rel,
        content,
        bytes: Buffer.byteLength(content, 'utf8'),
        answer: '',
        error,
        mode: mode.mode,
        edits,
        state: previous
            ? stateBlock({
                path: rel,
                text: previous,
                ...(from > 0
                    ? {
                        fragment: fragmentOf(previous, {
                            from: Math.max(1, from - REGION_CONTEXT),
                            to: Math.max(from, to || from) + REGION_CONTEXT,
                        }),
                    }
                    : {}),
                title: 'The file as it is (unchanged)',
            })
            : '',
    });
    if (!rel || !ask) {
        return failed('The request names no file or no task.');
    }
    if (!client?.responses?.create) {
        return failed('This run has no client for the model.');
    }
    const said = String(purpose ?? '').trim();
    const guides = await purposeGuides(said, { path: rel });
    const craft = writeCraftText({ path: rel });
    const current = typeof currentText === 'string' ? currentText : await existingText(root, rel);
    const patch = Boolean(current) && (mode.mode === 'patch' || mode.mode === 'whole');
    // The region the model is shown: the whole file when it fits, the asked lines with
    // context, or the head of a big file. A hunk must stay in the shown lines: the model
    // must not rewrite lines it has not seen (it may read them with a range first).
    const region = patch ? regionOf(current, { from, to }) : null;
    // **The context of the write.** The writer sees the file and the prompt of the main
    // agent; the task, the plan step, the rules of the project and the related files come
    // with it, so a hard file is written against what the project really holds.
    const contextInfo = await writeContextOf({
        root,
        rel,
        task: typeof task === 'string' ? task : '',
        planStep,
        context: typeof extraContext === 'string' ? extraContext : '',
        config,
        recentChanges,
    });
    const contextFiles = Array.isArray(contextInfo?.files) ? contextInfo.files : [];
    const usedModel = model ?? null;
    const escalated = Boolean(usedModel && runModel && usedModel !== runModel);
    const finish = (result) => ({
        ...result,
        model: usedModel,
        escalated,
        contextFiles,
    });
    const failure = (error, content = '', previous = '', edits = null) =>
        finish(failed(error, content, previous, edits));
    const instructions = backRequestInstructions({
        path: rel,
        kind: languageOf(rel),
        craft,
        mode: patch ? 'patch' : 'whole',
        from,
        to,
        guides: guides ? `## The standards of this purpose\n\n${guides}` : '',
    });
    const input = backRequestInput({
        path: rel,
        prompt: ask,
        current,
        mode: patch ? 'patch' : 'whole',
        from,
        to,
        context: contextInfo.text,
    });
    let parsed;
    for (const stream of [false, true]) {
        let raw;
        try {
            raw = await client.responses.create({
            model: model ?? null,
            instructions,
            input: [{ role: 'user', content: [textPart(input)] }],
            tools: null,
            schema: null,
            effort,
            summary: null,
            // A narrow file-writing request needs file content, not the gateway's
            // nonstandard reasoning-text field, which strict providers may reject.
            includeReasoning: false,
            structuredOutputs: false,
            maxOutputTokens: Number.isSafeInteger(budget) && budget > 0
                ? budget
                : writeBudgetFor(model, config, null, estimate),
            verbosity: null,
            stream,
            signal,
            onEvent: notify ?? null,
            });
        } catch (error) {
            const message = String(error?.message ?? error ?? 'The host did not answer.');
            return failure(message, '', current);
        }
        parsed = parseResponse(raw);
        if (contentOf(parsed).trim() || parsed.refusal || parsed.error || signal?.aborted) break;
    }
    if (parsed?.status === 'incomplete' || parsed?.status === 'failed' || parsed?.error) {
        const detail = parsed.raw?.incomplete_details?.reason ?? parsed.error?.message ?? parsed.status;
        return failure(`The model response was not complete: ${detail}. No file was written.`, '', current);
    }
    const content = contentOf(parsed);
    if (!content.trim()) {
        const error = parsed.refusal ? `The model refused: ${parsed.refusal}` : 'The model answered with no text of the file.';
        return failure(error, '', current);
    }
    if (patch && !hasHunkHeaders(content)) {
        return failure('The patch has no explicit line ranges; the file was not changed. Answer with `@@ from-to @@` headers and the new text of those lines, or use `replace_in_file` after reading the file.', '', current);
    }
    const hunks = patch ? hunksOf(content) : null;
    if (hunks) {
        const total = String(current ?? '').split(/\r?\n/).length;
        const fileLines = String(current ?? '').split(/\r?\n/);
        const ordered = [...hunks].sort((a, b) => (a.from - b.from) || (a.to - b.to));
        for (let i = 0; i < ordered.length; i++) {
            const h = ordered[i];
            // An insertion (a unified diff with an old count of 0) has `to = from - 1`.
            const insertion = h.insert === true;
            const badRange = !Number.isSafeInteger(h.from) || !Number.isSafeInteger(h.to)
                || h.from < 1 || h.from > total + 1
                || (insertion ? h.to !== h.from - 1 : (h.to < h.from || h.to > total));
            if (badRange) {
                return failure(`The patch names the lines ${h.from}-${h.to}, but the file has ${total} lines; the file was not changed. Use the line numbers shown in the file.`, '', current);
            }
            if (region && (h.from < region.from || h.to > region.to) && !(insertion && h.from === region.to + 1)) {
                return failure(`The patch names the lines ${h.from}-${h.to}, but the model was shown only the lines ${region.from}-${region.to} of ${total}; the file was not changed. Pass \`from\`/\`to\` of the place to change, or read that part of the file first.`, '', current);
            }
            if (i > 0) {
                const prev = ordered[i - 1];
                const prevInsertion = prev.insert === true;
                const overlap = (h.from <= prev.to) || (insertion && prevInsertion && h.from === prev.from) || (prevInsertion && h.from === prev.from);
                if (overlap) {
                    return failure(`The patch has overlapping line ranges (${prev.from}-${prev.to} and ${h.from}-${h.to}); the file was not changed.`, '', current);
                }
            }
            if (Array.isArray(h.old) && h.old.length) {
                const actual = fileLines.slice(h.from - 1, h.from - 1 + h.old.length);
                if (actual.length !== h.old.length || actual.some((line, index) => line !== h.old[index])) {
                    return failure(`The patch does not fit the file at the lines ${h.from}-${h.from + h.old.length - 1}: the old lines differ from the file; the file was not changed. Use the current text of the file.`, '', current);
                }
            }
        }
    }
    const edits = hunks ? hunks.map((hunk) => ({ startLine: hunk.from, endLine: hunk.to, text: hunk.text })) : null;
    const text = patch ? applyHunks(current, hunks) : content;
    if (typeof write !== 'function') {
        return failure('The run has no writer for the file.', text, current, edits);
    }
    let answer = '';
    try {
        answer = String(await write(rel, text, { mode: patch ? 'patch' : mode.mode, edits }) ?? '');
    } catch (error) {
        return failure(String(error?.message ?? error ?? 'The file could not be written.'), text, current, edits);
    }
    const state = stateBlock({
        path: rel,
        text,
        ...(edits && edits.length
            ? {
                fragment: fragmentOf(text, {
                    from: Math.max(1, Math.min(...edits.map((edit) => edit.startLine)) - 4),
                    to: Math.max(...edits.map((edit) => edit.endLine)) + 4,
                }),
            }
            : {}),
        title: 'The file as it is now',
    });
    return {
        ok: true,
        path: rel,
        content: text,
        bytes: Buffer.byteLength(text, 'utf8'),
        answer,
        error: null,
        mode: patch ? 'patch' : mode.mode,
        edits,
        state,
        model: usedModel,
        escalated,
        contextFiles,
    };
}

/**
 * The answer of the write gate after a back request.
 *
 * @param {{ ok?: boolean, path?: string, bytes?: number, error?: string|null, edits?: Array<object>|null }} result
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function backRequestAnswer(result = {}) {
    const state = typeof result?.state === 'string' && result.state.trim() ? `\n\n${result.state}` : '';
    const writer = typeof result?.model === 'string' && result.model.trim()
        ? ` (by ${result.model}${result.escalated ? ', the stronger model' : ''})`
        : '';
    if (result?.ok) {
        const edits = Array.isArray(result?.edits) ? result.edits : [];
        if (edits.length) {
            const ranges = edits.map((edit) => `${edit.startLine}-${edit.endLine}`).join(', ');
            const changed = edits
                .map((edit) => String(edit.text ?? '').split(/\r?\n/)[0] ?? '')
                .filter(Boolean)
                .slice(0, 3)
                .join(' / ');
            return `Write-ready. The file ${result.path} is changed (${result.bytes} bytes)${writer} — the lines ${ranges} are replaced${changed ? ` with: ${changed}` : ''}. It is on the disk.${state}`;
        }
        return `Write-ready. The file ${result.path} is written (${result.bytes} bytes)${writer} — it is on the disk.${state}`;
    }
    const reason = String(result?.error ?? 'the request failed');
    return `Write-ready, but the file was not written${writer}: ${reason}. The file is unchanged. This is a reason to reconsider the approach, not to abandon the work: read the current file, fix the cause (the write check, the exact lines, the path or the rights) and try a different way — \`write_file\` / \`replace_in_file\`, a smaller patch, or \`write_archive\` for a compressed file.${state}`;
}
