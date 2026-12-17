/**
 * @file src/agent/plan.js
 * @module agent/plan
 * @purpose The plan and progress of a run: the tool `update_plan`, the steps of the plan,
 *          their dependencies and the budget of the turns for every step.
 *
 *   The work of an agent is long. A flat budget of turns is spent on the whole run — one
 *   stuck step eats every turn and the run stops halfway. So the agent keeps a **plan**:
 *   a list of steps with their titles, statuses, notes and optional dependencies.
 *
 *   - The plan is created, corrected or replaced with the tool `update_plan`. The call
 *     carries the **whole** list of steps every time, so the last call is the truth.
 *   - The order is **sequential by default**: without `dependsOn` every step waits for the
 *     previous one. A step that names `dependsOn` makes the plan a graph — any step whose
 *     dependencies are done is ready, and the ready steps may be executed in a partially
 *     arbitrary order.
 *   - The budget `maxTurns` is counted **per plan step**: every active step gets the full
 *     budget. A step that spends its turns is marked `failed` and the work moves to the
 *     next ready step.
 *
 *   The state is plain data: the agent publishes snapshots with `planSnapshot`, the bus
 *   carries them as `plan.updated`, the panel and the terminal draw them, and the run log
 *   keeps `plan.md`.
 *
 * @depends none
 * @usedBy server/agent, server/runlog, server/u2ai
 * @exports PLAN_TOOL_NAME, PLAN_STEP_STATUSES, PLAN_TOOL_SPEC, PLAN_NOTE,
 *          createPlanState, applyPlanUpdate, ensureActiveStep, readySteps, stepReady,
 *          planProgress, planComplete, planSnapshot, planToolAnswer, planStepBlock,
 *          planSummaryText, isPlanTool, restorePlan, createPlanLog, putPlanLog, planLogText
 * @ai.tags agent, plan, progress
 * @ai.hint pure
 */

import { textPart } from '@u2ai/shared/openai-responses';

/** The name of the file of the plan in the log of a run. */
export const PLAN_LOG_FILE = 'plan.md';

/**
 * The state of the plan of a run for the log: the last snapshot and the history of the
 * changes of the plan (a correction or a new plan is a part of the trace).
 * @returns {{ current: object|null, history: object[], changedAt: string|null }}
 * @exports
 * @ai.hint pure
 */
export function createPlanLog() {
    return { current: null, history: [], changedAt: null };
}

/**
 * Put a snapshot of the plan into the log. The unchanged snapshot is ignored; a new
 * version goes to the history (the last 30 changes are kept).
 * @param {object} log the state from `createPlanLog`
 * @param {object|null} snapshot
 * @returns {boolean} whether the plan changed
 * @exports
 * @ai.hint pure
 */
export function putPlanLog(log, snapshot) {
    if (!log || !snapshot || !Array.isArray(snapshot.steps)) return false;
    const version = Number.isSafeInteger(snapshot.version) ? snapshot.version : 0;
    const same = log.current
        && log.current.version === version
        && log.current.activeId === (snapshot.activeId ?? null)
        && JSON.stringify(log.current.steps) === JSON.stringify(snapshot.steps);
    if (same) return false;
    log.current = snapshot;
    log.changedAt = new Date().toISOString();
    log.history.push({ at: log.changedAt, version, explanation: snapshot.explanation ?? '', plan: snapshot });
    if (log.history.length > 30) log.history.splice(0, log.history.length - 30);
    return true;
}

