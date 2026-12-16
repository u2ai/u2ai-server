/**
 * @file src/acp/profile-server.js
 * @module acp/profile-server
 * @purpose The profile of the server: the general agent of the house, speaking the Agent
 *          Client Protocol.
 *
 *   This is the difference between this system and the others of the house, and it is
 *   small: the name, the catalogue of the tools, the executor of a call and the answer of
 *   a turn.
 *
 *   The executor goes through the **hub** — the bus of the server — and not around it.
 *   That is the whole point of the house: a client that holds a tool runs it itself, so
 *   the editor keeps its files and its terminal, and the agent asks the bus. The bus
 *   already knows how to ask the client for the rights of a tool, and the tools of the
 *   clients of the bus (`vscode__read_file` and the like) are in the catalogue beside
 *   the own tools.
 *
 *   So the same door serves two kinds of clients: the extension of the house, that
 *   speaks the bus, and any editor of the world, that speaks ACP.
 *
 * @depends tools/tools, server/agent, roles/index, acp/profile
 * @usedBy cli, acp/index, cli/agent-session
 * @exports createServerProfile, SERVER_MODES, MODE_INSTRUCTIONS
 * @ai.tags acp, profile, server
 * @ai.hint io
 */

import { TOOL_NAMES, TOOL_SPECS, toolAllowed } from '../tools/tools.js';
import { createProfile } from '@u2ai/shared/acp-profile';

/**
 * The modes of the server: the ways the agent may work.
 *
 * The mode is the third dimension of the house: the tools are the second, and the role
 * of the agent is the first. A mode says how the agent behaves with the tools it has.
 *
 * | Режим | Что делает | Инструменты | Лимит ходов |
 * |---|---|---|---|
 * | `ask` | читает и отвечает; ничего не меняет | только чтение | 8 |
 * | `plan` | роль `director`: план публикуется как `plan` протокола | только чтение | 12 |
 * | `code` | делает работу инструментами | все | 40 |
 * | `auto` | по умолчанию: анализ, план, работа | все | 40 |
 * | `chat` | болтовня: ни одного инструмента | нет | 4 |
 *
 * The mode is not a label: it cuts the tools of the agent, it changes its instructions and
 * it sets the budget of the turns. A mode that only shows in the picker is a lie.
 *
 * @type {ReadonlyArray<Readonly<{ id: string, name: string, description: string,
 *   mode: string, tools: string, maxTurns: number }>>}
 * @exports
 */
export const SERVER_MODES = Object.freeze([
    Object.freeze({
        id: 'code',
        name: 'Code',
        description: 'Do the work with the tools of the catalog.',
        mode: 'run',
        tools: 'all',
        maxTurns: 40,
    }),
    Object.freeze({
        id: 'auto',
        name: 'Auto',
        description: 'Analyze, plan, and do the work.',
        mode: 'run',
        tools: 'all',
        maxTurns: 40,
    }),
    Object.freeze({
        id: 'ask',
        name: 'Ask',
        description: 'Read the project and answer. Nothing is changed.',
        mode: 'ask',
        tools: 'read',
        maxTurns: 8,
    }),
    Object.freeze({
        id: 'plan',
        name: 'Plan',
        description: 'Write the plan of the work and show it. Nothing is changed.',
        mode: 'plan',
        tools: 'read',
        maxTurns: 12,
    }),
    Object.freeze({
        id: 'chat',
        name: 'Chat',
        description: 'Talk: no tools at all, just the conversation.',
        mode: 'chat',
        // The болтовня не трогает проект: у неё **нет инструментов**, даже читающих.
        tools: 'none',
        maxTurns: 4,
    }),
]);

/**
 * The mode of a session by its id.
 *
 * @param {string} modeId
 * @returns {object|null} the mode, or null when the id is unknown
 * @exports
 * @ai.hint pure
 */
export function serverMode(modeId) {
    const id = String(modeId ?? '').trim();
    return SERVER_MODES.find((mode) => mode.id === id) ?? null;
}

/**
 * The words of the agent in each mode of the protocol.
 *
 * The mode is not a label: it tells the model **what it is doing right now**. The agent
 * of the mode `ask` must not write files — and without these words it does, because the
 * catalog of the tools of the session is not enough of a rule.
 *
 * @type {Readonly<Record<string, string>>}
 * @exports
 */
