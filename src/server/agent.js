/**
 * @file src/server/agent.js
 * @module server/agent
 * @purpose The agent behind the bus: the runs that the clients start.
 *
 *   The bus carries the commands of the clients — `ask`, `run`, `chat`, `image` — and this
 *   module answers them. The agent knows three things:
 *
 *   1. the model is asked through the API client of the package;
 *   2. the tools of the model go through the hub, so a client that holds a tool runs it
 *      itself, and the server runs the tools that nobody holds;
 *   3. every step of the work is published to the bus as an event, so the editor sees
 *      the life of the run: the text of the answer, the tools, the warnings.
 *
 *   The pictures are not here: the package has no image generator, and the command `image`
 *   answers with a clear warning instead of a silent failure.
 *
 *   Every run leaves two traces in the house of the project: the state of the run in
 *   `.ai/tmp/<run-id>/` and the files it wrote in the contract `.ai/manifest.json`. A
 *   failure to sign them is a warning, never a crash.
 *
 *   The agent never throws at the bus: a failure is an event and a finished run.
 *
 * @depends openai/client, openai/responses, tools/tools, server/publish, agent/subagent
 * @usedBy cli, server/serve
 * @exports createServerAgent, AGENT_COMMANDS, AGENT_INSTRUCTIONS
 * @ai.tags agent, server, bus
 * @ai.hint io
 */

import { createClient } from '@u2ai/shared/openai-client';
import { ApiError } from '@u2ai/shared/openai-errors';
import { parseResponse, textPart, imagePart } from '@u2ai/shared/openai-responses';
import { writeBudgetFor } from '@u2ai/shared/model';
import { readFile, stat } from 'node:fs/promises';
import { TOOL_NAMES, TOOL_SPECS, toolAllowed, toolDefinitions } from '../tools/tools.js';
import { signRun } from './publish.js';
import { createRunLog } from './runlog.js';
import { resolveModelRef } from '@u2ai/shared/model-refs';
import { buildSkillInstructions, discoverSkills, skillsDirectory } from '../agent/skills.js';
import { collectRoleContext } from '../agent/context.js';
import { webWorkNote } from '../agent/web.js';
import { resolveInside } from '../agent/access.js';
import {
    BACK_REQUEST_LIMIT,
    WRITE_CRAFT,
    WRITE_GATE_NOTE,
    WRITE_READY_NAME,
    WRITE_READY_NAMES,
    WRITE_READY_SPEC,
    backRequestAnswer,
    backRequestOf,
    howOf,
    purposeBlock,
    purposeGuides,
    runBackRequest,
    writeModelFor,
} from '../agent/back-request.js';
import { createToolProxy } from '../client/proxy.js';
import {
    PLAN_NOTE,
    PLAN_TOOL_NAME,
    PLAN_TOOL_SPEC,
    applyPlanUpdate,
    createPlanState,
    ensureActiveStep,
    isPlanTool,
    planComplete,
    planSnapshot,
    planStepBlock,
    restorePlan,
} from '../agent/plan.js';
import { backgroundFile as backgroundFileOf, rememberBackground } from '../agent/background.js';
import { threadMessages } from './thread.js';
import { memoryNote } from '../tools/memory.js';
import { SERVER_SUBAGENT_NAMES, subagentNote, createSubagentSpawner } from '../agent/subagent.js';
import { VISION_INSTRUCTIONS } from '@u2ai/shared/vision';
import { sniffType, looksLikeFormatRefusal, sanitizeRequestInput } from '@u2ai/shared/data-urls';
import { isJxlBytes, jxlDecodePng } from '@u2ai/shared/media-jxl';
import { isArchiveName } from '@u2ai/shared/archive';
import { CLIENT_TOOL_SEPARATOR } from '../shared/protocol.js';

/** The commands the agent of the bus answers. */
export const AGENT_COMMANDS = Object.freeze(['ask', 'run', 'chat']);

/**
 * What the model sees as the answer of a tool.
 *
 * A tool that worked says its output. A tool that **failed** says why — и вместе с
 * тем, что оно всё-таки узнало: провалившаяся запись знает, что в файле, и это
 * знание избавляет модель от лишнего чтения.
 *
 * @param {{ ok?: boolean, output?: string, error?: string|null }} result the answer of the tool
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function toolOutputOf(result = {}) {
    const output = typeof result?.output === 'string' ? result.output : '';
    if (result?.ok) {
        return output;
    }
    const reason = String(result?.error ?? 'unknown error');
    return output ? `The tool failed: ${reason}\n\n${output}` : `The tool failed: ${reason}`;
}

/**
 * The largest attachment of a run, in bytes.
 *
 * The house has the same cap for every asset (`MAX_ASSET_BYTES` of the shared data
 * URLs): an asset over it is a note, not a payload.
 */
const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024;

/**
 * The attachments of a client become the parts of the request of the model.
 *
 *   The editor attaches files to the run: a picture and a text. The **bytes** decide
 *   what a file is — the name of it is only a hint. So a picture that came as
 *   `application/octet-stream` is a picture, and a file that came as `text/plain` is a
 *   file.
 *
 *   Three kinds of an attachment:
 *
 *   | | what it is | what the model gets |
 *   |---|---|---|
 *   | a picture | PNG, JPEG, WebP, GIF | the image itself — the model sees it |
 *   | a text | SVG, HTML, JSON, any text | the document, in its own block of text |
 *   | a file | everything else | a note: the name, the type and the size |
 *
 *   The **SVG is a text**: it is XML, and a model cannot draw from an SVG given as an
 *   image — it has no raster there. The document itself is what the model needs.
 *
 * @param {object} frame the frame of the client
 * @returns {object[]} the parts of the request
 * @ai.hint pure
 */
export function attachmentParts(frame) {
    const list = [];
    const images = Array.isArray(frame?.images) ? frame.images : [];
    const files = Array.isArray(frame?.files) ? frame.files : [];
    for (const item of [...images, ...files]) {
        const part = attachmentPart(item);
        if (part) list.push(part);
    }
    return list;
}

/**
 * The attachments with JPEG XL decoded to PNG: a provider does not take `image/jxl`,
 * and the model sees the picture as an `input_image` without a temporary file.
 * @param {object} frame the frame of the client
 * @returns {Promise<object[]>}
 * @exports
 * @ai.hint io
 */
export async function attachmentPartsAsync(frame) {
    const list = [];
    const images = Array.isArray(frame?.images) ? frame.images : [];
    const files = Array.isArray(frame?.files) ? frame.files : [];
    for (const item of [...images, ...files]) {
        if (item && typeof item === 'object') {
            const data = String(item.data ?? item.base64 ?? '').trim();
            if (data) {
                const bytes = Buffer.from(data, 'base64');
                const sniffed = sniffType(bytes, String(item.mime ?? item.type ?? '').trim());
                if (isJxlBytes(bytes) || sniffed.mime === 'image/jxl') {
                    try {
                        const decoded = await jxlDecodePng(bytes);
                        list.push(imagePart(decoded.png, 'image/png'));
                        continue;
                    } catch {
                        // Fall through to the ordinary attachment note.
                    }
                }
            }
        }
        const part = attachmentPart(item);
        if (part) list.push(part);
    }
    return list;
}

/**
 * One attachment becomes one part of the request.
 *
 * @param {unknown} item the attachment of the client
 * @returns {object|null}
 * @ai.hint pure
 */
function attachmentPart(item) {
    if (!item || typeof item !== 'object') return null;
    const name = String(item.name ?? item.path ?? '').trim();
    const mime = String(item.mime ?? item.type ?? '').trim();
    const data = String(item.data ?? item.base64 ?? '').trim();
    if (!data) return null;
    let bytes;
    try {
        bytes = Buffer.from(data, 'base64');
    } catch {
        return null;
    }
    if (!bytes.length) return null;
    // The bytes decide what the file is: the name of it is only a claim.
    const sniffed = sniffType(bytes, mime);
    if (sniffed.kind === 'image') {
        return imagePart(bytes, sniffed.mime);
    }
    if (sniffed.kind === 'text') {
        const text = sniffed.text ?? bytes.toString('utf8');
        const head = name ? `The file ${name} (${sniffed.mime}) is attached to this message:\n\n` : '';
        return textPart(`${head}${text}`);
    }
    // The file of a kind the model cannot read: it gets a note, not a wall of base64.
    const note = name
        ? `[file attached: ${name} (${sniffed.mime}, ${bytes.length} bytes) — the model cannot read this kind of file]`
        : `[file attached: ${sniffed.mime}, ${bytes.length} bytes — the model cannot read this kind of file]`;
    return textPart(note);
}

/** The words the model is given when the client asks a question. */
export const AGENT_INSTRUCTIONS = [
    'You are the assistant of a code editor. Answer in the language of the question.',
    'Be exact and short. Do not describe what you are about to do — do it.',
    VISION_INSTRUCTIONS,
].join(' ');

/**
 * The words the model gets when the external servers of MCP are connected.
 *
 * The tools of the external servers are in the catalog with the name of the server in
 * front of them (`wordpress-remote__wp_get_posts`), and a model that has not met them
 * before may not know what they are. The note says it in one breath: they are tools like
 * the others, they reach the outside world, and their answers are facts.
 *
 * @param {object[]} tools the tools of the proxy
 * @returns {string}
 * @ai.hint pure
 */
function mcpNoteOf(tools) {
    const servers = [...new Set((Array.isArray(tools) ? tools : []).map((tool) => String(tool?.server ?? '')).filter(Boolean))];
    if (!servers.length) return '';
    return [
        `External MCP servers are connected: ${servers.join(', ')}.`,
        'Their tools are in the catalog with the name of the server in front of them: `server__tool`.',
        'Call them like any other tool — they reach the outside world (the site of the user, Figma, the browser, the files), and their answers are facts about it.',
        'A program of `code_mode` may call them too, by the same names.',
    ].join(' ');
}

/**
 * The context of a run: the card of the project and the rules of the project.
 *
 * The agent of the editor works in a project it has not seen. The card tells it what the
 * project is — the kind of it, the manifest, the files of the entry, the header of the
 * theme or of the plugin — and the rules of the project (`AGENTS.md`) come with it.
 *
 * The context is collected **once** for the run: the roles of a run read the same
 * project, and the card of a project does not change under the run.
 *
 * @param {string} root the root of the run
 * @param {string} task the question of the run
 * @param {object|null} config
 * @returns {Promise<{ text: string, card: object|null }>}
 * @ai.hint io
 */
async function runContext(root, task, config) {
    try {
        const collected = await collectRoleContext({
            root,
            task,
            role: 'agent',
            home: config?.home ?? null,
        });
        return { text: collected.text || '', card: collected.card ?? null };
    } catch (error) {
        // The context is a help, and a help that cannot be read is not a reason to fail
        // the work: the agent will read the project by itself.
        console.warn('[ai-serve] the context of the run failed', error);
        return { text: '', card: null };
    }
}

/** The words the model is given when the client asks for the work. */
const RUN_INSTRUCTIONS = [
    'You are the agent of a code editor. Do the work the client asks for.',
    'Use the tools of the catalog: read before you write, and change one thing at a time.',
    // The pictures of the house: the model tends to draw icons and illustrations by hand
    // or to guess the flags of the CLI. The CLI is the tool of the house and its help is
    // one call away.
    'For pictures, icons and illustrations use the `ai_image` tool (the `ai-image` CLI of the house) or the free door `ai_cli` (any `ai-*` CLI: `ai-image`, `ai-measure`, `ai-decompose`, `ai-webdev`, `ai`): read the help of the command first (`ai_image` with command `help` and args `["<command>"]`, or `ai_cli` with `["--help"]` / `["<command>", "--help"]`), write the result with `--out <file>`, and look at it with `view_image`. Use `ai_measure` for the palette, the smart crop (`crop --smart --aspect 16:9 --focus x,y,w,h`) and the tokens of a reference. **When the task supplies a reference picture and asks for elements of it (hero artwork, a product, a badge, a logo, a cut-out, a vector), derive them from THAT reference in this project:** `ai_image crop <reference> --x ... --y ... --width ... --height ... --out <crop.png>`, then `ai_image background <crop.png> --subject "<object>" --trim --out <file.png>` (or `trim` afterwards), and `ai_image vectorize <crop.png> --out <file.svg>` for shapes; check every result with `view_image` and check the transparent margins. Never substitute an old asset of the shared library (`asset_search`/`asset_use`, `~/.ai-assets`, another project) for an element cut from the reference, and never use an untrimmed copy. The shared library is only for generic reusable icons and illustrations: if you use one, check its source and look at it first. **For a crop with overlapping objects or lettering** (a chess piece over text, a board fragment in a corner), do not loop on the local `alpha` contour/flat/key modes: use `ai-image edit <crop> "<precisely what to remove and where>" --background transparent --image-model google/gemini-nano-banana-3` (or `bytedance-seed/seedream-5-5`) `--out <file.png>`, then `trim` and `view_image`. Never repeat the same image command with the same arguments after it failed: change the prompt or the model once, then move on. Do not draw raster pictures by hand.',
    'For a video or an animation (MP4/WebM/MKV, GIF, WebP, APNG, animated JPEG XL) call `review_media` with its path: the exceptional vision model `openai/gpt-6.3-astra` watches sampled frames in memory and answers with a report of the problems to fix and the tasks that remain for the other agents. Use it when the task needs to know what moves or breaks across frames; for a still picture use `view_image`.',
    // The memory first: the project was worked on before, and what was decided there is
    // not to be decided again.
    'Before you plan and before you decide, ask the memory of the project (`call_ai_memory` with `memory_query`): a decision that was already made is not yours to make again.',
    // The work is finished when it is done and checked — not when the ground is ready.
    'Do not stop when the ground is ready: a scaffold, a plan or a first version is not the work. Finish it and check it — the build, the tests, the page in the browser — before you answer.',
    // A framework the model does not know is a reason to read, not to ask the user to
    // change the system.
    'When a framework or a library is new to you (Svelte, Astro, a new version of anything), learn it yourself: read the installed skills (`read_skill`), the documentation (`fetch_url`, `web_search`) and the sources in the project. Never ask the user to change the system or its instructions for a framework — the system is not the thing to fix.',
    // The instructions of the run: the plan and the progress are the backbone of the work.
    'Do not wander: when the task is to write code, write it. Reading `node_modules`, trying commands to see what happens and collecting facts about the environment are not the work — the build and the tests are the check. A plan that has taken three turns must become files.',
    PLAN_NOTE,
    // The thinking is not the work either: a model that designs the whole solution in its
    // reasoning spends the budget of the run before the first file, and a run that is cut
    // in the middle leaves nothing on the disk.
    'Think little and write early: the first file of the task must be on the disk within your first two tool calls. Do not design the whole solution in the reasoning — a plan of more than a few lines belongs in the files, not in the thinking. Write the first version, then correct it with the tools.',
    // A file is on the disk only when a tool put it there. The text of a file in the
    // thinking is not a file.
    'A file exists only when `write_file` answered that it wrote it. The text of a file in your reasoning is not a file on the disk: never say that a file was created, changed or is there unless a tool confirmed it in this run.',
    // **A failed write is information, not the end of the work.** The model tends to stop
    // after one refusal of the write check or one failed patch; it must reconsider the
    // decision and try a different way instead.
    'A failed tool call — including a failed write, a refused patch or a failed file check — is information for the next attempt, not the end of the task: read what the failure says (and the state of the file in the answer), reconsider the decision and try a different way. Never abandon the work because one write failed.',
    // **The encoded content.** Compressed files are unpacked in memory and packed back;
    // inline base64 and URI/URL-encoded text are read and changed through the tools.
    'Compressed files (.gz/.svgz, .br, .bz/.bz2, .zip): read them with `read_archive` (or `read_file` when the server runs the tool) and write them with `write_archive` — the archive is unpacked and packed back in the same format; a zip keeps its other entries. A `.svgz` is a gzip-compressed SVG: its inner name is `.svg`, so the text is checked as SVG and the file stays `.svgz` on the disk. Use `decode_text` to decode URI/URL percent-encoding, base64/base64url, hex or HTML entities. Use `read_base64` and `edit_base64` to read and change an inline `data:…;base64,…` or a long quoted base64 payload (an SVG icon, a small picture) without touching the rest of the file.',
    // **The request that the provider refuses by format.** The client already retries
    // without the attachments; the model is told so it does not give up either.
    'If a request is refused because of the format of an image or an attachment, continue the work without it and try another way; do not stop the task because of that refusal.',
    'When the work is done, answer with a short report of what you changed.',
    VISION_INSTRUCTIONS,
].join(' ');

