/**
 * @file src/acp/tools.js
 * @module acp/tools
 * @purpose The tools of the Agent Client Protocol: the catalogue of them and the call of
 *          one.
 *
 *   The catalogue of a session is the catalogue of its system — the tools of the server,
 *   the tools of the webdev, the tools of the images — plus the tools that came from
 *   outside: the servers of MCP, that the client named in `session/new`, and the tools of
 *   the clients of the bus, that the editor published.
 *
 *   The call of a tool is the business of the **profile**: the system knows how to run its
 *   own tools. This module knows only the shape of the protocol: how a tool of the
 *   catalogue is described, and where the answer of it goes.
 *
 *   Three things belong to the protocol and not to the system:
 *
 *   1. the **file system of the client**: when the client announced `fs.readTextFile`, the
 *      file is read by the client — the editor has the unsaved buffer, and the model must
 *      see it. The path of the client is absolute and the path of the tools is relative:
 *      the meeting of the two is the business of `acp/paths.js`;
 *   2. the **terminal of the client**: the business of `acp/terminal.js`;
 *   3. the **rights**: the business of `acp/permissions.js`.
 *
 * @depends acp/protocol, acp/paths
 * @usedBy acp/server, acp/turn
 * @exports acpToolDefinition, acpToolCatalog, acpCallTool
 * @ai.tags acp, tools
 * @ai.hint pure
 */

import { acpKindOf, ACP_METHODS } from '@u2ai/shared/acp-protocol';
import { acpPathToRelative } from '@u2ai/shared/acp-paths';

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The description of a tool in the shape of the protocol.
 *
 * The protocol has no catalogue of tools: the tools are named in the calls themselves.
 * So this description is for the **profile** — it tells the model what the tool does, and
 * the kind of the call, which the editor draws.
 *
 * @param {{ name: string, description?: string, parameters?: object, category?: string }} tool
 * @returns {object}
 * @exports
 * @ai.hint pure
 */
export function acpToolDefinition(tool) {
    const name = String(tool?.name ?? '');
    return {
        name,
        description: typeof tool?.description === 'string' ? tool.description : '',
        parameters: isRecord(tool?.parameters) ? tool.parameters : { type: 'object', properties: {} },
        category: typeof tool?.category === 'string' ? tool.category : null,
        kind: acpKindOf(tool?.category),
    };
}

/**
 * The catalogue of a session: its tools and the tools that came from outside.
 *
 * @param {object[]} own the tools of the system
 * @param {object[]} [external] the tools of the outside: MCP-серверы и клиенты шины
 * @returns {object[]}
 * @exports
 * @ai.hint pure
 */
export function acpToolCatalog(own = [], external = []) {
    const out = [];
    const seen = new Set();
    for (const tool of [...(Array.isArray(own) ? own : []), ...(Array.isArray(external) ? external : [])]) {
        const definition = acpToolDefinition(tool);
        if (!definition.name) continue;
        if (seen.has(definition.name)) continue;
        seen.add(definition.name);
        out.push(definition);
    }
    return out;
}

/**
 * Run a tool of the catalogue.
 *
 * The order of the ways matters, and it is the order of the trust:
 *
 * 1. **the file system of the client** — the client announced it, so the client owns the
 *    file: the editor has the unsaved buffer. The call goes **to** the client, and the
 *    answer comes back as the response of that call;
 * 2. **the tools of the outside** — the MCP-серверы and the clients of the bus;
 * 3. **the tools of the system** — the own tools of the profile.
 *
 * @param {{ name: string, arguments?: object }} call the call of the model
 * @param {{ profile: object, root: string, hasCapability?: Function, proxy?: object|null,
 *           sessionId?: string|null, ask?: Function|null }} context
 *   `ask` — запрос к клиенту: `async (method, params) => {}`.
 * @returns {Promise<{ ok: boolean, output: string, summary: string, changes: object[], error: string|null }>}
 * @exports
 * @ai.hint io
 */
export async function acpCallTool(call, {
    profile,
    root,
    hasCapability = () => false,
    proxy = null,
    sessionId = null,
    ask = null,
} = {}) {
    const name = String(call?.name ?? '');
    const args = isRecord(call?.arguments) ? call.arguments : {};

    // 1. The file system of the client: the editor has the unsaved buffer.
    if (name === 'read_file' && hasCapability('fs.readTextFile') && typeof ask === 'function') {
        try {
            const asked = String(args.path ?? '');
            const relative = acpPathToRelative(root, asked);
            const answer = await ask(ACP_METHODS.fsReadTextFile, {
                sessionId,
                path: asked,
                ...(Number.isInteger(args.start_line) ? { line: args.start_line } : {}),
            });
            const content = String(answer?.content ?? '');
            return {
                ok: true,
                output: content,
                summary: `read ${relative}`,
                changes: [],
                error: null,
            };
        } catch (error) {
            return { ok: false, output: '', summary: '', changes: [], error: error?.message ?? String(error) };
        }
    }
    if (name === 'write_file' && hasCapability('fs.writeTextFile') && typeof ask === 'function') {
        try {
            const asked = String(args.path ?? '');
            const relative = acpPathToRelative(root, asked);
            await ask(ACP_METHODS.fsWriteTextFile, {
                sessionId,
                path: asked,
                content: String(args.content ?? ''),
            });
            return {
                ok: true,
                output: `The file ${relative} is written.`,
                summary: `wrote ${relative}`,
                changes: [{ op: 'write', path: relative }],
                error: null,
            };
        } catch (error) {
            return { ok: false, output: '', summary: '', changes: [], error: error?.message ?? String(error) };
        }
    }

    // 2. The tools of the outside: the MCP-серверы and the clients of the bus.
    if (proxy && typeof proxy.has === 'function' && proxy.has(name)) {
        const answer = await proxy.call(name, args);
        return {
            ok: answer?.ok !== false,
            output: typeof answer?.text === 'string' ? answer.text : '',
            summary: typeof answer?.summary === 'string' ? answer.summary : '',
            changes: Array.isArray(answer?.changes) ? answer.changes : [],
            error: answer?.error ?? null,
        };
    }

    // 3. The tools of the system: the profile knows how to run its own.
    const answer = await profile.call(call, { root, args });
    return {
        ok: answer?.ok !== false,
        output: typeof answer?.output === 'string' ? answer.output : '',
        summary: typeof answer?.summary === 'string' ? answer.summary : '',
        changes: Array.isArray(answer?.changes) ? answer.changes : [],
        error: answer?.error ?? null,
    };
}
