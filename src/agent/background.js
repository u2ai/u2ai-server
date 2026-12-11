/**
 * @file src/agent/background.js
 * @module agent/background
 * @purpose The programs of the machine that live in the background: the record of them and
 *          the way to stop them.
 *
 *   The external servers of MCP are **services**: a bridge of the memory, the Playground of
 *   WordPress, the tools of the browser. Such a program is not a child of the run — it is a
 *   program of the machine that lives as long as it is useful, and it outlives the server
 *   that started it.
 *
 *   So the house keeps the record of them: the pid of every program it started, and the
 *   moment it started it. The record is what makes the stopping possible — a program that
 *   nobody knows about is a program that nobody stops.
 *
 *   The record lives in the home of the house (`~/.ai-serve/background.json`), so the next
 *   server of the house knows the programs of the previous one.
 *
 * @depends node:path, node:fs/promises
 * @usedBy server/agent, cli
 * @exports BACKGROUND_FILE, backgroundFile, readBackground, writeBackground, rememberBackground,
 *          forgetBackground, stopBackground
 * @ai.tags background, processes, memory
 * @ai.hint io
 * @changed 2026-12-11 Фоновые программы MCP живут дольше сервера: у них есть запись.
 */

import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';

/** The name of the file of the record. */
export const BACKGROUND_FILE = 'background.json';

/**
 * The file of the record of the background programs.
 * @param {string} home the home of the house
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function backgroundFile(home) {
    return path.join(String(home ?? ''), BACKGROUND_FILE);
}

/**
 * Read the record of the background programs.
 *
 * A file that is not there is an empty record, and a file that is broken is an empty
 * record too — a broken record must not stop the house.
 *
 * @param {string} file
 * @returns {Promise<Array<{ name: string, pid: number, command: string, startedAt: string }>>}
 * @exports
 * @ai.hint io
 */
export async function readBackground(file) {
    const raw = await readFile(file, 'utf8').catch(() => null);
    if (raw === null) { return []; }
    try {
        const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
        const list = Array.isArray(parsed) ? parsed : parsed?.programs;
        if (!Array.isArray(list)) { return []; }
        return list.filter((item) => item && Number.isSafeInteger(item.pid) && item.pid > 0);
    } catch {
        return [];
    }
}

/**
 * Write the record of the background programs.
 * @param {string} file
 * @param {Array<object>} programs
 * @returns {Promise<void>}
 * @exports
 * @ai.hint io
 */
export async function writeBackground(file, programs) {
    const list = Array.isArray(programs) ? programs : [];
    await writeFile(file, `${JSON.stringify({ programs: list }, null, 2)}\n`, 'utf8').catch(() => {});
}

/**
 * Remember a background program.
 *
 * The program is remembered by its name: the program of the same server replaces the record
 * of the previous one, so the record does not grow with every run.
 *
 * @param {string} file
 * @param {{ name: string, pid: number, command?: string }} program
 * @returns {Promise<void>}
 * @exports
 * @ai.hint io
 */
export async function rememberBackground(file, program) {
    if (!program?.name || !Number.isSafeInteger(program.pid) || program.pid <= 0) { return; }
    const list = await readBackground(file);
    const next = list.filter((item) => item.name !== program.name);
    next.push({
        name: program.name,
        pid: program.pid,
        command: String(program.command ?? ''),
        startedAt: new Date().toISOString(),
    });
    await writeBackground(file, next);
}

/**
 * Forget a background program.
 * @param {string} file
 * @param {string} name
 * @returns {Promise<void>}
 * @exports
 * @ai.hint io
 */
export async function forgetBackground(file, name) {
    const list = await readBackground(file);
    const next = list.filter((item) => item.name !== name);
    if (next.length === list.length) { return; }
    await writeBackground(file, next);
}

/**
 * Stop the background programs of the record.
 *
 * The tree goes with the program: a program of the machine may be a shim, and the shim has
 * a child of its own.
 *
 * @param {string} file
 * @param {{ kill?: (pid: number) => void, alive?: (pid: number) => boolean }} [options]
 * @returns {Promise<{ stopped: string[], gone: string[], failed: string[] }>}
 * @exports
 * @ai.hint io
 */
export async function stopBackground(file, { kill = null, alive = null } = {}) {
    const list = await readBackground(file);
    const stopped = [];
    const gone = [];
    const failed = [];
    const isAlive = typeof alive === 'function' ? alive : () => true;
    const doKill = typeof kill === 'function' ? kill : () => {};
    for (const item of list) {
        if (!isAlive(item.pid)) {
            gone.push(item.name);
            continue;
        }
        try {
            doKill(item.pid);
            stopped.push(item.name);
        } catch {
            failed.push(item.name);
        }
    }
    await writeBackground(file, []);
    return { stopped, gone, failed };
}
