/**
 * @file src/acp/proxy.js
 * @module acp/proxy
 * @purpose The MCP servers of the session: the ones the client named in `session/new`.
 *
 *   The protocol says it plainly: the client passes the MCP servers of the user to the
 *   agent in `session/new`, and the agent connects to them directly. That is the **door**
 *   of the house to the tools of the world: the editor knows what tools the user has, and
 *   the agent does not have to know.
 *
 *   So this module does one thing: it turns a list of **connections** into a **proxy** —
 *   the flat list of the tools and the way to call them. The tools of the server keep
 *   their names; the tools of an outside server get the prefix of its name, so two servers
 *   may have a tool with the same name and the call still goes to the right one.
 *
 *   The module is common to every package of the house and it is vendored byte for byte,
 *   so it must not depend on the MCP client of any one package: the connections come
 *   from **outside**. The server passes its own (`createToolProxy`), the webdev passes
 *   its own (`connectMcpServers`), the images — its.
 *
 *   Two rules:
 *
 *   - a server that does not come up is a **warning**, not a crash: the session lives with
 *     the tools it has;
 *   - the secrets of the client — the `env` and the `headers` of a server — never go into
 *     an update, an error, a log or a name of a tool. The protocol asks for it, and a
 *     secret in an error is a secret in the world.
 *
 * @depends nothing
 * @usedBy acp/server, cli
 * @exports acpMcpEntries, acpSafeServerName, acpProxyFromConnections, acpMcpToolName
 * @ai.tags acp, mcp, proxy
 * @ai.hint io
 */

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The name of a server, safe to show.
 *
 * The name goes into the name of a tool, and a tool name goes into the prompt of the
 * model. So the name is cut down to the letters and the digits: a name with a secret in it
 * must not carry the secret into the prompt.
 *
 * @param {unknown} value
 * @param {number} [index]
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function acpSafeServerName(value, index = 0) {
    const raw = typeof value === 'string' ? value.trim() : '';
    const safe = raw.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
    return safe || `server${index + 1}`;
}

/**
 * The name of a tool of an outside server.
 *
 * The name carries the name of the server: two servers may have a tool with the same
 * name, and the call must go to the right one.
 *
 * @param {string} server
 * @param {string} tool
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function acpMcpToolName(server, tool) {
    return `${acpSafeServerName(server)}__${String(tool ?? '')}`;
}

/**
 * The servers of the client in the shape, which every MCP client of the house understands.
 *
 * The client may name a server in two ways: the old one, with `command` and `args`, and
 * the new one, with `type: "http"` and `url`. Both become the same entry.
 *
 * @param {object[]} servers the servers of the client
 * @returns {object[]} the entries of the proxy
 * @exports
 * @ai.hint pure
 */
export function acpMcpEntries(servers) {
    const list = Array.isArray(servers) ? servers : [];
    const out = [];
    for (const [index, server] of list.entries()) {
        if (!isRecord(server)) continue;
        const name = acpSafeServerName(server.name, index);
        const url = typeof server.url === 'string' && server.url.trim() ? server.url.trim() : null;
        const command = typeof server.command === 'string' && server.command.trim() ? server.command.trim() : null;
        if (!url && !command) continue;
        // The headers of an HTTP-сервера: только имя и значение.
        const headers = {};
        for (const header of Array.isArray(server.headers) ? server.headers : []) {
            if (!isRecord(header)) continue;
            const key = typeof header.name === 'string' ? header.name.trim() : '';
            if (!key) continue;
            headers[key] = String(header.value ?? '');
        }
        // The env of a stdio-сервера: тот же список, что у MCP, — имя и значение.
        const env = {};
        for (const item of Array.isArray(server.env) ? server.env : []) {
            if (!isRecord(item)) continue;
            const key = typeof item.name === 'string' ? item.name.trim() : '';
            if (!key) continue;
            env[key] = String(item.value ?? '');
        }
        out.push({
            name,
            ...(url
                ? { url, headers }
                : { command, args: Array.isArray(server.args) ? server.args.map(String) : [], env }),
            enabled: server.enabled !== false,
            timeoutMs: Number.isSafeInteger(server.timeoutMs) && server.timeoutMs > 0 ? server.timeoutMs : 60_000,
        });
    }
    return out;
}

