#!/usr/bin/env node
/**
 * @file bin/ai-serve-complete-worker.js
 * @module bin/ai-serve-complete-worker
 * @purpose The thread of the completion: the ghost text is built here, apart from the thread
 *          of the bus.
 *
 *   The bus forwards the frame and gets the text back. The thread has the client of the API
 *   of its own, so the work of the completion — cutting the window, asking the model,
 *   cleaning the answer — never holds the bus.
 *
 * @depends agent/autocomplete, openai/client
 * @usedBy agent/completion-worker
 * @ai.tags completion, worker, thread
 * @ai.hint io
 */

import { parentPort, workerData } from 'node:worker_threads';

import { completeAtCursor } from '../src/agent/autocomplete.js';
import { createClient } from '@u2ai/shared/openai-client';

const port = parentPort;
const config = workerData?.config ?? null;

/** The client of the API of this thread, made on the first request. */
let clientPromise = null;
const client = () => {
    if (!clientPromise) {
        clientPromise = createClient({ config: config ?? {}, env: process.env })
            .catch((error) => {
                // A client that could not be made is not cached: the next request asks again.
                clientPromise = null;
                throw error;
            });
    }
    return clientPromise;
};

/** The requests that are still on their way, by their id. */
const pending = new Map();

port?.on('message', async (message) => {
    const id = typeof message?.id === 'string' ? message.id : '';
    if (message?.type === 'cancel') {
        const controller = pending.get(id);
        if (!controller) return;
        pending.delete(id);
        try { controller.abort(); } catch { /* already stopped */ }
        return;
    }
    if (message?.type !== 'complete') return;
    // A request with the same id replaces the one that is still on its way.
    const previous = pending.get(id);
    if (previous) {
        pending.delete(id);
        try { previous.abort(); } catch { /* already stopped */ }
    }
    const controller = new AbortController();
    if (id) pending.set(id, controller);
    try {
        const out = await completeAtCursor({
            client: await client(),
            config,
            frame: message.frame ?? {},
            signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        port?.postMessage({ type: 'completion', id, text: String(out?.text ?? '') });
    } catch (error) {
        if (controller.signal.aborted) return;
        try {
            port?.postMessage({ type: 'error', id, message: error?.message ?? String(error) });
        } catch { /* the parent is gone */ }
    } finally {
        if (pending.get(id) === controller) pending.delete(id);
    }
});