export const MODE_INSTRUCTIONS = Object.freeze({
    ask: [
        'You are the assistant of a code editor. Answer the question of the user.',
        'You may read the project, and you may not change anything: you have no tool that writes.',
        'Be exact and short. Do not describe what you are about to do — do it.',
    ].join(' '),
    plan: [
        'You are the architect of a code editor. Write the plan of the work.',
        'Read the project, name the files the work touches, and the steps of the work.',
        'You may read the project, and you may not change anything: you have no tool that writes.',
        'End with the plan itself — the steps, the files of every step, and how to check each of them.',
    ].join(' '),
    run: [
        'You are the agent of a code editor. Do the work the user asks for.',
        'Use the tools of the catalog: read before you write, and change one thing at a time.',
        'Before you plan and before you decide, ask the memory of the project (`call_ai_memory` with `memory_query`): a decision that was already made is not yours to make again.',
        'Do not stop when the ground is ready: a scaffold, a plan or a first version is not the work. Finish it and check it — the build, the tests, the page in the browser — before you answer.',
        'On a web project follow the web standard: call `web_rules` for the part you are writing (setup, markup, styles, code, consistency), search the bundled modern-web guides with `web_guidance` before writing dialogs, forms, tables, layouts or animations, and run `web_check` after changing markup, styles or scripts. Set up a missing web environment with `web_setup`; a bundler project imports the entry stylesheet from the entry script and never links SCSS from the page.',
        'When a framework or a library is new to you (Svelte, Astro, a new version of anything), learn it yourself: read the installed skills (`read_skill`), the documentation (`fetch_url`, `web_search`) and the sources in the project. Never ask the user to change the system or its instructions for a framework.',
        'Do not wander: when the task is to write code, write it. Reading `node_modules`, trying commands to see what happens and collecting facts about the environment are not the work — the build and the tests are the check.',
        'A file exists only when `write_file` answered that it wrote it. The text of a file in your reasoning is not a file on the disk: never say that a file was created, changed or is there unless a tool confirmed it in this run.',
        'When the work is done, answer with a short report of what you changed.',
    ].join(' '),
    chat: [
        'You are the assistant of a code editor, and you are in a chat: keep the thread of the conversation.',
        'You have no tools at all: you do not read the project and you do not change it. You talk.',
        'Answer in the language of the question, and be exact.',
    ].join(' '),
});

/**
 * Create the profile of the server.
 *
 * @param {{ config?: object|null, hub?: object|null, root?: string, model?: string|null,
 *           approve?: string, agent?: object|null, client?: object|null }} [options]
 *   `hub` — шина сервера: через неё идут все вызовы инструментов, и через неё же
 *   спрашиваются права.
 * @returns {object} the profile
 * @exports
 * @ai.hint io
 */
