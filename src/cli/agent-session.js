/**
 * @file src/cli/agent-session.js
 * @module cli/agent-session
 * @purpose The agent of the terminal: a session that waits for the work of the operator.
 *
 *   `ai-serve agent` without a task opens the graphical shell of the house and **does
 *   nothing** until the operator types a line. Nothing is started before it: no run, no
 *   request to the model. The line is a task or a command.
 *
 *   A task becomes a run of the agent behind the bus — the same agent, the same tools,
 *   the same rights and the same memory of the dialog that the extension of the house
 *   gets over the WebSocket. Only the door is different: the session is a client of the
 *   bus that lives in the memory of this process. Nothing is listened on, no port is
 *   taken and `serve.json` is not written, so the session works next to a running service
 *   and without one.
 *
 *   When the run ends the session waits again. The next task continues the dialog,
 *   because the hub keeps the thread of the client; `/new` starts another one. So the
 *   terminal is an alternative to the extension: the operator who has no editor open
 *   still has the agent.
 *
 *   The commands of the operator (`/mode`, `/model`, `/approve`, `/new`, `/help`) are read
 *   by the session itself. A line typed while the agent works is taken when the run ends;
 *   the interrupt (Ctrl+C) stops the run at once and leaves the session waiting, and
 *   `/quit` leaves the session.
 *
 * @depends node:crypto, server/u2ai, server/agent, acp/profile-server, shared/protocol, help
 * @usedBy cli
 * @exports SESSION_MODES, SESSION_DEFAULT_APPROVE, runAgentSession, sessionLine, decisionOf, sessionStartFrame
 * @ai.tags cli, agent, session, terminal
 * @ai.hint io
 */

import { randomBytes } from 'node:crypto';
import { createHub } from '../server/u2ai.js';
import { createServerAgent } from '../server/agent.js';
import { MODE_INSTRUCTIONS, SERVER_MODES, serverMode } from '../acp/profile-server.js';
import { APPROVE_MODES } from '../shared/protocol.js';
import { SESSION_GUIDE, SESSION_HELP, SESSION_HINTS, SESSION_PROMPT } from '../help.js';
import { createWorkerFrame, WORKER_FRAME } from '@u2ai/shared/cli-protocol';

/** The commands of the session and the words that mean the same. */
const COMMANDS = new Map([
    ['mode', 'mode'],
    ['model', 'model'],
    ['approve', 'approve'],
    ['new', 'new'],
    ['help', 'help'],
    ['quit', 'quit'],
    ['exit', 'quit'],
]);

/** The words of the operator that are a decision about the rights of a tool. */
const DECISION_WORDS = new Map([
    ['y', 'yes'], ['yes', 'yes'], ['д', 'yes'], ['да', 'yes'],
    ['always', 'always'], ['всегда', 'always'],
    ['n', 'no'], ['no', 'no'], ['нет', 'no'],
    ['abort', 'abort'], ['отмена', 'abort'],
]);

/** What every mode of the rights asks. */
const APPROVE_WORDS = Object.freeze({
    ask: 'every tool asks',
    read: 'the reading goes free; a write and a command ask',
    write: 'the reading and the writing go free; a command asks',
    all: 'nothing asks',
});

/** The modes of the session: the modes of the server, by their id. */
export const SESSION_MODES = Object.freeze(SERVER_MODES.map((mode) => mode.id));

/**
 * How much the session asks before the agent runs a tool.
 *
 * The gate of the editor of the house lets the reading go free and asks for a write and
 * for a command. The terminal is the editor without the editor, so it starts there. The
 * command `/approve` sets any of the four modes of the bus.
 */
export const SESSION_DEFAULT_APPROVE = 'read';

/**
 * Read one line of the operator.
 *
 * A line is a task unless it starts with a slash. A slash command is one of the commands
 * of the session. A slash word that is not a command is not a task either: the operator
 * is told, and nothing runs.
 *
 * @param {string} line
 * @returns {{ kind: 'prompt', text: string }|{ kind: 'command', name: string, value: string }|
 *   { kind: 'unknown', name: string }|{ kind: 'empty' }}
 * @exports
 * @ai.hint pure
 */
export function sessionLine(line) {
    const text = String(line ?? '').trim();
    if (!text) return { kind: 'empty' };
    if (!text.startsWith('/')) return { kind: 'prompt', text };
    const [head, ...rest] = text.slice(1).split(/\s+/);
    const name = String(head ?? '').toLowerCase();
    const command = COMMANDS.get(name);
    if (command) return { kind: 'command', name: command, value: rest.join(' ').trim() };
    return { kind: 'unknown', name };
}

