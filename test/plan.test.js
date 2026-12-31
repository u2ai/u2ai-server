/**
 * @file test/plan.test.js
 * @module test/plan
 * @purpose The plan and the progress of a run: the tool `update_plan`, the sequential and
 *          dependency orders, the budget of the turns for every step, the corrections of
 *          the plan, the restore of a continuation, the log and the events.
 */

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createServerAgent } from '../src/server/agent.js';
import { createHub } from '../src/server/u2ai.js';
import {
    PLAN_TOOL_NAME,
    applyPlanUpdate,
    createPlanState,
    ensureActiveStep,
    planComplete,
    planProgress,
    planSnapshot,
    planStepsOf,
    planToolAnswer,
    readySteps,
    restorePlan,
} from '../src/agent/plan.js';

const ROOT = await mkdtemp(path.join(os.tmpdir(), 'ai-serve-plan-'));
after(async () => {
    await rm(ROOT, { recursive: true, force: true });
});

function answerOf(text) {
    return {
        id: 'resp_1',
        status: 'completed',
        model: 'test-model',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
        output_text: text,
        usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 },
    };
}

function callsOf(text, calls) {
    const output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }];
    for (const [index, call] of calls.entries()) {
        output.push({
            type: 'function_call',
            id: `fc_${index}`,
            call_id: `call_${index}`,
            name: call.name,
            arguments: JSON.stringify(call.arguments ?? {}),
        });
    }
    return { ...answerOf(''), output, output_text: text };
}

function fakeHub() {
    const events = [];
    const tools = [];
    return {
        events,
        tools,
        publish(runId, event) { events.push({ runId, ...event }); },
        async runTool(runId, name, args) {
            tools.push({ runId, name, args });
            return { ok: true, output: `ran ${name}`, summary: name, changes: [], error: null };
        },
        finish() {},
        async waitInput() { return null; },
    };
}

function scriptedClient(script) {
    const calls = [];
    return {
        calls,
        responses: {
            async create(params) {
                const raw = script[Math.min(calls.length, script.length - 1)];
                calls.push({ ...params, input: JSON.parse(JSON.stringify(params.input ?? null)) });
                return raw;
            },
        },
    };
}

test('the plan is sequential by default and follows dependsOn when named', () => {
    const plan = createPlanState({ enabled: true, turnLimit: 5 });
    const applied = applyPlanUpdate(plan, {
        steps: [
            { id: 'a', title: 'A' },
            { id: 'b', title: 'B' },
            { id: 'c', title: 'C' },
        ],
    });
    assert.equal(applied.ok, true);
    assert.equal(plan.order, 'sequential');
    // Sequential: only the first step is ready; the second waits for the first.
    assert.deepEqual(readySteps(plan).map((step) => step.id), ['a']);
    assert.equal(plan.activeId, 'a');

    const graph = createPlanState({ enabled: true, turnLimit: 5 });
    applyPlanUpdate(graph, {
        steps: [
            { id: 'a', title: 'A', dependsOn: [] },
            { id: 'b', title: 'B', dependsOn: [] },
            { id: 'c', title: 'C', dependsOn: ['a', 'b'] },
        ],
    });
    assert.equal(graph.order, 'graph');
    // Partially arbitrary order: a and b are ready at once, c waits for both.
    assert.deepEqual(readySteps(graph).map((step) => step.id), ['a', 'b']);
    assert.equal(graph.activeId, 'a');
    // The first step is done: the second ready step becomes active without waiting for b.
    graph.steps[0].status = 'done';
    graph.activeId = null;
    assert.equal(ensureActiveStep(graph).active.id, 'b');
    graph.steps[1].status = 'done';
    graph.activeId = null;
    assert.equal(ensureActiveStep(graph).active.id, 'c');
    graph.steps[2].status = 'done';
    assert.equal(planComplete(graph), true);
    assert.equal(planProgress(graph).done, 3);
});

