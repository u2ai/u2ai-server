/**
 * @file test/memory.test.js
 * @module test/memory
 * @purpose The memory of the project: the program, the arguments and the answer.
 *
 *   The memory is the external program `ai-memory`: it holds what the project has already
 *   decided, and it is asked before a decision is made.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { memoryProgram, memoryArgs, callMemoryProgram, memoryNote, MEMORY_PROGRAM } from '../src/tools/memory.js';
import { TOOL_SPECS, toolCategory, toolRisk, executeTool } from '../src/tools/tools.js';
import { defaults } from '../src/config/defaults.js';

test('the program of the memory is `ai-memory`', () => {
    assert.equal(MEMORY_PROGRAM, 'ai-memory');
    const program = memoryProgram(defaults);
    assert.equal(program.enabled, true);
    assert.equal(program.command, 'ai-memory');
    assert.equal(program.timeoutMs, 60_000);
});

test('the program of the memory may be turned off', () => {
    const program = memoryProgram({ memory: { program: { enabled: false } } });
    assert.equal(program.enabled, false);
});

test('the arguments of the memory are an object or the words of the request', () => {
    assert.deepEqual(memoryArgs({ query: 'stages', limit: 5 }), { query: 'stages', limit: 5 });
    assert.deepEqual(memoryArgs('{"query":"stages"}'), { query: 'stages' });
    assert.deepEqual(memoryArgs('the order of the stages'), { query: 'the order of the stages' });
    assert.deepEqual(memoryArgs(''), {});
});

test('the tool of the memory is in the catalog', () => {
    const spec = TOOL_SPECS.call_ai_memory;
    assert.ok(spec, 'the tool of the memory is in the catalog');
    assert.equal(toolCategory('call_ai_memory'), 'read');
    assert.equal(toolRisk('call_ai_memory'), 'low');
    assert.match(spec.description, /memory_query/);
});

test('the note of the memory tells the model to ask before it decides', () => {
    const note = memoryNote();
    assert.match(note, /call_ai_memory/);
    assert.match(note, /memory_query/);
    assert.match(note, /before you decide/i);
});

test('the program that is off answers instead of failing', async () => {
    const answer = await callMemoryProgram({
        tool: 'memory_query',
        args: { query: 'x' },
        config: { memory: { program: { enabled: false } } },
    });
    assert.match(answer, /off in the configuration/);
});

test('the memory of the project is asked through the tool', async () => {
    // The program is off, so the answer is the answer of the switch — the call does not
    // throw and does not touch the network.
    const answer = await executeTool(
        'call_ai_memory',
        { tool: 'memory_query', args: '{"query":"stages"}' },
        { root: process.cwd(), config: { memory: { program: { enabled: false } } } },
    );
    assert.match(String(answer.text ?? answer), /off in the configuration/);
});

test('the tool of the memory needs the name of the tool of the memory', async () => {
    await assert.rejects(
        () => executeTool('call_ai_memory', { args: '{}' }, { root: process.cwd() }),
        /needs the argument tool/,
    );
});
