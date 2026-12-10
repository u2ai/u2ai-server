/**
 * @file src/server/thread.js
 * @module server/thread
 * @purpose The thread of the client: what it asked and what the house answered.
 *
 *   The amnesia of the agent is not a fault of the model: **the run of the panel begins
 *   from nothing**. Every question is a new run, and a new run has an empty conversation —
 *   so the model sees the question and nothing else. It does not know what it did a minute
 *   ago, it does not know what was already agreed, and it asks again what exactly was
 *   meant.
 *
 *   The thread is the remedy: the questions of the client and the answers of the house are
 *   kept per client, and the next run starts from them.
 *
 *   **The thread keeps the words, not the calls.** The questions and the answers are what a
 *   person remembers; the calls of the tools are what the model did, and they are heavy — a
 *   read of a file is thousands of characters that nobody needs to carry into the next
 *   question. The answer of the model is the report of the work: it says what was changed,
 *   and that is the memory.
 *
 *   The card of the project is **not** in the thread: it is collected again for every run,
 *   and it is the state of the project now, not the state of it an hour ago.
 *
 * @depends none
 * @usedBy server/u2ai, server/agent
 * @exports THREAD_MESSAGES, THREAD_BYTES, threadMessages, trimThread, createThreadStore
 * @ai.tags thread, memory, agent
 * @ai.hint pure
 * @changed 2026-12-10 The thread of the client: второй вопрос видит первый.
 */

/** How many messages the thread keeps. */
export const THREAD_MESSAGES = 12;

/** How many bytes the thread keeps. */
export const THREAD_BYTES = 16 * 1024;

/**
 * The thread of a run: the questions of the client and the answer of the house.
 *
 * The card of the project is cut out of the questions — it is collected again for every
 * run, and it is the state of the project now.
 *
 * @param {object[]} conversation the conversation of the run
 * @param {string} [answer] the answer of the model
 * @returns {Array<{ role: 'user'|'assistant', text: string }>}
 * @exports
 * @ai.hint pure
 */
export function threadMessages(conversation, answer = '') {
    const out = [];
    for (const message of Array.isArray(conversation) ? conversation : []) {
        if (message?.role !== 'user') { continue; }
        // The card of the project is a part of its own — and it is not a part of the
        // thread: it is collected again for every run, and it is the state of the project
        // now, not the state of it an hour ago.
        const parts = Array.isArray(message.content) ? message.content : [];
        const kept = parts
            .filter((part) => !(part && typeof part === 'object' && typeof part.text === 'string' && /^Context:\s/.test(part.text)))
            .map((part) => (part && typeof part === 'object' && typeof part.text === 'string' ? part.text : ''))
            .filter(Boolean)
            .join('\n')
            .trim();
        if (!kept) { continue; }
        out.push({ role: 'user', text: kept });
    }
    const said = String(answer ?? '').trim();
    if (said) { out.push({ role: 'assistant', text: said }); }
    return out;
}

/**
 * The bound of the thread: the last messages, and the bytes of them.
 *
 * The bound is from the **end**: the newest is the one that matters, and the oldest is the
 * one that is cut.
 *
 * @param {Array<{ role: string, text: string }>} messages
 * @returns {Array<{ role: string, text: string }>}
 * @exports
 * @ai.hint pure
 */
export function trimThread(messages) {
    const list = Array.isArray(messages) ? messages : [];
    const out = [];
    let bytes = 0;
    for (let index = list.length - 1; index >= 0; index -= 1) {
        const item = list[index];
        const size = Buffer.byteLength(item?.text ?? '', 'utf8');
        if (out.length >= THREAD_MESSAGES) { break; }
        if (bytes + size > THREAD_BYTES) { break; }
        out.unshift(item);
        bytes += size;
    }
    return out;
}

/**
 * The store of the threads: one per client.
 *
 * The store is in the memory of the server, and it dies with the server. The memory that
 * has to outlive the server is the memory of the project (`ai-memory`), and not this one.
 *
 * @returns {{ get: Function, set: Function, drop: Function, size: Function }}
 * @exports
 * @ai.hint pure
 */
export function createThreadStore() {
    const threads = new Map();
    return {
        /**
         * The thread of a client.
         * @param {string} ownerId
         * @returns {Array<{ role: string, text: string }>}
         */
        get(ownerId) {
            const key = String(ownerId ?? '');
            return key && threads.has(key) ? threads.get(key) : [];
        },
        /**
         * Put the thread of a client.
         * @param {string} ownerId
         * @param {Array<{ role: string, text: string }>} messages
         * @returns {void}
         */
        set(ownerId, messages) {
            const key = String(ownerId ?? '');
            if (!key) { return; }
            const trimmed = trimThread(messages);
            if (!trimmed.length) {
                threads.delete(key);
                return;
            }
            threads.set(key, trimmed);
        },
        /**
         * Forget the thread of a client.
         * @param {string} ownerId
         * @returns {void}
         */
        drop(ownerId) {
            threads.delete(String(ownerId ?? ''));
        },
        /**
         * How many threads the store holds.
         * @returns {number}
         */
        size() {
            return threads.size;
        },
    };
}
