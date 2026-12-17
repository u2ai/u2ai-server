/**
 * @file src/tools/external.js
 * @module tools/external
 * @purpose The external CLIs of the house: where they live and how they are run.
 *
 *   Some of the work of the house lives in other packages: the pictures are made by
 *   `ai-image` (@u2ai/images), the screens are taken apart by `ai-decompose`
 *   (@u2ai/decomposer), the references are measured by `ai-measure` (@u2ai/measurer). The
 *   server does not reimplement them — it calls them.
 *
 *   The binary is looked for in this order: the variable of the system that names it, the
 *   checkout of the sibling package next to this one, the installed package in
 *   `node_modules`, and the `PATH`. A `.js` entry is run with the same Node that runs
 *   the server; anything else is an executable.
 *
 * @depends node:path, node:fs/promises, node:child_process, node:url
 * @usedBy tools/tools
 * @exports EXTERNAL_CLIS, externalCliCandidates, resolveExternalCli, runExternalCli,
 *          cliPathArgs, cliOutputArg, CLI_BLOCKING
 * @ai.tags tools, external, images
 * @ai.hint io
 */

import path from 'node:path';
import { stat } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** The root of this package: the sibling packages are looked up next to it. */
const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * The external CLIs this server may call.
 *
 * Each entry says what the binary is called, which variable of the system names it, and
 * which package of the house owns it.
 */
export const EXTERNAL_CLIS = Object.freeze({
    'ai': {
        command: 'ai',
        env: 'AI_BIN',
        package: '@u2ai/universal-ai',
        checkout: 'Universal-AI',
        script: path.join('bin', 'ai.js'),
    },
    'ai-webdev': {
        command: 'ai-webdev',
        env: 'AI_WEBDEV_BIN',
        package: '@u2ai/webdev',
        checkout: 'u2ai-webdev',
        script: path.join('bin', 'ai-webdev-worker.js'),
    },
    'ai-image': {
        command: 'ai-image',
        env: 'AI_IMAGE_BIN',
        package: '@u2ai/image',
        checkout: 'u2ai-images',
        script: path.join('bin', 'ai-image.js'),
    },
    'ai-decompose': {
        command: 'ai-decompose',
        env: 'AI_DECOMPOSE_BIN',
        package: '@u2ai/decompose',
        checkout: 'u2ai-decomposer',
        script: path.join('bin', 'ai-decompose.js'),
    },
    'ai-measure': {
        command: 'ai-measure',
        env: 'AI_MEASURE_BIN',
        package: '@u2ai/measure',
        checkout: 'u2ai-measurer',
        script: path.join('bin', 'ai-measure.js'),
    },
});

/**
 * The files that may hold an external CLI, in the order they are tried.
 * @param {keyof typeof EXTERNAL_CLIS} name
 * @param {{ root?: string, env?: object }} [options]
 * @returns {string[]}
 * @exports
 * @ai.hint pure
 */
export function externalCliCandidates(name, { root = PACKAGE_ROOT, env = process.env } = {}) {
    const spec = EXTERNAL_CLIS[name];
    if (!spec) return [];
    const candidates = [];
    if (env[spec.env]) candidates.push(path.resolve(env[spec.env]));
    // The checkout of the sibling package, next to this one or inside it.
    candidates.push(path.join(root, spec.checkout, spec.script));
    candidates.push(path.join(root, '..', spec.checkout, spec.script));
    candidates.push(path.join(root, 'submodules', spec.checkout, spec.script));
    // The installed package.
    candidates.push(path.join(root, 'node_modules', ...spec.package.split('/'), spec.script));
    return [...new Set(candidates)];
}

/**
 * The flags whose value is a file of the run (the same list as the family of the CLIs).
 * @type {ReadonlySet<string>}
 */
const CLI_PATH_FLAGS = new Set(['-i', '--image', '--file', '--input', '--reference', '--out-dir', '--dir']);

/** The flags whose value is where the result is written. */
const CLI_OUTPUT_FLAGS = new Set(['-o', '--out', '--output']);

/** The extensions that make an argument a file of the run. */
const CLI_FILE_EXTENSION = /\.(?:png|jpe?g|webp|gif|svg|avif|bmp|ico|json|jsonl|css|scss|sass|less|html?|jsx?|tsx?|md|txt|ya?ml|toml|xml|csv|woff2?|ttf|eot|zip|tar|gz)$/i;

/**
 * The commands of the family that do not finish on their own: a server, a watcher, a chat.
 * They would hold the run until the timeout and bring nothing.
 */
export const CLI_BLOCKING = /\b(serve|watch|chat|dev|tui|repl|acp)\b/i;