test('the plan accepts a string list and the title aliases, and rejects a broken call', () => {
    const fromString = planStepsOf({ steps: JSON.stringify([{ content: 'Read the file' }, { title: 'Write', status: 'active' }]) });
    assert.equal(fromString.ok, true);
    assert.equal(fromString.steps.length, 2);
    assert.equal(fromString.steps[0].title, 'Read the file');
    assert.equal(fromString.steps[1].status, 'in_progress');
    assert.equal(planStepsOf({}).ok, false);
    assert.equal(planStepsOf({ steps: [{ status: 'done' }] }).ok, false);
});

test('a later update corrects or replaces the plan and keeps the turns of the same steps', () => {
    const plan = createPlanState({ enabled: true, turnLimit: 4 });
    applyPlanUpdate(plan, { steps: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }] });
    plan.stepTurns.a = 2;
    // A correction: a is done, a new step c appears before b.
    const corrected = applyPlanUpdate(plan, {
        explanation: 'the task changed',
        steps: [
            { id: 'a', title: 'A', status: 'done', note: 'read' },
            { id: 'c', title: 'New step' },
            { id: 'b', title: 'B' },
        ],
    });
    assert.equal(corrected.ok, true);
    assert.equal(plan.version, 2);
    assert.equal(plan.explanation, 'the task changed');
    assert.deepEqual(plan.steps.map((step) => step.id), ['a', 'c', 'b']);
    assert.equal(plan.stepTurns.a, 2);
    assert.equal(plan.activeId, 'c');
    // A completely new plan replaces the old one.
    applyPlanUpdate(plan, { steps: [{ id: 'x', title: 'X' }, { id: 'y', title: 'Y' }] });
    assert.deepEqual(plan.steps.map((step) => step.id), ['x', 'y']);
    assert.equal(plan.activeId, 'x');
    // An empty list clears the plan.
    const cleared = applyPlanUpdate(plan, { steps: [] });
    assert.equal(cleared.ok, true);
    assert.equal(plan.steps.length, 0);
});

test('the snapshot and the answer name the active step, the dependencies and the turns', () => {
    const plan = createPlanState({ enabled: true, turnLimit: 3 });
    applyPlanUpdate(plan, {
        explanation: 'two parallel steps',
        steps: [
            { id: 'a', title: 'A', dependsOn: [] },
            { id: 'b', title: 'B', dependsOn: [] },
            { id: 'c', title: 'C', dependsOn: ['a', 'b'] },
        ],
    });
    plan.stepTurns.a = 1;
    const snapshot = planSnapshot(plan);
    assert.equal(snapshot.order, 'graph');
    assert.equal(snapshot.activeId, 'a');
    assert.equal(snapshot.turnLimit, 3);
    assert.equal(snapshot.steps[0].turns, 1);
    assert.equal(snapshot.progress.total, 3);
    const text = planToolAnswer(plan, plan.steps[0]);
    assert.match(text, /Plan updated/);
    assert.match(text, /Active step: a — A/);
    assert.match(text, /after a, b/);
});

test('a restored plan keeps the steps, their statuses and the turns', () => {
    const plan = createPlanState({ enabled: true, turnLimit: 5 });
    applyPlanUpdate(plan, { steps: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }] });
    plan.stepTurns.a = 3;
    plan.steps[0].status = 'done';
    plan.activeId = null;
    ensureActiveStep(plan);
    const snapshot = planSnapshot(plan);
    const restored = createPlanState({ enabled: true, turnLimit: 5 });
    assert.equal(restorePlan(restored, snapshot), true);
    assert.equal(restored.order, 'sequential');
    assert.equal(restored.steps[0].status, 'done');
    assert.equal(restored.steps[1].status, 'in_progress');
    assert.equal(restored.activeId, 'b');
    assert.equal(restored.stepTurns.a, 3);
});

