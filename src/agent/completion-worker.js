/**
 * @file src/agent/completion-worker.js
 * @module agent/completion-worker
 * @purpose The thread of the completion: the ghost text is asked for and built **apart** from
 *          the thread of the bus.
 *
 *   A completion is a small thing that happens very often: every pause of the typing sends
 *   the whole file, the window is cut out of it, the model is asked, the answer is cleaned.
 *   All of that on the thread of the bus would stop the bus: the agent could not publish an
 *   event, the editor could not send a frame, and the panel would look frozen — while the
 *   user only stopped typing for a moment.
 *
 *   So the completion lives in **its own thread**: the bus forwards the frame and gets the
 *   text back, and nothing in the work of the completion holds the bus. A cancellation
 *   travels the same way: the bus tells the thread to stop, and the thread aborts the
 *   request it is waiting for.
 *
 *   The thread is not a requirement: when it cannot be started, the caller does the work on
 *   its own thread, exactly as before.
 *
 * @depends node:worker_threads, node:path, node:url
 * @usedBy cli
 * @exports COMPLETION_WORKER_ENTRY, createCompletionWorker
 * @ai.tags completion, worker, thread
 * @ai.hint io
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

/** The entry of the thread of the completion. */
export const COMPLETION_WORKER_ENTRY = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    'bin',
    'ai-serve-complete-worker.js',
);

/** How long the bus waits for the thread before it gives up on one request. */
const THREAD_TIMEOUT_MS = 30_000;

/**
 * The thread of the completion, from the side of the bus.
 *
 * One thread for all the requests: they are small, and a second thread would only add a
 * queue. Every request carries its id, so an answer always finds the one who asked.
 *
 * @param {{ config?: object|null, env?: object|null, entry?: string|null, timeoutMs?: number }} [options]
 * @returns {{ ask: (frame: object, signal?: AbortSignal|null) => Promise<{ id: string|null, text: string }|null>,
 *   close: () => Promise<void>, alive: () => boolean }}
 * @exports
 * @ai.hint io
 */
export function createCompletionWorker({ config = null, env = null, entry = null, timeoutMs = THREAD_TIMEOUT_MS } = {}) {
    /** @type {import('node:worker_threads').Worker|null} */
    let worker = null;
    let broken = false;
    let seq = 0;
    /** The requests that wait for their answer, by their id. */
    const pending = new Map();
    const waitLimit = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : THREAD_TIMEOUT_MS;

    /**
     * Resolve every pending request with nothing.
     * @returns {void}
     * @ai.hint pure
     */
    const failPending = () => {
        for (const item of pending.values()) item.finish(null);
        pending.clear();
    };

    /**
     * Start the thread, once.
     * @returns {boolean} whether the thread is there
     * @ai.hint io
     */
    const start = () => {
        if (worker) return true;
        if (broken) return false;
        let created;
        try {
            created = new Worker(entry ?? COMPLETION_WORKER_ENTRY, {
                workerData: { config: config ?? null },
                env: env ?? process.env,
                stdout: true,
                stderr: true,
            });
        } catch {
            // No thread today: the caller does the work on its own thread.
            broken = true;
            worker = null;
            return false;
        }
        worker = created;
        created.on('message', (message) => {
            const key = String(message?.id ?? '');
            const item = pending.get(key);
            if (!item) return;
            pending.delete(key);
            // The thread answered — even with an error. An error of the thread is an error
            // of the request: the caller must **not** ask again, or the house pays twice.
            item.finish({ id: item.frameId, text: String(message?.text ?? ''), failed: message?.type === 'error' });
        });
        created.on('error', () => {
            broken = true;
            if (worker === created) worker = null;
            failPending();
        });
        created.on('exit', () => {
            // The thread ended: the caller goes back to its own thread, and the next
            // request starts a new one. An old thread exiting late never clears a newer one.
            if (worker === created) worker = null;
            failPending();
        });
        return true;
    };

    return {
        /**
         * Ask the thread for one completion.
         *
         * `null` means that the thread **is not there** — it could not be started, or it
         * fell — and the caller does the work itself. An answer with `failed: true` means
         * that the thread did the work and the work failed: the caller answers with an
         * empty text, and never asks again.
         *
         * @param {object} frame the frame of the editor
         * @param {AbortSignal|null} [signal] the cancellation of the request
         * @returns {Promise<{ id: string|null, text: string, failed?: boolean }|null>}
         * @ai.hint io
         */
        ask(frame, signal = null) {
            if (signal?.aborted) {
                return Promise.resolve({ id: frame?.id ?? null, text: '', failed: true });
            }
            if (!start() || !worker) return Promise.resolve(null);
            const thread = worker;
            const id = `${Date.now().toString(36)}-${(seq += 1)}`;
            return new Promise((resolve) => {
                let settled = false;
                let timer = null;
                const entry = {
                    frameId: typeof frame?.id === 'string' ? frame.id : null,
                    /** @param {object|null} value */
                    finish: (value) => {
                        if (settled) return;
                        settled = true;
                        if (timer) {
                            clearTimeout(timer);
                            timer = null;
                        }
                        signal?.removeEventListener('abort', onAbort);
                        resolve(value);
                    },
                };
                /** @returns {void} */
                const onAbort = () => {
                    if (pending.get(id) === entry) pending.delete(id);
                    try { thread.postMessage({ type: 'cancel', id }); } catch { /* the thread is gone */ }
                    entry.finish({ id: frame?.id ?? null, text: '', failed: true });
                };
                pending.set(id, entry);
                timer = setTimeout(() => {
                    // The thread is late. The caller answers with an empty text: asking again
                    // would be a second paid question, and the first one is still on its way.
                    if (pending.get(id) === entry) pending.delete(id);
                    try { thread.postMessage({ type: 'cancel', id }); } catch { /* the thread is gone */ }
                    entry.finish({ id: frame?.id ?? null, text: '', failed: true });
                }, waitLimit);
                timer.unref?.();
                signal?.addEventListener('abort', onAbort, { once: true });
                if (signal?.aborted) {
                    onAbort();
                    return;
                }
                try {
                    thread.postMessage({ type: 'complete', id, frame });
                } catch {
                    pending.delete(id);
                    // The thread could not take the frame: it is not there.
                    entry.finish(null);
                }
            });
        },

        /**
         * Stop the thread.
         * @returns {Promise<void>}
         * @ai.hint io
         */
        async close() {
            const current = worker;
            worker = null;
            broken = true;
            failPending();
            try { await current?.terminate?.(); } catch { /* already gone */ }
        },

        /** Whether the thread is there. */
        alive() {
            return Boolean(worker);
        },
    };
}