/**
 * The markdown of the plan of a run.
 * @param {object} log the state from `createPlanLog`
 * @param {string} runId
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function planLogText(log, runId = '') {
    const plan = log?.current ?? null;
    const lines = [`# План и прогресс — прогон ${runId}`, ''];
    if (!plan) return `${lines.join('\n')}(плана не было)\n`;
    const marks = { pending: ' ', in_progress: '>', done: 'x', failed: '!', skipped: '-' };
    const counts = plan.progress ?? {};
    lines.push(`- порядок: ${plan.order === 'graph' ? 'по зависимостям (частично произвольный)' : 'последовательный'}`);
    lines.push(`- прогресс: готово ${counts.done ?? 0} · ошибка ${counts.failed ?? 0} · пропущено ${counts.skipped ?? 0} · всего ${counts.total ?? 0}`);
    lines.push(`- лимит ходов на шаг: ${plan.turnLimit ?? 0}`);
    if (plan.activeId) lines.push(`- активный шаг: ${plan.activeId}`);
    if (plan.explanation) lines.push(`- пояснение: ${plan.explanation}`);
    lines.push('', '## Шаги', '');
    for (const step of plan.steps ?? []) {
        const deps = Array.isArray(step.dependsOn) && step.dependsOn.length ? ` (после: ${step.dependsOn.join(', ')})` : '';
        const turns = Number.isSafeInteger(step.turns) && step.turns > 0 ? ` · ходов ${step.turns}/${plan.turnLimit ?? 0}` : '';
        lines.push(`- [${marks[step.status] ?? ' '}] ${step.id}: ${step.title}${deps}${turns}${step.note ? ` — ${step.note}` : ''}`);
    }
    if (Array.isArray(log.history) && log.history.length > 1) {
        lines.push('', '## Изменения плана', '');
        for (const item of log.history) {
            const summary = (item.plan.steps ?? []).map((step) => `${step.id}:${step.status}`).join(', ');
            lines.push(`- ${item.at} · версия ${item.version}${item.explanation ? ` — ${item.explanation}` : ''} — ${summary}`);
        }
    }
    return `${lines.join('\n')}\n`;
}

/** The name of the plan tool: it is the tool of the agent itself, not of the catalog. */
export const PLAN_TOOL_NAME = 'update_plan';

/** The statuses of a plan step. */
export const PLAN_STEP_STATUSES = Object.freeze(['pending', 'in_progress', 'done', 'failed', 'skipped']);

/** The largest number of steps the plan may hold. */
const PLAN_STEP_LIMIT = 40;

/** The largest title of a step. */
const TITLE_LIMIT = 300;

/** The largest note of a step. */
const NOTE_LIMIT = 1000;

/**
 * The specification of the plan tool, as the model sees it.
 * It is not in the catalog of the server: it exists only in a run that keeps a plan.
 * @type {Readonly<object>}
 * @exports
 */
export const PLAN_TOOL_SPEC = Object.freeze({
    type: 'function',
    name: PLAN_TOOL_NAME,
    description: 'PLAN / PROGRESS — create or replace the plan of the work and report its progress. '
        + 'Call it at the start of the work with the whole list of steps, and call it again after every step (or when the plan changes) with the FULL updated list. '
        + 'Every step has an `id` (short, unique, stable), a `title` (what to do), and a `status`: pending | in_progress | done | failed | skipped. '
        + 'Only one step is `in_progress` at a time — the step you are working on now. '
        + 'By default the steps run sequentially in the order given. When some steps do not depend on the previous ones, name `dependsOn` (the list of step ids that must be done first; `[]` means the step is ready at once) — the run executes ready steps in a partially arbitrary order. '
        + 'The turn budget of the run is counted for every plan step separately: a step that runs out of turns is marked failed and the work moves to the next ready step, so keep the steps small enough to finish. '
        + '`explanation` is a short note for the user about why the plan changed. '
        + 'A later call replaces the whole plan: use it to correct the steps, add or remove them, or write a new plan when the task changes. '
        + 'Do not call any other tool in the same turn as `update_plan` — the run applies the plan first and then you continue with the active step.',
    parameters: {
        type: 'object',
        properties: {
            explanation: {
                type: 'string',
                description: 'A short note for the user: why the plan is created or changed.',
            },
            steps: {
                type: 'array',
                description: 'The full list of the steps of the plan, in the planned order.',
                items: {
                    type: 'object',
                    properties: {
                        id: { type: 'string', description: 'The short unique id of the step (for example "read", "edit", "verify").' },
                        title: { type: 'string', description: 'What to do in this step.' },
                        status: {
                            type: 'string',
                            enum: [...PLAN_STEP_STATUSES],
                            description: 'pending | in_progress | done | failed | skipped. Omit for pending.',
                        },
                        dependsOn: {
                            type: 'array',
                            items: { type: 'string' },
                            description: 'The ids of the steps that must be finished before this step. Omit for sequential order; [] for a step that can start at once.',
                        },
                        note: { type: 'string', description: 'What was done in the step, or why it failed.' },
                    },
                    required: ['title'],
                    additionalProperties: false,
                },
            },
        },
        required: ['steps'],
        additionalProperties: false,
    },
    category: 'read',
    risk: 'low',
});

