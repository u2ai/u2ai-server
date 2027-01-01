/**
 * @file src/roles/index.js
 * @module roles/index
 * @purpose The roles of the server and the loop that runs them.
 *
 *   A role is a request to the model with a schema of the answer, a set of tools and a
 *   limit of the turns. The loop of the role lives here:
 *
 *   1. the model is asked with the prompt of the role and the tools of the role;
 *   2. when the model asks for a tool, the tool runs and its answer goes back to the
 *      model as the output of the call;
 *   3. when the model submits the schema of the role, the role is done.
 *
 *   The loop stops at the limit of the turns (`limits.maxTurns`), so a model that keeps
 *   asking for tools does not run forever.
 *
 * @depends openai/responses, tools/tools, agent/context, agent/role-subagent,
 *          roles/analyzer, roles/director, roles/executor, roles/tooler, roles/suggester
 * @usedBy cli, server/u2ai
 * @exports ROLE_NAMES, ROLE_PROMPTS, ROLE_TOOLS, resolveRoleSettings, roleToolNames,
 *          createRoleAsk, runRole, runAgent
 * @ai.tags roles, agent
 * @ai.hint io
 */

import { randomUUID } from 'node:crypto';
import { parseResponse, textPart } from '@u2ai/shared/openai-responses';
import { assetPart, scrubDataUrls } from '@u2ai/shared/data-urls';
import { resolveModelRef, rankPath } from '@u2ai/shared/model-refs';
import { toolDefinitions, toolCategory } from '../tools/tools.js';
import { collectRoleContext } from '../agent/context.js';
import { webWorkNote } from '../agent/web.js';
import { ROLE_SUBAGENT_NAMES, roleSubagentNote } from '../agent/role-subagent.js';
import {
    buildSkillInstructions,
    discoverSkills,
    skillsDirectory,
    skillsForRole,
} from '../agent/skills.js';
import { analyzeTask } from './analyzer.js';
import { planWork } from './director.js';
import { executePlan } from './executor.js';
import { chooseTool, callTool, allowedToolNames, runTooler } from './tooler.js';
import { suggestAnswer } from './suggester.js';

/** The roles of the package. */
export const ROLE_NAMES = Object.freeze(['analyzer', 'director', 'executor', 'tooler', 'suggester']);

/** The instructions of the roles: the system prompt of each of them. */
export const ROLE_PROMPTS = Object.freeze({
    analyzer: 'You are an analyzer. You read a task against a project and name what the task is, the files it touches, the risks of the work, and the questions that block it. You never change anything.',
    director: 'You are a director. You turn a task into a plan of the work: the steps, the files of every step, and the way to check that a step is done. You never change anything.',
    executor: 'You are an executor. You do the steps of the plan with the tools of the catalog. You read before you write, and you report the result of every step.',
    tooler: 'You are a tooler. You choose the one tool of the catalog that fits the task and name its arguments. You never call the tools yourself.',
    suggester: 'You are a suggester. You answer the question of the user about the project and name the paths and the commands that help. You never change anything.',
});

/**
 * The tools of every role: `read` is the reading part of the catalog, `all` is the whole
 * catalog, `none` is no tool at all.
 */
export const ROLE_TOOLS = Object.freeze({
    analyzer: 'read',
    director: 'read',
    executor: 'all',
    tooler: 'none',
    suggester: 'read',
});

/** The levels of the reasoning effort, from the smallest to the largest. */
const EFFORT_LEVELS = Object.freeze(['minimal', 'low', 'medium', 'high']);

/**
 * The effort of the role, capped by `maxEffort`.
 * @param {string|null} effort
 * @param {string|null} maxEffort
 * @returns {string|null}
 * @ai.hint pure
 */
function clampEffort(effort, maxEffort) {
    if (!effort || !maxEffort) return effort ?? null;
    const level = EFFORT_LEVELS.indexOf(effort);
    const cap = EFFORT_LEVELS.indexOf(maxEffort);
    if (level < 0 || cap < 0) return effort;
    return level > cap ? maxEffort : effort;
}

/**
 * The settings of one role.
 *
 * The chain is the role, then `roles.default`, then the top level of the configuration:
 * the role wins, the default of the roles is the middle, and the top level is the last.
 *
 * The model of the chain may be a family of models (`family:gpt`) or a group of models
 * (`group:small`): the member that takes the effort of the role and fits its context
 * answers.
 * @param {object|null} config
 * @param {string} role
 * @returns {{ model: string|null, effort: string|null, summary: string|null, temperature: number|null,
 *            maxOutputTokens: number|null, instructions: string|null, tools: string[]|null,
 *            context: boolean, maxTurns: number }}
 * @exports
 * @ai.hint pure
 */
