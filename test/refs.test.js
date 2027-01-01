/**
 * @file test/refs.test.js
 * @module test/refs
 * @purpose Tests of the references to models: the families (the cheapest member answers) and
 *          the groups (the member that fits the work answers).
 * @depends node:test, model/refs, roles/index, openai/fallback
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
    familyLadder, familyModels, familyName, groupLadder, groupMembers, groupName, resolveModelRef,
} from '@u2ai/shared/model-refs';
import { fallbackChain } from '@u2ai/shared/openai-fallback';
import { getModelProfile, snapEffort } from '@u2ai/shared/model';
import { resolveRoleSettings } from '../src/roles/index.js';
import { defaults } from '../src/config/defaults.js';

const configFor = (overrides = {}) => ({
    ...structuredClone(defaults),
    ...overrides,
});

test('a reference names a family only with the prefix', () => {
    assert.equal(familyName('family:gpt'), 'gpt');
    assert.equal(familyName('family: gpt '), 'gpt');
    assert.equal(familyName('openai/gpt-6.1-terra'), null);
    assert.equal(familyName('gpt'), null);
    assert.equal(familyName('family:'), null);
});

test('a family answers with the cheapest member that takes the effort', () => {
    const config = configFor();
    assert.deepEqual(familyModels(config, 'gpt'), ['openai/gpt-6.1-terra', 'openai/gpt-6.2-sol', 'openai/gpt-6.3-astra']);
    assert.equal(resolveModelRef('family:gpt', config), 'openai/gpt-6.1-terra');
    assert.equal(resolveModelRef('family:gpt', config, { rank: 2 }), 'openai/gpt-6.3-astra');
    assert.deepEqual(familyLadder(config, 'openai/gpt-6.1-terra'), ['openai/gpt-6.2-sol']);
    assert.deepEqual(familyLadder(config, 'openai/gpt-6.2-sol'), []);
    const ladder = {
        ...config,
        modelFamilies: { mixed: ['openai/gpt-6.1-terra', 'openai/gpt-6.1-sol'] },
    };
    // **The Terra takes every level.** Its card names six of them, from `none` to `max`,
    // and it is the cheapest member of the family — so it answers whatever the run asks
    // for, and the house does not pay twice for the same work.
    assert.equal(resolveModelRef('family:mixed', ladder, { effort: 'high' }), 'openai/gpt-6.1-terra');
    assert.equal(resolveModelRef('family:mixed', ladder, { effort: 'xhigh' }), 'openai/gpt-6.1-terra');
    assert.equal(resolveModelRef('family:mixed', ladder, { effort: 'max' }), 'openai/gpt-6.1-terra');
});

test('the DeepSeek of the 14th of December is a model of the agent, and the completion may name it', () => {
    const config = configFor();
    const flash = 'deepseek/deepseek-v4.1-flash-1214';
    // The family of the agent: the snapshot of December, and no other member — the model of
    // the completion does not stand behind it.
    assert.deepEqual(familyModels(config, 'deepseek'), [flash]);
    assert.equal(resolveModelRef('family:deepseek', config), flash);
    assert.deepEqual(familyLadder(config, flash), []);
    // A model named directly is that model and no other: the date of the name is kept.
    assert.equal(resolveModelRef(flash, config), flash);
    // A peer of the small models, and its card says it takes the reasoning off: the
    // completion asks for `none`, and the card does not pull the effort up to the lowest
    // level of thought.
    assert.ok(groupMembers(config, 'small').some((member) => member.model === flash));
    assert.equal(snapEffort('none', getModelProfile(flash)), 'none');
    // The defaults are not changed: the house answers on its own models, and the completion
    // keeps the model of the completion — the two names differ by the date.
    assert.equal(defaults.model, 'deepseek/deepseek-v4.1-flash-1214');
    assert.equal(defaults.completion.model, 'deepseek/deepseek-v4.1-flash-1214');
});

test('a reference names a group only with the prefix', () => {
    assert.equal(groupName('group:small'), 'small');
    assert.equal(groupName('group: small '), 'small');
    assert.equal(groupName('small'), null);
    assert.equal(groupName('family:small'), null);
    assert.equal(groupName('group:'), null);
});

test('the group of the house is a list of members with the limits of their context', () => {
    const config = configFor();
    const members = groupMembers(config, 'small');
    assert.deepEqual(members.map((item) => item.model), [
        'openai/gpt-6-luna',
        'anthropic/claude-haiku-5.5',
        'google/gemini-3.8-flash',
        'google/gemini-helium',
        'minimax/minimax-m3.1-flash',
        'z-ai/glm-5.3-flashx',
        'deepseek/deepseek-v4.1-flash',
        'deepseek/deepseek-v4.1-flash-1214',
        'qwen/qwen4-35b-a3b',
    ]);
    assert.equal(members[1].maxContext, 100_000);
    assert.equal(members[0].maxContext, null);
    assert.deepEqual(groupMembers(config, 'nothing'), []);
});

test('a group answers with the first member that takes the effort', () => {
    const config = configFor();
    assert.equal(resolveModelRef('group:small', config), 'openai/gpt-6-luna');
    assert.equal(resolveModelRef('group:small', config, { effort: 'low' }), 'openai/gpt-6-luna');
});

test('a member with a limit of the context is not asked with a big one', () => {
    const only = {
        ...configFor(),
        modelGroups: { small: [{ model: 'anthropic/claude-haiku-5.5', maxContext: 100_000 }] },
    };
    assert.equal(resolveModelRef('group:small', only, { context: 'small' }), 'anthropic/claude-haiku-5.5');
    assert.equal(resolveModelRef('group:small', only, { context: 'max' }), 'anthropic/claude-haiku-5.5',
        'no member fits, so the first one answers anyway');
});

test('the peers of the group stand behind the model in the chain of the fallback', () => {
    const config = configFor();
    assert.deepEqual(
        groupLadder(config, 'openai/gpt-6-luna'),
        ['anthropic/claude-haiku-5.5', 'google/gemini-3.8-flash', 'google/gemini-helium', 'minimax/minimax-m3.1-flash', 'z-ai/glm-5.3-flashx', 'deepseek/deepseek-v4.1-flash', 'deepseek/deepseek-v4.1-flash-1214', 'qwen/qwen4-35b-a3b'],
    );
    assert.ok(fallbackChain(config, 'openai/gpt-6-luna').includes('anthropic/claude-haiku-5.5'));
    // A model of no group keeps the chain of the house.
    assert.deepEqual(familyLadder(config, 'openai/gpt-6-luna'), []);
});

test('the small actions of the service answer on the model of the completion', () => {
    const config = configFor();
    // The completion has its own model: the model of the agent does the work, and the
    // completion answers the caret. The two are separate.
    assert.equal(defaults.completion.model, 'deepseek/deepseek-v4.1-flash-1214');
    assert.equal(defaults.roles.suggester.model, 'deepseek/deepseek-v4.1-flash');
    assert.equal(resolveRoleSettings(config, 'suggester').model, 'deepseek/deepseek-v4.1-flash');
    // The other roles keep the model of the run.
    assert.equal(resolveRoleSettings(config, 'executor').model, 'deepseek/deepseek-v4.1-flash-1214');
});