/** The words of the chat: the model keeps the thread of the conversation. */
const CHAT_INSTRUCTIONS = [
    'You are the assistant of a code editor. You are in a chat: keep the thread of the conversation.',
    'Answer in the language of the question, and be exact.',
    VISION_INSTRUCTIONS,
].join(' ');

/**
 * The bare name of a tool: the name without the prefix of a client.
 * @param {string} name
 * @returns {string}
 * @ai.hint pure
 */
export function bareToolName(name) {
    const text = String(name ?? '');
    const cut = text.indexOf(CLIENT_TOOL_SEPARATOR);
    return cut >= 0 ? text.slice(cut + CLIENT_TOOL_SEPARATOR.length) : text;
}

/** The client tools that change the world. */
const ACTION_BARE = new Set([
    'write_file', 'replace_in_file', 'replace_text', 'delete_file', 'copy_path', 'run_command', 'run_script',
]);

/** The tools of the read: a duplicate read of an unchanged file is answered from the cache. */
const READ_ONLY_BARE = new Set([
    'list_files', 'read_file', 'search_files', 'scan_workspace', 'collect_context', 'read_skill',
    'web_guidance', 'web_rules', 'web_check', 'skills_search', 'subagent', 'suggest', 'view_image',
    'review_media',
    'call_ai_memory', 'web_search', 'fetch_url', 'ssh_hosts', 'ssh_list_files', 'ssh_search_files',
    'screenshot', 'browser_open', 'ai_cli_help', 'asset_search', 'asset_use',
]);

/**
 * Whether the tool is an action — a write or a command — and therefore waits for the write gate.
 * @param {{ name?: string, category?: string|null }} tool
 * @returns {boolean}
 * @ai.hint pure
 */
export function isActionTool(tool) {
    const name = String(tool?.name ?? '');
    if (WRITE_READY_NAMES.includes(name)) return false;
    if (tool?.category === 'write' || tool?.category === 'exec') return true;
    if (tool?.category === 'read') return false;
    return ACTION_BARE.has(bareToolName(name));
}

/**
 * Whether the tool name is an action in the given catalog.
 * @param {string} name
 * @param {Array<{ name: string, category?: string|null }>} catalog
 * @returns {boolean}
 * @ai.hint pure
 */
export function isActionToolName(name, catalog = []) {
    if (WRITE_READY_NAMES.includes(name)) return false;
    const found = Array.isArray(catalog) ? catalog.find((tool) => tool?.name === name) : null;
    if (found) return isActionTool(found);
    return ACTION_BARE.has(bareToolName(name));
}

/**
 * The tools the configuration allows.
 * @param {object|null} config
 * @returns {string[]}
 * @ai.hint pure
 */
function allowedTools(config) {
    return TOOL_NAMES.filter((name) => toolAllowed(name, config));
}

/**
 * The tools of the model of a run: the catalog of the house and the tools of the clients.
 *
 * The editor holds the tools of the run — the files of the workspace, the search, the
 * terminal of the editor — and the server calls them back. So the catalog of the model
 * must hold them too: without them the model calls the tools of the **house**, which
 * read and write the folder of the server, and not the folder of the user. The model
 * read the project of the server, found nothing of it, and read again — and again — and
 * the run went in circles until the budget of the turns was gone.
 *
 * @param {object|null} config
 * @param {object} frame
 * @param {Array<{ name: string, description?: string, parameters?: object, category?: string }>} [clientTools]
 *   the tools of the clients of the bus
 * @returns {string[]}
 * @ai.hint pure
 */
function toolsOfRun(config, frame, clientTools = []) {
    if (frame?.noTools === true) return [];
    const list = allowedTools(config);
    const wanted = Array.isArray(frame?.tools) ? frame.tools.map(String) : null;
    if (!wanted || !wanted.length) return list;
    const keep = new Set(wanted);
    return list.filter((name) => keep.has(name));
}

/**
 * The catalog of the tools of the model: the own ones and the ones of the clients.
 *
 * The tools of the client carry the prefix of the client (`vscode__read_file`), and
 * they are the tools of the **editor**: the files of the workspace of the user, the
 * search in it, the terminal of the editor. The own tools of the house read and write
 * the folder of the server.
 *
 * So the tools of the client come **first**, and a tool of the house with the same name
 * is left out: the model must call the tool of the editor — otherwise it reads and
 * writes the folder of the server, and not the project of the user.
 *
 * @param {string[]} own the names of the tools of the house
 * @param {Array<{ name: string, description?: string, parameters?: object, category?: string }>} [clientTools]
 * @returns {Array<{ name: string, description: string, parameters: object, category: string|null }>}
 * @ai.hint pure
 */
function modelToolCatalog(own, clientTools = []) {
    const external = [];
    const taken = new Set();
    for (const tool of clientTools) {
        const name = String(tool?.name ?? '').trim();
        if (!name) {
            continue;
        }
        // The tool of the editor under the name of the client: `vscode__read_file`.
        const cut = name.indexOf(CLIENT_TOOL_SEPARATOR);
        const bare = cut >= 0 ? name.slice(cut + CLIENT_TOOL_SEPARATOR.length) : name;
        taken.add(bare);
        external.push({
            name,
            description: tool.description ?? '',
            parameters: tool.parameters ?? { type: 'object', properties: {} },
            category: tool.category ?? 'client',
        });
    }
    const catalog = external;
    for (const name of own) {
        // The tool of the house is left out when the client has one of the same name.
        if (taken.has(name)) {
            continue;
        }
        catalog.push({
            name,
            description: TOOL_SPECS[name]?.description ?? '',
            parameters: TOOL_SPECS[name]?.parameters ?? { type: 'object', properties: {} },
            category: TOOL_SPECS[name]?.category ?? null,
        });
    }
    return catalog;
}

/**
 * The tools of a run as the model sees them: the definitions.
 *
 * The name of a tool is not a tool: the model needs the description of it and the shape of
 * its arguments. A caller may name the tools or describe them — the bus names them, the
 * protocol describes them — and both are accepted here.
 *
 * @param {string[]} own the names of the tools of the house
 * @param {Array<string|object>} requested the tools the caller asked for
 * @returns {Array<{ name: string, description: string, parameters: object, category: string|null }>}
 * @ai.hint pure
 */
function toolDefinitionsOf(own, requested) {
    const list = Array.isArray(requested) ? requested : [];
    const out = [];
    for (const item of list) {
        if (typeof item === 'string') {
            const name = item.trim();
            if (!name) continue;
            out.push({
                name,
                description: TOOL_SPECS[name]?.description ?? '',
                parameters: TOOL_SPECS[name]?.parameters ?? { type: 'object', properties: {} },
                category: TOOL_SPECS[name]?.category ?? null,
            });
            continue;
        }
        if (!item || typeof item !== 'object') continue;
        const name = String(item.name ?? '').trim();
        if (!name) continue;
        out.push({
            name,
            description: item.description ?? '',
            parameters: item.parameters ?? { type: 'object', properties: {} },
            category: item.category ?? null,
        });
    }
    return out;
}

/**
 * Create the agent of the bus.
 *
 * The agent is the runner the hub calls: it gives the agent the run and the frame of the
 * client, and the agent answers with the events of the run.
 *
 * @param {{ hub: object, config?: object|null, root?: string, model?: string|null,
 *           approve?: string, client?: object|null, instructions?: string|null,
 *           onEvent?: Function|null }} options
 * @returns {{ start: (run: object, frame: object) => Promise<void> }}
 * @exports
 * @ai.hint io
 */