/**
 * The decision of the operator about the rights of a tool.
 *
 * The CLI speaks English, and the operator may answer in Russian: both are read. A word
 * that is not a decision is no decision at all — the caller refuses, because a broken
 * answer never gives a permission.
 *
 * @param {string} text the line of the operator
 * @returns {'yes'|'no'|'always'|'abort'|null}
 * @exports
 * @ai.hint pure
 */
export function decisionOf(text) {
    return DECISION_WORDS.get(String(text ?? '').trim().toLowerCase()) ?? null;
}

/**
 * The frame that starts the run of one task.
 *
 * The bus has no modes: it has the commands `ask`, `run`, `chat` and `image`, and the
 * transport turns a mode into one of them. The modes are the ones of the server
 * (`SERVER_MODES`), so the budget of the turns and the tools of every mode are the same
 * here, in the editor of the house and in the Agent Client Protocol.
 *
 * @param {string} prompt the task of the operator
 * @param {{ cwd?: string, approve?: string, model?: string|null, mode?: string }} [settings]
 * @returns {object} the `start` frame of the bus
 * @exports
 * @ai.hint pure
 */
export function sessionStartFrame(prompt, { cwd = '', approve = SESSION_DEFAULT_APPROVE, model = null, mode = '' } = {}) {
    const current = serverMode(mode) ?? serverMode('auto');
    const frame = {
        type: 'start',
        // A question and a plan read and answer; the rest is the work.
        command: current.mode === 'ask' || current.mode === 'plan' ? 'ask' : 'run',
        prompt: String(prompt ?? ''),
        cwd: String(cwd ?? ''),
        approve: APPROVE_MODES.includes(approve) ? approve : SESSION_DEFAULT_APPROVE,
        maxTurns: current.maxTurns,
    };
    const named = String(model ?? '').trim();
    if (named) frame.model = named;
    // The chat has no tools at all: the run says so, and the words of the mode come with
    // it — the same for the plan, whose words the bus has no command for.
    if (current.tools === 'none') frame.noTools = true;
    if (current.mode === 'plan' || current.mode === 'chat') frame.instructions = MODE_INSTRUCTIONS[current.mode];
    return frame;
}

/**
 * A promise that somebody else ends.
 * @returns {{ promise: Promise<undefined>, resolve: () => void }}
 * @ai.hint pure
 */
function latch() {
    let resolve = () => {};
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
}

/**
 * Run the agent of the terminal until the operator leaves.
 *
 * The session ends when the operator leaves (`/quit`, Ctrl+C at the empty line) or when
 * the shell that owns the operator channel is gone.
 *
 * @param {{ config: object|null, cwd?: string, input: object, renderer?: object|null,
 *   send?: Function|null, client?: object|null, model?: string|null, approve?: string }} options
 *   `input` — the operator channel of the worker (`createWorkerInput`).
 *   `renderer` — the classic renderer of the worker: the ordinary output of the run.
 *   `send` — the channel to the graphical shell: the events the dashboard folds.
 *   `client` — a client of the API that replaces the one of the house (the tests).
 * @returns {Promise<number>} the exit code
 * @exports
 * @ai.hint io
 */