/** The words of the plan that go into the instructions of the run. */
export const PLAN_NOTE = [
    '## The plan and the progress',
    '- Start the work with `update_plan`: give the whole list of steps (a short `id`, a `title`, and `dependsOn` when the order is not strictly sequential). A plan of 3 to 12 concrete steps is right.',
    '- By default the steps run sequentially in the order given. When some steps are independent, name `dependsOn` (the ids that must be done first; `[]` means ready at once): the run executes ready steps in a partially arbitrary order, and the first ready step becomes active.',
    '- Work on the active step only. Call `update_plan` again with the FULL list when you finish a step or start another: mark the current step `in_progress` (one at a time), finished steps `done`, unreachable ones `failed` or `skipped`, and write a short `note`.',
    '- The turn budget of the run is counted for every plan step separately: a step that runs out of turns is marked `failed` and the work moves to the next ready step. Keep every step small enough to finish in its budget.',
    '- The plan may be corrected at any time: add, remove or rewrite steps, or write a new plan with `update_plan` (the last call replaces the plan) and explain the change in `explanation`. If the operator corrects the work, update the plan first.',
    '- Answer with the final report only when every step is done, failed or skipped — or when the operator asks to stop.',
].join('\n');

/**
 * Whether the tool name is the plan tool.
 * @param {string} name
 * @returns {boolean}
 * @exports
 * @ai.hint pure
 */
export function isPlanTool(name) {
    return String(name ?? '').trim() === PLAN_TOOL_NAME;
}

/**
 * A fresh state of the plan of one run.
 * @param {{ enabled?: boolean, turnLimit?: number }} [options]
 * @returns {object}
 * @exports
 * @ai.hint pure
 */
export function createPlanState({ enabled = false, turnLimit = 24 } = {}) {
    return {
        enabled: Boolean(enabled),
        created: false,
        order: 'sequential',
        explanation: '',
        version: 0,
        steps: [],
        activeId: null,
        announced: '',
        turnLimit: Number.isSafeInteger(turnLimit) && turnLimit > 0 ? turnLimit : 24,
        stepTurns: {},
        phaseTurns: 0,
        stallTurns: 0,
        blockedAnnounced: false,
        blockedVersion: 0,
        finalAnnounced: false,
        finalVersion: 0,
        finished: false,
    };
}

/**
 * The text of a value.
 * @param {unknown} value
 * @returns {string}
 * @ai.hint pure
 */
function str(value) {
    return typeof value === 'string' ? value : '';
}

/**
 * The status of a step, or pending for an unknown value.
 * @param {unknown} value
 * @returns {string}
 * @ai.hint pure
 */
function statusOf(value) {
    const wanted = str(value).trim().toLowerCase();
    const aliases = {
        in_progress: 'in_progress', active: 'in_progress', current: 'in_progress', doing: 'in_progress', running: 'in_progress',
        done: 'done', completed: 'done', complete: 'done', finished: 'done',
        failed: 'failed', error: 'failed', blocked: 'failed',
        skipped: 'skipped', skip: 'skipped', cancelled: 'skipped',
        pending: 'pending', todo: 'pending', waiting: 'pending', planned: 'pending',
    };
    return aliases[wanted] ?? (PLAN_STEP_STATUSES.includes(wanted) ? wanted : 'pending');
}

