/**
 * @file src/agent/completion-limiter.js
 * @module agent/completion-limiter
 * @purpose The small guard of the tab-completion: the most requests that run at once, the
 *          deadline of one request and the cancel of the caller.
 *
 *   A completion is asked on every pause of the typing. A storm of those questions — a
 *   broken client, a network that answers slowly, a model that never answers — must not
 *   grow the memory of the server or hold every socket of the API. So the bridge runs a
 *   few completions at once and answers the rest with an empty text, and one request that
 *   outlives its deadline is aborted and dropped.
 *
 * @depends nothing
 * @usedBy cli
 * @exports COMPLETION_LIMITS, createCompletionLimiter
 * @ai.tags completion, limits, autocomplete
 * @ai.hint io
 */

/** The defaults of the guard of the completion. */
export const COMPLETION_LIMITS = Object.freeze({
    maxConcurrent: 4,
    timeoutMs: 30_000,
});

/**
 * Create the guard of the completion requests.
 *
 * `run(task, { signal })` answers:
 *   - `{ value }` — the task finished;
 *   - `{ error }` — the task failed (the caller decides how to report it);
 *   - `{ busy: true }` — the limit of concurrent requests is reached, the task was not started;
 *   - `{ timedOut: true }` — the deadline is over, the signal of the task was aborted;
 *   - `{ aborted: true }` — the caller cancelled the request before it started or while it ran.
 *
 * The guard never throws and never leaves an unhandled rejection of the task behind.
 *
 * @param {{ maxConcurrent?: number, timeoutMs?: number }} [options]
 * @returns {{ run: (task: (signal: AbortSignal) => unknown, options?: { signal?: AbortSignal|null }) => Promise<object>,
 *             stats: () => { active: number, maxConcurrent: number, timeoutMs: number } }}
 * @exports
 * @ai.hint io
 */
export function createCompletionLimiter({ maxConcurrent = COMPLETION_LIMITS.maxConcurrent, timeoutMs = COMPLETION_LIMITS.timeoutMs } = {}) {
    const limit = Number.isSafeInteger(maxConcurrent) && maxConcurrent > 0 ? maxConcurrent : COMPLETION_LIMITS.maxConcurrent;
    const deadline = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : COMPLETION_LIMITS.timeoutMs;
    let active = 0;

    /**
     * The current state of the guard.
     * @returns {{ active: number, maxConcurrent: number, timeoutMs: number }}
     * @ai.hint pure
     */
    const stats = () => ({ active, maxConcurrent: limit, timeoutMs: deadline });

    /**
     * Run one task under the guard.
     * @param {(signal: AbortSignal) => unknown} task
     * @param {{ signal?: AbortSignal|null }} [options]
     * @returns {Promise<object>}
     * @ai.hint io
     */
    const run = (task, { signal = null } = {}) => {
        if (typeof task !== 'function') {
            return Promise.resolve({ error: new TypeError('The completion task must be a function.') });
        }
        if (signal?.aborted) return Promise.resolve({ aborted: true });
        if (active >= limit) return Promise.resolve({ busy: true });
        active += 1;
        return new Promise((resolve) => {
            let settled = false;
            const controller = new AbortController();
            let timer = null;
            const cleanup = () => {
                if (timer) {
                    clearTimeout(timer);
                    timer = null;
                }
                signal?.removeEventListener('abort', onAbort);
            };
            const finish = (outcome) => {
                if (settled) return;
                settled = true;
                cleanup();
                active -= 1;
                resolve(outcome);
            };
            const onAbort = () => {
                try {
                    controller.abort(signal?.reason);
                } catch { /* already aborted */ }
                finish({ aborted: true });
            };
            if (signal) signal.addEventListener('abort', onAbort, { once: true });
            timer = setTimeout(() => {
                try {
                    controller.abort(new Error('The completion timed out.'));
                } catch { /* already aborted */ }
                finish({ timedOut: true });
            }, deadline);
            timer.unref?.();
            let work;
            try {
                work = Promise.resolve(task(controller.signal));
            } catch (error) {
                work = Promise.reject(error);
            }
            // The result of a task that finished after the abort or the deadline is dropped,
            // and the rejection is always handled: it must not become an unhandled rejection.
            work.then(
                (value) => finish({ value }),
                (error) => finish({ error }),
            );
        });
    };

    return { run, stats };
}