/**
 * The text of the answer of an MCP tool.
 *
 * @param {unknown} answer
 * @returns {string}
 * @ai.hint pure
 */
function toolResultText(answer) {
    const content = Array.isArray(answer?.content) ? answer.content : [];
    const parts = content.map((item) => (typeof item?.text === 'string' ? item.text : '')).filter(Boolean);
    if (parts.length) return parts.join('\n');
    if (typeof answer?.text === 'string') return answer.text;
    return JSON.stringify(answer ?? null);
}

/**
 * The proxy of the connections of the servers.
 *
 * The connections are the ones the MCP client of the system made: each of them has a
 * name, a list of the tools and a way to call one. The proxy makes of them a flat list
 * with the prefix of the сервера and a way to call a tool by its name.
 *
 * A connection that failed is **skipped**, and the failure is told: the session lives
 * with the tools it has.
 *
 * @param {object[]} connections the connections of the servers
 * @param {{ errors?: object[] }} [options]
 * @returns {{ tools: object[], errors: object[], has: Function, call: Function, close: Function }}
 * @exports
 * @ai.hint io
 */
export function acpProxyFromConnections(connections, { errors = [] } = {}) {
    const list = Array.isArray(connections) ? connections : [];
    const owners = new Map();
    const tools = [];
    const failed = Array.isArray(errors) ? [...errors] : [];

    for (const connection of list) {
        if (!isRecord(connection)) continue;
        if (connection.error) {
            failed.push({ name: String(connection.name ?? 'server'), message: String(connection.error) });
            continue;
        }
        const server = acpSafeServerName(connection.name);
        for (const tool of Array.isArray(connection.tools) ? connection.tools : []) {
            if (!isRecord(tool)) continue;
            const name = typeof tool.name === 'string' ? tool.name.trim() : '';
            if (!name) continue;
            const full = acpMcpToolName(server, name);
            owners.set(full, { connection, tool: name });
            tools.push({
                name: full,
                description: typeof tool.description === 'string' && tool.description.trim()
                    ? tool.description
                    : `The tool ${name} of the server ${server}.`,
                parameters: isRecord(tool.inputSchema)
                    ? tool.inputSchema
                    : isRecord(tool.parameters) ? tool.parameters : { type: 'object', properties: {} },
                server,
                tool: name,
            });
        }
    }

    return {
        tools,
        errors: failed,
        /**
         * Whether the proxy owns a tool of that name.
         * @param {string} name
         * @returns {boolean}
         * @ai.hint pure
         */
        has(name) {
            return owners.has(String(name));
        },
        /**
         * Call a tool of the proxy.
         * @param {string} name
         * @param {object} [args]
         * @returns {Promise<{ ok: boolean, text: string, error: string|null }>}
         * @ai.hint io
         */
        async call(name, args = {}) {
            const owner = owners.get(String(name));
            if (!owner) {
                const message = `There is no external tool named ${name}.`;
                return { ok: false, text: message, error: message };
            }
            try {
                // The connection may answer the call itself or hold a client that does.
                const answer = typeof owner.connection.call === 'function'
                    ? await owner.connection.call(owner.tool, args ?? {})
                    : await owner.connection.client?.callTool?.(owner.tool, args ?? {});
                const text = toolResultText(answer);
                const failedCall = answer?.isError === true;
                return { ok: !failedCall, text, error: failedCall ? text : null };
            } catch (error) {
                const message = error?.message ?? String(error);
                return { ok: false, text: message, error: message };
            }
        },
        /**
         * Close every connection of the proxy.
         * @returns {Promise<void>}
         * @ai.hint io
         */
        async close() {
            for (const connection of list) {
                if (!isRecord(connection)) continue;
                try {
                    await connection.close?.();
                } catch { /* the connection is gone */ }
            }
        },
    };
}