export function resolveRoleSettings(config = null, role = 'agent') {
    const roles = config?.roles && typeof config.roles === 'object' ? config.roles : {};
    const own = roles[role] && typeof roles[role] === 'object' ? roles[role] : {};
    const fallback = roles.default && typeof roles.default === 'object' ? roles.default : {};
    /**
     * @param {string} key
     * @returns {unknown}
     * @ai.hint pure
     */
    const pick = (key) => {
        if (own[key] !== undefined && own[key] !== null) return own[key];
        if (fallback[key] !== undefined && fallback[key] !== null) return fallback[key];
        return null;
    };
    const maxTurns = config?.limits?.maxTurns;
    const effort = clampEffort(pick('effort') ?? config?.reasoning?.effort ?? null, pick('maxEffort'));
    const context = pick('context');
    const budget = typeof context === 'string' || Number.isSafeInteger(context) ? context : null;
    // The place of the family the role answers on: the path of the role of the house.
    const rank = rankPath(config?.house?.ranks?.roles?.[role])?.[0] ?? null;
    const model = resolveModelRef(pick('model') ?? config?.model ?? null, config, { effort, context: budget, rank });
    return {
        model,
        effort,
        summary: pick('summary') ?? config?.reasoning?.summary ?? null,
        temperature: typeof pick('temperature') === 'number' ? pick('temperature') : null,
        maxOutputTokens: Number.isSafeInteger(pick('maxOutputTokens')) ? pick('maxOutputTokens') : null,
        instructions: typeof pick('instructions') === 'string' ? pick('instructions') : null,
        tools: Array.isArray(pick('tools')) ? pick('tools').map(String) : null,
        context: pick('context') !== false,
        maxTurns: Number.isSafeInteger(maxTurns) && maxTurns > 0 ? maxTurns : 24,
    };
}

/**
 * The names of the tools of one role.
 *
 * The configuration decides which tools exist at all, and the role decides which of them
 * the model may call: `roles.<name>.tools` narrows the list.
 *
 * @param {object|null} config
 * @param {string} role
 * @returns {string[]}
 * @exports
 * @ai.hint pure
 */
export function roleToolNames(config = null, role = 'agent') {
    const settings = resolveRoleSettings(config, role);
    const mode = ROLE_TOOLS[role] ?? 'read';
    const allowed = allowedToolNames(config);
    const list = mode === 'none'
        ? []
        : mode === 'all'
            ? allowed
            : allowed.filter((name) => toolCategory(name) === 'read');
    if (!settings.tools) return list;
    const limit = new Set(settings.tools);
    return list.filter((name) => limit.has(name));
}

/**
 * Run a tool of the role: a tool of the catalog, or a tool of an external MCP server.
 *
 * The proxy is asked first: the names of the external tools are `server__tool`, and
 * they never live in the catalog of the package.
 *
 * @param {string} name
 * @param {object} args
 * @param {{ root: string, config?: object|null, signal?: AbortSignal|null, proxy?: object|null }} context
 * @returns {Promise<{ ok: boolean, name: string, text: string, data: object|null, error: string|null }>}
 * @ai.hint io
 */
async function callRoleTool(name, args, { root, config = null, signal = null, proxy = null, client = null } = {}) {
    if (proxy && typeof proxy.has === 'function' && proxy.has(name)) {
        const answer = await proxy.call(name, args);
        return {
            ok: answer?.ok !== false,
            name,
            text: typeof answer?.text === 'string' ? answer.text : '',
            data: answer?.data ?? null,
            error: answer?.error ?? null,
        };
    }
    return await callTool(name, args, { root, config, signal, client });
}

/**
 * Create the loop of a role: the function that asks the model and runs the tools.
 *
 * @param {{ client: object, config?: object|null, root: string, tools?: string[],
 *           proxy?: object|null, subagent?: Function|null,
 *           model?: string|null, effort?: string|null, summary?: string|null,
 *           temperature?: number|null, maxOutputTokens?: number|null, instructions?: string|null,
 *           maxTurns?: number|null, signal?: AbortSignal|null, onEvent?: Function|null,
 *           sessionId?: string|null }} options
 *   `subagent` runs the hand-over to a sub-agent: it takes the arguments of the call and
 *   answers with the report of the sub-agent. `sessionId` groups the requests of the role
 *   for the provider; a role that is given none makes a session of its own.
 * @returns {(request: object) => Promise<object>}
 * @exports
 * @ai.hint io
 */