test('the turn budget is counted for every plan step: a stuck step is failed and the next one runs', async () => {
    const hub = fakeHub();
    const client = scriptedClient([
        // planning: the plan with two sequential steps
        callsOf('', [{ name: PLAN_TOOL_NAME, arguments: { steps: [{ id: 'a', title: 'Step A' }, { id: 'b', title: 'Step B' }] } }]),
        // step a: spends its two turns
        callsOf('', [{ name: 'read_file', arguments: { path: 'a' } }]),
        callsOf('', [{ name: 'read_file', arguments: { path: 'a' } }]),
        // step b: finishes on the first turn
        callsOf('', [{ name: PLAN_TOOL_NAME, arguments: { steps: [{ id: 'a', title: 'Step A', status: 'failed', note: 'out of turns' }, { id: 'b', title: 'Step B', status: 'done' }] } }]),
        answerOf('Done: A failed, B is done.'),
    ]);
    const agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: ROOT });
    const run = { id: 'plan-budget', cwd: ROOT, controller: new AbortController() };
    await agent.start(run, { type: 'start', command: 'run', prompt: 'do the work', cwd: ROOT, maxTurns: 2 });

    // The plan tool is offered, and the write tools are advertised but wait for the
    // gate: the gate is in the catalog and holds the action tools until `write_ready`.
    const firstTools = (client.calls[0].tools ?? []).map((tool) => tool.name);
    assert.ok(firstTools.includes(PLAN_TOOL_NAME));
    assert.ok(firstTools.includes('write_ready'));
    assert.ok(firstTools.includes('write_file'));
    // The planning turn is not counted to a step: the model gets the step block for `a`
    // in the next turn, and the step block for `b` after `a` is failed by the budget.
    const stepA = client.calls[1].input.some((item) => item.role === 'user' && /Current plan step[\s\S]*id: a/.test(JSON.stringify(item.content)));
    assert.ok(stepA, 'the step block of a is given');
    const stepB = client.calls[4].input.some((item) => item.role === 'user' && /Current plan step[\s\S]*id: b/.test(JSON.stringify(item.content)));
    assert.ok(stepB, 'the step block of b is given after a ran out of turns');

    const warnings = hub.events.filter((event) => event.type === 'warning').map((event) => event.message);
    assert.ok(warnings.some((text) => /step a is reached: 2/.test(text)), warnings.join(' | '));
    const plans = hub.events.filter((event) => event.type === 'plan.updated').map((event) => event.plan);
    assert.ok(plans.length >= 3, 'the plan is published on every change');
    assert.equal(plans.at(-1).steps[0].status, 'failed');
    assert.equal(plans.at(-1).steps[1].status, 'done');
    assert.equal(hub.events.filter((event) => event.type === 'text.done').at(-1).text, 'Done: A failed, B is done.');

    // The log of the run keeps the plan and the history of its changes.
    const planLog = await readFile(path.join(ROOT, '.ai', 'logs', 'plan-budget', 'plan.md'), 'utf8');
    assert.match(planLog, /# План и прогресс — прогон plan-budget/);
    assert.match(planLog, /\[!\] a: Step A/);
    assert.match(planLog, /\[x\] b: Step B/);
    assert.match(planLog, /## Изменения плана/);
});