/**
 * Read the steps of the arguments of `update_plan`.
 *
 * The arguments come from a model: `steps` may be a JSON string, a title may be named
 * `title`, `content`, `name` or `action`, and a dependency may be given under
 * `dependsOn` or `depends_on`. Every value is cleaned; the unknown things are dropped.
 *
 * @param {unknown} args
 * @returns {{ ok: true, steps: object[], explanation: string } | { ok: false, error: string }}
 * @exports
 * @ai.hint pure
 */
export function planStepsOf(args) {
    const source = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    let list = source.steps ?? source.plan ?? null;
    if (typeof list === 'string') {
        try {
            list = JSON.parse(list);
        } catch {
            return { ok: false, error: '`steps` must be a list of objects: [{ id, title, status, dependsOn, note }].' };
        }
    }
    if (!Array.isArray(list)) {
        return { ok: false, error: 'The plan needs the field `steps`: the full list of the steps of the plan.' };
    }
    const seen = new Set();
    const steps = [];
    for (const [index, raw] of list.slice(0, PLAN_STEP_LIMIT).entries()) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            continue;
        }
        const title = str(raw.title ?? raw.content ?? raw.name ?? raw.action ?? raw.text).trim().slice(0, TITLE_LIMIT);
        if (!title) {
            continue;
        }
        let id = str(raw.id ?? raw.key ?? raw.name).trim();
        if (!id) {
            id = `step-${index + 1}`;
        }
        id = id.replace(/[^\w.-]+/g, '-').slice(0, 48) || `step-${index + 1}`;
        while (seen.has(id)) {
            id = `${id}-${index + 1}`;
        }
        seen.add(id);
        const rawDeps = raw.dependsOn ?? raw.depends_on ?? raw.after ?? null;
        const hasDeps = Array.isArray(rawDeps) || typeof rawDeps === 'string';
        let dependsOn = [];
        if (hasDeps) {
            const items = Array.isArray(rawDeps) ? rawDeps : String(rawDeps).split(/[,\s]+/);
            dependsOn = [...new Set(items.map((item) => str(item).trim()).filter(Boolean))];
        }
        steps.push({
            id,
            title,
            status: statusOf(raw.status),
            dependsOn,
            hasDeps,
            note: str(raw.note ?? raw.result ?? raw.summary).trim().slice(0, NOTE_LIMIT),
        });
    }
    if (!steps.length && list.length > 0) {
        return { ok: false, error: 'Every step of the plan needs a `title` (and a list of the steps is not empty).' };
    }
    const explanation = str(source.explanation ?? source.reason ?? source.note).trim().slice(0, 2000);
    return { ok: true, steps, explanation };
}

/**
 * The ids of the steps a step waits for.
 *
 * Without any `dependsOn` in the plan the order is **sequential**: every step waits for
 * the step before it. With an explicit `dependsOn` the plan is a graph and only the named
 * steps are the dependencies.
 * @param {object} plan
 * @param {object} step
 * @returns {string[]}
 * @ai.hint pure
 */
function depsOf(plan, step) {
    if (plan.order === 'sequential') {
        const index = plan.steps.findIndex((item) => item.id === step.id);
        return index > 0 ? [plan.steps[index - 1].id] : [];
    }
    const ids = new Set(plan.steps.map((item) => item.id));
    return (Array.isArray(step.dependsOn) ? step.dependsOn : []).filter((id) => id !== step.id && ids.has(id));
}

/**
 * Whether a step may run: every dependency is finished.
 *
 * In the sequential order a failed step does not block the next one (its turns are spent;
 * the work goes on — otherwise one stuck step would stop the whole plan). In the graph
 * order a `dependsOn` dependency must be `done` or `skipped`: a failed dependency blocks
 * the dependants until the model corrects the plan.
 * @param {object} plan
 * @param {object} step
 * @returns {boolean}
 * @exports
 * @ai.hint pure
 */
export function stepReady(plan, step) {
    if (!plan || !step) return false;
    const byId = new Map((plan.steps ?? []).map((item) => [item.id, item]));
    for (const id of depsOf(plan, step)) {
        const dep = byId.get(id);
        const status = dep?.status;
        if (plan.order === 'sequential') {
            if (status !== 'done' && status !== 'skipped' && status !== 'failed') {
                return false;
            }
        } else if (status !== 'done' && status !== 'skipped') {
            return false;
        }
    }
    return true;
}

