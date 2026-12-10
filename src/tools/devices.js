/**
 * @file src/tools/devices.js
 * @module tools/devices
 * @purpose The devices of the machine: a browser with the debugging port, and a process that
 *          lives after the run.
 *
 *   Two things the house cannot do with the tools of the filesystem and the terminal.
 *
 *   **The browser with the port.** Every Chromium browser takes `--remote-debugging-port`,
 *   and the port opens the protocol of the DevTools: the console of the page, the network,
 *   the DOM, the screenshot — and the DevTools MCP attaches to it by the address. The
 *   browser of the house is the browser of the user (Ego), so the page is the page the user
 *   sees: the logins, the extensions, the window.
 *
 *   **The process that lives.** A command that never ends must not be run in the foreground
 *   of the terminal: the agent waits for it, and the budget of the turns is gone before the
 *   program has said anything. So the long processes go to pm2 (the manager: the logs, the
 *   restart, the list) or to psmux (the multiplexer: the session, the attach), and the
 *   answer says how to see them.
 *
 *   The port of the browser is **9222**, and 9223 when 9222 is taken — the port is in the
 *   answer, because the tools of the protocol need the address and a guess costs a round
 *   trip and an error.
 *
 * @depends node:path, node:net, node:child_process, node:fs/promises
 * @usedBy tools/tools
 * @exports freeDebugPort, portIsBusy, openBrowser, runBackground, browserArgs
 * @ai.tags browser, processes, ports
 * @ai.hint io
 * @changed 2026-12-10 Браузер с портом отладки и процессы, которые живут дольше прогона.
 */

import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp } from 'node:fs/promises';
import os from 'node:os';

import { runProgram } from './terminal.js';
import { findEgo, findChromium } from './browser.js';

/** The first port of the debugging of the browser. */
export const DEBUG_PORT = 9222;

/** How many ports the search of a free one walks through. */
const PORT_TRIES = 8;

/**
 * Is the port of the loopback taken?
 *
 * The question is asked by the connection itself: a browser with the debugging port
 * answers on it, and a port that answers is a port that is taken.
 *
 * @param {number} port
 * @param {number} [timeoutMs]
 * @returns {Promise<boolean>}
 * @ai.hint io
 */
export function portIsBusy(port, timeoutMs = 900) {
    return new Promise((resolve) => {
        const socket = new net.Socket();
        let settled = false;
        const finish = (busy) => {
            if (settled) { return; }
            settled = true;
            try { socket.destroy(); } catch { /* the socket is gone */ }
            resolve(busy);
        };
        socket.setTimeout(timeoutMs);
        socket.once('connect', () => finish(true));
        socket.once('timeout', () => finish(false));
        socket.once('error', () => finish(false));
        try {
            socket.connect(Number(port) || 0, '127.0.0.1');
        } catch {
            finish(false);
        }
    });
}

/**
 * The first free port of the debugging of the browser.
 *
 * The port 9222 is the first one, and the search walks forward: 9223, 9224… The port is
 * never guessed by the caller — the answer of the house names the port it opened.
 *
 * @param {number} [start]
 * @param {number} [tries]
 * @returns {Promise<number>}
 * @ai.hint io
 */
export async function freeDebugPort(start = DEBUG_PORT, tries = PORT_TRIES) {
    for (let offset = 0; offset < Math.max(1, tries); offset += 1) {
        const port = Number(start) + offset;
        if (port > 65535) break;
        if (!(await portIsBusy(port))) { return port; }
    }
    return Number(start);
}

/**
 * The arguments of a browser with the debugging port.
 *
 * The profile is the profile of the house: the browser keeps its state between the runs,
 * so the logins of the user stay. The first run of the profile asks two questions of the
 * browser — they are answered once and never again.
 *
 * @param {{ port: number, userDataDir: string, url: string }} options
 * @returns {string[]}
 * @exports
 * @ai.hint pure
 */
export function browserArgs({ port, userDataDir, url }) {
    return [
        `--remote-debugging-port=${Math.round(Number(port) || DEBUG_PORT)}`,
        `--user-data-dir=${userDataDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--disable-sync',
        '--disable-component-update',
        '--restore-last-session',
        url,
    ];
}

/**
 * Open a page in a real browser with the debugging port open.
 *
 * The browser is **detached**: it lives after the tool returns, because the point of it is
 * to be there for the next call — the DevTools MCP, the screenshot, the agent itself.
 *
 * @param {{ url?: string, port?: number, executable?: string|null, profileDir?: string|null,
 *   env?: object, platform?: string }} [options]
 * @returns {Promise<{ ok: boolean, port: number, url: string, executable: string,
 *   engine: string, pid: number|null, profile: string, text: string }>}
 * @ai.hint io
 */
export async function openBrowser({
    url = 'about:blank',
    port = DEBUG_PORT,
    executable = null,
    profileDir = null,
    env = process.env,
    platform = process.platform,
} = {}) {
    const wanted = String(url ?? 'about:blank').trim() || 'about:blank';
    const chosen = executable
        ? { engine: /ego/i.test(path.basename(executable)) ? 'ego' : 'chrome', executable }
        : await (async () => {
            const ego = await findEgo({ env });
            if (ego) { return { engine: 'ego', executable: ego }; }
            const chrome = await findChromium({ env, platform });
            if (chrome) { return { engine: 'chrome', executable: chrome }; }
            return null;
        })();
    if (!chosen) {
        return {
            ok: false,
            port: 0,
            url: wanted,
            executable: '',
            engine: '',
            pid: null,
            profile: '',
            text: 'No browser was found. Install Chrome, Edge or Ego Lite, or name the executable.',
        };
    }

    const openPort = await freeDebugPort(port);
    const profile = profileDir
        ? path.resolve(profileDir)
        : await mkdtemp(path.join(os.tmpdir(), 'ai-serve-browser-'));
    await mkdir(profile, { recursive: true }).catch(() => {});

    let child = null;
    try {
        child = spawn(chosen.executable, browserArgs({ port: openPort, userDataDir: profile, url: wanted }), {
            cwd: process.cwd(),
            env,
            detached: true,
            stdio: 'ignore',
            shell: false,
            windowsHide: false,
        });
        child.unref();
    } catch (error) {
        return {
            ok: false,
            port: openPort,
            url: wanted,
            executable: chosen.executable,
            engine: chosen.engine,
            pid: null,
            profile,
            text: `The browser did not start: ${error?.message ?? String(error)}`,
        };
    }

    const lines = [
        `The browser is open: ${wanted}`,
        `engine: ${chosen.engine}`,
        `executable: ${chosen.executable}`,
        `debugging port: ${openPort}`,
        `the protocol: http://127.0.0.1:${openPort}/json/version`,
        `the DevTools MCP by the port: chrome-devtools-mcp --browserUrl http://127.0.0.1:${openPort}`,
        `the profile: ${profile}`,
    ];
    return {
        ok: true,
        port: openPort,
        url: wanted,
        executable: chosen.executable,
        engine: chosen.engine,
        pid: child?.pid ?? null,
        profile,
        text: lines.join('\n'),
    };
}