export function createRoleAsk({
    client,
    config = null,
    root,
    tools = [],
    proxy = null,
    subagent = null,
    model = null,
    effort = null,
    summary = null,
    temperature = null,
    maxOutputTokens = null,
    instructions = null,
    maxTurns = null,
    signal = null,
    onEvent = null,
    sessionId = null,
} = {}) {
    if (!client?.responses?.create) throw new Error('The role needs an API client.');
    const limit = Number.isSafeInteger(maxTurns) && maxTurns > 0 ? maxTurns : 24;
    // **The session of the role.** The turns of one role are one dialog, and the provider
    // groups them by the id. The caller may name the session — then the whole workflow of
    // the caller is one group — and a role that is given none makes its own.
    const session = (typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : randomUUID()).slice(0, 256);
    const definitions = [
        ...toolDefinitions(tools),
        ...(Array.isArray(proxy?.tools) ? proxy.tools : []),
    ];

    /**
     * One request of the role: the model, the tools, the schema.
     * @param {{ prompt: string, schema?: object|null, schemaName?: string, strict?: boolean,
     *           sessionId?: string|null }} request
     * @returns {Promise<{ text: string, data: object|null, toolCalls: object[], turns: number,
     *           usage: object|null, limitReached: boolean, raw: object|null }>}
     * @ai.hint io
     */
    return async function ask({ prompt, schema = null, schemaName = 'response', strict = true, sessionId: asked = null } = {}) {
        const input = [{ role: 'user', content: [textPart(String(prompt ?? ''))] }];
        const calls = [];
        const sessionOfAsk = (typeof asked === 'string' && asked.trim() ? asked.trim() : session).slice(0, 256);
        for (let turn = 1; turn <= limit; turn += 1) {
            const raw = await client.responses.create({
                model,
                instructions,
                input,
                tools: definitions,
                schema,
                schemaName,
                schemaChannel: 'auto',
                strict,
                effort,
                summary,
                temperature,
                maxOutputTokens,
                signal,
                onEvent,
                sessionId: sessionOfAsk,
            });
            const parsed = parseResponse(raw, { schemaName });
            const toolCalls = parsed.toolCalls ?? [];
            const realCalls = toolCalls.filter((call) => call.name !== schemaName);
            if (!realCalls.length) {
                return {
                    text: parsed.text,
                    data: parsed.data,
                    toolCalls: calls,
                    turns: turn,
                    usage: parsed.usage,
                    limitReached: false,
                    raw,
                };
            }
            for (const call of realCalls) {
                // The hand-over to a sub-agent: the tool of the catalog says what has to
                // happen, and the spawner of this role does it. The report of the
                // sub-agent goes back to the model as the output of the call.
                if (call.name === 'subagent' && typeof subagent === 'function') {
                    let report;
                    try {
                        report = await subagent(call.arguments ?? {});
                    } catch (error) {
                        report = `The sub-agent failed: ${error?.message ?? String(error)}`;
                    }
                    calls.push({ name: call.name, arguments: call.arguments, ok: true, text: report });
                    const subId = call.apiCallId ?? call.callId ?? call.id ?? null;
                    input.push({ type: 'function_call', call_id: subId, name: call.name, arguments: call.raw ?? JSON.stringify(call.arguments ?? {}) });
                    input.push({ type: 'function_call_output', call_id: subId, output: String(report) });
                    continue;
                }
                const result = await callRoleTool(call.name, call.arguments, { root, config, signal, proxy, client });
                calls.push({ name: call.name, arguments: call.arguments, ok: result.ok, text: result.text });
                const id = call.apiCallId ?? call.callId ?? call.id ?? null;
                input.push({ type: 'function_call', call_id: id, name: call.name, arguments: call.raw ?? JSON.stringify(call.arguments ?? {}) });
                // A data URL in the answer of the tool is cut out of the text: the payload
                // goes into the request as what it is — a picture, a file, a text — and the
                // text keeps a short note.
                const scrubbed = scrubDataUrls(String(result.text ?? ''));
                input.push({ type: 'function_call_output', call_id: id, output: scrubbed.text });
                const assets = scrubbed.assets.map((asset) => assetPart(asset)).filter(Boolean);
                if (assets.length) {
                    input.push({
                        role: 'user',
                        content: [
                            textPart('The data of the answer above is attached here: it travels as itself, not as text.'),
                            ...assets,
                        ],
                    });
                }
            }
        }
        return {
            text: '',
            data: null,
            toolCalls: calls,
            turns: limit,
            usage: null,
            limitReached: true,
            raw: null,
        };
    };
}

/**
 * Run one role.
 *
 * @param {string} role the name of the role
 * @param {{ task?: string, analysis?: object|null, plan?: object|null, context?: object|null,
 *           config?: object|null, client: object, root: string, env?: object, signal?: AbortSignal|null,
 *           onEvent?: Function|null, maxTurns?: number|null, model?: string|null, proxy?: object|null,
 *           subagent?: Function|null }} options
 *   `subagent` runs the hand-over to a sub-agent. When it is named, the role gets the
 *   `subagent` tool and the rule that tells it when to hand the work over.
 * @returns {Promise<object>} the answer of the role
 * @exports
 * @ai.hint io
 */