/**
 * The steps that are ready to run (pending or in_progress with the dependencies done).
 * @param {object} plan
 * @returns {object[]}
 * @exports
 * @ai.hint pure
 */
export function readySteps(plan) {
    if (!plan || !Array.isArray(plan.steps)) return [];
    return plan.steps.filter((step) => (step.status === 'pending' || step.status === 'in_progress') && stepReady(plan, step));
}

/**
 * Choose the active step of the plan and mark it `in_progress`.
 *
 * The current active step stays when it is still ready. Otherwise the first in_progress
 * ready step wins; then the first ready pending step in the order of the plan. Any other
 * `in_progress` step is put back to `pending`.
 *
 * @param {object} plan
 * @returns {{ active: object|null, changed: boolean }}
 * @exports
 * @ai.hint pure
 */
export function ensureActiveStep(plan) {
    if (!plan || !Array.isArray(plan.steps) || !plan.steps.length) {
        if (plan) plan.activeId = null;
        return { active: null, changed: plan?.activeId !== null };
    }
    let changed = false;
    const current = plan.steps.find((step) => step.id === plan.activeId) ?? null;
    let active = current && (current.status === 'pending' || current.status === 'in_progress') && stepReady(plan, current)
        ? current
        : null;
    if (!active) {
        active = plan.steps.find((step) => step.status === 'in_progress' && stepReady(plan, step))
            ?? plan.steps.find((step) => step.status === 'pending' && stepReady(plan, step))
            ?? null;
    }
    for (const step of plan.steps) {
        if (step === active) {
            if (step.status !== 'in_progress') {
                step.status = 'in_progress';
                changed = true;
            }
        } else if (step.status === 'in_progress') {
            step.status = 'pending';
            changed = true;
        }
    }
    const nextId = active?.id ?? null;
    if (plan.activeId !== nextId) {
        plan.activeId = nextId;
        changed = true;
    }
    return { active, changed };
}

/**
 * The counts of the progress of the plan.
 * @param {object} plan
 * @returns {{ total: number, done: number, failed: number, skipped: number, pending: number, inProgress: number, activeIndex: number }}
 * @exports
 * @ai.hint pure
 */
export function planProgress(plan) {
    const steps = Array.isArray(plan?.steps) ? plan.steps : [];
    const count = (status) => steps.filter((step) => step.status === status).length;
    const activeIndex = steps.findIndex((step) => step.id === plan?.activeId);
    return {
        total: steps.length,
        done: count('done'),
        failed: count('failed'),
        skipped: count('skipped'),
        pending: count('pending'),
        inProgress: count('in_progress'),
        activeIndex: activeIndex >= 0 ? activeIndex : -1,
    };
}

/**
 * Whether the plan has nothing left to do: no step is pending or in progress and ready.
 * @param {object} plan
 * @returns {boolean}
 * @exports
 * @ai.hint pure
 */
export function planComplete(plan) {
    if (!plan || !Array.isArray(plan.steps) || !plan.steps.length) return true;
    return readySteps(plan).length === 0;
}

/**
 * The plan as plain data for the bus, the panel and the log.
 * @param {object} plan
 * @returns {object}
 * @exports
 * @ai.hint pure
 */
export function planSnapshot(plan) {
    const steps = Array.isArray(plan?.steps) ? plan.steps : [];
    const progress = planProgress(plan);
    return {
        version: Number.isSafeInteger(plan?.version) ? plan.version : 0,
        order: plan?.order === 'graph' ? 'graph' : 'sequential',
        explanation: str(plan?.explanation),
        activeId: plan?.activeId ?? null,
        turnLimit: Number.isSafeInteger(plan?.turnLimit) ? plan.turnLimit : 0,
        finished: plan?.finished === true || (steps.length > 0 && progress.pending + progress.inProgress === 0),
        steps: steps.map((step) => ({
            id: String(step.id),
            title: String(step.title ?? ''),
            status: PLAN_STEP_STATUSES.includes(step.status) ? step.status : 'pending',
            dependsOn: Array.isArray(step.dependsOn) ? step.dependsOn.slice(0, PLAN_STEP_LIMIT) : [],
            note: str(step.note),
            turns: Number.isSafeInteger(plan?.stepTurns?.[step.id]) ? plan.stepTurns[step.id] : 0,
        })),
        progress,
    };
}

