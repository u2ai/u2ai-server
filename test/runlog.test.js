/**
 * @file test/runlog.test.js
 * @module test/runlog
 * @purpose Tests of the log of a run: the thinking of the model and the answer are kept as
 *          markdown files of the house — whole or broken, finished or not. The thinking is
 *          kept **in chunks**: one file per turn, written once.
 *
 * @depends node:test, node:assert, node:fs/promises, node:os, node:path, src/server/runlog
 * @ai.tags test, runlog, reasoning, house
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRunLog } from '../src/server/runlog.js';

const rootOf = () => mkdtemp(path.join(os.tmpdir(), 'ai-serve-runlog-'));

test('the log keeps the thinking of every turn in chunks, and the answer', async () => {
    const root = await rootOf();
    const logs = createRunLog();
    logs.reasoning('run-1', 'Сначала читаю правила. ', { start: true });
    logs.reasoning('run-1', 'Потом пишу код.');
    logs.close('run-1');
    logs.turn('run-1');
    logs.reasoning('run-1', 'Второй ход.', { start: true });
    logs.turn('run-1');
    logs.answer('run-1', 'Готово: файл записан.');
    const out = await logs.write('run-1', { root, model: 'm', status: 'completed', command: 'run', prompt: 'сделай' });
    assert.equal(out.error, null);

    // `reasoning.md` is the index: the header and the list of the turns.
    const index = await readFile(path.join(out.dir, 'reasoning.md'), 'utf8');
    assert.match(index, /# Рассуждение модели — прогон run-1/);
    assert.match(index, /- статус: completed/);
    assert.match(index, /- полнота: полный/);
    assert.match(index, /- модель: m/);
    assert.match(index, /- ходов: 2/);
    assert.match(index, /## Вопрос\n\nсделай/);
    assert.match(index, /- \[Ход 1\]\(reasoning-0001\.md\) — 38 симв\./);
    assert.match(index, /- \[Ход 2\]\(reasoning-0002\.md\) — 11 симв\./);

    // The thinking itself is in the chunk of its turn.
    const first = await readFile(path.join(out.dir, 'reasoning-0001.md'), 'utf8');
    assert.match(first, /# Ход 1 — прогон run-1/);
    assert.match(first, /Сначала читаю правила\. Потом пишу код\./);
    const second = await readFile(path.join(out.dir, 'reasoning-0002.md'), 'utf8');
    assert.match(second, /Второй ход\./);

    const answer = await readFile(path.join(out.dir, 'answer.md'), 'utf8');
    assert.match(answer, /# Ответ агента — прогон run-1/);
    assert.match(answer, /## Ответ\n\nГотово: файл записан\./);
});

test('a chunk is written once: the next write of the log does not rewrite it', async () => {
    const root = await rootOf();
    const logs = createRunLog();
    logs.reasoning('run-6', 'первый ход', { start: true });
    logs.turn('run-6');
    const first = await logs.write('run-6', { root, status: 'in progress' });
    assert.ok(first.files.some((file) => file.endsWith('reasoning-0001.md')), 'the chunk is written');
    // The same turn again: the chunk is not written again, only the index and the answer.
    const second = await logs.write('run-6', { root, status: 'completed' });
    assert.ok(!second.files.some((file) => file.endsWith('reasoning-0001.md')), 'the chunk stays as it is');
    assert.ok(second.files.some((file) => file.endsWith('reasoning.md')));
    // A turn that grew is written again.
    logs.reasoning('run-6', ' и ещё немного', { start: true });
    logs.turn('run-6');
    const third = await logs.write('run-6', { root, status: 'completed' });
    assert.ok(third.files.some((file) => file.endsWith('reasoning-0002.md')));
    assert.match(await readFile(path.join(third.dir, 'reasoning-0002.md'), 'utf8'), /и ещё немного/);
});

test('a broken run is kept as it is, and says so', async () => {
    const root = await rootOf();
    const logs = createRunLog();
    logs.reasoning('run-2', 'начал думать', { start: true });
    logs.stream('run-2', 'начал отвечать и ');
    const out = await logs.write('run-2', { root, status: 'cancelled' });
    assert.equal(out.error, null);
    const answer = await readFile(path.join(out.dir, 'answer.md'), 'utf8');
    assert.match(answer, /- статус: cancelled/);
    assert.match(answer, /неполный/);
    assert.match(answer, /начал отвечать и/);
    assert.match(await readFile(path.join(out.dir, 'reasoning-0001.md'), 'utf8'), /начал думать/);
});

test('the thinking that came as one piece is not doubled', async () => {
    const root = await rootOf();
    const logs = createRunLog();
    logs.reasoning('run-3', 'из дельт', { start: true });
    logs.reasoningDone('run-3', 'из дельт');
    const out = await logs.write('run-3', { root, status: 'completed' });
    const chunk = await readFile(path.join(out.dir, 'reasoning-0001.md'), 'utf8');
    assert.equal(chunk.match(/из дельт/g).length, 1);
    // A thinking that came only as a whole is kept too.
    const whole = createRunLog();
    whole.reasoningDone('run-4', 'одним куском');
    const second = await whole.write('run-4', { root, status: 'completed' });
    assert.match(await readFile(path.join(second.dir, 'reasoning-0001.md'), 'utf8'), /одним куском/);
});

test('a run without a thinking and without an answer still has a log', async () => {
    const root = await rootOf();
    const logs = createRunLog();
    const out = await logs.write('run-5', { root, status: 'failed' });
    assert.match(await readFile(path.join(out.dir, 'reasoning.md'), 'utf8'), /рассуждений не было/);
    assert.match(await readFile(path.join(out.dir, 'answer.md'), 'utf8'), /ответа нет/);
});

test('the records of the runs nobody came back to are dropped', () => {
    const logs = createRunLog();
    for (let index = 0; index < 80; index += 1) {
        logs.reasoning(`run-${index}`, 'x', { start: true });
    }
    assert.ok(logs.size() <= 64, `the log holds ${logs.size()} runs`);
    logs.forget('run-79');
});
