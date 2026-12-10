/**
 * @file test/thread.test.js
 * @module test/thread
 * @purpose The thread of the client: the questions it asked and the answers it got.
 *
 *   The amnesia of the agent is not a fault of the model: the run of the panel begins from
 *   nothing. The thread is the memory of the client — the next run starts from it.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { threadMessages, trimThread, createThreadStore, THREAD_MESSAGES, THREAD_BYTES } from '../src/server/thread.js';

const part = (text) => ({ type: 'input_text', text });

test('the thread keeps the questions and the answer', () => {
    const conversation = [
        { role: 'user', content: [part('сделай тёмную тему')] },
        { role: 'assistant', content: [part('Тема переведена на тёмную.')] },
    ];
    const thread = threadMessages(conversation, 'Готово.');
    assert.equal(thread.length, 2);
    assert.equal(thread[0].role, 'user');
    assert.equal(thread[0].text, 'сделай тёмную тему');
    assert.equal(thread[1].role, 'assistant');
    assert.equal(thread[1].text, 'Готово.');
});

test('the card of the project is not in the thread', () => {
    const conversation = [
        { role: 'user', content: [part('почини'), part('Context:\nWorkspace: wordpress-theme')] },
    ];
    const thread = threadMessages(conversation, '');
    assert.equal(thread.length, 1);
    assert.equal(thread[0].text, 'почини');
});

test('the calls of the tools are not in the thread', () => {
    const conversation = [
        { role: 'user', content: [part('вопрос')] },
        { type: 'function_call', call_id: '1', name: 'read_file', arguments: '{}' },
        { type: 'function_call_output', call_id: '1', output: 'the whole file' },
    ];
    const thread = threadMessages(conversation, 'ответ');
    assert.equal(thread.length, 2);
    assert.equal(thread[0].text, 'вопрос');
    assert.equal(thread[1].text, 'ответ');
});

test('the thread is bounded', () => {
    const many = Array.from({ length: 40 }, (_, index) => ({ role: 'user', text: `вопрос ${index}` }));
    const trimmed = trimThread(many);
    assert.ok(trimmed.length <= THREAD_MESSAGES);
    // The newest is the one that matters: the oldest is the one that is cut.
    assert.equal(trimmed[trimmed.length - 1].text, 'вопрос 39');

    const huge = [{ role: 'user', text: 'x'.repeat(THREAD_BYTES + 100) }];
    assert.equal(trimThread(huge).length, 0);
});

test('the store keeps a thread per client', () => {
    const store = createThreadStore();
    store.set('client-a', [{ role: 'user', text: 'первый' }]);
    store.set('client-b', [{ role: 'user', text: 'чужой' }]);
    assert.equal(store.get('client-a')[0].text, 'первый');
    assert.equal(store.get('client-b')[0].text, 'чужой');
    assert.equal(store.get('client-c').length, 0);
    store.drop('client-a');
    assert.equal(store.get('client-a').length, 0);
});