/**
 * Create or replace the plan of the run from the arguments of `update_plan`.
 *
 * The previous turns of the steps with the same ids are kept; the new plan gets a new
 * version. A broken call leaves the old plan untouched and returns the reason.
 *
 * @param {object} plan the state from `createPlanState` (mutated)
 * @param {unknown} args the arguments of the tool call
 * @returns {{ ok: boolean, output: string, error: string|null }}
 * @exports
 * @ai.hint pure
 */
export function applyPlanUpdate(plan, args) {
    if (!plan || typeof plan !== 'object') {
        return { ok: false, output: '', error: 'The run has no plan state.' };
    }
    const read = planStepsOf(args);
    if (!read.ok) {
        return { ok: false, output: '', error: read.error };
    }
    if (!read.steps.length) {
        // An empty list clears the plan: the run goes on without the plan.
        plan.steps = [];
        plan.created = false;
        plan.activeId = null;
        plan.explanation = read.explanation;
        plan.version += 1;
        plan.finished = false;
        plan.announced = '';
        return { ok: true, output: 'The plan is cleared. The run goes on without a plan.', error: null };
    }
    const graph = read.steps.some((step) => step.hasDeps);
    const previousTurns = plan.stepTurns && typeof plan.stepTurns === 'object' ? plan.stepTurns : {};
    const stepTurns = {};
    for (const step of read.steps) {
        stepTurns[step.id] = Number.isSafeInteger(previousTurns[step.id]) ? previousTurns[step.id] : 0;
    }
    plan.steps = read.steps.map((step) => ({
        id: step.id,
        title: step.title,
        status: step.status,
        dependsOn: graph ? step.dependsOn : [],
        note: step.note,
    }));
    plan.order = graph ? 'graph' : 'sequential';
    plan.explanation = read.explanation;
    plan.stepTurns = stepTurns;
    plan.created = true;
    plan.version += 1;
    plan.finished = false;
    plan.announced = '';
    plan.activeId = null;
    const { active } = ensureActiveStep(plan);
    return { ok: true, output: planToolAnswer(plan, active), error: null };
}

/**
 * Restore the plan of a run that is continued («продолжи»): the conversation is kept, and
 * the plan with the progress of its steps goes with it.
 * @param {object} plan the state from `createPlanState` (mutated)
 * @param {object|null} snapshot the snapshot kept by the hub
 * @returns {boolean} whether the plan was restored
 * @exports
 * @ai.hint pure
 */
export function restorePlan(plan, snapshot) {
    if (!plan || !snapshot || !Array.isArray(snapshot.steps) || !snapshot.steps.length) return false;
    const steps = snapshot.steps.map((step) => ({
        id: String(step.id ?? ''),
        title: String(step.title ?? ''),
        status: PLAN_STEP_STATUSES.includes(step.status) ? step.status : 'pending',
        dependsOn: Array.isArray(step.dependsOn) ? step.dependsOn.map(String) : [],
        note: str(step.note),
    })).filter((step) => step.id && step.title);
    if (!steps.length) return false;
    plan.steps = steps;
    plan.order = snapshot.order === 'graph' ? 'graph' : 'sequential';
    plan.explanation = str(snapshot.explanation);
    plan.version = Number.isSafeInteger(snapshot.version) ? snapshot.version : plan.version + 1;
    plan.created = true;
    plan.finished = snapshot.finished === true;
    plan.stepTurns = {};
    for (const step of snapshot.steps) {
        if (Number.isSafeInteger(step.turns)) plan.stepTurns[String(step.id)] = step.turns;
    }
    plan.activeId = typeof snapshot.activeId === 'string' ? snapshot.activeId : null;
    plan.announced = '';
    plan.blockedAnnounced = false;
    plan.finalAnnounced = false;
    plan.stallTurns = 0;
    plan.phaseTurns = 0;
    return true;
}

