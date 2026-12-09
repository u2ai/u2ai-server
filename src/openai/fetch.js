/**
 * @file src/openai/fetch.js
 * @module openai/fetch
 * @purpose The transport: one request on the global `fetch`, a bounded body reader and the
 *          parser of server-sent events. No SDK, no agent, no connection pool of our own.
 * @depends openai/http
 * @exports createTransport, readBody, parseSSE
 * @ai.tags openai, fetch, sse
 * @ai.hint io
 */

import { ApiError } from './http.js';

const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * The body of the answer, guarded by the deadline.
 *
 * The deadline of a request is the time to the **first** piece of the answer and the
 * biggest **gap** between two pieces — not the time of the whole answer.
 *
 * A reasoning model thinks for minutes and streams for minutes: the answer that is
 * killed in the middle is worse than the answer that is slow. So the timer moves with
 * every piece of the stream, and it is cleared when the stream ends.
 *
 * @param {AsyncIterable<Uint8Array>|null} body the body of the answer
 * @param {Function} arm the arm of the deadline
 * @param {Function} finish the end of the request: the timer and the listener go away
 * @param {Function} classify the classifier of the failure of the stream
 * @returns {AsyncIterable<Uint8Array>|null}
 * @ai.hint io
 */
function guardedBody(body, arm, finish, classify) {
    if (!body) {
        return body;
    }
    return (async function* guarded() {
        try {
            for await (const chunk of body) {
                // The stream lives: the deadline moves to the next piece.
                arm();
                yield chunk;
            }
        } catch (error) {
            // The failure of the stream is the failure of the request: it must be told
            // apart from the failure of the network.
            throw classify(error);
        } finally {
            finish();
        }
    })();
}

/**
 * The transport of the package: a thin layer over the global `fetch`.
 *
 * The global fetch keeps the connection pool of Node itself, which is exactly what a
 * long-lived service wants: no sockets of our own to leak when the server stops.
 * @param {{ timeoutMs?: number }} [options]
 * @returns {{ request: Function }}
 * @exports
 */
export function createTransport({ timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    return {
        /**
         * Send one request.
         * @param {{ url: URL|string, method?: string, headers?: object, body?: string|Buffer|Uint8Array, signal?: AbortSignal|null }} options
         * @returns {Promise<{ status: number, headers: object, body: AsyncIterable<Uint8Array>|null }>}
         * @ai.hint io
         */
        async request({ url, method = 'POST', headers = {}, body = null, signal = null }) {
            if (signal?.aborted) {
                throw new ApiError('The request was cancelled.', { code: 'ABORTED' });
            }
            // The deadline is ours: the signal of the caller and the timer of the gap
            // both stop the request, and the signal of the caller is never touched.
            const controller = new AbortController();
            const onAbort = () => controller.abort(signal?.reason);
            signal?.addEventListener('abort', onAbort, { once: true });
            let timedOut = false;
            let timer = null;
            const arm = () => {
                if (timer) {
                    clearTimeout(timer);
                }
                timer = setTimeout(() => {
                    timedOut = true;
                    controller.abort();
                }, timeoutMs);
                // The timer of the request must not keep the process alive.
                timer.unref?.();
            };
            const finish = () => {
                if (timer) {
                    clearTimeout(timer);
                    timer = null;
                }
                signal?.removeEventListener('abort', onAbort);
            };
            // The failure of the request: the cancel of the caller, the silence of the
            // stream and the failure of the network are told apart.
            const classify = (error) => {
                if (signal?.aborted) {
                    return new ApiError('The request was cancelled.', { code: 'ABORTED', cause: error });
                }
                if (timedOut) {
                    return new ApiError(`The request was silent for more than ${timeoutMs} ms.`, {
                        code: 'TIMEOUT', retryable: true, cause: error,
                    });
                }
                if (error instanceof ApiError) {
                    return error;
                }
                return new ApiError(`Network error: ${error.message}`, {
                    code: 'NETWORK_ERROR', retryable: true, cause: error,
                });
            };
            arm();
            let response;
            try {
                response = await fetch(url, {
                    method,
                    headers,
                    body: body ?? undefined,
                    signal: controller.signal,
                    redirect: 'follow',
                });
            } catch (error) {
                finish();
                if (signal?.aborted) {
                    throw new ApiError('The request was cancelled.', { code: 'ABORTED', cause: error });
                }
                if (timedOut || error?.name === 'TimeoutError') {
                    throw new ApiError(`The request was silent for more than ${timeoutMs} ms.`, {
                        code: 'TIMEOUT', retryable: true, cause: error,
                    });
                }
                throw new ApiError(`Network error: ${error.message}`, {
                    code: 'NETWORK_ERROR', retryable: true, cause: error,
                });
            }
            const plain = {};
            for (const [name, value] of response.headers) plain[name] = value;
            // The headers came: the deadline now guards the **gaps** of the stream, and
            // the answer of the model may be as long as it wants.
            return { status: response.status, headers: plain, body: guardedBody(response.body, arm, finish, classify) };
        },
    };
}

/**
 * Read a response body into a buffer, with a size cap.
 * @param {AsyncIterable<Uint8Array>|null} body
 * @param {number} maxBytes
 * @param {{ truncate?: boolean }} [options]
 * @returns {Promise<Buffer>}
 * @exports
 * @ai.hint io
 */
export async function readBody(body, maxBytes, { truncate = false } = {}) {
    if (!body) return Buffer.alloc(0);
    const chunks = [];
    let total = 0;
    for await (const chunk of body) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += bytes.length;
        if (total > maxBytes) {
            if (!truncate) {
                throw new ApiError(`The answer is larger than ${maxBytes} bytes.`, { code: 'RESPONSE_LIMIT' });
            }
            chunks.push(bytes.subarray(0, Math.max(0, bytes.length - (total - maxBytes))));
            break;
        }
        chunks.push(bytes);
    }
    return Buffer.concat(chunks);
}