export async function runRole(role, {
    task = '',
    analysis = null,
    plan = null,
    context = null,
    config = null,
    client,
    root,
    env = process.env,
    signal = null,
    onEvent = null,
    maxTurns = null,
    model = null,
    proxy = null,
    subagent = null,
} = {}) {
    if (!ROLE_NAMES.includes(role)) throw new Error(`There is no role named ${role}.`);
    if (!client) throw new Error('The role needs an API client.');
    const settings = resolveRoleSettings(config, role);
    let contextText = context?.text ?? null;
    let contextCard = context?.card ?? null;
    if (contextText === null && settings.context) {
        const collected = await collectRoleContext({
            root,
            task,
            role,
            home: config?.home ?? null,
        });
        contextText = collected.text;
        contextCard = collected.card ?? null;
    }
    const catalog = roleToolNames(config, role);
    const directTools = ROLE_TOOLS[role] === 'none' ? [] : catalog;
    // The hand-over: when the role may hand the work to a sub-agent, it gets the tool of
    // the hand-over and the rule that tells it when to use it.
    const mayHandOver = typeof subagent === 'function' && directTools.length > 0;
    const handOverTools = mayHandOver ? [...directTools, 'subagent'] : directTools;
    const skillDir = skillsDirectory(config);
    const roleSkillText = await skillsForRole({ dir: skillDir, role });
    const availableSkills = catalog.includes('read_skill')
        ? await discoverSkills(root, {
            env,
            extraDirs: skillDir ? [skillDir] : [],
        })
        : [];
    const skillCatalogue = buildSkillInstructions(availableSkills);
    const skillInstructions = [roleSkillText, skillCatalogue].filter(Boolean).join('\n\n');
    // The web work gets the web standard: the short brief in the instructions, the full
    // text through the `web_rules` tool when the role writes a web file.
    const webNote = webWorkNote({
        tools: handOverTools,
        card: contextCard,
        task,
    });
    // The pictures: the model has to know the CLI of the house and that its help is one
    // call away — only when the tool is really published in this run.
    const pictures = handOverTools.includes('ai_image')
        ? 'The `ai_image` tool runs the `ai-image` CLI of the house: read the help of a command first (command `help`, args `["<command>"]`), name the output with `--out`, look at the result with `view_image`.'
        : '';
    const instructions = [
        ROLE_PROMPTS[role],
        settings.instructions,
        webNote,
        pictures,
        skillInstructions,
        mayHandOver ? roleSubagentNote(ROLE_SUBAGENT_NAMES) : '',
    ].filter(Boolean).join('\n\n');
    const ask = createRoleAsk({
        client,
        config,
        root,
        tools: handOverTools,
        proxy,
        subagent,
        model: model ?? settings.model,
        effort: settings.effort,
        summary: settings.summary,
        temperature: settings.temperature,
        maxOutputTokens: settings.maxOutputTokens,
        instructions,
        maxTurns: maxTurns ?? settings.maxTurns,
        signal,
        onEvent,
    });

    if (role === 'analyzer') return analyzeTask({ ask, task, contextText: contextText ?? '' });
    if (role === 'director') return planWork({ ask, task, analysis, contextText: contextText ?? '' });
    if (role === 'executor') return executePlan({ ask, task, plan, contextText: contextText ?? '' });
    if (role === 'tooler') {
        return runTooler({ ask, task, contextText: contextText ?? '', tools: catalog, root, config, signal, client });
    }
    return suggestAnswer({ ask, task, contextText: contextText ?? '' });
}

/**
 * The server agent: the analysis, then the plan, then the work.
 *
 * @param {{ task: string, config?: object|null, client: object, root: string, signal?: AbortSignal|null,
 *           onEvent?: Function|null, maxTurns?: number|null, model?: string|null, proxy?: object|null }} options
 * @returns {Promise<{ analysis: object, plan: object, execution: object }>}
 * @exports
 * @ai.hint io
 */
export async function runAgent({ task, ...options } = {}) {
    // **The context is collected once for the run.** The three roles read the same
    // project, and the card of a project does not change under the run: collecting it
    // three times is three walks of the same tree and three readings of the same rules.
    const settings = resolveRoleSettings(options.config, 'agent');
    let context = null;
    if (settings.context) {
        context = await collectRoleContext({
            root: options.root,
            task,
            role: 'agent',
            home: options.config?.home ?? null,
        });
    }
    const analysis = await runRole('analyzer', { ...options, task, context });
    const plan = await runRole('director', { ...options, task, analysis: analysis.analysis, context });
    const execution = await runRole('executor', { ...options, task, plan: plan.plan, analysis: analysis.analysis, context });
    return {
        analysis: analysis.analysis,
        plan: plan.plan,
        execution: {
            steps: execution.steps,
            summary: execution.summary,
            changes: execution.changes,
        },
    };
}

export { chooseTool, callTool, allowedToolNames, runTooler };