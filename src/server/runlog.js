/**
 * @file src/server/runlog.js
 * @module server/runlog
 * @purpose The log of a run: the thinking of the model and its answer, kept as markdown
 *          files of the house — whole or broken, finished or not.
 *
 *   **Ничто не должно быть потеряно зря.** The answer of the agent is the small part of a
 *   run; the thinking is the big one, and a thinking that was cut off is still the trace
 *   of why the agent did what it did. So the run writes both into `.ai/logs/<run-id>/`:
 *
 *   - `reasoning.md` — the thinking, a block per turn;
 *   - `answer.md` — the answer of the agent (or what was streamed of it);
 *   - `plan.md` — the plan and the progress of its steps, with the history of the changes.
 *
 *   The files are written at the end of a run whatever ended it — `completed`, `cancelled`,
 *   `failed`, a limit of the turns, a dropped connection — and the header says which. An
 *   incomplete or broken version is kept as it is: a file that says «неполный» is worth
 *   more than no file.
 *
 * @depends node:path, node:fs/promises, @u2ai/shared/house
 * @usedBy server/agent
 * @exports createRunLog
 * @ai.tags house, logs, reasoning, run
 * @ai.hint io
 */

import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { logsDir, writeFileAtomic } from '@u2ai/shared/house';
import { PLAN_LOG_FILE, createPlanLog, planLogText, putPlanLog } from '../agent/plan.js';

/** The most characters of the question that go into the header of a log. */
const PROMPT_LIMIT = 2_000;

/** The id of a run as the name of a folder. */
function folderOf(runId) {
    return String(runId ?? '').trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+/, '').slice(0, 64) || 'run';
}

/** The header of a log: what the run was, and how it ended. */
function header(title, record, { model, status, command, prompt, finishedAt }) {
    const complete = status === 'completed';
    return [
        `# ${title} — прогон ${record.id}`,
        '',
        `- статус: ${status}`,
        `- полнота: ${complete ? 'полный' : 'неполный — прогон закончился не как «готово»'}`,
        `- модель: ${model ?? '(не названа)'}`,
        `- команда: ${command || '(не названа)'}`,
        `- начат: ${record.startedAt}`,
        `- закончен: ${finishedAt}`,
        `- ходов: ${record.turns}`,
        '',
        '## Вопрос',
        '',
        String(prompt ?? '').slice(0, PROMPT_LIMIT) || '(пусто)',
        '',
    ].join('\n');
}

/**
 * The log of the runs of one server.
 *
 * @returns {{ reasoning: Function, reasoningDone: Function, close: Function, answer: Function,
 *   stream: Function, turn: Function, write: Function, forget: Function, size: Function }}
 * @exports
 * @ai.hint io
 */