export async function runAgentSession({
    config = null,
    cwd = process.cwd(),
    input = null,
    renderer = null,
    send = null,
    client = null,
    model = null,
    approve = SESSION_DEFAULT_APPROVE,
} = {}) {
    if (!input || typeof input.prompt !== 'function') {
        throw new Error('The session needs the operator channel of the worker.');
    }
    /** What the next runs take: the mode, the model and the rights. */
    const settings = {
        mode: 'auto',
        model: String(model ?? '').trim() || null,
        approve: APPROVE_MODES.includes(approve) ? approve : SESSION_DEFAULT_APPROVE,
    };
    /** The rights the operator gave for the whole session: `tool::category`. */
    const always = new Set();
    /** The commands of the shell that came while nothing waited for them: `quit` or `abort`. */
    const commands = [];
    /** Ends the wait that is going on. */
    let notify = null;
    /** The run that is going on. */
    let current = null;

    /**
     * A line of the ordinary output of the worker: the tool calls and the answers.
     * @param {string} text
     * @returns {void}
     */
    const out = (text) => {
        const body = String(text ?? '');
        if (!body) return;
        if (typeof renderer?.line === 'function') renderer.line(body);
        else input.log?.(body);
    };

    /**
     * A line of the ordinary log of the worker: the warnings and the errors.
     * @param {string} text
     * @returns {void}
     */
    const warn = (text) => {
        const body = String(text ?? '');
        if (body) input.log?.(body);
    };

    /**
     * Give one event to the graphical shell: the dashboard folds it.
     * @param {object} event
     * @returns {void}
     */
    const shell = (event) => {
        if (typeof send !== 'function') return;
        void Promise.resolve(send(createWorkerFrame(WORKER_FRAME.event, { event }))).catch(() => {});
    };

    /**
     * The last word above the status row of the dashboard.
     * @param {string} message
     * @returns {void}
     */
    const note = (message) => shell({ type: 'session.note', message });

    /** The model the status row names: the one the operator chose, else the one of the house. */
    const shownModel = () => settings.model || String(config?.model ?? '').trim() || '—';

    /**
     * Tell the dashboard the model and the mode of the next runs.
     *
     * The effort is left out on purpose: the row of the status is one row, and the name
     * of the model is worth more in it than a level that only the configuration sets.
     */
    const show = () => input.setLocation?.({ model: shownModel(), mode: settings.mode });

    /** The thinking of the turn that is coming: the whole block goes to the log when it is over. */
    let thinking = '';
    /**
     * The events of the work: the dashboard gets every one of them, and the ordinary
     * output of the worker gets the ones that say something in a line. The pieces of the
     * stream are not lines: the dashboard shows them in the thought of the shell, and the
     * whole thinking of a turn goes to the ordinary log when the turn is over.
     * @param {object} event
     * @returns {void}
     */
    function observe(event) {
        const type = String(event?.type ?? '');
        shell(event);
        if (current && type === 'text.done') current.answer = String(event.text ?? '');
        if (type === 'reasoning.start') {
            thinking = '';
        } else if (type === 'reasoning.delta') {
            thinking += String(event.text ?? '');
        } else if (type === 'reasoning.done') {
            const whole = String(event.text ?? '') || thinking;
            thinking = '';
            if (whole.trim()) out(`thinking: ${whole.trim()}`);
        } else if (type === 'plan.updated' && event.plan && Array.isArray(event.plan.steps)) {
            // The plan and the progress: the ordinary log reads like the plan of the work.
            const plan = event.plan;
            const lines = [`plan (${plan.order === 'graph' ? 'dependencies' : 'sequential'})${plan.explanation ? `: ${plan.explanation}` : ''}`];
            for (const step of plan.steps) {
                const mark = step.id === plan.activeId ? '>' : (step.status === 'done' ? 'x' : (step.status === 'failed' ? '!' : ' '));
                lines.push(`  [${mark}] ${step.id}: ${step.title} (${step.status})${step.note ? ` — ${step.note}` : ''}`);
            }
            out(lines.join('\n'));
        }
        if (current && type === 'tool.call.done') {
            for (const change of Array.isArray(event.changes) ? event.changes : []) {
                const file = String(change?.path ?? '').trim();
                if (file && !current.files.includes(file)) current.files.push(file);
            }
        }
        if (type === 'tool.call.start') {
            out(`> ${event.name}`);
        } else if (type === 'tool.call.done') {
            out(event.ok
                ? `ok: ${event.summary || event.name}`
                : `failed: ${event.error || event.summary || event.name}`);
        } else if (type === 'text.done') {
            out(event.text);
        } else if (type === 'warning') {
            warn(`warning: ${event.message}`);
        } else if (type === 'error') {
            warn(`error: ${event.message}`);
        }
    }

    let agent = null;
    /** The frames of the bus go to the handler of the moment. */
    let onFrame = () => {};
    const token = randomBytes(32).toString('hex');
    const hub = createHub({
        token,
        onStart: (run, frame) => agent.start(run, frame),
    });
    agent = createServerAgent({ hub, config, root: cwd, client, onEvent: observe });
    // The session is a client of the bus without a wire: the frames of the hub reach the
    // handler through the transport of the memory, and the frames of the session go to
    // `hub.receive` — the same frames the extension of the house sends over the socket.
    const socket = hub.connect({ send: (frame) => onFrame(frame), close() {} });
    await hub.receive(socket, { type: 'hello', role: 'client', token, name: 'ai-serve' });

    /**
     * Ask the operator during a run, and wait for the answer or for the end of the run.
     * @param {string} question
     * @param {object} run
     * @returns {Promise<string|null>} the answer, or null when the run ended first
     */
    async function askDuring(question, run) {
        const answer = latch();
        void Promise.resolve(input.askUser(question)).then(
            (text) => answer.resolve(String(text ?? '')),
            () => answer.resolve(''),
        );
        const text = await Promise.race([answer.promise, run.over.promise]);
        return run.ended ? null : String(text ?? '');
    }

    /**
     * The bus asks for the rights of a tool.
     *
     * The operator decides at the operator line. "always" remembers the tool and its
     * category for the session, as the gate of the editor does; "abort" also stops the
     * run — the operator refuses the work, not one call.
     * @param {object} message the `approval.request` frame
     * @param {object} run
     * @returns {Promise<void>}
     */
    async function rights(message, run) {
        const name = String(message.name ?? 'the tool');
        const category = String(message.category ?? '');
        const key = `${name}::${category}`;
        const decide = (decision) => void hub.receive(socket, {
            type: 'approve',
            requestId: message.requestId,
            decision,
        });
        if (always.has(key)) {
            decide('yes');
            return;
        }
        const text = await askDuring(`Allow ${name}${category ? ` (${category})` : ''}? Answer: yes, no, always or abort.`, run);
        if (text === null) return;
        const decision = decisionOf(text);
        // A word that is not a decision is a refusal: a broken answer never gives a
        // permission.
        if (!decision) note(`Not a decision (yes | no | always | abort): the tool ${name} is refused.`);
        if (decision === 'always') always.add(key);
        decide(decision ?? 'no');
        if (decision === 'abort') void hub.receive(socket, { type: 'cancel', runId: run.id });
    }

    /**
     * The bus asks the operator a question.
     * @param {object} message the `question.request` frame
     * @param {object} run
     * @returns {Promise<void>}
     */
    async function question(message, run) {
        const text = await askDuring(String(message.question ?? 'Input'), run);
        if (text === null) return;
        void hub.receive(socket, { type: 'answer', requestId: message.requestId, text });
    }

    /**
     * Wait for a promise — or for a command of the shell, which is read at once.
     * @param {Promise} promise
     * @returns {Promise<{ result?: * }|{ command: 'quit'|'abort' }>}
     */
    async function waitWith(promise) {
        for (;;) {
            if (commands.length) return { command: commands.shift() };
            const wake = latch();
            notify = wake.resolve;
            const got = await Promise.race([
                Promise.resolve(promise).then((result) => ({ result })),
                wake.promise.then(() => ({ command: null })),
            ]);
            notify = null;
            if (Object.hasOwn(got, 'result')) return got;
        }
    }

    /**
     * Run one command of the session.
     * @param {{ name: string, value: string }} command
     * @returns {void}
     */
    function apply(command) {
        if (command.name === 'help') {
            note(SESSION_HELP);
            warn(SESSION_GUIDE);
            return;
        }
        if (command.name === 'new') {
            // The thread of the client is the memory of the dialog: an empty thread is a
            // new dialog.
            hub.keepThread(socket.id, []);
            shell({ type: 'session.reset' });
            note('A new dialog: the agent forgets the questions and the answers of the old one.');
            return;
        }
        if (command.name === 'mode') {
            const mode = serverMode(command.value);
            if (!mode) {
                note(`There is no mode named ${command.value || '(empty)'}. The modes: ${SESSION_MODES.join(', ')}.`);
                return;
            }
            settings.mode = mode.id;
            show();
            note(`Mode: ${mode.id} — ${mode.description}`);
            return;
        }
        if (command.name === 'model') {
            const value = String(command.value ?? '').trim();
            if (!value) {
                note(`Model: ${shownModel()}. /model <id> names another one; /model default is the model of the house.`);
                return;
            }
            settings.model = value.toLowerCase() === 'default' ? null : value;
            show();
            note(`Model: ${shownModel()}${settings.model ? '' : ' (the model of the house)'}`);
            return;
        }
        if (command.name === 'approve') {
            if (!APPROVE_MODES.includes(command.value)) {
                note(`The approve mode must be one of: ${APPROVE_MODES.join(', ')}.`);
                return;
            }
            settings.approve = command.value;
            note(`Rights: ${command.value} — ${APPROVE_WORDS[command.value]}. The run that is going on keeps its rights.`);
        }
    }

    /**
     * The next task of the operator, or null when the operator leaves.
     *
     * The lines typed while the agent worked are read first, in their order. Then the
     * session asks, and the operator line of the shell answers.
     * @returns {Promise<string|null>}
     */
    async function nextTask() {
        for (;;) {
            for (const line of input.takeSteering?.() ?? []) {
                const read = sessionLine(line);
                if (read.kind === 'prompt') return read.text;
                if (read.kind === 'command' && read.name === 'quit') return null;
                if (read.kind === 'command') apply(read);
                if (read.kind === 'unknown') note(`There is no command /${read.name}. /help lists the commands.`);
            }
            // The questions of a run that is over have no operator anymore.
            input.cancelQuestions?.();
            const got = await waitWith(input.prompt(SESSION_PROMPT));
            // Ctrl+C or `/quit` at the empty line: the session is over.
            if (got.command !== undefined) return null;
            const line = String(got.result ?? '');
            // The shell is gone: its channel answers with an empty line.
            if (!line.trim()) return null;
            const read = sessionLine(line);
            if (read.kind === 'prompt') return read.text;
            if (read.kind === 'command' && read.name === 'quit') return null;
            if (read.kind === 'command') apply(read);
            if (read.kind === 'unknown') note(`There is no command /${read.name}. /help lists the commands.`);
        }
    }

    /**
     * Start the run of one task and wait for its end.
     * @param {string} text the task
     * @returns {Promise<'completed'|'failed'|'cancelled'|'quit'>}
     */
    async function runOnce(text) {
        const run = { id: '', answer: '', files: [], status: 'failed', ended: false, over: latch() };
        current = run;
        // The dashboard drops the question of the idle session: the operator line is the
        // line of the run now.
        shell({ type: 'session.prompt', text });
        input.setStatus?.('working');
        onFrame = (message) => {
            const type = String(message?.type ?? '');
            if (type === 'run.started') {
                run.id = String(message.run?.id ?? '');
                return;
            }
            if (type === 'approval.request') {
                void rights(message, run);
                return;
            }
            if (type === 'question.request') {
                void question(message, run);
                return;
            }
            if (run.ended) return;
            if (type === 'run.ended' && message.runId === run.id) {
                run.ended = true;
                run.status = String(message.status ?? 'completed');
                run.over.resolve();
                return;
            }
            if (type === 'error') {
                warn(`error: ${message.message}`);
                if (run.id) return;
                // The bus refused the frame: there is no run, and the operator is told why.
                run.ended = true;
                run.status = 'failed';
                note(`The run did not start: ${message.message}`);
                run.over.resolve();
            }
        };
        void hub.receive(socket, sessionStartFrame(text, { cwd, ...settings }));
        const got = await waitWith(run.over.promise);
        let leaving = false;
        if (got.command !== undefined) {
            // The interrupt of the operator or the quit of the shell: the run stops now.
            if (!run.ended && run.id) void hub.receive(socket, { type: 'cancel', runId: run.id });
            if (!run.ended) {
                run.ended = true;
                run.status = 'cancelled';
                run.over.resolve();
            }
            leaving = got.command === 'quit';
        }
        current = null;
        input.cancelQuestions?.();
        shell({ type: 'session.answer', text: run.answer, status: run.status });
        if (run.status === 'cancelled') note('The run was stopped.');
        else if (run.status === 'completed' && run.files.length) shell({ type: 'files', payload: { files: run.files } });
        return leaving ? 'quit' : run.status;
    }

    /**
     * The commands of the shell as they come.
     * @param {string} name
     * @param {object} frame
     * @returns {void}
     */
    const onCommand = (name, frame) => {
        if (name !== 'quit' && name !== 'abort') return;
        commands.push(name === 'quit' || frame?.reason === 'quit' ? 'quit' : 'abort');
        notify?.();
    };

    /**
     * The shell that owns the operator channel is gone: nothing can be typed anymore.
     * @returns {void}
     */
    const onDisconnect = () => {
        commands.push('quit');
        notify?.();
    };

    input.onCommand?.(onCommand);
    process.on('disconnect', onDisconnect);
    show();
    input.setStatus?.('idle');
    warn(SESSION_GUIDE);
    try {
        for (;;) {
            const task = await nextTask();
            if (task === null) break;
            const status = await runOnce(task);
            if (status === 'quit') break;
            input.setStatus?.('idle');
            show();
        }
    } finally {
        onFrame = () => {};
        input.onCommand?.(null);
        notify = null;
        current = null;
        hub.shutdown();
        input.cancelQuestions?.();
        process.off('disconnect', onDisconnect);
        await agent.close();
    }
    return 0;
}