const byteLength = (text) => Buffer.byteLength(text, 'utf8');
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Bounded Server-Sent Events parser over an async iterable of byte chunks.
 *
 * Handles split UTF-8 sequences, CR / LF / CRLF line endings, comments, multiple `data:` lines
 * and a final event without a trailing blank line. Yields parsed JSON events; the literal
 * `[DONE]` sentinel is yielded as `{ type: '__done' }`.
 *
 * `requireType` is true for the Responses API, where every event names itself. Chat Completions
 * chunks carry no `type`, so that transport parses with `requireType: false` and takes the type
 * from the SSE `event:` field when one is present.
 * @param {AsyncIterable<Uint8Array>} source
 * @param {{ maxEventBytes?: number, maxStreamBytes?: number, maxEvents?: number, requireType?: boolean }} [options]
 * @returns {AsyncGenerator<object>}
 * @exports
 * @ai.hint pure
 */
export async function* parseSSE(source, {
    maxEventBytes = 16 * 1024 * 1024, maxStreamBytes = 512 * 1024 * 1024, maxEvents = 1_000_000,
    requireType = true,
} = {}) {
    const decoder = new TextDecoder('utf-8', { fatal: false });
    let streamBytes = 0, events = 0, eventBytes = 0;
    let line = '', lineBytes = 0, skipLF = false;
    let dataLines = [], eventName = '';

    const fail = (message, code = 'INVALID_SSE') => { throw new ApiError(message, { code }); };

    /**
     * Add text to the current line and reject an event that exceeds maxEventBytes.
     * @param {string} fragment
     * @returns {void}
     * @ai.hint pure
     */
    function append(fragment) {
        lineBytes += byteLength(fragment);
        if (lineBytes + eventBytes > maxEventBytes) fail('SSE event exceeds the size limit.', 'EVENT_LIMIT');
        line += fragment;
    }
    /**
     * Finish one event. `[DONE]` becomes `{ type: '__done' }`. Returns null when there is no data.
     * @returns {object|null}
     * @ai.hint pure
     */
    function dispatch() {
        const data = dataLines.length ? dataLines.join('\n') : null;
        const name = eventName;
        dataLines = []; eventName = ''; eventBytes = 0;
        if (data === null) return null;
        if (++events > maxEvents) fail('Too many SSE events.', 'EVENT_COUNT_LIMIT');
        if (data.trim() === '[DONE]') return { type: '__done' };
        let event;
        try { event = JSON.parse(data); } catch { fail('SSE data is not valid JSON.'); }
        if (!isRecord(event)) fail('An SSE event must be a JSON object.');
        if (typeof event.type !== 'string' || !event.type) {
            if (requireType) fail('SSE event without a type field.');
            // A chat.completion.chunk names itself only through the SSE `event:` field, if at all.
            if (name) event.type = name;
        }
        if (name && name !== 'message' && event.type && name !== event.type) {
            fail('The SSE event name does not match the JSON type.');
        }
        return event;
    }
    /**
     * Close the current line: blank dispatches, `:` is a comment, `data` and `event` are stored.
     * @returns {object|null}
     * @ai.hint pure
     */
    function endLine() {
        const current = line;
        eventBytes += lineBytes + 1;
        line = ''; lineBytes = 0;
        if (eventBytes > maxEventBytes) fail('SSE event exceeds the size limit.', 'EVENT_LIMIT');
        if (current === '') return dispatch();
        if (current.startsWith(':')) return null;
        const colon = current.indexOf(':');
        const field = colon < 0 ? current : current.slice(0, colon);
        let value = colon < 0 ? '' : current.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'data') dataLines.push(value);
        else if (field === 'event') eventName = value;
        return null;
    }
    /**
     * Split one decoded chunk on CR, LF, and CRLF and yield each finished event.
     * @param {string} text
     * @returns {Generator<object>}
     * @ai.hint pure
     */
    function* consume(text) {
        let start = 0;
        if (skipLF && text.length) { if (text[0] === '\n') start = 1; skipLF = false; }
        const separators = /[\r\n]/g;
        separators.lastIndex = start;
        let match;
        while ((match = separators.exec(text))) {
            const index = match.index;
            append(text.slice(start, index));
            const event = endLine();
            if (event) yield event;
            start = index + 1;
            if (text[index] === '\r') {
                if (text[start] === '\n') { start++; separators.lastIndex = start; }
                else if (start === text.length) skipLF = true;
            }
        }
        append(text.slice(start));
    }

    for await (const chunk of source) {
        streamBytes += chunk.byteLength ?? chunk.length ?? 0;
        if (streamBytes > maxStreamBytes) fail('SSE stream exceeds the size limit.', 'RESPONSE_LIMIT');
        yield* consume(decoder.decode(chunk, { stream: true }));
    }
    yield* consume(decoder.decode());
    if (line.length) { const event = endLine(); if (event) yield event; }
    const last = dispatch();
    if (last) yield last;
}
