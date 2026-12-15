/**
 * @file src/tui/cli.js
 * @module tui/cli
 * @purpose The public entry of the graphical ai-serve shell.
 *
 *   A terminal gets the dashboard. A pipe, a redirect, `--json` and `--quiet` keep the
 *   classic worker output, so automation and the bridges of the house do not have to
 *   know about the terminal interface.
 *
 *   `ai-serve agent` without a task is the agent of the terminal: the dashboard opens,
 *   nothing runs, and the operator line takes the first task or command. The shell names
 *   itself — `ai-serve`, not the package the shell was born in — and watches **its own**
 *   worker: the worker belongs to the package.
 *
 * @depends node:child_process, node:module, help, cli/parser, tui/app, tui/worker-client
 * @usedBy bin/ai-serve
 * @exports mainTui
 * @ai.tags tui, cli, entry
 * @ai.hint io
 */

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { HELP, COMMAND_NAMES, SESSION_HELP, SESSION_HINTS } from '../help.js';
import { parseArgv } from '../cli/parser.js';
import { createTuiApp } from '@u2ai/shared/tui-app';
import { WORKER_PATH } from './worker-client.js';

const require = createRequire(import.meta.url);
const pkg = require('../../package.json');

/** The commands of the worker that the shell knows by name. */
const COMMANDS = new Set(COMMAND_NAMES);

/**
 * Run the worker without a graphical interface.
 *
 * The signal of the shell goes to the worker too: the service of the house must not stay
 * alive when the shell that started it is gone.
 * @param {string[]} args
 * @returns {Promise<number>}
 * @ai.hint io
 */
async function runHeadless(args) {
    return await new Promise((resolve) => {
        const child = spawn(process.execPath, [WORKER_PATH, ...args], {
            cwd: process.cwd(),
            env: process.env,
            stdio: 'inherit',
            windowsHide: true,
        });
        const stop = () => {
            if (!child.killed) child.kill('SIGTERM');
        };
        process.on('SIGINT', stop);
        process.on('SIGTERM', stop);
        child.on('error', () => resolve(1));
        child.on('exit', (code, signal) => {
            process.off('SIGINT', stop);
            process.off('SIGTERM', stop);
            resolve(signal ? 130 : Number(code ?? 1));
        });
    });
}

/**
 * The public entry of the graphical shell.
 * @param {string[]} argv
 * @returns {Promise<number>}
 * @exports
 * @ai.hint io
 */
export async function mainTui(argv = []) {
    const args = Array.isArray(argv) ? argv.map(String) : [];
    const parsed = parseArgv(args);

    if (parsed.flags.version || parsed.flags.v) {
        process.stdout.write(`${pkg.version}\n`);
        return 0;
    }
    if (parsed.flags.help || parsed.flags.h) {
        process.stdout.write(`${HELP}\n`);
        return 0;
    }

    // The ACP agent talks over stdio: the stdout of the process belongs to the protocol.
    // So the command never goes through the graphical shell — and never through the
    // worker: the worker owns the ordinary stdout and stderr, and it would break the
    // framing of the protocol. The agent runs in **this** process.
    if (String(parsed.command ?? '') === 'acp') {
        const { main } = await import('../cli.js');
        return await main(args);
    }

    const headless = Boolean(parsed.flags.json || parsed.flags.quiet || parsed.flags.headless)
        || !process.stdin.isTTY
        || !process.stdout.isTTY;
    if (headless) {
        const workerArgs = args.filter((item) => item !== '--headless');
        return await runHeadless(workerArgs);
    }

    let terminalKit;
    try {
        terminalKit = await import('terminal-kit');
    } catch (error) {
        process.stderr.write(`ai-serve: terminal-kit is not available: ${error?.message ?? error}\n`);
        return 1;
    }
    const kit = terminalKit.default ?? terminalKit;
    const term = kit.terminal;

    const known = COMMANDS.has(String(parsed.command ?? ''));
    const command = known ? String(parsed.command) : 'serve';
    const task = known ? parsed.positionals.join(' ') : [parsed.command, ...parsed.positionals].filter(Boolean).join(' ');
    // The agent without a task waits for the operator: the dashboard is the dialog, and
    // the operator line says so.
    const session = command === 'agent' && !task.trim();
    const app = createTuiApp({
        term,
        args,
        command,
        task: session ? `agent · ${process.cwd()}` : task,
        cwd: process.cwd(),
        env: process.env,
        ascii: Boolean(parsed.flags.ascii),
        name: 'ai-serve',
        // **The worker of the shell belongs to the package.** The shell of the house is
        // shared, and the worker it watches is the one of ai-serve.
        worker: WORKER_PATH,
        ...(session
            ? { pane: 'dialog', hints: SESSION_HINTS, help: SESSION_HELP, steerNotice: 'Taken when the run ends' }
            : {}),
    });
    const result = await app.run();
    for (const item of result.outputs ?? []) {
        process.stdout.write(`${item.line}\n`);
    }
    if (result.code !== 0) {
        process.stderr.write(`ai-serve: the worker exited with code ${result.code}\n`);
    }
    return result.code;
}