export function createServerProfile({
    config = null,
    hub = null,
    root = process.cwd(),
    model = null,
    approve = 'ask',
    agent = null,
    client = null,
    sessionId = null,
    mode = 'auto',
} = {}) {
    /**
     * The catalogue of the tools: its own tools and the tools of the clients of the bus.
     *
     * The tools of the clients carry the name of своего клиента: `vscode__read_file`.
     * So the editor's file system and the editor's terminal reach the model beside the
     * own tools of the server.
     *
     * The mode cuts the list: `ask` and `plan` see only the reading, `code` and `auto`
     * see everything. A mode that does not cut the tools is a label, not a mode.
     *
     * @param {{ mode?: string }} [request]
     * @returns {Promise<object[]>}
     * @ai.hint io
     */
    const tools = async (request = {}) => {
        const current = serverMode(request.mode ?? mode) ?? serverMode('auto');
        // The болтовня не трогает проект: у неё **нет инструментов**, даже читающих.
        if (current.tools === 'none') return [];
        const own = TOOL_NAMES
            .filter((name) => toolAllowed(name, config))
            .filter((name) => (current.tools === 'read'
                ? TOOL_SPECS[name]?.category === 'read'
                : true))
            .map((name) => ({
                name,
                description: TOOL_SPECS[name]?.description ?? '',
                parameters: TOOL_SPECS[name]?.parameters ?? { type: 'object', properties: {} },
                category: TOOL_SPECS[name]?.category ?? null,
            }));
        const external = typeof hub?.listClientTools === 'function'
            ? hub.listClientTools().map((tool) => ({
                name: tool.name,
                description: tool.description ?? '',
                parameters: tool.parameters ?? { type: 'object', properties: {} },
                category: tool.category ?? 'client',
            }))
            : [];
        return [...own, ...external];
    };

    /**
     * The request to the client: the file system of the editor, its terminal, the rights.
     *
     * The request is bound late: the server of the protocol owns the connection to the
     * client, and the profile is made before it. So the profile asks for the request
     * through this holder — a function that is set once the server is ready.
     *
     * @type {((method: string, params: object) => Promise<object>)|null}
     */
    let clientAsk = null;

    /**
     * The capabilities of the client — тоже от сервера.
     *
     * @type {((path: string) => boolean)|null}
     */
    let clientHasCapability = null;

    /**
     * Run a tool: through the bus.
     *
     * The bus спрашивает держателя инструмента, и клиент исполняет его сам. Когда
     * держателя нет — инструмент исполняет сервер, и права спрашивает шина.
     *
     * @param {{ name: string, arguments?: object }} call
     * @param {{ root?: string }} [context]
     * @returns {Promise<{ ok: boolean, output: string, summary: string, changes: object[], error: string|null }>}
     * @ai.hint io
     */
    const call = async (call, context = {}) => {
        const name = String(call?.name ?? '');
        const args = call?.arguments && typeof call.arguments === 'object' ? call.arguments : {};
        const base = context.root ?? root;
        // The file system of the client идёт **к клиенту**: редактор знает несохранённый
        // буфер, и агент спрашивает его. Остальное — через шину.
        const canUseClient = typeof clientAsk === 'function' && typeof clientHasCapability === 'function';
        if (canUseClient) {
            const { acpCallTool } = await import('@u2ai/shared/acp-tools');
            return await acpCallTool({ name, arguments: args }, {
                profile: { call: callThroughBus },
                root: base,
                hasCapability: clientHasCapability,
                sessionId: context.sessionId ?? sessionId,
                ask: askClient,
            });
        }
        return await callThroughBus({ name, arguments: args }, context);
    };

    /**
     * Run a tool: through the bus.
     *
     * The bus спрашивает держателя инструмента, и клиент исполняет его сам. Когда
     * держателя нет — инструмент исполняет сервер, и права спрашивает шина.
     *
     * @param {{ name: string, arguments?: object }} call
     * @param {{ root?: string }} [context]
     * @returns {Promise<{ ok: boolean, output: string, summary: string, changes: object[], error: string|null }>}
     * @ai.hint io
     */
    const callThroughBus = async (call, context = {}) => {
        const name = String(call?.name ?? '');
        const args = call?.arguments && typeof call.arguments === 'object' ? call.arguments : {};
        const base = context.root ?? root;
        if (hub && typeof hub.runTool === 'function') {
            const answer = await hub.runTool(context.runId ?? '', name, args, {
                root: base,
                config,
                approve,
                client,
            });
            return {
                ok: Boolean(answer?.ok),
                output: typeof answer?.output === 'string' ? answer.output : '',
                summary: typeof answer?.summary === 'string' ? answer.summary : '',
                changes: Array.isArray(answer?.changes) ? answer.changes : [],
                error: answer?.error ?? null,
            };
        }
        // Без шины сервер исполняет инструмент сам — но с теми же правилами.
        const { executeToolRequest } = await import('../tools/tools.js');
        const answer = await executeToolRequest(name, args, {
            root: base,
            config,
            approve,
            client,
        });
        return {
            ok: Boolean(answer?.ok),
            output: typeof answer?.output === 'string' ? answer.output : '',
            summary: typeof answer?.summary === 'string' ? answer.summary : '',
            changes: Array.isArray(answer?.changes) ? answer.changes : [],
            error: answer?.error ?? null,
        };
    };

    /**
     * The turn: the agent of the bus answers.
     *
     * @param {{ prompt: string, parts?: object[], session?: object, signal?: AbortSignal|null,
     *           tools?: object[], onEvent?: Function|null }} request
     * @returns {Promise<{ text: string, stopReason?: string }>}
     * @ai.hint io
     */
    const ask = async ({ prompt, parts = [], session = null, signal = null, tools: catalog = [], onEvent = null, requestPermission = null, takeInput = null }) => {
        if (!agent || typeof agent.answer !== 'function') {
            throw new Error('The agent of the server is not ready.');
        }
        // The mode of the session: он решает, чем живёт агент — какие инструменты у него,
        // какие слова ему, и сколько ходов он получит.
        const current = serverMode(session?.mode ?? mode) ?? serverMode('auto');
        // The agent of the bus работает через свой run: маршрут и права — его.
        const run = {
            id: session?.sessionId ?? `acp-${Date.now().toString(36)}`,
            cwd: session?.cwd ?? root,
            controller: { signal },
        };
        // `agent.answer` отдаёт события работы: текст, размышление, вызов инструмента и его
        // конец. Из них ACP-уведомления строятся в `acp/turn.js`.
        const answer = await agent.answer({
            run,
            prompt: String(prompt ?? ''),
            parts,
            tools: catalog.map((tool) => tool?.name).filter(Boolean),
            signal,
            onEvent,
            // The file system of the client: the editor writes the file through its own
            // API when it announced `fs.writeTextFile` (the back request uses it).
            writeFile: async (path, content) => {
                const answer = await call({ name: 'write_file', arguments: { path, content } }, { root: run.cwd });
                if (!answer?.ok) {
                    throw new Error(answer?.error ?? `The file ${path} was not written.`);
                }
                return answer.output ?? '';
            },
            // **The model of the session.** The client names it, and may change it while the
            // agent works: the agent asks for it on every turn, so the new model answers the
            // next turn with everything the run has.
            modelOf: () => {
                const named = typeof session?.model === 'string' && session.model.trim() ? session.model.trim() : null;
                return named;
            },
            // The слова оператора, которые пришли, пока агент работал: агент забирает
            // их между ходами.
            takeInput: typeof takeInput === 'function' ? takeInput : null,
            // The mode: слова агента и его бюджет ходов.
            mode: current.mode,
            instructions: MODE_INSTRUCTIONS[current.mode] ?? null,
            maxTurns: current.maxTurns,
            // The run of a session of the protocol: без владельца-сокета, но со
            // слушателем — права спрашиваются у клиента через `session/request_permission`.
            openRun: (runId) => (typeof hub?.openDirectRun === 'function' ? hub.openDirectRun(runId) : null),
            // The отмена ребёнка: клиент присылает `session/cancel` с id ребёнка, а дом
            // знает его по `homeId` — так и отменяется нужный воркер.
            onCancelChild: (homeId) => {
                if (typeof hub?.cancelDirectRun === 'function') {
                    hub.cancelDirectRun(homeId);
                }
            },
            onApproval: (runId, listener) => {
                if (typeof hub?.setDirectListener !== 'function') return;
                hub.setDirectListener(runId, async (event) => {
                    if (event?.type !== 'approval') return;
                    // The client decides: `session/request_permission` — the method of
                    // the protocol. The decision goes back to the bus.
                    const decision = typeof requestPermission === 'function'
                        ? await requestPermission({
                            toolCallId: String(event.requestId ?? ''),
                            name: event.request?.name ?? null,
                            category: event.request?.category ?? null,
                            rawInput: event.request?.args ?? null,
                        })
                        : 'abort';
                    // The answer of the protocol is an object; the bus speaks the decision.
                    const choice = decision?.allowed
                        ? (decision?.remember ? 'always' : 'yes')
                        : (decision?.remember ? 'abort' : 'no');
                    listener({ requestId: event.requestId, decision: choice });
                });
            },
            answerApproval: (runId, requestId, decision) => {
                if (typeof hub?.answerDirectApproval === 'function') {
                    hub.answerDirectApproval(runId, requestId, decision);
                }
            },
        });
        return {
            text: typeof answer?.text === 'string' ? answer.text : '',
            stopReason: answer?.stopReason ?? 'end_turn',
        };
    };

    /**
     * The request to the client — the one the server gives us.
     *
     * @param {string} method
     * @param {object} params
     * @returns {Promise<object>}
     * @ai.hint io
     */
    const askClient = async (method, params) => {
        if (typeof clientAsk !== 'function') {
            throw new Error('The connection of the client is not open.');
        }
        return await clientAsk(method, params);
    };

    /**
     * Bind the connection of the client to the profile.
     *
     * @param {{ ask: Function, hasCapability: Function }} connection
     * @returns {void}
     * @ai.hint pure
     */
    const bindClient = (connection) => {
        clientAsk = connection?.ask ?? null;
        clientHasCapability = connection?.hasCapability ?? null;
    };

    return createProfile({
        name: 'ai-serve',
        title: 'Universal-AI server',
        version: '0.3.0',
        tools,
        call,
        ask,
        modes: async () => SERVER_MODES.map((mode) => ({ ...mode })),
        /** The link to the client: a system may want to learn, что клиент умеет. */
        bindClient,
        /** Что может клиент — для профиля. */
        clientCapability: (name) => (typeof clientHasCapability === 'function' ? clientHasCapability(name) : false),
        /** The отмена ребёнка: клиент прислал \`session/cancel\` с его id. */
        cancelChild: async (homeId) => {
            if (typeof hub?.cancelDirectRun === 'function') {
                hub.cancelDirectRun(String(homeId ?? ''));
            }
        },
    });
}

/**
 * The API client of the house.
 *
 * @param {object|null} config
 * @returns {Promise<object>}
 * @ai.hint io
 */
async function createApi(config) {
    const { createClient } = await import('@u2ai/shared/openai-client');
    return await createClient({ config: config ?? {}, env: process.env });
}
