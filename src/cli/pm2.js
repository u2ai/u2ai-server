/**
 * @file src/cli/pm2.js
 * @module cli/pm2
 * @purpose The `pm2` command: the server as a service of the machine, kept alive by PM2.
 *
 *   The server runs while its process runs, and an editor that starts it keeps it only
 *   while the editor is open. A machine that should answer at any time — the Windows
 *   machine the agent lives on, reached from a Linux window over SSH — needs the server to
 *   be a service: PM2 starts it, restarts it when it falls, keeps its logs.
 *
 *   The command is a thin hand to PM2: the name of the process, the entry of the server,
 *   the working directory, the interpreter of this very Node.js, and the arguments of
 *   `serve`. **No npm is involved**: PM2 starts `bin/ai-serve.js` with node, and the npm
 *   shims of Windows (`ai-serve.cmd`) are not used at all. `pm2 start npm …` is not an
 *   option on Windows — PM2 forks `npm.cmd` as a JavaScript file, and it is a batch file.
 *   A process of PM2 has no terminal, so the server takes the headless path itself. The
 *   record of the running server (`~/.ai-serve/serve.json`) is the same, and the editor
 *   connects to it the way it connects to a server it started.
 *
 *   ```
 *   ai-serve pm2 start --name ai-serve --port 8765 --host 0.0.0.0
 *   ai-serve pm2 status
 *   ai-serve pm2 ecosystem        # writes ~/.ai-serve/ecosystem.config.cjs
 *   ```
 *
 * @depends node:fs/promises, node:path, node:url, tools/terminal, config/paths
 * @usedBy cli
 * @exports PM2_ACTIONS, commandPm2
 * @ai.tags cli, pm2, daemon, service
 * @ai.hint io
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProgram } from '../tools/terminal.js';
import { defaultHome } from '../config/paths.js';

/** The entry of the server, the one the shims of the package start. */
const ENTRY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'ai-serve.js');

/** What the command may do. */
export const PM2_ACTIONS = Object.freeze(['start', 'stop', 'restart', 'status', 'logs', 'delete', 'save', 'ecosystem']);

/**
 * The flags of Node.js the process of the server gets.
 *
 * The shims of the package add `--experimental-vfs` when the Node.js has it; the same
 * flag goes here, and only when this very Node.js accepts it — a flag that is not known
 * stops the process before it starts.
 *
 * @returns {string[]}
 */
function nodeArgs() {
    const args = [];
    if (process.allowedNodeEnvironmentFlags?.has?.('--experimental-vfs')) args.push('--experimental-vfs');
    return args;
}

/**
 * The arguments of `serve` the process gets: the port and the address, when they are named.
 * @param {object} opts
 * @returns {string[]}
 */
function serveArgs(opts) {
    const args = ['serve', '--headless'];
    if (opts.port != null && String(opts.port).trim() !== '') args.push('--port', String(opts.port));
    if (opts.host != null && String(opts.host).trim() !== '') args.push('--host', String(opts.host));
    if (opts.configPath) args.push('--config', String(opts.configPath));
    // A fixed token keeps the settings of an editor on another machine valid across the
    // restarts of the service.
    if (opts.token != null && String(opts.token).trim() !== '') args.push('--token', String(opts.token).trim());
    return args;
}

/**
 * The text of an ecosystem file for PM2.
 * @param {{ name: string, cwd: string, args: string[], flags: string[] }} options
 * @returns {string}
 */
function ecosystemText({ name, cwd, args, flags }) {
    const quote = (value) => JSON.stringify(String(value));
    return [
        '// The server of the house as a service of the machine. Written by `ai-serve pm2 ecosystem`.',
        '// Start it with: pm2 start ~/.ai-serve/ecosystem.config.cjs && pm2 save',
        'module.exports = {',
        '    apps: [{',
        `        name: ${quote(name)},`,
        `        script: ${quote(ENTRY)},`,
        `        cwd: ${quote(cwd)},`,
        `        interpreter: ${quote(process.execPath)},`,
        `        node_args: ${quote(flags.join(' '))},`,
        `        args: [${args.map(quote).join(', ')}],`,
        '        autorestart: true,',
        "        max_memory_restart: '1G',",
        '    }],',
        '};',
        '',
    ].join('\n');
}

/**
 * The `pm2` command.
 *
 * @param {object} opts the options of the CLI
 * @param {{ ok: number, failure: number, usage: number }} exit the exit codes
 * @returns {Promise<number>}
 * @exports
 * @ai.hint io
 */
export async function commandPm2(opts, exit = { ok: 0, failure: 1, usage: 2 }) {
    const action = String(opts.positionals?.[0] ?? opts.task ?? 'status').trim();
    if (!PM2_ACTIONS.includes(action)) {
        console.error(`Unknown action: ${action}. The actions: ${PM2_ACTIONS.join(', ')}.`);
        return exit.usage;
    }
    const name = String(opts.name ?? 'ai-serve').trim() || 'ai-serve';
    const cwd = opts.cwd ? path.resolve(opts.cwd) : process.cwd();
    const flags = nodeArgs();
    const args = serveArgs(opts);

    if (action === 'ecosystem') {
        const home = defaultHome(process.env);
        const file = path.join(home, 'ecosystem.config.cjs');
        await mkdir(home, { recursive: true });
        await writeFile(file, ecosystemText({ name, cwd, args, flags }), 'utf8');
        console.log(`The ecosystem file is written: ${file}`);
        console.log(`Start it with: pm2 start "${file}" && pm2 save`);
        return exit.ok;
    }

    const list = (() => {
        switch (action) {
            case 'start':
                return [
                    'start', ENTRY,
                    '--name', name,
                    '--cwd', cwd,
                    '--interpreter', process.execPath,
                    ...(flags.length ? ['--node-args', flags.join(' ')] : []),
                    '--', ...args,
                ];
            case 'stop':
            case 'restart':
            case 'delete':
                return [action, name];
            case 'logs':
                return ['logs', name, '--lines', '200', '--nostream'];
            case 'save':
                return ['save'];
            default:
                return ['describe', name];
        }
    })();

    // The command is printed before it runs: the user has to see that PM2 starts the
    // **entry of the package with node**, and not an npm shim. `pm2 start npm` cannot
    // work on Windows — PM2 forks `npm.cmd` as a JavaScript file and it is a batch file.
    console.log(`pm2 ${list.join(' ')}`);
    const out = await runProgram({ file: 'pm2', args: list, cwd: process.cwd(), timeoutMs: 120_000, maxOutputBytes: 512 * 1024 });
    if (out.error) {
        console.error(out.error.includes('ENOENT')
            ? 'pm2 does not answer in the PATH of this machine: install PM2 the way this machine installs its programs, and make sure `pm2` runs in a terminal.'
            : out.error);
        return exit.failure;
    }
    if (out.stdout) console.log(out.stdout);
    if (out.stderr) console.error(out.stderr);
    if (action === 'start' && out.exitCode === 0) {
        console.log(`The server is a service of PM2 now (${name}): node ${ENTRY} ${args.join(' ')}.`);
        console.log('Its address is in ~/.ai-serve/serve.json; `ai-serve status` prints it with the token.');
    }
    return out.exitCode === 0 ? exit.ok : exit.failure;
}
