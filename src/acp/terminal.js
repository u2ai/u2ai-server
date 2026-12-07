/**
 * @file src/acp/terminal.js
 * @module acp/terminal
 * @purpose The terminal of the Agent Client Protocol against the commands of the house.
 *
 *   The protocol has the terminal in the **client**: the agent asks the client to run a
 *   command, the client runs it in its own environment and gives the output back. The
 *   house has the terminal in the **server**: `run_command` runs in our process, under
 *   our sandbox.
 *
 *   Three levels, because the clients differ:
 *
 *   | Уровень | Когда | Что делает |
 *   |---|---|---|
 *   | `native` | клиент объявил `terminal: true` | `terminal/create` клиенту, вывод читается через `terminal/output` |
 *   | `held` | клиент **держит** инструмент (`processing.claim`) | `tool.request` → клиент исполняет → `tool.result` |
 *   | `local` | клиент не дал ничего | `run_command` исполняется сервером |
 *
 *   The levels are tried in that order and the first one that fits wins. A client that
 *   gives its terminal gets its terminal; a client that only holds a tool gets the tool;
 *   a client that gives nothing gets the server's own terminal, inside the sandbox.
 *
 *   The level is decided **once per session**: a client that has no terminal in the
 *   middle of a turn is a broken client, and a broken client is not asked again for
 *   every command.
 *
 * @depends acp/protocol
 * @usedBy acp/tools
 * @exports acpTerminalLevel, createTerminalBridge
 * @ai.tags acp, terminal
 * @ai.hint io
 */

import { ACP_METHODS } from '@u2ai/shared/acp-protocol';

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The level of the terminal: native, held or local.
 *
 * @param {{ terminal?: boolean }} capabilities the capabilities of the client
 * @param {{ held?: boolean }} [options] `held` — клиент держит инструмент команды
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function acpTerminalLevel(capabilities, { held = false } = {}) {
    if (capabilities?.terminal === true) return 'native';
    if (held) return 'held';
    return 'local';
}

/**
 * Create the bridge of the terminal.
 *
 * The bridge answers one question: **how do I run this command?** The answer depends on
 * the client, and the bridge never guesses — it asks the level and follows it.
 *
 * @param {{ ask?: Function|null, hasCapability?: Function|null, held?: boolean,
 *           runLocal?: Function|null, runHeld?: Function|null }} options
 *   `ask` sends a request to the client and waits for the answer.
 *   `runLocal` runs the command in the server: `async (command, args, options) => {}`.
 *   `runHeld` asks the holder of the tool: `async (name, args, options) => {}`.
 * @returns {object}
 * @exports
 * @ai.hint io
 */
export function createTerminalBridge({
    ask = null,
    hasCapability = null,
    held = false,
    runLocal = null,
    runHeld = null,
} = {}) {
    let level = null;

    /**
     * The level of the terminal, decided once.
     *
     * @returns {string}
     * @ai.hint pure
     */
    const levelOf = () => {
        if (level) return level;
        const capabilities = typeof hasCapability === 'function'
            ? { terminal: hasCapability('terminal') }
            : {};
        level = acpTerminalLevel(capabilities, { held });
        return level;
    };

    return {
        /**
         * The level of the terminal of this connection.
         * @returns {string}
         * @ai.hint pure
         */
        level: levelOf,

        /**
         * Run a command the way the client wants it run.
         *
         * @param {string} command the command
         * @param {string[]} args the arguments of it
         * @param {{ cwd?: string|null, env?: object|null, timeoutMs?: number }} [options]
         * @returns {Promise<{ output: string, exitCode: number|null, truncated: boolean }>}
         * @ai.hint io
         */
        async run(command, args = [], options = {}) {
            const way = levelOf();
            if (way === 'native' && typeof ask === 'function') {
                const created = await ask(ACP_METHODS.terminalCreate, {
                    sessionId: options.sessionId ?? null,
                    command,
                    args,
                    ...(options.cwd ? { cwd: options.cwd } : {}),
                    ...(options.env ? { env: options.env } : {}),
                });
                const terminalId = String(created?.terminalId ?? '');
                if (!terminalId) {
                    throw new Error('The client did not give the terminal.');
                }
                try {
                    const waited = await ask(ACP_METHODS.terminalWaitForExit, {
                        sessionId: options.sessionId ?? null,
                        terminalId,
                    });
                    const output = await ask(ACP_METHODS.terminalOutput, {
                        sessionId: options.sessionId ?? null,
                        terminalId,
                    });
                    return {
                        output: String(output?.output ?? ''),
                        exitCode: Number.isInteger(waited?.exitCode) ? waited.exitCode : null,
                        truncated: Boolean(output?.truncated),
                    };
                } finally {
                    // The terminal is released: the protocol asks the agent to do it.
                    await ask(ACP_METHODS.terminalRelease, {
                        sessionId: options.sessionId ?? null,
                        terminalId,
                    }).catch(() => {});
                }
            }
            if (way === 'held' && typeof runHeld === 'function') {
                const answer = await runHeld('run_command', { command, args, ...options });
                return {
                    output: String(answer?.output ?? answer?.text ?? ''),
                    exitCode: Number.isInteger(answer?.exitCode) ? answer.exitCode : null,
                    truncated: Boolean(answer?.truncated),
                };
            }
            if (typeof runLocal === 'function') {
                const answer = await runLocal(command, args, options);
                return {
                    output: String(answer?.output ?? answer?.text ?? ''),
                    exitCode: Number.isInteger(answer?.exitCode) ? answer.exitCode : null,
                    truncated: Boolean(answer?.truncated),
                };
            }
            throw new Error('There is no terminal to run the command.');
        },
    };
}

export { isRecord };