export function createServerAgent({
    hub,
    config = null,
    root = process.cwd(),
    model = null,
    approve = 'ask',
    client = null,
    instructions = null,
    onEvent = null,
} = {}) {
    if (!hub) throw new Error('The agent needs the hub of the bus.');
    let clientPromise = null;
    // The sessions that already carry the card of the project. The card is collected once
    // for a session: the prompts of a session share the project, and the card of a project
    // does not change under the work.
    const contexted = new Set();
    // The proxy of the external MCP servers. The list lives in `~/.ai-serve/mcp.json`, and
    // the proxy is made **once** — on the first run that needs it — and kept for the life
    // of the server.
    //
    // A server that does not come up is a warning, not a reason to refuse the work: the
    // tools of the other servers are still there, and the run goes on without the ones of
    // the broken server.
    let proxyPromise = null;
    // The children of the external servers: they are known **before** the handshake, so the
    // shutdown can let them go even when a server never answers.
    const proxyChildren = new Set();
    // **The programs of MCP are not killed on the exit of the server.**
    //
    // A program of MCP is a service of the machine: a bridge of the memory, the Playground
    // of WordPress, the tools of the browser. It is started detached, it has its own group
    // of processes, and it outlives the server that started it — the house only lets the
    // pipes go. The record in `~/.ai-serve/background.json` is what lets the command `stop`
    // end it later, and a program that nobody knows about is a program that nobody stops.
    //
    // So nothing is killed here, and nothing is waited for: the exit of the server is the
    // exit of the server.
    // The record of the background programs: the programs of MCP live in the background,
    // and the record is what lets the house stop them later.
    const backgroundFile = backgroundFileOf(config?.home ?? '');
    const mcpProxy = async () => {
        const servers = Array.isArray(config?.mcpServers) ? config.mcpServers : [];
        if (!servers.length) { return null; }
        if (!proxyPromise) {
            proxyPromise = createToolProxy(servers, {
                env: process.env,
                onChild: (child) => {
                    proxyChildren.add(child);
                    const entry = servers.find((item) => item?.name === child.name);
                    rememberBackground(backgroundFile, {
                        name: child.name,
                        pid: child.process?.pid ?? 0,
                        command: [child.process?.spawnfile, ...(child.process?.spawnargs ?? []).slice(1)].filter(Boolean).join(' '),
                    }).catch(() => {});
                },
            })
                .then((proxy) => {
                    for (const failure of proxy.errors ?? []) {
                        console.warn(`[ai-serve] the MCP server ${failure.name} is not available: ${failure.message}`);
                    }
                    return proxy;
                })
                .catch((error) => {
                    proxyPromise = null;
                    console.warn('[ai-serve] the external MCP servers failed', error);
                    return null;
                });
        }
        return await proxyPromise;
    };

    /**
     * Let the external servers of MCP go.
     *
     * The shutdown must not **wait** for the handshake of a server that never answers: the
     * children go first, and they go at once. The house closes the pipes and does not kill
     * the programs — they are services of the machine, and the record in
     * `~/.ai-serve/background.json` is what lets the command `stop` end them later.
     *
     * @returns {Promise<void>}
     * @ai.hint io
     */
    const closeMcpProxy = async () => {
        // The children go first, and they go at once: the handshake may never finish.
        for (const child of proxyChildren) {
            try { await child.close(); } catch { /* the child is gone */ }
        }
        proxyChildren.clear();
        const proxy = await Promise.race([
            proxyPromise?.catch?.(() => null) ?? Promise.resolve(null),
            new Promise((resolve) => { setTimeout(() => resolve(null), 2000); }),
        ]);
        try { await proxy?.close?.(); } catch { /* the proxy is gone */ }
    };

    /**
     * The API client of the agent. It is made on the first run, so the server starts even
     * when the keys of the backends are not set yet.
     * @returns {Promise<object>}
     * @ai.hint io
     */
    const api = async () => {
        if (client) return client;
        if (!clientPromise) {
            clientPromise = createClient({ config, env: process.env }).catch((error) => {
                clientPromise = null;
                throw error;
            });
        }
        return clientPromise;
    };

    /**
     * Publish one event of a run.
     * @param {string} runId
     * @param {object} event
     * @returns {void}
     * @ai.hint pure
     */
    const publish = (runId, event) => {
        try {
            hub.publish(runId, event);
        } catch { /* the bus is gone */ }
        // The plan of the run is kept by the hub too: a continuation restores it.
        if (event?.type === 'plan.updated' && event.plan && typeof hub.keepPlan === 'function') {
            try {
                hub.keepPlan(runId, event.plan);
            } catch { /* the plan is a hint */ }
        }
        // The reader of the terminal sees the events of the runs too: the service is alive,
        // and the person at the terminal sees what it is doing.
        try {
            onEvent?.({ id: runId, ...event });
        } catch { /* an observer never breaks a run */ }
    };

    /**
     * The root of the tools of a run: the directory of the client, when it named one.
     * @param {object} run
     * @param {object} frame
     * @returns {string}
     * @ai.hint pure
     */
    const rootOf = (run, frame) => {
        const asked = typeof frame?.cwd === 'string' ? frame.cwd.trim() : '';
        const own = typeof run?.cwd === 'string' ? run.cwd.trim() : '';
        return asked || own || root;
    };

    /**
     * The log of the runs: the thinking of the model and the answer, kept as markdown in
     * `.ai/logs/<run-id>/` — whole or broken. **Ничто не теряется зря.**
     */
    const logs = createRunLog();

    /**
     * Write the log of a run. A log that cannot be written never breaks a run.
     * @param {object} run
     * @param {object} frame
     * @param {string} status
     * @param {string|null} [text] the answer, when it is known
     * @returns {Promise<void>}
     * @ai.hint io
     */
    const keepLog = async (run, frame, status, text = null) => {
        if (text !== null) {
            logs.answer(run?.id, text);
        }
        await logs.write(run?.id, {
            root: rootOf(run, frame),
            model: frame?.model ?? model ?? config?.model ?? null,
            status,
            command: String(frame?.command ?? 'ask'),
            prompt: frame?.prompt ?? '',
        }).catch(() => {});
    };

    /**
     * Forward the events of the model to the bus.
     *
     * The bus shows the life of the run: the text of the answer, the thinking of the
     * model, and the tools it asks for. A tool call is a part of that life: the editor
     * must see that the model asked for a tool and what it asked for — so the call and
     * its arguments go to the bus too.
     *
     * @param {object} run
     * @param {object} event
     * @returns {void}
     * @ai.hint pure
     */
    const forward = (run, event) => {
        const type = event?.type;
        if (type === 'text.delta') {
            logs.stream(run.id, String(event.text ?? ''));
            publish(run.id, { type: 'text.delta', text: String(event.text ?? '') });
            return;
        }
        if (type === 'reasoning.start') {
            // The beginning of the thinking of a turn: the panel opens a new block for it
            // (the block of the turn before must not grow), and the log opens one too.
            logs.reasoning(run.id, '', { start: true });
            publish(run.id, { type: 'reasoning.start' });
            return;
        }
        if (type === 'reasoning.delta') {
            logs.reasoning(run.id, String(event.text ?? ''));
            publish(run.id, { type: 'reasoning.delta', text: String(event.text ?? '') });
            return;
        }
        if (type === 'reasoning.done') {
            // The thinking of the turn is over: the client renders the whole of it as the
            // markdown of it.
            logs.reasoningDone(run.id, String(event.text ?? ''));
            publish(run.id, { type: 'reasoning.done', text: String(event.text ?? '') });
            return;
        }
        if (type === 'request.format_fallback') {
            // The provider refused the format of the content (an image, an attachment):
            // the client is asking again without the attachments. The panel is told so.
            const message = String(event.message ?? 'The provider refused the request format; retrying without the attachments.');
            logs.reasoning(run.id, '', { start: true });
            logs.reasoning(run.id, `> ${message}\n`);
            publish(run.id, { type: 'warning', message });
            return;
        }
        if (type === 'tool.call.start') {
            // The начало вызова объявляет `runTool` — здесь мы его **не** публикуем, иначе
            // редактор увидит один вызов дважды. The аргументы приходят отдельно, через
            // `tool.args.done`.
            logs.close(run.id);
            return;
        }
        if (type === 'tool.args.done') {
            logs.close(run.id);
            publish(run.id, {
                type: 'tool.args.done',
                name: event.name ?? null,
                callId: event.callId ?? event.itemId ?? null,
                itemId: event.itemId ?? null,
                arguments: event.arguments ?? null,
            });
        }
    };

    /**
     * The spawner of a sub-agent of one run.
     *
     * The tools of the sub-agent are the tools of this server: the sub-agent asks, and
     * the call goes through the same `runTool` — the holder of the tool runs it, the
     * approval is asked the same way, and the events land in the same run. The life of
     * the sub-agent is published to the bus as the events of the run: the editor sees
     * the hand-over as it sees a tool.
     *
     * @param {object} run
     * @param {object} frame
     * @param {string[]} tools the tools of the run
     * @param {string} system the instructions of the run
     * @returns {(args: object) => Promise<string>}
     * @ai.hint io
     */
    const subagentSpawner = (run, frame, tools, system, observer = null, register = null, options = {}) => createSubagentSpawner({
        config,
        root: rootOf(run, frame),
        depth: 0,
        // The life of the sub-agent идёт и в шину, и наблюдателю: тот, кто спрашивает,
        // должен видеть делегирование так же, как это видит редактор.
        notify: (event) => {
            publish(run.id, event);
            if (typeof observer === 'function') observer(event);
        },
        // The сигнал ребёнка: свой — чтобы отменить именно его, а не весь прогон.
        childSignal: options.childSignal ?? null,
        // The executor of this server: the same road the tools of the run take.
        executor: async (name, args) => {
            const result = await runTool(run, frame, name, args, run?.controller?.signal ?? null);
            if (!result.ok) throw new Error(result.error ?? 'The tool failed.');
            return result.output;
        },
        // The instructions of the inherited role: the words of the run, plus the note
        // that the sub-agent works alone.
        instructions: [
            system,
            'You work alone in a separate worker: you do not see the conversation of the run.',
            'Do the bounded work the goal names, write the files it names, and report what you did.',
        ].filter(Boolean).join('\n\n'),
        // The tools of a role of the server: the mode of the role, cut by the run.
        toolNamesFor: (role) => tools.filter((tool) => tool !== 'subagent'),
        // The tools the executor really runs: the tools of the run.
        specs: tools,
        model,
        effort: config?.reasoning?.effort ?? null,
        baseURL: config?.baseURL ?? null,
        apiKey: config?.apiKey ?? null,
        signal: run?.controller?.signal ?? null,
    });

    /**
     * The state of one run: the write gate, the read cache and the back request counter.
     *
     * The state lives in the run, not on the disk: it starts empty with every run and
     * dies with it. A write clears the read cache, because the world changed under it.
     *
     * @param {Array<object>} catalog the tools of the run, as the model knows them
     * @returns {object}
     * @ai.hint pure
     */
    const createRunState = (catalog = []) => ({
        catalog: Array.isArray(catalog) ? catalog : [],
        plan: createPlanState({ enabled: false }),
        gate: {
            gated: Array.isArray(catalog) && catalog.some((tool) => isActionTool(tool)),
            open: false,
            readyAtTurnStart: false,
            signaledTurn: 0,
            purpose: '',
            purposeApplied: false,
            estimate: null,
            budget: null,
            guides: '',
            craftSent: false,
        },
        cache: new Map(),
        backRequests: 0,
        changedFiles: [],
        reconsider: null,
        turn: 0,
        model: null,
        effort: null,
        planPressure: false,
    });

    /** The tools whose failure is a reason to reconsider the approach. */
    const RECONSIDER_TOOLS = new Set(['write_file', 'replace_in_file', 'delete_file', 'copy_path', 'write_archive', 'edit_base64', 'write_ready', 'ready_write']);

    /**
     * Whether a tool result is a failed write (and not a refusal of the gate or of the
     * rights, which is a different thing).
     * @param {string} name
     * @param {object|null} answer
     * @returns {boolean}
     * @ai.hint pure
     */
    const isWriteFailure = (name, answer) => {
        if (!answer || answer.ok !== false) return false;
        const bare = bareToolName(name);
        if (!RECONSIDER_TOOLS.has(bare) && !RECONSIDER_TOOLS.has(name)) return false;
        const reason = String(answer.error ?? answer.output ?? '');
        if (/write gate|not allowed|approval/i.test(reason)) return false;
        return true;
    };

    /**
     * The note that turns a failed write into a reason to reconsider the decision.
     * @param {string} name
     * @param {unknown} error
     * @returns {string}
     * @ai.hint pure
     */
    const writeFailureNote = (name, error) => [
        '',
        '',
        '## A write failed — reconsider, do not abandon',
        `The write tool ${name} failed: ${String(error ?? 'unknown error')}`,
        'This failure is information, not the end of the work. Reconsider the approach: read the current state of the file, fix the cause (the write check, the exact lines, the path, the rights), and try a different way — a smaller patch, a different tool, or the same write after reading the file. Do not stop the task because of one failed write.',
    ].join('\n');

    /**
     * Remember the outcome of a write tool: a failed write makes the next no-call answer
     * of the model a reason to ask it to reconsider instead of ending the run.
     * @param {object|null} state
     * @param {string} name
     * @param {object|null} answer
     * @returns {void}
     * @ai.hint pure
     */
    const trackToolOutcome = (state, name, answer) => {
        if (!state) return;
        const bare = bareToolName(name);
        if (isWriteFailure(name, answer)) {
            state.reconsider = {
                name: bare || name,
                error: String(answer.error ?? 'the write failed'),
                fresh: true,
                count: Number.isSafeInteger(state.reconsider?.count) ? state.reconsider.count + 1 : 1,
            };
            return;
        }
        if (answer?.ok && (RECONSIDER_TOOLS.has(bare) || RECONSIDER_TOOLS.has(name))) {
            state.reconsider = null;
        }
    };

    /**
     * Turn the plan on for a run and add the plan tool to the catalog of the model.
     *
     * The plan tool is the tool of the agent itself (not of the catalog of the server):
     * it is handled by the agent, and it is read-only — the write gate does not hold it.
     *
     * @param {object} state the state of the run
     * @param {Array<object>} tools the tools of the run (mutated: the plan tool is added)
     * @param {number} maxTurns the budget of the turns of one plan step
     * @returns {void}
     * @ai.hint pure
     */
    const enablePlan = (state, tools, maxTurns) => {
        if (!state || !Array.isArray(tools) || !tools.length) return;
        state.plan = createPlanState({ enabled: true, turnLimit: maxTurns });
        if (Array.isArray(state.catalog)) {
            state.catalog = tools;
        }
    };

    /**
     * Publish the plan and keep it in the log of the run.
     *
     * @param {object} run
     * @param {object} state
     * @param {Function|null} observer
     * @param {boolean} [changed] whether the plan itself changed
     * @returns {object|null} the snapshot
     * @ai.hint pure
     */
    const publishPlan = (run, state, observer, changed = true) => {
        const plan = state?.plan;
        if (!plan?.enabled) return null;
        const snapshot = planSnapshot(plan);
        logs.plan(run?.id, snapshot);
        if (changed) {
            emit(run, observer, { type: 'plan.updated', plan: snapshot });
        }
        return snapshot;
    };

    /**
     * Check the turn budget of the active plan step.
     *
     * A step that spent its turns is marked failed and the plan moves to the next ready
     * step. The budget of the run is therefore **per plan step**, not for the whole work.
     *
     * @param {object} run
     * @param {object} state
     * @param {Function|null} observer
     * @param {number} maxTurns
     * @returns {{ stop: boolean, active: object|null }}
     * @ai.hint io
     */
    const checkPlanBudget = (run, state, observer, maxTurns) => {
        const plan = state?.plan;
        if (!plan?.enabled) return { stop: false, active: null, reason: 'off' };
        if (!plan.steps.length) return { stop: false, active: null, reason: 'empty' };
        const { active } = ensureActiveStep(plan);
        if (!active) {
            if (planComplete(plan)) return { stop: true, active: null, reason: 'complete' };
            const waiting = plan.steps.filter((step) => step.status === 'pending').map((step) => step.id);
            return { stop: true, active: null, reason: 'blocked', waiting };
        }
        const used = Number.isSafeInteger(plan.stepTurns[active.id]) ? plan.stepTurns[active.id] : 0;
        if (used < maxTurns) {
            return { stop: false, active, reason: 'active' };
        }
        // The step spent the whole budget of the turns of one step: it is failed and the
        // work moves to the next ready step. The run itself goes on.
        active.status = 'failed';
        if (!active.note) active.note = `the turn budget is spent (${maxTurns} turns)`;
        plan.activeId = null;
        plan.announced = '';
        plan.blockedAnnounced = false;
        plan.finalAnnounced = false;
        plan.stallTurns = 0;
        state.planPressure = true;
        const message = `The limit of the turns for the step ${active.id} is reached: ${maxTurns}. The step is marked failed.`;
        publish(run.id, { type: 'warning', message });
        const next = ensureActiveStep(plan);
        publishPlan(run, state, observer, true);
        if (next.active) {
            return { stop: false, active: next.active, reason: 'active' };
        }
        if (planComplete(plan)) return { stop: true, active: null, reason: 'complete' };
        const waiting = plan.steps.filter((step) => step.status === 'pending').map((step) => step.id);
        return { stop: true, active: null, reason: 'blocked', waiting };
    };

    /**
     * Prepare the plan phase of the next turn: check the budget of the active step, pick
     * the next ready step, announce it to the model, and ask the model to correct a
     * blocked plan or to report a finished one.
     *
     * @param {{ run: object, state: object|null, observer: Function|null, maxTurns: number,
     *           input: object[], pushUser: (text: string) => void }} options
     * @returns {{ phase: 'free'|'planning'|'working'|'blocked'|'complete', active: object|null,
     *   limitReached: boolean, stop: boolean }}
     * @ai.hint io
     */
    const preparePlanPhase = ({ run, state, observer, maxTurns, input, pushUser }) => {
        const plan = state?.plan;
        if (!plan?.enabled) return { phase: 'free', active: null, limitReached: false, stop: false };
        const say = (event) => emit(run, observer, event);
        if (!plan.steps.length) {
            if (plan.phaseTurns >= maxTurns) {
                return { phase: 'planning', active: null, limitReached: true, stop: true };
            }
            return { phase: 'planning', active: null, limitReached: false, stop: false };
        }
        const check = checkPlanBudget(run, state, observer, maxTurns);
        if (!check.stop && check.active) {
            const active = check.active;
            if (plan.announced !== active.id) {
                plan.announced = active.id;
                plan.blockedAnnounced = false;
                plan.finalAnnounced = false;
                plan.stallTurns = 0;
                pushUser(planStepBlock(plan, active));
            }
            if (state.planPressure === true) {
                state.planPressure = false;
                const used = Number.isSafeInteger(plan.stepTurns[active.id]) ? plan.stepTurns[active.id] : 0;
                const left = Math.max(1, maxTurns - used);
                pushUser(`## The previous step ran out of its turn budget\nThe step ${active.id} is now active and has ${left} turn(s) left. Do the essential work of this step first: write the files and verify them; do not wander.`);
            }
            return { phase: 'working', active, limitReached: false, stop: false };
        }
        if (check.reason === 'blocked') {
            const waiting = Array.isArray(check.waiting) ? check.waiting : [];
            if (!plan.blockedAnnounced || plan.blockedVersion !== plan.version) {
                plan.blockedAnnounced = true;
                plan.blockedVersion = plan.version;
                plan.stallTurns = 0;
                say({ type: 'warning', message: `The plan has no ready step: ${waiting.join(', ')} wait for a failed or unfinished dependency. Correct the plan with ${PLAN_TOOL_NAME}.` });
                pushUser(`## The plan is blocked\nNo step is ready: ${waiting.join(', ')} wait for a failed or unfinished dependency. Correct the plan with \`${PLAN_TOOL_NAME}\` (the full list: mark the failed step \`skipped\`, change \`dependsOn\`, or write a new plan) or give the final report of what was done.`);
            }
            if (plan.stallTurns >= 3) {
                return { phase: 'blocked', active: null, limitReached: true, stop: true };
            }
            return { phase: 'blocked', active: null, limitReached: false, stop: false };
        }
        // complete
        if (!plan.finalAnnounced || plan.finalVersion !== plan.version) {
            plan.finalAnnounced = true;
            plan.finalVersion = plan.version;
            plan.stallTurns = 0;
            pushUser('## The plan is finished\nEvery step of the plan is done, failed or skipped. Give the final report of the work: what was changed, what was checked and what failed. If new work is needed, add steps with `update_plan` (the full list) first.');
        }
        if (plan.stallTurns >= 3) {
            return { phase: 'complete', active: null, limitReached: true, stop: true };
        }
        return { phase: 'complete', active: null, limitReached: false, stop: false };
    };

    /**
     * The tools the model sees in one turn: before the gate opens only the read tools and
     * the gate itself; after the gate opens the whole catalog.
     *
     * @param {Array<object>} tools the tools of the run
     * @param {object|null} state the state of the run
     * @returns {Array<object>}
     * @ai.hint pure
     */
    const toolsForTurn = (tools, state) => {
        const listed = (list) => [...list.filter((tool) => !isPlanTool(tool?.name)), ...(state?.plan?.enabled ? [{
            name: PLAN_TOOL_SPEC.name,
            description: PLAN_TOOL_SPEC.description,
            parameters: PLAN_TOOL_SPEC.parameters,
            category: PLAN_TOOL_SPEC.category,
        }] : [])];
        if (!state?.gate?.gated) return listed(tools);
        const gateSpec = {
            name: WRITE_READY_SPEC.name,
            description: WRITE_READY_SPEC.description,
            parameters: WRITE_READY_SPEC.parameters,
            category: WRITE_READY_SPEC.category,
        };
        if (state.gate.open) {
            // The gate stays in the catalog after it opens: the model uses it for the
            // back requests — each one asks the model for the text of one file.
            return listed([...tools.filter((tool) => !WRITE_READY_NAMES.includes(String(tool?.name ?? ''))), gateSpec]);
        }
        // Advertising the tools is not permission to run them: runTool enforces the gate.
        // Hiding them made the model conclude that image and terminal tools did not exist.
        return listed([...tools.filter((tool) => !WRITE_READY_NAMES.includes(String(tool?.name ?? ''))), gateSpec]);
    };

    /**
     * The text of a file on the disk, for a back request: the current copy must be whole,
     * not cut by the context limit of the read.
     * @param {string} rootDir the root of the project
     * @param {string} rel the path of the file
     * @returns {Promise<string>}
     * @ai.hint io
     */
    const currentTextOf = async (rootDir, rel) => {
        try {
            const { abs } = await resolveInside(rootDir, String(rel ?? ''), { allowRoot: false });
            const bytes = await readFile(abs);
            if (bytes.length > 2 * 1024 * 1024) {
                return { exists: true, text: '', tooBig: true };
            }
            return { exists: true, text: bytes.toString('utf8'), tooBig: false };
        } catch {
            // The file is not there yet: a normal case for a back request that creates it.
            return { exists: false, text: '', tooBig: false };
        }
    };

    /**
     * The same file as it is on the disk right now: a patch is computed against the copy
     * the model saw, and a file that changed in the meantime must not be overwritten.
     *
     * @param {string} rootDir
     * @param {string} rel
     * @returns {Promise<string|null>}
     * @ai.hint io
     */
    const diskTextNow = async (rootDir, rel) => {
        try {
            const { abs } = await resolveInside(rootDir, String(rel ?? ''), { allowRoot: false });
            return (await readFile(abs)).toString('utf8');
        } catch {
            return null;
        }
    };

    /** Publish one event of the gate and the back request to the bus and the observer. */
    const emit = (run, observer, event) => {
        publish(run.id, event);
        if (typeof observer === 'function') observer(event);
    };

    /**
     * The effort of one back request: the config `write.effort` wins; a stronger model
     * does not take the `none` of the run when its ladder has a real level — a hard write
     * gets the model's floor (at least `low`), unless the operator pinned the effort.
     *
     * @param {object|null} state
     * @param {object|null} frame
     * @param {{ escalated?: boolean }} chosen
     * @returns {string|null}
     * @ai.hint pure
     */
    const backRequestEffort = (state, frame, chosen) => {
        const pinned = typeof config?.write?.effort === 'string' && config.write.effort.trim()
            ? config.write.effort.trim()
            : null;
        if (pinned) return pinned;
        const runEffort = state?.effort ?? frame?.effort ?? null;
        if (!chosen?.escalated) return runEffort;
        return runEffort && runEffort !== 'none' ? runEffort : 'low';
    };

    /**
     * Handle a call of the write gate: open the gate, bring the craft and the guides of the
     * purpose, and — when `path` and `prompt` are given — make the back request.
     *
     * @param {object} run
     * @param {object} frame
     * @param {object} state
     * @param {object} args
     * @param {AbortSignal|null} signal
     * @param {object[]|null} sink
     * @param {string|null} callId
     * @param {Function|null} observer
     * @returns {Promise<{ ok: boolean, output: string, summary: string, changes: object[], error: string|null }>}
     * @ai.hint io
     */
    const writeGate = async (run, frame, state, args, signal, sink, callId, observer) => {
        const gate = state.gate;
        const base = rootOf(run, frame);
        const result = (ok, output, summary, changes = [], error = null) => ({ ok, output, summary, changes, error });
        if (!gate.gated) {
            return result(true, 'write_ready is not a tool of this run: it has no writing tools to unlock.', 'write gate: no writing tools');
        }
        const back = backRequestOf(args);
        if (gate.open && !back.wanted) {
            return result(true, 'Write-ready was already signaled; continue with the requested action.', 'write gate already open');
        }
        const firstOpen = !gate.open;
        gate.open = true;
        gate.signaledTurn = state.turn;
        const estimate = Number(args?.outputTokens);
        if (Number.isFinite(estimate) && estimate > 0) gate.estimate = estimate;
        gate.budget = writeBudgetFor(state.model, config, null, gate.estimate);
        const saidPurpose = String(args?.purpose ?? '').trim();
        if (saidPurpose) gate.purpose = saidPurpose;
        if (firstOpen) {
            emit(run, observer, {
                type: 'write.ready',
                callId,
                purpose: gate.purpose || null,
                outputTokens: gate.estimate,
                maxOutputTokens: gate.budget,
                path: typeof args?.path === 'string' && args.path.trim() ? args.path.trim() : null,
            });
        }
        const changes = [];
        let backDone = null;
        const summaryParts = [firstOpen ? 'write gate opened' : 'write gate already open'];
        if (back.wanted && state.backRequests < BACK_REQUEST_LIMIT) {
            state.backRequests += 1;
            const mode = howOf(back.how);
            const current = await currentTextOf(base, back.path);
            const previous = current.text;
            const existed = current.exists;
            // **The model of the write.** A hard file (a long stylesheet or component, a
            // word of complexity in the task) or the explicit `model: "stronger"` of the
            // main agent is written by the stronger model of the family of the run model;
            // the rest of the run stays on its own model.
            const runModel = state.model ?? (typeof frame?.model === 'string' && frame.model.trim() ? frame.model.trim() : model ?? config?.model ?? null);
            const activeStep = state.plan?.enabled
                ? (state.plan.steps.find((step) => step.id === state.plan.activeId) ?? null)
                : null;
            const chosen = writeModelFor({
                runModel,
                requested: back.model,
                stronger: back.stronger,
                path: back.path,
                prompt: back.prompt,
                purpose: gate.purpose,
                current: previous,
                config,
                effort: state.effort ?? frame?.effort ?? null,
            });
            const writeModel = chosen.model ?? runModel;
            const budget = writeBudgetFor(writeModel, config, null, back.estimate ?? gate.estimate);
            if (current.tooBig) {
                backDone = {
                    ok: false,
                    path: back.path,
                    content: '',
                    bytes: 0,
                    answer: '',
                    error: 'The file is bigger than 2 MiB; the server does not rewrite a file of that size through a back request. Use `replace_in_file` with the exact fragment.',
                    mode: mode.mode,
                    edits: null,
                    state: '',
                    model: writeModel,
                    escalated: chosen.escalated,
                    contextFiles: [],
                };
            } else if (isArchiveName(back.path)) {
                backDone = {
                    ok: false,
                    path: back.path,
                    content: '',
                    bytes: 0,
                    answer: '',
                    error: 'The file is compressed (.gz/.svgz, .br, .bz/.bz2, .zip): a back request writes text, not a packed file. Use `write_archive` (or `write_file` / `replace_in_file` on the compressed path) so the archive is unpacked and packed back in the same format.',
                    mode: mode.mode,
                    edits: null,
                    state: '',
                    model: writeModel,
                    escalated: chosen.escalated,
                    contextFiles: [],
                };
            } else {
                emit(run, observer, {
                    type: 'back.request',
                    callId,
                    path: back.path,
                    prompt: back.prompt,
                    purpose: gate.purpose || null,
                    mode: mode.mode,
                    from: back.from || null,
                    to: back.to || null,
                    maxOutputTokens: budget,
                    model: writeModel,
                    escalated: chosen.escalated,
                    reason: chosen.reason || null,
                    stronger: back.stronger === true,
                });
            }
            const client = backDone ? null : await api().catch(() => null);
            const proxy = backDone ? null : await mcpProxy();
            if (!backDone) backDone = await runBackRequest({
                client,
                config,
                model: writeModel,
                runModel,
                effort: backRequestEffort(state, frame, chosen),
                path: back.path,
                prompt: back.prompt,
                purpose: gate.purpose,
                how: back.how,
                estimate: back.estimate ?? gate.estimate,
                budget,
                from: back.from,
                to: back.to,
                root: base,
                current: previous,
                signal,
                notify: null,
                context: back.context,
                task: typeof frame?.prompt === 'string' ? frame.prompt : '',
                planStep: activeStep,
                recentChanges: Array.isArray(state.changedFiles) ? state.changedFiles : [],
                // **The write goes through the same road as a tool call.** When the editor
                // holds the tool of the file system (the bus with a client), the editor
                // writes through the VSCode API; otherwise the server writes the file.
                write: async (rel, content, options = {}) => {
                    // **A patch is computed against the file the model was shown.** The
                    // file on the disk must still be that file: a file changed in the
                    // meantime (by the user or by another tool) is not overwritten — the
                    // model is told to read it again and repeat the change.
                    const now = await diskTextNow(base, rel);
                    if (existed) {
                        if (now === null) {
                            throw new Error('The file disappeared while the patch was being prepared; nothing was written. Read the directory and write it again.');
                        }
                        if (now !== previous) {
                            throw new Error('The file changed on disk while the patch was being prepared; nothing was written. Read the file again and repeat the change.');
                        }
                    } else if (now !== null) {
                        throw new Error('The file already exists on the disk; a back request that creates a file does not overwrite it. Read the file and use a targeted edit.');
                    }
                    const patchMode = existed && options?.mode === 'patch';
                    // **The file system of the editor first.** In a session of the protocol
                    // with the file system of the client, the editor writes through its own
                    // API (the unsaved buffers and the undo of the editor stay in the game).
                    if (typeof state.writer === 'function') {
                        await state.writer(rel, content);
                        return patchMode ? `edited ${rel}` : `wrote ${rel}`;
                    }
                    // On the bus the editor holds `write_file` (the editor claimed it), so
                    // the call goes to the editor through the VSCode API; with no holder
                    // the server writes the file itself with its own gate.
                    const answer = await hub.runTool(run.id, 'write_file', {
                        path: rel,
                        content,
                        overwrite: existed,
                    }, {
                        root: base,
                        config,
                        signal,
                        approve: frame?.approve ?? approve,
                        client,
                        mcpTools: Array.isArray(proxy?.tools) ? proxy.tools : [],
                        callMcp: proxy ? (toolName, toolArgs) => proxy.call(toolName, toolArgs) : null,
                    });
                    if (!answer?.ok) throw new Error(answer?.error ?? 'The file could not be written.');
                    return typeof answer.output === 'string' ? answer.output : '';
                },
            });
            if (backDone.ok) {
                state.cache.clear();
                changes.push({ op: existed ? (backDone.mode === 'patch' ? 'edit' : 'overwrite') : 'create', path: backDone.path });
                if (Array.isArray(state.changedFiles) && !state.changedFiles.includes(backDone.path)) {
                    state.changedFiles.push(backDone.path);
                    if (state.changedFiles.length > 12) state.changedFiles.splice(0, state.changedFiles.length - 12);
                }
            }
            if (sink && changes.length) sink.push(...changes);
            emit(run, observer, {
                type: 'back.result',
                callId,
                path: backDone.path,
                ok: backDone.ok,
                bytes: backDone.bytes,
                mode: backDone.mode,
                error: backDone.error ?? null,
                edits: Array.isArray(backDone.edits) ? backDone.edits : null,
                state: typeof backDone.state === 'string' ? backDone.state.slice(0, 24000) : '',
                model: writeModel,
                escalated: chosen.escalated,
                reason: chosen.reason || null,
                contextFiles: Array.isArray(backDone.contextFiles) ? backDone.contextFiles : [],
            });
            summaryParts.push(backDone.ok
                ? `wrote ${backDone.path}${chosen.escalated ? ` (by ${writeModel})` : ''}`
                : `back request failed: ${backDone.error ?? 'unknown error'}`);
            if (backDone) {
                let output = gate.estimate === null
                    ? 'Write-ready. The writing tools are open for the next turn: write the files in one turn, several calls together. A back request writes a file for you in a separate narrow request of its own.'
                    : `Write-ready. The writing tools are open for the next turn, and the write is budgeted at ${gate.budget} tokens. Write the files in one turn, several calls together. A back request writes a file for you in a separate narrow request with that budget.`;
                if (gate.purpose) output += ` The purpose of the write is «${gate.purpose}».`;
                if (backDone.model && backDone.model !== runModel) {
                    output += ` The write was answered by the stronger model ${backDone.model}${chosen.reason ? ` (${chosen.reason})` : ''}.`;
                }
                output += ' ' + backRequestAnswer(backDone);
                return result(
                    Boolean(backDone.ok),
                    output,
                    summaryParts.join('; '),
                    changes,
                    backDone.ok ? null : (backDone.error ?? 'The file was not written.'),
                );
            }
        } else if (gate.purpose) {
            gate.guides = await purposeGuides(gate.purpose, { path: '' }).catch(() => '');
        }
        let output = gate.estimate === null
            ? 'Write-ready. The writing tools are open for the next turn: write the files in one turn, several calls together. A back request writes a file for you in a separate narrow request of its own.'
            : `Write-ready. The writing tools are open for the next turn, and the write is budgeted at ${gate.budget} tokens. Write the files in one turn, several calls together. A back request writes a file for you in a separate narrow request with that budget.`;
        if (gate.purpose) output += ` The purpose of the write is «${gate.purpose}».`;
        if (!backDone && back.wanted) {
            output += ` The back request was not made: ${BACK_REQUEST_LIMIT} requests per run are the limit. Write the file yourself with \`write_file\`.`;
            summaryParts.push('back request limit reached');
        }
        return result(true, output, summaryParts.join('; '), changes);
    };

    /**
     * Run one tool of the model: the holder of the tool runs it, or the server does.
     * @param {object} run
     * @param {object} frame
     * @param {string} name
     * @param {object} args
     * @param {AbortSignal|null} signal
     * @param {object[]|null} [sink] where the changes of the tool are collected
     * @returns {Promise<{ ok: boolean, output: string, summary: string, changes: object[], error: string|null }>}
     * @ai.hint io
     */
    const runTool = async (run, frame, name, args, signal, sink = null, callId = null, observer = null, state = null) => {
        // The начало вызова: без аргументов — они придут отдельно, через
        // `tool.args.done`. The редактор покажет карточку вызова, когда аргументы дойдут.
        const started = {
            // The имя события — как в протоколе: `tool.call.start` и `tool.call.done`.
            // Раньше здесь было `tool.exec.*` — и адаптер протокола их не слышал.
            type: 'tool.call.start',
            name,
            // The id вызова: без него редактор не может связать начало и конец
            // одного вызова инструмента.
            callId,
            category: TOOL_SPECS[name]?.category ?? (isPlanTool(name) ? PLAN_TOOL_SPEC.category : (WRITE_READY_NAMES.includes(name) ? WRITE_READY_SPEC.category : null)),
            risk: TOOL_SPECS[name]?.risk ?? (isPlanTool(name) ? PLAN_TOOL_SPEC.risk : (WRITE_READY_NAMES.includes(name) ? WRITE_READY_SPEC.risk : null)),
        };
        // The вызов уже объявлен событием `tool.call.start` из потока модели — но шина
        // читает свои кадры, и они должны быть и у неё.
        publish(run.id, started);
        if (typeof observer === 'function') observer(started);
        const finish = (answer) => {
            const done = {
                type: 'tool.call.done',
                name,
                callId,
                ok: Boolean(answer?.ok),
                summary: answer?.summary || (answer?.ok ? 'done' : 'failed'),
                changes: Array.isArray(answer?.changes) ? answer.changes : [],
                error: answer?.error ?? null,
                // The выход инструмента — то, что увидела модель. Без него панель
                // показывает только «ran the tool», и пользователь не видит, почему
                // агент спрашивает одно и то же снова.
                output: typeof answer?.output === 'string' ? answer.output : '',
                // The picture of a tool that looks at one: a small copy for the panel.
                preview: answer?.preview ?? null,
            };
            publish(run.id, done);
            if (typeof observer === 'function') observer(done);
            if (sink && Array.isArray(answer?.changes)) sink.push(...answer.changes);
            const finished = {
                ok: Boolean(answer?.ok),
                output: typeof answer?.output === 'string' ? answer.output : '',
                summary: typeof answer?.summary === 'string' ? answer.summary : '',
                changes: Array.isArray(answer?.changes) ? answer.changes : [],
                error: answer?.error ?? null,
            };
            trackToolOutcome(state, name, finished);
            return finished;
        };
        // **The plan and the progress.** The plan tool changes no file: it is always open,
        // and a step whose budget is spent cannot touch the world either.
        if (isPlanTool(name)) {
            if (!state?.plan?.enabled) {
                return finish({
                    ok: false,
                    output: '',
                    summary: 'plan is not available',
                    changes: [],
                    error: `${PLAN_TOOL_NAME} is not a tool of this run.`,
                });
            }
            const limit = Number.isSafeInteger(state.plan.turnLimit) ? state.plan.turnLimit : 24;
            const applied = applyPlanUpdate(state.plan, args ?? {});
            if (!applied.ok) {
                return finish({
                    ok: false,
                    output: '',
                    summary: 'plan rejected',
                    changes: [],
                    error: applied.error,
                });
            }
            const snapshot = publishPlan(run, state, observer, true);
            // The model may mark its step done without naming the next one: the next ready
            // step is already active in the snapshot (`applyPlanUpdate` picks it), and it
            // is announced to the model on the next turn (`preparePlanPhase`).
            const { active } = ensureActiveStep(state.plan);
            let output = applied.output;
            if (active) {
                const used = Number.isSafeInteger(state.plan.stepTurns[active.id]) ? state.plan.stepTurns[active.id] : 0;
                const left = Math.max(1, limit - used);
                if (left <= Math.max(1, Math.ceil(limit / 5))) {
                    output += `\n\nWarning: the step ${active.id} has ${left} turn(s) left of its budget: finish what is essential first, and write the files.`;
                }
            }
            return finish({
                ok: true,
                output,
                summary: `plan ${snapshot.progress.done + snapshot.progress.failed + snapshot.progress.skipped}/${snapshot.progress.total}`,
                changes: [],
                error: null,
            });
        }
        // **The write gate.** A run with writing tools inspects first and opens the gate
        // with `write_ready`; an action called before the gate — or in the turn of the gate
        // itself — is not run.
        if (state?.gate?.gated && isActionToolName(name, state.catalog) && !state.gate.readyAtTurnStart) {
            const message = state.gate.open
                ? 'The write gate is open, but this turn was the turn of the inspection. Write the file in the next turn: every file may be written there, several calls in one turn.'
                : 'The tool was not run: the write gate is closed. Call `write_ready` (alias `ready_write`) first — alone or together with your reads — and write the files in the next turn.';
            return finish({
                ok: false,
                output: '',
                summary: 'write gate closed',
                changes: [],
                error: message,
            });
        }
        if (WRITE_READY_NAMES.includes(name) && state) {
            try {
                return finish(await writeGate(run, frame, state, args ?? {}, signal, sink, callId, observer));
            } catch (error) {
                return finish({
                    ok: false,
                    output: '',
                    summary: 'write gate failed',
                    changes: [],
                    error: error?.message ?? String(error),
                });
            }
        }
        // **The cache of the reads.** A second read of the same place of an unchanged file
        // costs the context of the run for nothing: the answer says that the file is already
        // read and unchanged instead of repeating its text. A write clears the cache.
        let cacheableRead = Boolean(state?.cache) && bareToolName(name) === 'read_file' && typeof args?.path === 'string';
        let cacheKey = '';
        let stamp = null;
        if (cacheableRead) {
            try {
                const located = await resolveInside(rootOf(run, frame), args.path, { allowRoot: false });
                const info = await stat(located.abs);
                stamp = `${info.size}:${info.mtimeMs ?? 0}`;
                cacheKey = `${located.rel}|${args.start_line ?? ''}|${args.end_line ?? ''}`;
                if (state.cache.get(cacheKey) === stamp) {
                    return finish({
                        ok: true,
                        output: `The file ${located.rel} is already read in this conversation and has not changed since. Its content is above in the history; do not read it again.`,
                        summary: `already read ${located.rel}`,
                        changes: [],
                        error: null,
                    });
                }
            } catch {
                // The path is not a readable file yet: the tool reports the real reason.
                cacheableRead = false;
            }
        }
        let answer;
        try {
            // **The external MCP servers first.** The tool of an external server belongs to
            // it and to nobody else: the model calls `server__tool`, and the call goes to
            // the server that owns the tool.
            const proxy = await mcpProxy();
            if (proxy?.has(name)) {
                const result = await proxy.call(name, args);
                answer = {
                    ok: Boolean(result?.ok),
                    output: typeof result?.text === 'string' ? result.text : '',
                    summary: result?.ok ? 'done' : 'failed',
                    changes: [],
                    error: result?.error ?? null,
                };
            } else {
                answer = await hub.runTool(run.id, name, args, {
                    root: rootOf(run, frame),
                    config,
                    signal,
                    approve: frame?.approve ?? approve,
                    // **Закон трёх попыток.** Провал программы чинит модель: починке нужен
                    // клиент API, и он у агента уже есть.
                    client: await api().catch(() => null),
                    // **The tools of the external MCP servers.** A program of Code Mode may
                    // call them by the names of the catalog of the model — `server__tool` —
                    // so the house hands the proxy to the runner of the tools.
                    mcpTools: Array.isArray(proxy?.tools) ? proxy.tools : [],
                    callMcp: proxy ? (toolName, toolArgs) => proxy.call(toolName, toolArgs) : null,
                });
            }
        } catch (error) {
            answer = {
                ok: false,
                output: '',
                summary: '',
                changes: [],
                error: error?.message ?? String(error),
            };
        }
        if (state?.cache) {
            if (cacheableRead && answer?.ok && cacheKey && stamp) {
                state.cache.set(cacheKey, stamp);
            } else if (answer?.ok && isActionToolName(name, state.catalog)) {
                // The world changed: the remembered reads are stale.
                state.cache.clear();
                const changedPath = typeof args?.path === 'string' && args.path.trim() ? args.path.trim() : '';
                if (changedPath && Array.isArray(state.changedFiles) && !state.changedFiles.includes(changedPath)) {
                    state.changedFiles.push(changedPath);
                    if (state.changedFiles.length > 12) state.changedFiles.splice(0, state.changedFiles.length - 12);
                }
            }
        }
        return finish(answer);
    };

    /**
     * The id of the session of a run, as the provider wants it.
     *
     * **The session is the run.** The requests of one run are one dialog, and the provider
     * groups them by the id: RouterAI takes `session_id` (up to 256 characters) and names
     * it as the id that groups the requests of a dialog or of an agent workflow. A run of
     * the house has its own id, so the id of the run is the id of the session — and a
     * caller that names its own session wins.
     *
     * @param {object} run the run of the bus, or the run of a session of the protocol
     * @returns {string|null} the id of the session, or null when the run has none
     * @ai.hint pure
     */
    const sessionIdOf = (run) => {
        const named = typeof config?.sessionId === 'string' && config.sessionId.trim() ? config.sessionId.trim() : null;
        if (named) return named.slice(0, 256);
        const id = typeof run?.id === 'string' && run.id.trim() ? run.id.trim() : null;
        return id ? id.slice(0, 256) : null;
    };

    /** How many times one turn asks the model when the network lets it down. */
    const ASK_ATTEMPTS = 3;

    /** The pause before the next attempt of a turn, ms. */
    const ASK_BACKOFF_MS = [1500, 4000];

    /**
     * Is the failure of a turn worth another attempt?
     *
     * A turn that died on the network did nothing: the tools are run only **after** the
     * model answered, so nothing was executed and the same request may be sent again.
     * A cancel is not a failure of the network, and a refusal of the host (no money, a
     * wrong model) is not to be paid for twice.
     *
     * @param {unknown} error
     * @param {AbortSignal|null} signal
     * @returns {boolean}
     * @ai.hint pure
     */
    const askAgain = (error, signal) => {
        if (signal?.aborted) return false;
        const code = String(error?.code ?? '');
        if (code === 'ABORTED' || code === 'ABORT_ERR' || error?.name === 'AbortError') return false;
        if (error?.retryable === true) return true;
        const status = Number(error?.status ?? 0);
        return status === 408 || status === 429 || (status >= 500 && status <= 599);
    };

    /**
     * Why a parsed answer of the model cannot be used as a turn of the run.
     *
     * A gateway may answer 200 with `response.failed` or with an empty `response.completed`;
     * such an answer looks like a final text without tool calls, and the run used to end as
     * "completed" with no work done — the panel showed «запуск готово». An answer is a turn
     * only when the response finished, was not refused and carries either a text or calls.
     *
     * @param {object|null} parsed the answer of `parseResponse`
     * @returns {{ reason: string, message: string, retryable: boolean }|null}
     * @ai.hint pure
     */
    const answerProblem = (parsed) => {
        const error = parsed?.error && typeof parsed.error === 'object' ? parsed.error : null;
        if (error || parsed?.status === 'failed') {
            const detail = String(error?.message ?? error?.code ?? '').trim() || 'the gateway reported a failed response';
            return { reason: 'failed', message: `The model response failed: ${detail}`, retryable: true };
        }
        if (parsed?.status === 'incomplete') {
            const detail = String(parsed?.raw?.incomplete_details?.reason ?? parsed?.incomplete_details?.reason ?? 'incomplete').trim();
            return { reason: 'incomplete', message: `The model response was incomplete (${detail}).`, retryable: false };
        }
        if (String(parsed?.refusal ?? '').trim()) {
            return { reason: 'refused', message: `The model refused: ${String(parsed.refusal).trim()}`, retryable: false };
        }
        const calls = Array.isArray(parsed?.toolCalls) ? parsed.toolCalls : [];
        const output = Array.isArray(parsed?.raw?.output) ? parsed.raw.output : [];
        if (!String(parsed?.text ?? '').trim() && !calls.length && !output.length) {
            return { reason: 'empty', message: 'The model answered with no text and no tool calls.', retryable: true };
        }
        return null;
    };

    /**
     * Ask the model once and return the answer.
     *
     * A stream that the gateway cuts in the middle — a reasoning model thinks for minutes,
     * and a proxy may close the socket — used to kill the whole run: the turns before it
     * were kept, but the turn that died took the work of the run with it. So a turn that
     * failed on the network is asked again, and the retry is written into the log of the
     * run: nothing is lost, and the panel says what happened.
     *
     * @param {object} run
     * @param {{ input: object[], tools: object[], system: string, signal: AbortSignal|null }} options
     *   `tools` — the catalog of the tools of the model: the own ones and the ones of the
     *   clients of the bus.
     * @returns {Promise<object>} the parsed answer of the model
     * @ai.hint io
     */
    const ask = async (run, { input, tools, system, signal, onEvent = null, model: asked = null, effort = null, summary = null, maxOutputTokens = null }) => {
        const client = await api();
        // The model of the run: the frame of the client wins over the model of the house.
        // The editor names the model the user chose, and the house keeps its own for the
        // runs that say nothing.
        const wanted = resolveModelRef(asked ?? model ?? config?.model ?? null, config, { effort: effort ?? config?.reasoning?.effort ?? null });
        let formatFallback = false;
        for (let attempt = 1; attempt <= ASK_ATTEMPTS; attempt += 1) {
            try {
                const raw = await client.responses.create({
                    model: wanted,
                    instructions: system,
                    input,
                    tools: tools.length
                        ? tools.map((tool) => ({
                            type: 'function',
                            name: tool.name,
                            description: tool.description ?? '',
                            parameters: tool.parameters ?? { type: 'object', properties: {} },
                        }))
                        : null,
                    // The thinking of the run: what the frame of the client asked for, else the
                    // setting of the house. The panel may ask for a more detailed summary.
                    effort: effort ?? config?.reasoning?.effort ?? null,
                    summary: summary ?? config?.reasoning?.summary ?? null,
                    toolChoice: tools.length ? (config?.toolChoice ?? 'auto') : null,
                    parallelToolCalls: tools.length ? (config?.parallelToolCalls ?? true) : null,
                    // The switches of the gateway (RouterAI): the reasoning text of the
                    // answer and the strict JSON schema. The model of the agent works on
                    // the host that lists both among the parameters of the model.
                    structuredOutputs: config?.structuredOutputs ?? true,
                    includeReasoning: config?.includeReasoning ?? true,
                    // The ceiling of the answer: the write turn gets the budget that the
                    // estimate of the write earned; a read turn gets the reduced cap.
                    maxOutputTokens: Number.isSafeInteger(maxOutputTokens) && maxOutputTokens > 0 ? maxOutputTokens : null,
                    // **The session of the run.** The requests of one run share the id, so the
                    // provider groups them. The run of the house has its own id — and the
                    // conversation of the client is the conversation of the run.
                    sessionId: sessionIdOf(run),
                    stream: true,
                    signal,
                    onEvent: (event) => {
                        forward(run, event);
                        if (typeof onEvent === 'function') onEvent(event);
                    },
                });
                const parsed = parseResponse(raw, { schemaName: null });
                const problem = answerProblem(parsed);
                if (problem) {
                    throw new ApiError(problem.message, {
                        code: 'BAD_ANSWER',
                        retryable: problem.retryable,
                        apiCode: problem.reason,
                    });
                }
                return parsed;
            } catch (error) {
                // **The format refusal is not the end of the run.** The provider may refuse
                // an image or an attachment; the text of the conversation is still good.
                // Remove the attachments from the conversation and ask again — the work
                // goes on and the model tries another way.
                if (!formatFallback && looksLikeFormatRefusal(error)) {
                    formatFallback = true;
                    const cleaned = sanitizeRequestInput(input);
                    if (Array.isArray(input)) {
                        input.splice(0, input.length, ...cleaned);
                    }
                    const note = `The provider refused the request format (${error?.message ?? error}). The images and the attachments were removed from the conversation; asking again so the work can continue another way.`;
                    publish(run.id, { type: 'warning', message: note });
                    logs.reasoning(run.id, '', { start: true });
                    logs.reasoning(run.id, `> ${note}\n`);
                    continue;
                }
                if (attempt >= ASK_ATTEMPTS || !askAgain(error, signal)) throw error;
                const pause = ASK_BACKOFF_MS[attempt - 1] ?? 4000;
                const note = error?.code === 'BAD_ANSWER'
                    ? `Ход не дал пригодного ответа (${error?.message ?? error}). Повтор хода ${attempt + 1} из ${ASK_ATTEMPTS} через ${pause} мс.`
                    : `Сеть оборвала ход (${error?.message ?? error}). Повтор хода ${attempt + 1} из ${ASK_ATTEMPTS} через ${pause} мс.`;
                publish(run.id, { type: 'warning', message: note });
                // The retry is a part of the log of the run: its own block of the thinking.
                logs.reasoning(run.id, '', { start: true });
                logs.reasoning(run.id, `> ${note}\n`);
                await new Promise((resolve) => {
                    const timer = setTimeout(resolve, pause);
                    timer.unref?.();
                });
                if (signal?.aborted) throw error;
            }
        }
        // The loop always returns or throws; this is here for the reader.
        throw new Error('The turn was not answered.');
    };

    /**
     * Answer one prompt directly, without a run of the bus.
     *
     *   The agent of the bus works through **runs**: the bus gives it the frame of the
     *   client, and the events of the work go out as `run.event`. The Agent Client
     *   Protocol has no runs — it has sessions and prompts. So the agent needs a way to
     *   answer a prompt on its own, with the same streaming and the same tools.
     *
     *   The difference is only in the bookkeeping: a run of the bus has an id of its own
     *   and lives in the hub. Here the id of the session is the id of the run, and the
     *   tools still go through the hub — so a client that holds a tool still runs it
     *   itself, and the rights are still asked the same way.
     *
     * @param {{ run?: object, prompt: string, parts?: object[], tools?: string[],
     *           signal?: AbortSignal|null, onEvent?: Function|null,
     *           takeInput?: Function|null }} request
     * @returns {Promise<{ text: string, stopReason: string }>}
     * @ai.hint io
     */
    const answerBody = async (request = {}) => {
        const asked = typeof request.prompt === 'string' ? request.prompt : '';
        const signal = request.signal ?? null;
        // The слова оператора: функция, которая отдаёт накопленное. The клиент может
        // прислать текст посреди работы, и агент заберёт его на следующем ходе.
        const takeInput = typeof request.takeInput === 'function' ? request.takeInput : null;
        const run = {
            id: String(request.run?.id ?? `acp-${Date.now().toString(36)}`),
            cwd: String(request.run?.cwd ?? root),
            controller: { signal },
        };
        // The run of a session of the protocol: у него нет владельца-сокета, но есть
        // **слушатель** — агент протокола, который спрашивает клиента о правах.
        const direct = typeof request.openRun === 'function' ? request.openRun(run.id) : null;
        if (direct && typeof request.onApproval === 'function') {
            request.onApproval(run.id, (event) => {
                // The decision of the client: `yes`, `no`, `always` or `abort`.
                if (typeof request.answerApproval === 'function') {
                    request.answerApproval(run.id, String(event?.requestId ?? ''), String(event?.decision ?? 'abort'));
                }
            });
        }
        // The отмена детей: клиент шлёт `session/cancel` с id ребёнка, а дом знает его
        // по `homeId`. Реестр детей — на запуск сессии, чтобы отмена нашла нужного.
        const childRuns = new Map();
        if (direct && typeof request.onCancelChild === 'function') {
            request.onCancelChild((homeId) => {
                const child = childRuns.get(String(homeId ?? ''));
                if (child) child.controller.abort();
            });
        }
        // The events of the work идут и в шину, и наблюдателю: тот, кто спрашивает,
        // должен видеть текст и вызовы инструментов так же, как это видит редактор.
        const observer = typeof request.onEvent === 'function' ? request.onEvent : null;
        const frame = {
            command: 'run',
            cwd: run.cwd,
            prompt: asked,
            approve: 'ask',
        };
        // **The model of the session.** The client names the model it wants, and the model
        // may change while the agent works: `modelOf` is asked again on every turn, so the
        // new model answers the next turn — with the whole conversation, the tools and the
        // rights of the run.
        const modelOf = typeof request.modelOf === 'function'
            ? request.modelOf
            : () => (typeof request.model === 'string' && request.model.trim() ? request.model.trim() : null);
        let currentModel = null;
        // **The parts of the prompt** — the pictures and the files that came with it. The
        // client of the protocol sends them beside the words, and the model must see
        // them: a picture stays a picture, and it does not become a wall of base64 in
        // the text.
        const parts = Array.isArray(request.parts) ? request.parts : [];
        const content = [textPart(asked)];
        for (const part of parts) {
            if (part && typeof part === 'object') content.push(part);
        }
        const input = [{ role: 'user', content }];
        // The tools of the run as the model sees them: the definitions. The caller of the
        // protocol names the tools it wants, and a name is not a tool — the model needs
        // the description and the shape of the arguments.
        const own = toolsOfRun(config, frame);
        const requested = Array.isArray(request.tools) && request.tools.length ? request.tools : own;
        const tools = toolDefinitionsOf(own, requested);
        // The tools of the external MCP servers: the model calls them by the name of their
        // server, and the call goes to the server that owns the tool.
        const proxy = await mcpProxy();
        const mcpTools = Array.isArray(proxy?.tools) ? proxy.tools : [];
        if (mcpTools.length) { tools.push(...mcpTools); }
        const state = createRunState(tools);
        // The writer of the session of the protocol: the client of the protocol writes
        // through its own file system (`fs/write_text_file`, the editor API) when it has it.
        state.writer = typeof request.writeFile === 'function' ? request.writeFile : null;
        // The mode of the session: он решает, чем живёт агент — его слова и его бюджет.
        const mode = String(request.mode ?? 'run');
        // The правило делегирования: без него модель не знает, что работа может уйти
        // в субагента. В прогоне шины оно есть, и в ходе протокола — тоже.
        const base = rootOf(run, frame);
        // **The card of the project.** The agent of the editor works in a project it has
        // not seen: the card tells it what the project is (the kind of it, the manifest, the
        // files of the entry), and the rules of the project (`AGENTS.md`) come with it.
        //
        // The context is collected **once** for the session: the prompts of a session
        // share the project, and the card of a project does not change under the work.
        let contextInfo = { text: '', card: null };
        const collectContext = !contexted.has(run.id);
        if (collectContext) {
            contexted.add(run.id);
            contextInfo = await runContext(base, asked, config);
            if (contextInfo.text) {
                content.push(textPart(`Context:\n${contextInfo.text}`));
            }
        }
        const skillCatalogue = buildSkillInstructions(await discoverSkills(base, {
            extraDirs: skillsDirectory(config) ? [skillsDirectory(config)] : [],
        }));
        const webNote = webWorkNote({
            tools: tools.map((tool) => String(tool?.name ?? '')).filter(Boolean),
            card: contextInfo.card,
            task: asked,
        });
        const handOver = tools.some((tool) => tool?.name === 'subagent') ? subagentNote(SERVER_SUBAGENT_NAMES) : '';
        // The memory of the project: the decisions that were already made.
        const memory = tools.some((tool) => tool?.name === 'call_ai_memory') ? memoryNote() : '';
        // The pictures of the house: the model must know the CLI is there and that its
        // help is one call away — without the note the model guesses the flags and fails.
        const pictures = tools.some((tool) => tool?.name === 'ai_image')
            ? 'The `ai_image` tool runs the `ai-image` CLI of the house. Read the help of a command before using it: call `ai_image` with command `help` and args `["<command>"]` (for example `["edit"]`, `["background"]`, `["crop"]`, `["trim"]`, `["vectorize"]`). Name the output with `--out <file>`. For an element of the reference picture: crop the box out of the reference; for a crop with overlapping objects or lettering use `edit` with a prompt that names exactly what has to go and where it is and a model with native alpha (`ai-image edit <crop> "remove background from image and chess piece from left-top corner" --background transparent --image-model google/gemini-nano-banana-3 --out <file.png>`; the same with `bytedance-seed/seedream-5-5`), or `background <crop> --subject "<object>" --trim --out <file.png>` for a clean isolated subject; vectorize a shape with `vectorize <crop> --out <file.svg>`; look at the result with `view_image` and trim the transparent margins. The local `alpha --alpha-mode contour|flat|key` modes are for flat backgrounds only — do not loop on them, change the prompt/model once and move on. Never repeat the same image command with the same arguments, and never replace an element cut from the reference with an old asset of the shared library.'
            : '';
        const cliNote = tools.some((tool) => tool?.name === 'ai_cli')
            ? 'The `ai_cli` tool is the free door to every CLI of the house (`ai-image`, `ai-measure`, `ai-decompose`, `ai-webdev`, `ai`) with its own flags; `ai_cli_help` is the manual. The `ai_measure` tool measures a reference (palette, `crop --smart --aspect 16:9 --focus x,y,w,h`, split, tokens). The `asset_*` tools reach the shared library of the house, which is shared across projects: use it only for generic reusable icons/illustrations, check the source and look at the asset first, and never use it instead of artwork cut from the reference of this task.'
            : '';
        const gateNote = state.gate.gated ? WRITE_GATE_NOTE : '';
        const system = [
            typeof request.instructions === 'string' && request.instructions.trim()
                ? request.instructions
                : RUN_INSTRUCTIONS,
            gateNote,
            webNote,
            skillCatalogue,
            memory,
            handOver,
            pictures,
            cliNote,
        ].filter(Boolean).join('\n\n');
        const maxTurns = Number.isSafeInteger(request.maxTurns) && request.maxTurns > 0
            ? request.maxTurns
            : (Number.isSafeInteger(config?.limits?.maxTurns) && config.limits.maxTurns > 0
                ? config.limits.maxTurns
                : 24);
        // **The plan and the progress.** A run with tools keeps a plan: the plan tool is
        // offered to the model, and the budget of the turns is counted for every step.
        if (tools.length && mode !== 'chat') {
            enablePlan(state, tools, maxTurns);
        }
        // The events of the run идут в наблюдателя: `publish` уже зовёт `onEvent`, но
        // здесь у прогона нет читателя шины — поэтому подписка своя.
        const seen = typeof observer === 'function'
            ? (event) => observer(event)
            : null;
        const changes = [];
        let text = '';
        let limitReached = false;
        const pushInput = (line) => {
            input.push({ role: 'user', content: [textPart(String(line ?? ''))] });
        };
        for (let turn = 1; ; turn += 1) {
            // **The слова оператора.** The клиент может прислать текст, пока агент
            // работает: слова ждут своего хода и попадают в запрос модели как слова
            // пользователя. The same rule the bus of the house keeps — the input of the
            // operator is delivered when the agent waits for it.
            const operator = typeof takeInput === 'function' ? takeInput() : [];
            if (Array.isArray(operator) && operator.length) {
                const words = operator
                    .map((line) => String(line ?? '').trim())
                    .filter(Boolean)
                    .map((line) => `- ${line}`)
                    .join('\n');
                if (words) {
                    pushInput(`## The operator says\n${words}\n\nIf the words change the work, correct the plan with \`${PLAN_TOOL_NAME}\` first.`);
                }
            }
            // **The model may change under the work** — the client names another one while
            // the agent works. The next turn is answered by it, and everything above stays:
            // the conversation with the calls of the tools, the files, the rights.
            const nextModel = modelOf();
            if (nextModel && nextModel !== currentModel) {
                const previous = currentModel;
                currentModel = nextModel;
                if (previous) {
                    pushInput(
                        `## The model is changed\nFrom now on you are ${currentModel}. You take over from ${previous}.`
                        + ' The work is going on: everything above — the task, what was read, what was written, the results of the tools — is yours now. Continue it from where it stopped. Do not begin again, and do not ask again what was already answered.',
                    );
                    seen?.({ type: 'model.changed', model: currentModel, previous });
                }
            }
            state.turn = turn;
            state.gate.readyAtTurnStart = state.gate.open;
            state.model = currentModel;
            state.effort = frame?.effort ?? null;
            // **The plan phase of the turn:** the budget of the active step, the next step,
            // a blocked plan or a finished one. Without the plan the run keeps the flat
            // budget of the turns.
            let phaseInfo = { phase: 'free', active: null, limitReached: false, stop: false, reason: 'off' };
            if (state.plan.enabled) {
                phaseInfo = preparePlanPhase({ run, state, observer: seen, maxTurns, input, pushUser: pushInput });
                if (phaseInfo.stop) {
                    limitReached = true;
                    if (phaseInfo.reason === 'blocked') {
                        const waiting = (phaseInfo.waiting ?? []).join(', ');
                        seen?.({ type: 'warning', message: `The plan has no ready step: ${waiting || 'a failed dependency'}. The run stops.` });
                    } else if (phaseInfo.reason === 'complete') {
                        seen?.({ type: 'warning', message: 'The plan is finished, but the model did not give the final report. The run stops.' });
                    } else if (phaseInfo.reason === 'planning') {
                        seen?.({ type: 'warning', message: `The limit of the turns is reached: ${maxTurns} — the plan was not written.` });
                    }
                    break;
                }
            } else if (turn > maxTurns) {
                limitReached = true;
                break;
            }
            if (state.gate.open && !state.gate.craftSent) {
                state.gate.craftSent = true;
                pushInput(WRITE_CRAFT);
            }
            if (state.gate.open && !state.gate.purposeApplied) {
                state.gate.purposeApplied = true;
                const block = purposeBlock({ purpose: state.gate.purpose, guides: state.gate.guides });
                if (block) pushInput(block);
            }
            const turning = toolsForTurn(tools, state);
            const writeTurn = Boolean(state.gate.open && state.gate.signaledTurn !== turn);
            const answerOfModel = await ask(run, {
                input,
                tools: turning,
                system,
                signal,
                model: currentModel,
                effort: frame?.effort ?? null,
                summary: frame?.summary ?? null,
                maxOutputTokens: writeTurn ? state.gate.budget : null,
                onEvent: (event) => {
                    forward(run, event);
                    seen?.(event);
                },
            });
            if (answerOfModel.text) text = answerOfModel.text;
            logs.turn(run.id);
            const calls = Array.isArray(answerOfModel.toolCalls) ? answerOfModel.toolCalls : [];
            if (!calls.length) {
                if (state?.reconsider?.fresh) {
                    const info = state.reconsider;
                    state.reconsider = null;
                    pushInput([
                        '## A write failed — reconsider and try another way',
                        `The write tool ${info.name} failed: ${info.error}`,
                        'Do not stop the task because of one failed write. Read the current state of the file, fix the cause, and try a different way (a smaller patch, another tool, or the same write after reading the file). If the work is genuinely impossible, say exactly why and what is missing.',
                    ].join('\n'));
                    const message = 'The write failed; asking the model to reconsider the approach and try again.';
                    seen?.({ type: 'warning', message });
                    publish(run.id, { type: 'warning', message });
                    logs.reasoning(run.id, '', { start: true });
                    logs.reasoning(run.id, `> ${message}\n`);
                    continue;
                }
                seen?.({ type: 'text.done', text });
                seen?.({ type: 'response.done', usage: answerOfModel.usage ?? null, model: answerOfModel.model ?? null });
                // The conversation of the run is kept: the work may be continued from the
                // point where it stopped, and the model must see what it has done.
                if (run && Array.isArray(run.history)) {
                    run.history = input;
                }
                return { text, stopReason: 'end_turn' };
            }
            let planUpdated = false;
            for (const call of calls) {
                // The hand-over to a sub-agent: the tool of the catalog says what has to
                // happen, and the spawner of this run does it. The report of the sub-agent
                // goes back to the model as the output of the call.
                //
                // Без этой ветки вызов падал бы в `runTool` с ошибкой «the tool
                // `subagent` is wired in the agent of the run» — делегирование работало
                // только в прогоне шины, а не в ходе протокола.
                if (call.name === 'subagent') {
                    // The сигнал ребёнка: свой, чтобы клиент мог отменить именно его.
                    const childController = new AbortController();
                    const childHomeId = String(call.arguments?.childId ?? '');
                    childRuns.set(childHomeId, childController);
                    const callId = call.callId ?? call.id ?? null;
                    // The вызов виден как обычный: редактор покажет, что агент делегировал.
                    const started = {
                        type: 'tool.call.start',
                        name: call.name,
                        callId,
                        category: TOOL_SPECS[call.name]?.category ?? null,
                        risk: TOOL_SPECS[call.name]?.risk ?? null,
                    };
                    publish(run.id, started);
                    if (typeof seen === 'function') seen(started);
                    const report = await subagentSpawner(run, frame, tools, system, seen, null, {
                        childSignal: childController.signal,
                        childHomeId,
                    })(call.arguments ?? {});
                    const done = {
                        type: 'tool.call.done',
                        name: call.name,
                        callId,
                        ok: true,
                        summary: `handed work to the sub-agent ${call.arguments?.role ?? ''}`.trim(),
                        changes: [],
                        error: null,
                    };
                    publish(run.id, done);
                    if (typeof seen === 'function') seen(done);
                    // The call is echoed with the id the API gave it (`call_id`), because the
                    // `function_call_output` must answer that id. The `callId` of the house is
                    // the stable item id (`fc_…`) and is used for the events and the log.
                    const id = call.apiCallId ?? call.callId ?? call.id ?? null;
                    input.push({
                        type: 'function_call',
                        call_id: id,
                        name: call.name,
                        arguments: call.raw ?? JSON.stringify(call.arguments ?? {}),
                    });
                    input.push({ type: 'function_call_output', call_id: id, output: report });
                    continue;
                }
                const callId = call.callId ?? call.id ?? null;
                const versionBefore = state.plan.version;
                const result = await runTool(run, frame, call.name, call.arguments ?? {}, signal, changes, callId, seen, state);
                if (isPlanTool(call.name) && state.plan.version > versionBefore) {
                    planUpdated = true;
                }
                const id = call.apiCallId ?? callId;
                input.push({
                    type: 'function_call',
                    call_id: id,
                    name: call.name,
                    arguments: call.raw ?? JSON.stringify(call.arguments ?? {}),
                });
                input.push({
                    type: 'function_call_output',
                    call_id: id,
                    // **Провал — с его выводом.** Модель должна знать, что видел
                    // инструмент: провалившаяся запись знает, что в файле, и это
                    // избавляет модель от лишнего чтения. A failed write carries the
                    // note to reconsider the approach instead of abandoning the work.
                    output: toolOutputOf(result)
                        + (isWriteFailure(call.name, result) ? writeFailureNote(call.name, result.error ?? result.output) : ''),
                });
            }
            // **The counter of the turn:** the turn is counted to the active step of the
            // plan (or to the planning phase before the plan exists). Without the plan the
            // flat budget of the run counts the turns itself.
            if (state.plan.enabled) {
                if (phaseInfo.phase === 'planning') {
                    if (!planUpdated) state.plan.phaseTurns = (state.plan.phaseTurns ?? 0) + 1;
                } else if (phaseInfo.active) {
                    const id = phaseInfo.active.id;
                    state.plan.stepTurns[id] = (state.plan.stepTurns[id] ?? 0) + 1;
                }
                if (phaseInfo.phase !== 'working' && !planUpdated) {
                    state.plan.stallTurns = (state.plan.stallTurns ?? 0) + 1;
                } else if (planUpdated) {
                    state.plan.stallTurns = 0;
                }
            }
        }
        seen?.({ type: 'text.done', text });
        if (!limitReached) {
            seen?.({ type: 'warning', message: `The limit of the turns is reached: ${maxTurns}.` });
        }
        return { text, stopReason: limitReached ? 'max_turn_requests' : 'end_turn' };
    };

    /**
     * Answer one prompt of the protocol — and keep the log of the run whatever happens:
     * the thinking and the answer go into `.ai/logs/<run-id>/` whole or broken.
     *
     * @param {object} [request]
     * @returns {Promise<{ text: string, stopReason: string }>}
     * @ai.hint io
     */
    const answer = async (request = {}) => {
        const id = String(request.run?.id ?? `acp-${Date.now().toString(36)}`);
        const cwd = String(request.run?.cwd ?? root);
        const frame = { command: 'acp', cwd, prompt: request.prompt ?? '', model: request.model ?? null };
        let status = 'failed';
        let text = '';
        try {
            const out = await answerBody({ ...request, run: { ...(request.run ?? {}), id, cwd } });
            text = String(out?.text ?? '');
            status = out?.stopReason === 'end_turn' ? 'completed' : 'incomplete';
            return out;
        } catch (error) {
            if (request.signal?.aborted) {
                status = 'cancelled';
            }
            throw error;
        } finally {
            await keepLog({ id, cwd }, frame, status, text);
            logs.forget(id);
        }
    };

    /**
     * The work of a turn: the model asks for the tools until it has the answer.
     * @param {object} run
     * @param {{ input: object[], tools: string[], system: string, signal: AbortSignal|null,
     *           maxTurns: number, changes?: object[]|null }} options
     * @returns {Promise<{ text: string, turns: number, limitReached: boolean }>}
     * @ai.hint io
     */
    const complete = async (run, frame, { input, tools, system, signal, maxTurns, changes = null, state = null }) => {
        let text = '';
        let limitReached = false;
        // The model of the run: the frame of the client names it, and the house keeps
        // its own when the frame says nothing.
        const asked = typeof frame?.model === 'string' && frame.model.trim() ? frame.model.trim() : null;
        // The conversation of the run is kept as it goes: the work may be continued from
        // the point where it stopped, and the model must see what it has already done.
        //
        // The **thread of the client** is kept as well: the questions of the user and the
        // answers of the house. The next question of the user starts from it — and the
        // agent does not ask again what was meant a minute ago.
        const keep = (conversation, answer = '') => {
            if (run && Array.isArray(run.history)) {
                // The report of the agent is a part of the conversation: a run that is
                // continued («продолжи») has to see what it said it had done, or it begins
                // again from the first file.
                run.history = answer
                    ? [...conversation, { role: 'assistant', content: [textPart(String(answer))] }]
                    : conversation;
            }
            if (run?.ownerId && typeof hub?.keepThread === 'function') {
                hub.keepThread(run.ownerId, threadMessages(conversation, answer));
            }
        };
        // **The model may change under the work.** The client names another model while
        // the run is going on, and the next turn is answered by it. Everything else stays
        // as it is: the conversation with its calls of the tools, the files that were
        // written, the rights, the memory of the run. The new model continues the work of
        // the one before it — and is told so, because it must not begin again.
        let current = asked;
        const pushInput = (line) => {
            input.push({ role: 'user', content: [textPart(String(line ?? ''))] });
        };
        const takeSteering = async () => {
            if (frame?.command === 'chat' || !Array.isArray(run?.queue)) return;
            while (run.queue.length) {
                const item = run.queue.shift();
                const message = typeof item === 'string' ? { text: item } : item;
                if (!message || typeof message !== 'object') continue;
                input.push({ role: 'user', content: [textPart(String(message.text ?? '')), ...(await attachmentPartsAsync(message))] });
            }
        };
        for (let turn = 1; ; turn += 1) {
            await takeSteering();
            const next = typeof frame?.model === 'string' && frame.model.trim() ? frame.model.trim() : null;
            if (next && next !== current) {
                const previous = current;
                current = next;
                pushInput(
                    `## The model is changed\nFrom now on you are ${current}.`
                    + (previous ? ` You take over from ${previous}.` : '')
                    + ' The work is going on: everything above — the task, what was read, what was written, the results of the tools — is yours now. Continue it from where it stopped. Do not begin again, and do not ask again what was already answered.',
                );
                publish(run.id, { type: 'model.changed', model: current, previous });
            }
            if (state) {
                state.turn = turn;
                state.gate.readyAtTurnStart = state.gate.open;
                state.model = current;
                state.effort = frame?.effort ?? null;
            }
            // **The plan phase of the turn:** the budget of the active step, the next step,
            // a blocked plan or a finished one. Without the plan the run keeps the flat
            // budget of the turns.
            let phaseInfo = { phase: 'free', active: null, limitReached: false, stop: false, reason: 'off', waiting: null };
            if (state?.plan?.enabled) {
                phaseInfo = preparePlanPhase({ run, state, observer: null, maxTurns, input, pushUser: pushInput });
                if (phaseInfo.stop) {
                    limitReached = true;
                    if (phaseInfo.reason === 'blocked') {
                        const waiting = (phaseInfo.waiting ?? []).join(', ');
                        publish(run.id, { type: 'warning', message: `The plan has no ready step: ${waiting || 'a failed dependency'}. The run stops.` });
                    } else if (phaseInfo.reason === 'complete') {
                        publish(run.id, { type: 'warning', message: 'The plan is finished, but the model did not give the final report. The run stops.' });
                    } else if (phaseInfo.reason === 'planning') {
                        publish(run.id, { type: 'warning', message: `The limit of the turns is reached: ${maxTurns} — the plan was not written.` });
                    }
                    break;
                }
            } else if (turn > maxTurns) {
                limitReached = true;
                break;
            }
            // **The craft and the guides of the write.** They arrive in the turn of the
            // write, right after the gate — not in the prompt from the start.
            if (state?.gate?.open && !state.gate.craftSent) {
                state.gate.craftSent = true;
                pushInput(WRITE_CRAFT);
            }
            if (state?.gate?.open && !state.gate.purposeApplied) {
                state.gate.purposeApplied = true;
                const block = purposeBlock({ purpose: state.gate.purpose, guides: state.gate.guides });
                if (block) pushInput(block);
            }
            const turnTools = state ? toolsForTurn(tools, state) : tools;
            // The write turn gets the budget that the estimate of the gate earned; the
            // read turns before the gate get no special cap.
            const writeTurn = Boolean(state?.gate?.open && state.gate.signaledTurn !== turn);
            const maxOutputTokens = writeTurn ? state.gate.budget : null;
            const answer = await ask(run, {
                input,
                tools: turnTools,
                system,
                signal,
                model: current,
                effort: frame?.effort ?? null,
                summary: frame?.summary ?? null,
                maxOutputTokens,
            });
            if (answer.text) text = answer.text;
            // The turn is counted as soon as the model answered: a final report without tool
            // calls is a turn too, and the log must not say `ходов: 0` for a real answer.
            logs.turn(run.id);
            const calls = Array.isArray(answer.toolCalls) ? answer.toolCalls : [];
            if (!calls.length) {
                if (state?.reconsider?.fresh) {
                    const info = state.reconsider;
                    state.reconsider = null;
                    pushInput([
                        '## A write failed — reconsider and try another way',
                        `The write tool ${info.name} failed: ${info.error}`,
                        'Do not stop the task because of one failed write. Read the current state of the file, fix the cause, and try a different way (a smaller patch, another tool, or the same write after reading the file). If the work is genuinely impossible, say exactly why and what is missing.',
                    ].join('\n'));
                    const message = 'The write failed; asking the model to reconsider the approach and try again.';
                    publish(run.id, { type: 'warning', message });
                    logs.reasoning(run.id, '', { start: true });
                    logs.reasoning(run.id, `> ${message}\n`);
                    continue;
                }
                if (frame?.command !== 'chat' && run?.queue?.length) {
                    if (text) input.push({ role: 'assistant', content: [textPart(text)] });
                    takeSteering();
                    continue;
                }
                publish(run.id, { type: 'text.done', text });
                publish(run.id, {
                    type: 'response.done',
                    usage: answer.usage ?? null,
                    model: answer.model ?? null,
                });
                keep(input, text);
                // The run is over: the thinking and the answer go into the log of the run.
                await keepLog(run, frame, 'completed', text);
                return { text, turns: turn, limitReached: false };
            }
            let planUpdated = false;
            for (const call of calls) {
                // The hand-over to a sub-agent: the tool of the catalog says what has to
                // happen, and the spawner of this run does it. The report of the sub-agent
                // goes back to the model as the output of the call.
                if (call.name === 'subagent') {
                    const report = await subagentSpawner(run, frame, tools, system)(call.arguments ?? {});
                    const id = call.apiCallId ?? call.callId ?? call.id ?? null;
                    input.push({
                        type: 'function_call',
                        call_id: id,
                        name: call.name,
                        arguments: call.raw ?? JSON.stringify(call.arguments ?? {}),
                    });
                    input.push({ type: 'function_call_output', call_id: id, output: report });
                    continue;
                }
                const callId = call.callId ?? call.id ?? null;
                const versionBefore = state?.plan?.version ?? 0;
                const result = await runTool(run, frame, call.name, call.arguments ?? {}, signal, changes, callId, null, state);
                if (isPlanTool(call.name) && (state?.plan?.version ?? 0) > versionBefore) {
                    planUpdated = true;
                }
                const id = call.apiCallId ?? callId;
                input.push({
                    type: 'function_call',
                    call_id: id,
                    name: call.name,
                    arguments: call.raw ?? JSON.stringify(call.arguments ?? {}),
                });
                input.push({
                    type: 'function_call_output',
                    call_id: id,
                    // **Провал — с его выводом.** Модель должна знать, что видел
                    // инструмент: провалившаяся запись знает, что в файле, и это
                    // избавляет модель от лишнего чтения. A failed write carries the
                    // note to reconsider the approach instead of abandoning the work.
                    output: toolOutputOf(result)
                        + (isWriteFailure(call.name, result) ? writeFailureNote(call.name, result.error ?? result.output) : ''),
                });
            }
            // **The counter of the turn:** the turn is counted to the active step of the
            // plan (or to the planning phase before the plan exists). Without the plan the
            // flat budget of the run counts the turns itself.
            if (state?.plan?.enabled) {
                if (phaseInfo.phase === 'planning') {
                    if (!planUpdated) state.plan.phaseTurns = (state.plan.phaseTurns ?? 0) + 1;
                } else if (phaseInfo.active) {
                    const id = phaseInfo.active.id;
                    state.plan.stepTurns[id] = (state.plan.stepTurns[id] ?? 0) + 1;
                }
                if (phaseInfo.phase !== 'working' && !planUpdated) {
                    state.plan.stallTurns = (state.plan.stallTurns ?? 0) + 1;
                } else if (planUpdated) {
                    state.plan.stallTurns = 0;
                }
            }
            // The conversation grows with every turn — and it is kept, so the run that
            // stops at the limit may be continued.
            keep(input, text);
            // The log is written after every turn: a process that dies in the middle of a
            // run leaves the thinking of the turns that were.
            await keepLog(run, frame, 'in progress', text);
        }
        publish(run.id, { type: 'text.done', text });
        if (!limitReached) {
            publish(run.id, { type: 'warning', message: `The limit of the turns is reached: ${maxTurns}.` });
        }
        await keepLog(run, frame, 'incomplete', text);
        return { text, turns: maxTurns, limitReached: true };
    };

    /**
     * The chat of a run: the line of the client, then the answer of the model, again and
     * again. The prompt of the client is the first line of the chat.
     * @param {object} run
     * @param {{ tools: string[], system: string, signal: AbortSignal|null, maxTurns: number,
     *           changes?: object[]|null }} options
     * @returns {Promise<void>}
     * @ai.hint io
     */
    const chat = async (run, frame, { tools, system, signal, maxTurns, changes = null, state = null }) => {
        const input = [];
        for (;;) {
            const line = await hub.waitInput(run.id, signal);
            if (!line) return;
            const message = typeof line === 'string' ? { text: line } : line;
            const trimmed = String(message.text ?? '').trim();
            if (!trimmed) continue;
            if (/^\/(?:exit|quit|stop)$/i.test(trimmed)) return;
            input.push({ role: 'user', content: [textPart(trimmed), ...(await attachmentPartsAsync(message))] });
            const answer = await complete(run, frame, { input, tools, system, signal, maxTurns, changes, state });
            if (answer.text) input.push({ role: 'assistant', content: [textPart(answer.text)] });
        }
    };

    /**
     * Sign the run: the state of the run in the house of the project and the files it wrote
     * in the contract of the project.
     *
     * A failure is a warning: the work of the run is already done, and the contract is a
     * hint for the other systems of the house.
     * @param {object} run
     * @param {object} frame
     * @param {object[]} changes
     * @param {string} status
     * @param {string} command
     * @returns {Promise<void>}
     * @ai.hint io
     */
    const sign = async (run, frame, changes, status, command) => {
        const answer = await signRun(rootOf(run, frame), run?.id ?? '', {
            changes,
            state: {
                command,
                status,
                startedAt: run?.startedAt ?? null,
                finishedAt: new Date().toISOString(),
            },
        });
        if (!answer.ok) {
            publish(run.id, {
                type: 'warning',
                message: `The contract of the project is not signed: ${answer.error}`,
            });
        }
    };

    /**
     * The run of a client: the command is answered, the events are published, and the run
     * is finished. A failure is an event, never an exception.
     * @param {object} run
     * @param {object} frame
     * @returns {Promise<void>}
     * @ai.hint io
     */
    const start = async (run, frame) => {
        const command = String(frame?.command ?? 'ask');
        // The signal of the run: it is read **inside** the work, so a run that is
        // resumed — with a new controller — works with the new signal.
        const signalOf = () => run?.controller?.signal ?? null;
        const signal = signalOf();
        const own = command === 'ask' ? [] : toolsOfRun(config, frame);
        // The tools of the clients of the bus: the editor holds them, and the server
        // calls them back. So the model must see them — otherwise it calls the tools of
        // the **house**, which read and write the folder of the server, and not the
        // folder of the user.
        const clientTools = command === 'ask' || typeof hub?.listClientTools !== 'function'
            ? []
            : hub.listClientTools();
        // **The tools of the external MCP servers.** The server of the editor talks to the
        // site of the user through them: the WordPress of the machine, the tools of the
        // database, the tools of the house of the team. Their names carry the name of the
        // server: `wordpress-remote__wp_get_posts`.
        const proxy = await mcpProxy();
        const mcpTools = Array.isArray(proxy?.tools) ? proxy.tools : [];
        const tools = modelToolCatalog(own, [...clientTools, ...mcpTools]);
        const state = createRunState(tools);
        const ownNames = own;
        const baseSystem = instructions ?? (
            command === 'run' ? RUN_INSTRUCTIONS : command === 'chat' ? CHAT_INSTRUCTIONS : AGENT_INSTRUCTIONS
        );
        const skillDir = skillsDirectory(config);
        const availableSkills = ownNames.includes('read_skill')
            ? await discoverSkills(rootOf(run, frame), {
                extraDirs: skillDir ? [skillDir] : [],
            })
            : [];
        const skillCatalogue = buildSkillInstructions(availableSkills);
        // The rule of the hand-over: when the run may hand work to a sub-agent, the model
        // is told when to do it.
        const handOver = ownNames.includes('subagent') ? subagentNote(SERVER_SUBAGENT_NAMES) : '';
        // The memory of the project: the decisions that were already made. The model is
        // told about it only when the tool is there — a note about a tool that is not
        // published is a lie.
        const memory = ownNames.includes('call_ai_memory') ? memoryNote() : '';
        // The pictures of the house: the model must know the CLI is there and that its
        // help is one call away — without the note the model guesses the flags and fails.
        const pictures = ownNames.includes('ai_image')
            ? 'The `ai_image` tool runs the `ai-image` CLI of the house. Read the help of a command before using it: call `ai_image` with command `help` and args `["<command>"]` (for example `["edit"]`, `["background"]`, `["generate"]`, `["crop"]`, `["trim"]`, `["vectorize"]`). Name the output with `--out <file>`; a cut-out with transparency is `background <file> --subject "<object>" --trim --out <file.png>` (or `trim` afterwards), a vector trace is `vectorize <file> --out <file.svg>`, a new picture is `generate "<prompt>" --out <file>`. **For a crop with overlapping objects or lettering** (a chess piece over text, a board fragment in a corner), write the edit prompt that names exactly what has to go and where it is, with a model that carries native alpha: `ai-image edit <crop> "remove background from image and chess piece from left-top corner" --background transparent --image-model google/gemini-nano-banana-3 --out <file.png>` or `ai-image edit <crop> "remove background from image and remaining/partials (of) letters, remove chessboard from right-bottom corner" --background transparent --image-model bytedance-seed/seedream-5-5 --out <file.png>`. The local `alpha --alpha-mode contour|flat|key` modes are for flat backgrounds only and leave plates/halos on a photo: do not loop on them; after one failed cut-out switch to `edit` with an explicit prompt and the other model, and never repeat the same image command with the same arguments. **For an element of the reference picture, derive it from THAT reference in this project** (crop the box, edit/remove background, trim the transparent margins, vectorize a shape) and check it with `view_image`; never substitute an old asset of the shared library (`~/.ai-assets`, `asset_search`/`asset_use`) for a reference-derived element, and never use an untrimmed copy. A trace is not proof of visual fidelity: compare the rendered SVG with the source, including text, clipping, transparent edges and proportions. Do not invent unreadable lettering or claim an unverified asset is accurate. Keep source files intact. After a picture is made, look at it with `view_image`.'
            : '';
        const cliNote = ownNames.includes('ai_cli')
            ? 'The `ai_cli` tool is the free door to every CLI of the house (`ai-image`, `ai-measure`, `ai-decompose`, `ai-webdev`, `ai`) with its own flags; `ai_cli_help` is the manual. The `ai_measure` tool measures a reference (palette, `crop --smart --aspect 16:9 --focus x,y,w,h`, split, tokens). The `asset_*` tools reach the shared library of the house, which is shared across projects: use it only for generic reusable icons/illustrations, check the source and look at the asset first, and never use it instead of artwork cut from the reference of this task. A crop keeps the details of the main element: name its box with `--focus "x,y,w,h"`.'
            : '';
        // The external servers of MCP: the model is told what their tools are, and only when
        // they are really there — a note about a tool that is not published is a lie.
        const mcpNote = mcpNoteOf(mcpTools);
        const gateNote = state.gate.gated ? WRITE_GATE_NOTE : '';
        const system = [baseSystem, gateNote, skillCatalogue, memory, handOver, mcpNote, pictures, cliNote].filter(Boolean).join('\n\n');
        let webNote = '';
        const maxTurns = Number.isSafeInteger(frame?.maxTurns) && frame.maxTurns > 0
            ? frame.maxTurns
            : (config?.limits?.maxTurns ?? 24);
        // **The plan and the progress.** A work run (not chat, not without tools) keeps a
        // plan: the plan tool is offered to the model, the progress goes to the bus, and
        // the budget of the turns is counted for every plan step separately.
        const continuesRun = typeof frame?.continue === 'string' ? frame.continue.trim() : '';
        if (command !== 'chat' && tools.length && frame?.noTools !== true) {
            enablePlan(state, tools, maxTurns);
            if (continuesRun && typeof hub?.planOf === 'function') {
                if (restorePlan(state.plan, hub.planOf(continuesRun))) {
                    publish(run.id, { type: 'plan.updated', plan: planSnapshot(state.plan) });
                }
            }
        }
        const changes = [];
        let status = 'failed';
        try {
            if (command === 'image') {
                publish(run.id, {
                    type: 'warning',
                    message: 'The server of this package does not generate pictures. Use the `ai-image` package.',
                });
                hub.finish(run.id, 'failed', 1);
                return;
            }
            if (!AGENT_COMMANDS.includes(command)) {
                publish(run.id, { type: 'error', message: `The command ${command} is not known.` });
                hub.finish(run.id, 'failed', 1);
                return;
            }
            if (command === 'chat') {
                await chat(run, frame, { tools, system, signal, maxTurns, changes, state });
            } else {
                const prompt = typeof frame?.prompt === 'string' ? frame.prompt : '';
                // **The attachments of the client.** The editor attaches files to the run:
                // a picture goes as an image part, and a text goes as text. The type is
                // decided by the **bytes**, not by the name of the file: a picture that
                // came as `application/octet-stream` is still a picture.
                const content = [textPart(prompt), ...(await attachmentPartsAsync(frame))];
                // **The continuation.** The run that stopped at the limit of the turns
                // keeps its conversation — so the work continues from the point where it
                // stopped, and the model sees what it has already done. Without it the
                // agent begins from nothing and reads the whole project again.
                const continues = typeof frame?.continue === 'string' ? frame.continue.trim() : '';
                const carried = continues && typeof hub?.historyOf === 'function'
                    ? hub.historyOf(continues)
                    : null;
                // **The thread of the client.** The second question of the user finds an
                // agent that knows nothing about the first — the run begins from nothing,
                // and the model asks again what exactly was meant. The thread is the
                // memory: the questions of the client and the answers of the house.
                const thread = !carried && typeof hub?.threadOf === 'function'
                    ? hub.threadOf(run.ownerId)
                    : [];
                // **The card of the project.** The agent of the editor works in a project
                // it has not seen: the card tells it what the project is (the kind of it,
                // the manifest, the files of the entry, the header of the theme or of the
                // plugin), and the rules of the project (`AGENTS.md`) come with it.
                //
                // A continuation carries the conversation, and the conversation already
                // carries the card — so the card is collected once for the work.
                if (!Array.isArray(carried) || !carried.length) {
                    const contextInfo = await runContext(rootOf(run, frame), prompt, config);
                    if (contextInfo.text) { content.push(textPart(`Context:\n${contextInfo.text}`)); }
                    webNote = webWorkNote({
                        tools: [...ownNames, ...tools.map((tool) => String(tool?.name ?? '')).filter(Boolean)],
                        card: contextInfo.card,
                        task: prompt,
                    });
                } else {
                    // A continuation already carries the card of the project: the task of the
                    // run is the first line of the conversation, and the web note was there too.
                    webNote = webWorkNote({
                        tools: [...ownNames, ...tools.map((tool) => String(tool?.name ?? '')).filter(Boolean)],
                        card: null,
                        task: prompt,
                    });
                }
                const input = Array.isArray(carried) && carried.length
                    ? [...carried, { role: 'user', content }]
                    : [
                        ...(Array.isArray(thread) && thread.length
                            ? thread.map((item) => ({ role: item.role, content: [textPart(item.text)] }))
                            : []),
                        { role: 'user', content },
                    ];
                const runSystem = [system, webNote].filter(Boolean).join('\n\n');
                // The run may be **resumed**: the connection of the editor dropped
                // while the work was going on, and the run waited for it. The loop
                // continues from the point where it stopped — with the conversation
                // that is already there.
                const work = async () => {
                    return await complete(run, frame, {
                        input,
                        tools,
                        system: runSystem,
                        signal: signalOf(),
                        maxTurns,
                        changes,
                        state,
                    });
                };
                run.resume = async () => {
                    const resumeSignal = signalOf();
                    try {
                        const outcome = await work();
                        if (resumeSignal?.aborted || run.controller?.signal !== resumeSignal) return;
                        status = outcome.limitReached ? 'incomplete' : 'completed';
                        await sign(run, frame, changes, status, command);
                        await keepLog(run, frame, status);
                        hub.finish(run.id, status, outcome.limitReached ? 1 : 0);
                        logs.forget(run.id);
                    } catch (error) {
                        if (resumeSignal?.aborted || run.controller?.signal !== resumeSignal) {
                            return;
                        }
                        publish(run.id, { type: 'error', message: error?.message ?? String(error) });
                        hub.finish(run.id, 'failed', 1);
                    }
                };
                const outcome = await work();
                status = outcome.limitReached ? 'incomplete' : 'completed';
            }
            if (command === 'chat') status = 'completed';
        } catch (error) {
            if (signal?.aborted) {
                status = 'cancelled';
            } else {
                publish(run.id, { type: 'error', message: error?.message ?? String(error) });
                status = 'failed';
            }
        } finally {
            // A disconnected run is waiting, not cancelled. Its old invocation must not
            // finish a resumed run either: resume replaces the controller with a new one.
            if (signal?.aborted && (run.status === 'waiting' || run.controller?.signal !== signal)) {
                return;
            }
            // The log and the contract of the project are finished **before** the client
            // hears that the run ended: a client that closes the folder at once must not
            // race with the files of the log.
            await sign(run, frame, changes, status, command);
            // The log of the run — whatever ended it: the thinking, the answer and the
            // plan, whole or broken. A run that waits for its client keeps the record:
            // it may go on.
            await keepLog(run, frame, status);
            if (status === 'completed') {
                hub.finish(run.id, 'completed', 0);
            } else if (status === 'cancelled') {
                hub.finish(run.id, 'cancelled', 130);
            } else if (status === 'incomplete') {
                hub.finish(run.id, 'incomplete', 1);
            } else {
                hub.finish(run.id, 'failed', 1);
            }
            if (status === 'completed' || status === 'failed' || status === 'incomplete') {
                logs.forget(run.id);
            }
        }
    };

    return {
        start,
        answer,
        /**
         * Close the agent: the proxy of the external MCP servers goes down with it.
         *
         * The proxy holds the programs of the servers — `npx`, the servers of the machine —
         * and a program that lives after the server is a program that nobody stops.
         *
         * @returns {Promise<void>}
         * @ai.hint io
         */
        async close() {
            await closeMcpProxy();
        },
    };
}