/**
 * The arguments of a command line that name a file of the run.
 *
 * A file is named in three ways: the value of a flag that takes a path, an argument with a
 * separator in it, and an argument with the extension of a file.
 * @param {string[]} args the arguments of the command line
 * @returns {string[]}
 * @exports
 * @ai.hint pure
 */
export function cliPathArgs(args = []) {
    const list = Array.isArray(args) ? args.map(String) : [];
    const out = [];
    let flag = null;
    for (const arg of list) {
        if (flag) {
            if (CLI_PATH_FLAGS.has(flag)) out.push(arg);
            flag = null;
            continue;
        }
        if (arg.startsWith('-')) {
            const [name, value] = arg.split('=', 2);
            if (value !== undefined && CLI_PATH_FLAGS.has(name)) out.push(value);
            else flag = name;
            continue;
        }
        if (/[\\/]/.test(arg) || CLI_FILE_EXTENSION.test(arg)) out.push(arg);
    }
    return out;
}

/**
 * The place where the command writes its result, if it names one.
 * @param {string[]} args the arguments of the command line
 * @returns {string|null}
 * @exports
 * @ai.hint pure
 */
export function cliOutputArg(args = []) {
    const list = Array.isArray(args) ? args.map(String) : [];
    for (let index = 0; index < list.length; index += 1) {
        const arg = list[index];
        if (!arg.startsWith('-')) continue;
        const [name, value] = arg.split('=', 2);
        if (!CLI_OUTPUT_FLAGS.has(name)) continue;
        if (value !== undefined) return value;
        const next = list[index + 1] ?? '';
        return next.startsWith('-') ? null : next;
    }
    return null;
}

/**
 * The `ai-image`/`ai-decompose` executable in the PATH.
 * @param {keyof typeof EXTERNAL_CLIS} name
 * @param {object} env
 * @returns {Promise<{ command: string, args: string[], shell?: boolean }|null>}
 * @ai.hint io
 */
async function findOnPath(name, env) {
    const spec = EXTERNAL_CLIS[name];
    if (!spec) return null;
    const names = process.platform === 'win32'
        ? [`${spec.command}.cmd`, `${spec.command}.exe`, spec.command]
        : [spec.command];
    for (const dir of String(env.PATH ?? '').split(path.delimiter)) {
        if (!dir) continue;
        for (const candidate of names) {
            const full = path.join(dir, candidate);
            if (!await stat(full).then(() => true).catch(() => false)) continue;
            if (process.platform === 'win32' && candidate.endsWith('.cmd')) {
                return { command: full, args: [], shell: true };
            }
            return { command: full, args: [] };
        }
    }
    return null;
}

/**
 * Find the external CLI to delegate to.
 *
 * A `.js` entry is run with the same Node that runs this server; anything else is an
 * executable.
 * @param {keyof typeof EXTERNAL_CLIS} name
 * @param {{ root?: string, env?: object }} [options]
 * @returns {Promise<{ command: string, args: string[], shell?: boolean }|null>} null when it is not installed
 * @exports
 * @ai.hint io
 */
export async function resolveExternalCli(name, { root = PACKAGE_ROOT, env = process.env } = {}) {
    for (const candidate of externalCliCandidates(name, { root, env })) {
        if (!await stat(candidate).then(() => true).catch(() => false)) continue;
        if (candidate.endsWith('.js')) return { command: process.execPath, args: [candidate] };
        if (candidate.endsWith('.cmd')) return { command: candidate, args: [], shell: true };
        return { command: candidate, args: [] };
    }
    return await findOnPath(name, env);
}

/**
 * Run an external CLI and collect its answer.
 *
 * @param {keyof typeof EXTERNAL_CLIS} name
 * @param {string[]} args
 * @param {{ root?: string, env?: object, cwd?: string, timeoutMs?: number }} [options]
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 * @exports
 * @ai.hint io
 */
export async function runExternalCli(name, args, {
    root = PACKAGE_ROOT,
    env = process.env,
    cwd = PACKAGE_ROOT,
    timeoutMs = 600_000,
} = {}) {
    const found = await resolveExternalCli(name, { root, env });
    if (!found) {
        const spec = EXTERNAL_CLIS[name];
        throw new Error(`The external CLI "${name}" is not installed: set ${spec?.env ?? 'the path'} or install ${spec?.package ?? 'the package'}.`);
    }
    return await new Promise((resolve, reject) => {
        const child = spawn(found.command, [...found.args, ...args], {
            cwd,
            env,
            shell: found.shell ?? false,
            windowsHide: true,
        });
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => child.kill(), timeoutMs);
        child.stdout?.on('data', (chunk) => { stdout += String(chunk); });
        child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
        child.on('error', (error) => {
            clearTimeout(timer);
            reject(error);
        });
        child.on('close', (code) => {
            clearTimeout(timer);
            resolve({ code: code ?? 0, stdout, stderr });
        });
    });
}
