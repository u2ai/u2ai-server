/**
 * @file test/acp-chat.test.js
 * @module test/acp-chat
 * @purpose The mode `chat`: talk, and touch nothing.
 *
 *   The bus of the house has the command `chat` — the endless loop of the talk, where
 *   the input of the operator waits for the agent. The protocol had no such mode: the
 *   mode `ask` reads the project, and the modes `code` and `auto` work with the tools.
 *
 *   The mode `chat` is the talk itself: **not a single tool**, not even a reading one.
 *   The model only talks, and the project stays as it was.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createServerProfile, SERVER_MODES } from '../src/acp/profile-server.js';
import { ACP_MODE_KINDS } from '@u2ai/shared/acp-protocol';

/**
 * A profile of the server without the bus.
 * @returns {object}
 */
function profileOf() {
    return createServerProfile({ config: null, root: process.cwd() });
}

test('the mode chat is among the modes of the server', () => {
    const ids = SERVER_MODES.map((mode) => mode.id);
    assert.ok(ids.includes('chat'));
    // The режим — настоящий: у него есть слова, инструменты и бюджет.
    const chat = SERVER_MODES.find((mode) => mode.id === 'chat');
    assert.equal(chat.mode, 'chat');
    assert.equal(chat.tools, 'none');
    assert.ok(chat.maxTurns > 0);
    // The режимы протокола знают его.
    assert.ok(ACP_MODE_KINDS.includes('chat'));
});

test('the mode chat gives the model no tools at all', async () => {
    const profile = profileOf();
    const tools = await profile.tools({ mode: 'chat' });
    // The болтовня не читает проект и не меняет его: у неё нет инструментов.
    assert.equal(tools.length, 0);
});

test('the mode ask still reads and the mode code still works', async () => {
    const profile = profileOf();
    const ask = await profile.tools({ mode: 'ask' });
    const code = await profile.tools({ mode: 'code' });
    // The режим `ask` читает — и это не пустой список.
    assert.ok(ask.length > 0);
    assert.ok(ask.every((tool) => tool.category === 'read'));
    // The режим `code` работает инструментами всех родов.
    assert.ok(code.length > ask.length);
});

test('the mode chat has its own words', () => {
    const profile = profileOf();
    // The слова режима — в профиле, и режим `chat` отличается от `ask`.
    const chat = SERVER_MODES.find((mode) => mode.id === 'chat');
    assert.equal(chat.mode, 'chat');
    // The болтовня и работа — разные слова: агент должен знать, что он говорит, а не
    // работает.
    assert.notEqual(chat.mode, 'run');
    assert.notEqual(chat.mode, 'ask');
});
