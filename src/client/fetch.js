/**
 * @file src/client/fetch.js
 * @module client/fetch
 * @purpose The low-level HTTP transport of the MCP client: one POST, one answer.
 *
 *   The transport uses the global `fetch` of Node — the package has no dependencies — and
 *   sends the JSON-RPC message as the body of the request. The token of the server goes
 *   into the header `Authorization`, when the server wants one.
 *
 * @depends nothing
 * @usedBy client/http
 * @exports createFetchTransport, parseHttpAnswer
 * @ai.tags mcp, client, http
 * @ai.hint io
 * @changed 2026-12-10 The transport asks for the stream of events too, and reads it: сервер
 *                       WordPress отвечает потоком.
 */

/**
 * The answer of the transport of MCP over HTTP.
 *
 * The transport of the **Streamable HTTP** may answer with a stream of events: the JSON of
 * the message is in the `data:` of the frame, and the frame carries the id of the message
 * it answers. A server that answers with the plain JSON is answered as it is.
 *
 * @param {string} text the body of the answer
 * @param {string} contentType the type of the answer
 * @param {number|string|null} id the id of the message that is answered
 * @returns {object|object[]|null}
 * @exports
 * @ai.hint pure
 */
export function parseHttpAnswer(text, contentType = '', id = null) {
    const body = String(text ?? '');
    if (!body.trim()) { return null; }
    const streamed = /text\/event-stream/i.test(String(contentType ?? '')) || /^\s*(?:event|id|data):/m.test(body);
    if (!streamed) {
        try {
            return JSON.parse(body);
        } catch {
            return null;
        }
    }
    const frames = [];
    for (const line of body.split(/\r?\n/)) {
        if (!line.startsWith('data:')) { continue; }
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') { continue; }
        try {
            frames.push(JSON.parse(data));
        } catch { /* a frame that is not JSON is not an answer */ }
    }
    if (!frames.length) { return null; }
    if (id != null) {
        const found = frames.find((item) => item?.id === id);
        if (found) { return found; }
    }
    return frames[frames.length - 1] ?? null;
}

/**
 * Create the transport over HTTP.
 *
 * @param {{ url: string, token?: string|null, headers?: object, timeoutMs?: number,
 *           fetchImpl?: Function }} options
 * @returns {{ send: (message: object) => Promise<object|null>, notify: (message: object) => void, close: () => void }}
 * @exports
 * @ai.hint io
 */
export function createFetchTransport({ url, token = null, headers = {}, timeoutMs = 60_000, signal = null, fetchImpl = globalThis.fetch } = {}) {
    if (typeof url !== 'string' || !url.trim()) throw new Error('The URL of the MCP server is needed.');
    if (typeof fetchImpl !== 'function') throw new Error('The global fetch of Node is needed.');

    /**
     * The headers of a request.
     *
     * The `Accept` carries **both** the types of the transport of the Streamable HTTP: the
     * server of WordPress (the adapter and the Easy MCP AI) answers a stream of events, and
     * a request that asks for the JSON alone is refused by it.
     * @returns {object}
     * @ai.hint pure
     */
    const requestHeaders = () => {
        const out = {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            ...headers,
        };
        if (token) { out.Authorization = `Bearer ${token}`; }
        return out;
    };

    /**
     * Send a request and wait for its answer.
     * @param {object} message
     * @returns {Promise<object|null>}
     * @ai.hint io
     */
    const send = async (message) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        timer.unref?.();
        // The caller may stop the whole handshake: a server that is not there must not hold
        // a run for a minute.
        const stop = () => controller.abort();
        signal?.addEventListener('abort', stop, { once: true });
        try {
            const answer = await fetchImpl(url, {
                method: 'POST',
                headers: requestHeaders(),
                body: JSON.stringify(message),
                signal: controller.signal,
            });
            const text = await answer.text();
            if (!answer.ok) {
                let message = `The MCP server answered ${answer.status}.`;
                try {
                    const parsed = JSON.parse(text);
                    if (parsed?.error?.message) { message = parsed.error.message; }
                } catch { /* the body is not JSON */ }
                throw new Error(message);
            }
            const parsed = parseHttpAnswer(text, answer.headers?.get?.('content-type') ?? '', message?.id ?? null);
            if (!parsed) { return null; }
            if (Array.isArray(parsed)) {
                return parsed.find((item) => item?.id === message?.id) ?? parsed[0] ?? null;
            }
            return parsed;
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', stop);
        }
    };

    /**
     * Send a notification. The server answers nothing, so the answer is ignored.
     * @param {object} message
     * @returns {void}
     * @ai.hint io
     */
    const notify = (message) => {
        fetchImpl(url, {
            method: 'POST',
            headers: requestHeaders(),
            body: JSON.stringify(message),
        }).catch(() => { /* the notification is not worth a crash */ });
    };

    return { send, notify, close: () => { } };
}
