/**
 * @file src/acp/protocol.js
 * @module acp/protocol
 * @purpose The constants of the Agent Client Protocol: the version, the methods, the
 *          kinds of a tool call and the reasons a turn may stop.
 *
 *   The Agent Client Protocol is the protocol between an editor and an agent: the editor
 *   sends a prompt, the agent streams its work back and asks the editor for the rights it
 *   needs. It is JSON-RPC 2.0 over stdio — one JSON message per line.
 *
 *   This module holds the **pure** part of the protocol: the names and the shapes. Nothing
 *   here reads a disk or opens a socket, so the module is the same in every package of the
 *   house that speaks ACP — the file is vendored byte for byte, like the other shared
 *   modules.
 *
 *   The version is 1. The second version of the protocol is in preview and it breaks the
 *   first one: the answer of a prompt no longer ends the turn, and the file system of the
 *   client and its terminal are gone. So the house speaks the first version, and the
 *   negotiation of the version lives in one place — here — so the second one may be added
 *   beside it and not instead of it.
 *
 * @depends nothing
 * @usedBy acp/server, acp/turn, acp/tools, acp/permissions, acp/session
 * @exports ACP_PROTOCOL_VERSION, ACP_ERROR, ACP_METHODS, ACP_SESSION_UPDATES, ACP_TOOL_KINDS,
 *          ACP_STOP_REASONS, ACP_PERMISSION_KINDS, ACP_MODE_KINDS, acpKindOf, acpStopReasonOf,
 *          acpPermissionKind, acpText, acpContentBlock, acpToolCallContent
 * @ai.tags acp, protocol, jsonrpc
 * @ai.hint pure
 */

/**
 * Whether a value is a plain object.
 *
 * The helper lives here and not in a shared module: the file is vendored into every
 * package of the house, and a vendored file that needs another vendored file is a file
 * with two copies to keep in step.
 *
 * @param {unknown} value
 * @returns {boolean}
 * @ai.hint pure
 */
function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The version of the protocol the house speaks. */
export const ACP_PROTOCOL_VERSION = 1;

/**
 * The versions the house understands.
 *
 * A client asks for the newest one it knows; the agent answers with the newest one it
 * knows that is not newer than the request. The second version is not in the list: the
 * house does not speak it yet, and it must not pretend that it does.
 */
export const ACP_SUPPORTED_VERSIONS = Object.freeze([1]);

/**
 * The codes of the errors.
 *
 * The first five are the codes of JSON-RPC. The rest are the ones the protocol adds:
 * `-32002` is the answer when the client asks about a session the agent does not know,
 * and `-32800` is the answer when a request was cancelled.
 */
export const ACP_ERROR = Object.freeze({
    parse: -32700,
    invalidRequest: -32600,
    methodNotFound: -32601,
    invalidParams: -32602,
    internal: -32603,
    unknownSession: -32002,
    cancelled: -32800,
});

/**
 * The methods of the protocol.
 *
 * The first three are the ones every agent answers to. The rest are the optional ones:
 * the agent answers `-32601` to a method it does not have.
 */
export const ACP_METHODS = Object.freeze({
    // the agent
    initialize: 'initialize',
    authenticate: 'authenticate',
    sessionNew: 'session/new',
    sessionLoad: 'session/load',
    sessionResume: 'session/resume',
    sessionList: 'session/list',
    sessionDelete: 'session/delete',
    sessionClose: 'session/close',
    sessionPrompt: 'session/prompt',
    sessionCancel: 'session/cancel',
    sessionSetMode: 'session/set_mode',
    sessionSetConfigOption: 'session/set_config_option',
    // the agent to the client
    sessionUpdate: 'session/update',
    requestPermission: 'session/request_permission',
    // the client to the agent
    fsReadTextFile: 'fs/read_text_file',
    fsWriteTextFile: 'fs/write_text_file',
    terminalCreate: 'terminal/create',
    terminalOutput: 'terminal/output',
    terminalRelease: 'terminal/release',
    terminalWaitForExit: 'terminal/wait_for_exit',
    terminalKill: 'terminal/kill',
    elicitationCreate: 'elicitation/create',
});

/**
 * The kinds of a session update.
 *
 * These are the names that go into the field `sessionUpdate` of the notification
 * `session/update`. The agent sends only the ones the client understands: the protocol
 * asks the agent not to send `notice`, `compaction_update` and the updates of a subagent
 * to a client that did not announce the matching capability.
 */
export const ACP_SESSION_UPDATES = Object.freeze([
    'user_message_chunk',
    'agent_message_chunk',
    'agent_thought_chunk',
    'subagent_update',
    'session_message',
    'session_message_chunk',
    'tool_call',
    'tool_call_update',
    'plan',
    'plan_update',
    'plan_removed',
    'available_commands_update',
    'current_mode_update',
    'config_option_update',
    'session_info_update',
    'usage_update',
    'notice',
    'compaction_update',
    'compaction_summary_chunk',
]);

/**
 * The kinds of a tool call.
 *
 * The kind is the coarse category of the call: the editor chooses an icon and a colour by
 * it. The house maps the category of its own tools onto these names.
 */