test('the steps with dependencies run in a partially arbitrary order', async () => {
    const hub = fakeHub();
    const client = scriptedClient([
        callsOf('', [{
            name: PLAN_TOOL_NAME,
            arguments: {
                steps: [
                    { id: 'a', title: 'First', dependsOn: [] },
                    { id: 'b', title: 'Second', dependsOn: [] },
                    { id: 'c', title: 'Join', dependsOn: ['a', 'b'] },
                ],
            },
        }]),
        callsOf('', [{ name: PLAN_TOOL_NAME, arguments: { steps: [{ id: 'a', title: 'First', status: 'done', dependsOn: [] }, { id: 'b', title: 'Second', dependsOn: [] }, { id: 'c', title: 'Join', dependsOn: ['a', 'b'] }] } }]),
        callsOf('', [{ name: PLAN_TOOL_NAME, arguments: { steps: [{ id: 'a', title: 'First', status: 'done', dependsOn: [] }, { id: 'b', title: 'Second', status: 'done', dependsOn: [] }, { id: 'c', title: 'Join', dependsOn: ['a', 'b'] }] } }]),
        answerOf('Both parallel steps are done, the join step is next.'),
    ]);
    const agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: ROOT });
    await agent.start(
        { id: 'plan-graph', cwd: ROOT, controller: new AbortController() },
        { type: 'start', command: 'run', prompt: 'parallel work', cwd: ROOT, maxTurns: 4 },
    );
    const active = hub.events.filter((event) => event.type === 'plan.updated').map((event) => event.plan.activeId);
    assert.deepEqual(active.slice(0, 3), ['a', 'b', 'c']);
    const snapshot = hub.events.filter((event) => event.type === 'plan.updated').at(-1).plan;
    assert.equal(snapshot.order, 'graph');
    assert.deepEqual(snapshot.steps[2].dependsOn, ['a', 'b']);
});

test('the plan can be corrected by the operator words or replaced, and a continuation restores it', async () => {
    const events = [];
    const hub = {
        events,
        publish(runId, event) { events.push({ runId, ...event }); },
        async runTool() { return { ok: true, output: 'ok', summary: 'ok', changes: [], error: null }; },
        finish() {},
        async waitInput() { return null; },
        planOf() { return null; },
        keepPlan() {},
    };
    const client = scriptedClient([
        callsOf('', [{ name: PLAN_TOOL_NAME, arguments: { steps: [{ id: 'a', title: 'Old plan A' }] } }]),
        callsOf('', [{ name: PLAN_TOOL_NAME, arguments: { explanation: 'the operator changed the task', steps: [{ id: 'n', title: 'New plan N' }, { id: 'm', title: 'New plan M' }] } }]),
        answerOf('A new plan was written.'),
    ]);
    const agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: ROOT });
    await agent.start(
        { id: 'plan-new', cwd: ROOT, controller: new AbortController() },
        { type: 'start', command: 'run', prompt: 'do it', cwd: ROOT, maxTurns: 4 },
    );
    const plans = events.filter((event) => event.type === 'plan.updated').map((event) => event.plan);
    assert.ok(plans.some((plan) => plan.steps[0].title === 'Old plan A'));
    const last = plans.at(-1);
    assert.deepEqual(last.steps.map((step) => step.id), ['n', 'm']);
    assert.equal(last.explanation, 'the operator changed the task');
});

test('the hub keeps the plan of a stopped run for the continuation', async () => {
    const TOKEN = 'plan-token';
    let agent = null;
    const hub = createHub({ token: TOKEN, onStart: (run, frame) => agent.start(run, frame) });
    const client = scriptedClient([
        callsOf('', [{ name: PLAN_TOOL_NAME, arguments: { steps: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }] } }]),
        answerOf('Stopped halfway.'),
    ]);
    agent = createServerAgent({ hub, config: { model: 'test-model' }, client, root: ROOT });
    const frames = [];
    const socket = hub.connect({ send: (frame) => frames.push(frame), close: () => {} });
    await hub.receive(socket, { type: 'hello', role: 'client', token: TOKEN });
    await hub.receive(socket, { type: 'start', command: 'run', prompt: 'first run', cwd: ROOT, maxTurns: 4 });
    for (let waited = 0; waited < 5000; waited += 5) {
        if (frames.some((frame) => frame.type === 'run.ended')) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const ended = frames.find((frame) => frame.type === 'run.ended');
    assert.equal(ended.status, 'completed');
    const plan = hub.planOf(ended.runId);
    assert.ok(plan, 'the hub keeps the plan of the stopped run');
    assert.deepEqual(plan.steps.map((step) => step.id), ['a', 'b']);
    assert.equal(plan.steps[0].status, 'in_progress');
});