export function createRunLog() {
    /** The records of the runs that are going on or were just written. */
    const runs = new Map();

    /**
     * The record of a run, made when it is first named.
     * @param {string} runId
     * @returns {object}
     */
    const recordOf = (runId) => {
        const id = String(runId ?? '');
        let record = runs.get(id);
        if (!record) {
            record = {
                id,
                startedAt: new Date().toISOString(),
                turns: 0,
                /** The thinking: one block per turn. */
                thoughts: [],
                /** The answer of the agent, when it was given. */
                answer: '',
                /** What was streamed as the answer, when the answer was never finished. */
                streamed: '',
                /** The block of the thinking that is still open. */
                open: false,
                /** The plan and the progress of the run. */
                planLog: createPlanLog(),
            };
            runs.set(id, record);
            // The records of the runs nobody came back to are dropped: the log is a
            // trace, not an archive in the memory.
            while (runs.size > 64) {
                const oldest = runs.keys().next().value;
                if (oldest === id) break;
                runs.delete(oldest);
            }
        }
        return record;
    };

    /** The block of the thinking that is open, or a new one. */
    const blockOf = (record) => {
        if (!record.open || !record.thoughts.length) {
            record.thoughts.push({ text: '' });
            record.open = true;
        }
        return record.thoughts[record.thoughts.length - 1];
    };

    return {
        /**
         * A piece of the thinking of the model.
         * @param {string} runId
         * @param {string} text
         * @param {{ start?: boolean }} [options] `start` — the thinking of a new turn begins
         * @returns {void}
         */
        reasoning(runId, text, { start = false } = {}) {
            const record = recordOf(runId);
            if (start) {
                record.open = false;
            }
            blockOf(record).text += String(text ?? '');
        },
        /**
         * The thinking of a turn is over: the whole text of it, when it came as one piece.
         * @param {string} runId
         * @param {string} text
         * @returns {void}
         */
        reasoningDone(runId, text) {
            const record = recordOf(runId);
            const whole = String(text ?? '');
            if (!whole.trim()) {
                return;
            }
            const last = record.thoughts[record.thoughts.length - 1];
            if (last && !last.text.trim()) {
                // The thinking came only as a whole: the block that was waiting gets it.
                last.text = whole;
                return;
            }
            blockOf(record).text = whole;
        },
        /**
         * The thinking of the turn is closed: the next piece opens a new block.
         * @param {string} runId
         * @returns {void}
         */
        close(runId) {
            const record = runs.get(String(runId ?? ''));
            if (record) record.open = false;
        },
        /**
         * A piece of the answer, while it comes.
         * @param {string} runId
         * @param {string} text
         * @returns {void}
         */
        stream(runId, text) {
            const record = recordOf(runId);
            record.streamed += String(text ?? '');
        },
        /**
         * The answer of the agent.
         * @param {string} runId
         * @param {string} text
         * @returns {void}
         */
        answer(runId, text) {
            const record = recordOf(runId);
            record.answer = String(text ?? '');
            record.open = false;
        },
        /**
         * A turn of the run is over.
         * @param {string} runId
         * @returns {void}
         */
        turn(runId) {
            recordOf(runId).turns += 1;
        },
        /**
         * The plan of the run changed (created, corrected, a new plan, a step moved).
         * @param {string} runId
         * @param {object|null} snapshot the snapshot from `planSnapshot`
         * @returns {void}
         */
        plan(runId, snapshot) {
            if (!snapshot || !Array.isArray(snapshot.steps)) return;
            putPlanLog(recordOf(runId).planLog, snapshot);
        },
        /**
         * Write the log of a run. A failure is not a failure of the run: the work is done.
         *
         * @param {string} runId
         * @param {{ root?: string, model?: string|null, status?: string, command?: string, prompt?: string }} [options]
         * @returns {Promise<{ dir: string, files: string[], error: string|null }>}
         */
        async write(runId, { root = process.cwd(), model = null, status = 'unknown', command = '', prompt = '' } = {}) {
            const record = recordOf(runId);
            const dir = path.join(logsDir(root), folderOf(record.id));
            const finishedAt = new Date().toISOString();
            const head = { model, status, command, prompt, finishedAt };
            const answer = record.answer.trim() || record.streamed.trim() || '(ответа нет)';
            // **Рассуждение — кусками.** Один файл на ход, и каждый пишется один раз:
            // файл, который переписывается целиком после каждого хода, растёт в квадрате
            // от длины прогона, а большой прогон — это сотни килобайт. `reasoning.md` —
            // оглавление: он маленький и всегда свежий.
            const lines = [];
            const files = [];
            const written = Array.isArray(record.written) ? record.written : [];
            for (const [index, block] of record.thoughts.entries()) {
                const name = `reasoning-${String(index + 1).padStart(4, '0')}.md`;
                const text = block.text.trim();
                lines.push(`- [Ход ${index + 1}](${name}) — ${text.length} симв.${text ? '' : ' (пусто)'}`);
                if (written[index] === text.length) {
                    continue;
                }
                const file = path.join(dir, name);
                const body = `# Ход ${index + 1} — прогон ${record.id}\n\n${text || '(пусто)'}\n`;
                try {
                    await mkdir(dir, { recursive: true });
                    await writeFileAtomic(file, body);
                    written[index] = text.length;
                    files.push(file);
                } catch {
                    // The chunk is written by the next write of the log.
                }
            }
            record.written = written;
            const index = `${header('Рассуждение модели', record, head)}\n## Ходы\n\n${lines.length ? lines.join('\n') : '(рассуждений не было)'}\n`;
            const answerText = `${header('Ответ агента', record, head)}\n## Ответ\n\n${answer}\n`;
            try {
                await mkdir(dir, { recursive: true });
                const indexFile = path.join(dir, 'reasoning.md');
                const answerFile = path.join(dir, 'answer.md');
                await writeFileAtomic(indexFile, index);
                await writeFileAtomic(answerFile, answerText);
                const writtenFiles = [indexFile, answerFile, ...files];
                // The plan of the run: only when the run kept one.
                const planText = record.planLog?.current ? planLogText(record.planLog, record.id) : '';
                if (planText) {
                    const planFile = path.join(dir, PLAN_LOG_FILE);
                    await writeFileAtomic(planFile, planText);
                    writtenFiles.push(planFile);
                }
                return { dir, files: writtenFiles, error: null };
            } catch (error) {
                return { dir, files, error: error?.message ?? String(error) };
            }
        },
        /**
         * The record of a run is not needed any more.
         * @param {string} runId
         * @returns {void}
         */
        forget(runId) {
            runs.delete(String(runId ?? ''));
        },
        /**
         * How many runs the log holds.
         * @returns {number}
         */
        size() {
            return runs.size;
        },
    };
}