/**
 * The answer of `update_plan`: the plan as the model reads it.
 * @param {object} plan
 * @param {object|null} [active]
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function planToolAnswer(plan, active = null) {
    const steps = Array.isArray(plan?.steps) ? plan.steps : [];
    if (!steps.length) return 'The plan is empty.';
    const marks = { pending: '[ ]', in_progress: '[~]', done: '[x]', failed: '[!]', skipped: '[-]' };
    const progress = planProgress(plan);
    const lines = [
        `Plan updated (${plan.order === 'graph' ? 'dependencies' : 'sequential'}, ${progress.done + progress.failed + progress.skipped}/${progress.total} finished).`,
    ];
    if (plan.explanation) lines.push(`Note: ${plan.explanation}`);
    for (const step of steps) {
        const deps = plan.order === 'graph' && step.dependsOn?.length ? ` (after ${step.dependsOn.join(', ')})` : '';
        const turns = Number.isSafeInteger(plan.stepTurns?.[step.id]) && plan.stepTurns[step.id] > 0 ? ` · turns ${plan.stepTurns[step.id]}/${plan.turnLimit}` : '';
        const note = step.note ? ` — ${step.note}` : '';
        lines.push(`${marks[step.status] ?? '[ ]'} ${step.id}: ${step.title}${deps}${turns}${note}`);
    }
    if (active) {
        lines.push('', `Active step: ${active.id} — ${active.title}. Work on it now; call update_plan again (full list) when it is done or when the plan changes.`);
    } else if (planComplete(plan)) {
        lines.push('', 'All steps are finished. Give the final report of the work.');
    } else {
        const blocked = steps.filter((step) => step.status === 'pending').map((step) => step.id);
        lines.push('', `No step is ready: ${blocked.join(', ') || '(none)'} wait for a failed or unfinished dependency. Correct the plan with update_plan.`);
    }
    return lines.join('\n');
}

/**
 * The block for the model when a plan step becomes active.
 * @param {object} plan
 * @param {object} step
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function planStepBlock(plan, step) {
    const lines = [
        '## Current plan step',
        `- id: ${step.id}`,
        `- title: ${step.title}`,
    ];
    const deps = plan.order === 'graph' && step.dependsOn?.length ? step.dependsOn.join(', ') : '';
    if (deps) lines.push(`- depends on: ${deps} (done)`);
    if (step.note) lines.push(`- note: ${step.note}`);
    lines.push(`- turn budget of this step: ${plan.turnLimit}`);
    lines.push('Do the work of this step with the tools. When the step is done (or failed), call `update_plan` with the full list: mark it `done` and the next step `in_progress`.');
    return lines.join('\n');
}

/**
 * The text of the whole plan: for the logs and the terminal.
 * @param {object} plan
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function planSummaryText(plan) {
    const steps = Array.isArray(plan?.steps) ? plan.steps : [];
    if (!steps.length) return '';
    const marks = { pending: ' ', in_progress: '>', done: 'x', failed: '!', skipped: '-' };
    const progress = planProgress(plan);
    const lines = [`plan ${progress.done + progress.failed + progress.skipped}/${progress.total} (${plan.order === 'graph' ? 'dependencies' : 'sequential'})`];
    for (const step of steps) {
        const turns = Number.isSafeInteger(plan.stepTurns?.[step.id]) ? ` · ${plan.stepTurns[step.id]}/${plan.turnLimit} turns` : '';
        lines.push(`[${marks[step.status] ?? ' '}] ${step.id}: ${step.title}${turns}`);
    }
    return lines.join('\n');
}

/**
 * A text part of the step block: the shape the input of the model wants.
 * @param {object} plan
 * @param {object} step
 * @returns {object}
 * @exports
 * @ai.hint pure
 */
export function planStepPart(plan, step) {
    return textPart(planStepBlock(plan, step));
}