/**
 * Did the program finish well?
 *
 * The answer of the terminal carries the code of the exit and not a flag: the program that
 * was killed by the timeout has a code of its own, and it is not a success.
 * @param {object|null} answer
 * @returns {boolean}
 * @ai.hint pure
 */
function isFine(answer) {
    return Boolean(answer) && answer.exitCode === 0 && !answer.timedOut && !answer.cancelled;
}

/**
 * Start a process that lives after the run.
 *
 * The manager of the processes is pm2 when it is on the machine: it keeps the logs, it
 * restarts the process that died, and it lists them. The multiplexer psmux is the second
 * choice: the session may be attached to and detached from. When neither is there the
 * process is simply detached, and it lives until the machine stops.
 *
 * @param {{ command: string, args?: string[], name?: string, cwd?: string, env?: object,
 *   timeoutMs?: number }} options
 * @returns {Promise<{ ok: boolean, how: string, name: string, text: string }>}
 * @ai.hint io
 */
export async function runBackground({ command, args = [], name = '', cwd = process.cwd(), env = process.env, timeoutMs = 20_000 } = {}) {
    const program = String(command ?? '').trim();
    if (!program) {
        return { ok: false, how: 'none', name: '', text: 'The background process needs a program.' };
    }
    const list = (Array.isArray(args) ? args : []).map(String);
    const label = String(name ?? '').trim() || path.basename(program).replace(/\.[^.]+$/, '') || 'house';

    // pm2: the manager of the processes. It is the first choice — the logs and the list
    // are worth more than the simplicity of the multiplexer.
    const pm2 = await runProgram({ file: 'pm2', args: ['--version'], cwd, env, timeoutMs: 10_000 });
    if (isFine(pm2)) {
        const result = await runProgram({
            file: 'pm2',
            args: ['start', program, '--name', label, '--', ...list],
            cwd,
            env,
            timeoutMs,
        });
        if (isFine(result)) {
            return {
                ok: true,
                how: 'pm2',
                name: label,
                text: [
                    `The process is running in the background: ${label}`,
                    `the logs: pm2 logs ${label}`,
                    `the list: pm2 list`,
                    `to stop it: pm2 stop ${label}`,
                ].join('\n'),
            };
        }
        return {
            ok: false,
            how: 'pm2',
            name: label,
            text: `pm2 did not start the process: ${(result?.stderr || result?.stdout || '').trim() || 'unknown error'}`,
        };
    }

    // psmux: the multiplexer. The session survives the death of the client.
    const psmux = await runProgram({ file: 'psmux', args: ['--version'], cwd, env, timeoutMs: 10_000 });
    if (isFine(psmux)) {
        const result = await runProgram({
            file: 'psmux',
            args: ['new', '-s', label, '-d', '--', program, ...list],
            cwd,
            env,
            timeoutMs,
        });
        if (isFine(result)) {
            return {
                ok: true,
                how: 'psmux',
                name: label,
                text: [
                    `The process is running in the background: ${label}`,
                    `the sessions: psmux ls`,
                    `to see it: psmux attach -t ${label}`,
                    `to stop it: psmux kill-session -t ${label}`,
                ].join('\n'),
            };
        }
    }

    // Nothing manages the process: it is detached, and it lives until the machine stops.
    try {
        const child = spawn(program, list, {
            cwd,
            env,
            detached: true,
            stdio: 'ignore',
            shell: false,
            windowsHide: true,
        });
        child.unref();
        return {
            ok: true,
            how: 'detached',
            name: label,
            text: [
                `The process is detached: ${label}`,
                `pid: ${child?.pid ?? 'unknown'}`,
                'Neither pm2 nor psmux is on the machine: the process lives until the machine stops, and nobody keeps its logs.',
            ].join('\n'),
        };
    } catch (error) {
        return {
            ok: false,
            how: 'none',
            name: label,
            text: `The process did not start: ${error?.message ?? String(error)}`,
        };
    }
}