export const ACP_TOOL_KINDS = Object.freeze([
    'read',
    'edit',
    'delete',
    'move',
    'search',
    'execute',
    'think',
    'fetch',
    'switch_mode',
    'other',
]);

/**
 * The reasons a turn may stop.
 *
 * The first three are the normal end of a turn. The last two are the failures and the
 * cancellation.
 */
export const ACP_STOP_REASONS = Object.freeze([
    'end_turn',
    'max_tokens',
    'max_turn_requests',
    'refusal',
    'cancelled',
]);

/**
 * The kinds of a permission option.
 *
 * The kind is a hint for the editor: it chooses the icon and the wording by it. The agent
 * owns the remembered decision — the scope and the life of it are the agent's business.
 */
export const ACP_PERMISSION_KINDS = Object.freeze([
    'allow_once',
    'allow_always',
    'reject_once',
    'reject_always',
]);

/**
 * The kinds of a mode.
 *
 * A mode is the way the agent works: the same tools, another behaviour. The house names
 * its modes after the roles it has.
 */
export const ACP_MODE_KINDS = Object.freeze(['ask', 'plan', 'code', 'auto']);

/**
 * The kind of a tool call by the category of the tool.
 *
 * The house knows three categories: `read`, `write` and `exec`. They become `read`,
 * `edit` and `execute`. A tool of an unknown category is `other` — the editor shows it
 * without an icon, and nothing breaks.
 *
 * @param {string|null|undefined} category
 * @returns {string} the kind of the tool call
 * @exports
 * @ai.hint pure
 */
export function acpKindOf(category) {
    switch (String(category ?? '')) {
        case 'read': return 'read';
        case 'write': return 'edit';
        case 'exec': return 'execute';
        default: return 'other';
    }
}

/**
 * The reason a turn stopped, by the status of the run.
 *
 * The status of the house is `completed`, `failed`, `cancelled` and `detached`. The
 * protocol knows `end_turn`, `max_turn_requests`, `refusal` and `cancelled`.
 *
 * @param {string|null|undefined} status
 * @returns {string} the reason of the stop
 * @exports
 * @ai.hint pure
 */
export function acpStopReasonOf(status) {
    switch (String(status ?? '')) {
        case 'completed': return 'end_turn';
        case 'cancelled': return 'cancelled';
        case 'refused': return 'refusal';
        case 'limit': return 'max_turn_requests';
        default: return 'end_turn';
    }
}

/**
 * The kind of a permission option, by the decision of the house.
 *
 * The house answers a permission with `yes`, `no`, `always` or `abort`. The protocol
 * wants a finer answer: once, always, or the refusal of it.
 *
 * @param {string|null|undefined} decision
 * @returns {string} the kind of the option
 * @exports
 * @ai.hint pure
 */
export function acpPermissionKind(decision) {
    switch (String(decision ?? '')) {
        case 'yes': return 'allow_once';
        case 'always': return 'allow_always';
        case 'no': return 'reject_once';
        default: return 'reject_always';
    }
}

/**
 * A text block of the content.
 *
 * @param {string} text
 * @returns {{ type: string, text: string }}
 * @exports
 * @ai.hint pure
 */
export function acpText(text) {
    return { type: 'text', text: String(text ?? '') };
}

/**
 * A block of the content by its kind.
 *
 * The house writes text, images and resources. Everything else is a text: the protocol
 * lets a client read it, and a block it cannot draw is better than a broken message.
 *
 * @param {unknown} block
 * @returns {object|null} the block in the shape of the protocol
 * @exports
 * @ai.hint pure
 */
export function acpContentBlock(block) {
    if (!isRecord(block)) return null;
    const kind = String(block.type ?? 'text');
    if (kind === 'text') return acpText(block.text ?? '');
    if (kind === 'image') {
        const mimeType = String(block.mimeType ?? block.mime ?? 'image/png');
        const data = String(block.data ?? '');
        return { type: 'image', mimeType, data };
    }
    if (kind === 'resource') {
        const resource = isRecord(block.resource) ? block.resource : {};
        const uri = String(resource.uri ?? block.uri ?? '');
        const mimeType = String(resource.mimeType ?? block.mimeType ?? 'text/plain');
        if (typeof resource.text === 'string') {
            return { type: 'resource', resource: { uri, mimeType, text: resource.text } };
        }
        if (typeof resource.blob === 'string') {
            return { type: 'resource', resource: { uri, mimeType, blob: resource.blob } };
        }
        return null;
    }
    if (kind === 'resource_link') {
        return {
            type: 'resource_link',
            uri: String(block.uri ?? ''),
            name: String(block.name ?? ''),
            mimeType: String(block.mimeType ?? 'text/plain'),
        };
    }
    return acpText(block.text ?? '');
}

/**
 * The content of a tool call: a text block in the shape the protocol wants.
 *
 * @param {string} text
 * @returns {{ type: string, content: object }}
 * @exports
 * @ai.hint pure
 */
export function acpToolCallContent(text) {
    return { type: 'content', content: acpText(text) };
}
