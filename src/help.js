/**
 * @file src/help.js
 * @module help
 * @purpose The help text of the CLI. English, because the CLI speaks to every project.
 * @exports HELP, COMMAND_NAMES, SESSION_PROMPT, SESSION_HINTS, SESSION_HELP, SESSION_GUIDE
 * @ai.hint keep
 */

/** The commands the CLI answers to. */
export const COMMAND_NAMES = Object.freeze([
    'serve',
    'mcp',
    'acp',
    'tools',
    'skills',
    'agent',
    'complete',
    'services',
    'config',
    'doctor',
    'status',
    'pm2',
    'stop',
]);

/**
 * The words of the agent of the terminal — `ai-serve agent` without a task.
 *
 * The session waits for the operator, and the operator line of the dashboard is where the
 * waiting shows. The words live with the help of the CLI: the shell of the service reads
 * them without loading the agent, and the session itself reads the same words.
 */

/** The question of the session that waits: the operator line is the next task. */
export const SESSION_PROMPT = 'The agent waits for a task';

/** The row above the operator line of the shell. */
export const SESSION_HINTS = 'text: a task · /mode · /model · /approve · /new · /help · Ctrl+C: stop the run · /quit';

/** The answer of the shell to `/help`: the notice of the dashboard is one row. */
export const SESSION_HELP = 'text: the next task · /mode <ask|plan|code|auto|chat> · /model <id> · /approve <ask|read|write|all> · /new: a new dialog · /quit';

/** The words of the session in the ordinary log of the worker, where the rows are many. */
export const SESSION_GUIDE = [
    'The agent of the terminal. Nothing runs until a line is typed.',
    '  text              the next task of the agent; a line typed while the agent works is taken when the run ends',
    '  /mode <id>        ask | plan | code | auto | chat — the tools of the agent and its budget of the turns',
    '  /model <id>       the model of the next runs; "default" is the model of the house',
    '  /approve <mode>   ask | read | write | all — how much is asked before a tool runs',
    '  /new              a new dialog: the agent forgets the questions and the answers of the old one',
    '  /help, /quit      the commands; Ctrl+C stops the run that is going on, and leaves at an empty line',
    'A question of the rights is answered with: yes | no | always | abort.',
].join('\n');

/**
 * The help text.
 * @type {string}
 * @exports
 * @ai.hint pure
 */
export const HELP = `ai-serve — an MCP server with tools, a bus for editor extensions, and a completion bridge.

Usage:
  ai-serve <command> [options]

Interface:
  In a terminal, ai-serve opens the graphical dashboard of the house: the commands of the
  service, the addresses it listens on, the live log of the runs and the operator line. The
  internal worker is ai-serve-worker; it owns the ordinary stdout and stderr and talks to
  the shell over a versioned IPC protocol.

  ai-serve agent without a task opens the dashboard as the agent of the terminal: nothing
  runs until a task or a command is typed at the operator line. The left pane is the
  dialog, the right pane is the live log of the tools.

  A pipe, a redirect, --json, --quiet and --headless use the worker directly. The machine
  output stays the same: --json prints one json object per line on stdout.

Commands:
  serve                Run the bus, the HTTP bridge and the MCP server. Writes serve.json.
  mcp                  Run the MCP server only: stdio by default, HTTP with --http.
  acp                  Run the Agent Client Protocol agent: stdio, for an editor.
                        The editor starts this command and speaks ACP over stdin/stdout;
                        the tools of the editor reach the model through it.
  tools                List the tools of the package (name, category, risk).
  skills               List the installed Agent Skills of the project and the user.
  agent <task>         Run a one-off task as an AI agent.
                        Without a task, in a terminal: the agent of the terminal. It waits
                        for the first task or command at the operator line (/help there
                        lists them), and every task is a run of the agent behind the bus.
  complete             Print a one-off completion for a file and a line.
                       Use --file <path> and --line <n> (1-based).
  services             List the external services (ai-serve and MCP) and their state.
                       'services add <name> --url <url>' registers a service in config.json,
                       'services add-mcp <name> --command <cmd>' an MCP server in mcp.json,
                       'services add-mcp --preset <id> --set <key>=<value>' a ready one
                       (WordPress, Figma, the browser), 'services presets' lists them,
                       'services remove <name>' takes one away.
  config               Print the resolved configuration.
  doctor               Check the environment: Node, config, keys, port, services.
  status               Print the running server: its address and its token. An editor
                       on another machine needs both (vext.agent.host, vext.agent.token).
  pm2 <action>         Run the server as a service of the machine with PM2:
                       start | stop | restart | status | logs | delete | save | ecosystem.
                       'start' takes --name, --port, --host and --cwd; 'ecosystem' writes
                       ~/.ai-serve/ecosystem.config.cjs for 'pm2 start' and 'pm2 save'.
  stop                 Stop the background programs of the machine: the external MCP
                       servers that live in the background and outlive the server that
                       started them. The record of them is in ~/.ai-serve/background.json.

Options:
      --port <n>       The port to listen on (default: a free port).
      --host <addr>    The interface to listen on (default: 127.0.0.1; 0.0.0.0 lets
                       another machine — a Linux window over SSH — reach the server).
      --name <name>    The name of the process of PM2 (default: ai-serve).
      --cwd <dir>      The working directory of the task.
      --role <name>    The role of the agent: analyzer, director, executor, tooler, suggester.
  -m, --model <id>      The model of the roles. May be a family of models (family:<name>) or
                        a group of them (group:<name>).
  -f, --file <path>    The file of the completion.
      --line <n>       The line of the completion (1-based).
      --language <id>  The language of the file (for example js, ts, py).
      --url <url>      The address of a service.
      --token <token>  The token of a service. For 'serve': the fixed token of the bus
                       (a new random one at every start by default) — an editor on
                       another machine keeps its settings only with a fixed token.
      --command <cmd>  The command of a service that is started by the package.
      --arg <value>    An argument of the command; the flag may be repeated.
      --http           The MCP server speaks HTTP instead of stdio.
      --stdio          The MCP server speaks stdio (default).
  -c, --config <file>   The config file to use.
      --json           Print the result as JSON.
      --quiet          Only the result of the run.
      --headless       The worker without the graphical shell.
      --ascii          The symbols of the terminal without the unicode ones.
  -h, --help           Print this text.
  -v, --version        Print the version.

The home directory is ~/.ai-serve: config.json, mcp.json, skills/, logs/, tmp/.
The house of a project is .ai/: tmp/, assets/, logs/, manifest.json.
The environment prefix is AI_SERVE_*; OPENAI_* and AI_MODEL are read as well.
`;
