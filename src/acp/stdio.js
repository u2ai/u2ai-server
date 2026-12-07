/**
 * @file src/acp/stdio.js
 * @module acp/stdio
 * @purpose The stdio transport of the Agent Client Protocol: one JSON message per line.
 *
 *   The transport knows nothing about the protocol: it reads the lines of the input, gives
 *   every line to the server and writes every answer to the output. A line that is not
 *   valid JSON is answered with the error of the parser, and the server stays alive — a
 *   broken message must not kill the session of the client.
 *
 *   The answer of a notification is nothing: the server returns `null` for it, and the
 *   transport writes nothing.
 *
 *   The rule of the protocol is strict: the agent **must not** write anything to stdout
 *   that is not a valid ACP message. So the transport writes only the answers, and the
 *   log of the agent goes to stderr.
 *
 * @depends acp/protocol
 * @usedBy cli, acp/index
 * @exports startAcpStdio
 * @ai.tags acp, stdio, server
 * @ai.hint io
 */

import { ACP_ERROR } from '@u2ai/shared/acp-protocol';

/**
 * The answer of an error of JSON-RPC.
 *
 * @param {string|number|null} id
 * @param {number} code
 * @param {string} message
 * @param {unknown} [data]
 * @returns {object}
 * @ai.hint pure
 */
function errorOf(id, code, message, data) {
    const error = { code, message };
    if (data !== undefined) error.data = data;
    return { jsonrpc: '2.0', id: id ?? null, error };
}

/**
 * Run the server over stdio: one JSON message per line.
 *
 * @param {{ server: object, input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream }} options
 * @returns {{ close: () => void }}
 * @exports
 * @ai.hint io
 */
export function startAcpStdio({ server, input = process.stdin, output = process.stdout } = {}) {
    let buffer = '';
    let closed = false;

    /**
     * Write one answer.
     * @param {unknown} payload
     * @returns {void}
     * @ai.hint pure
     */
    const write = (payload) => {
        if (closed) return;
        output.write(`${JSON.stringify(payload)}\n`);
    };

    /**
     * The answer of one line.
     * @param {string} line
     * @returns {Promise<void>}
     * @ai.hint io
     */
    const processLine = async (line) => {
        let message;
        try {
            message = JSON.parse(line);
        } catch (error) {
            write(errorOf(null, ACP_ERROR.parse, `The message is not valid JSON: ${error.message}`));
            return;
        }
        try {
            const answer = await server.handle(message);
            if (answer) write(answer);
        } catch (error) {
            write(errorOf(message?.id ?? null, ACP_ERROR.internal, error?.message ?? String(error)));
        }
    };

    /**
     * The answer of the data of the stream.
     * @param {Buffer|string} chunk
     * @returns {Promise<void>}
     * @ai.hint io
     */
    const onData = async (chunk) => {
        buffer += String(chunk);
        for (;;) {
            const index = buffer.indexOf('\n');
            if (index < 0) break;
            const line = buffer.slice(0, index).trim();
            buffer = buffer.slice(index + 1);
            if (line) await processLine(line);
        }
    };

    input.setEncoding?.('utf8');
    input.on('data', onData);
    input.resume?.();

    return {
        close() {
            if (closed) return;
            closed = true;
            input.off?.('data', onData);
            // The input of the client держит event loop: пока поток в режиме flowing,
            // процесс не уходит, даже когда работа кончена. Пауза отпускает его.
            input.pause?.();
            server.close?.();
        },
    };
}
