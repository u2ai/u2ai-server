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
 *          ACP_STOP_REASONS, ACP_PERMISSION_KINDS, ACP_MODE_KINDS, ACP_COMMANDS, acpKindOf,
 *          acpStopReasonOf, acpPermissionKind, acpText, acpContentBlock, acpToolCallContent,
 *          acpInputPart, acpInputParts, acpReplayContent, acpCommandOf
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
export const ACP_MODE_KINDS = Object.freeze(['ask', 'plan', 'code', 'auto', 'chat']);

/**
 * The commands of the house: the words the user types with a slash.
 *
 *   The protocol lets the agent tell the client what commands it knows
 *   (`available_commands_update`), and the client shows them to the user. A command
 *   comes as an ordinary prompt — the text of it, with the slash.
 *
 *   The commands of the house are the ones the house really has:
 *
 *   | Команда | Что делает |
 *   |---|---|
 *   | `help` | что умеет агент и какие у него команды |
 *   | `modes` | какие есть режимы работы |
 *   | `tools` | какие есть инструменты |
 *   | `status` | что агент сделал в этой сессии |
 *
 * @type {ReadonlyArray<Readonly<{ name: string, description: string, input?: object }>>}
 * @exports
 */
export const ACP_COMMANDS = Object.freeze([
    Object.freeze({
        name: 'help',
        description: 'What the agent can do, and what commands it knows.',
        input: Object.freeze({ hint: 'what to explain' }),
    }),
    Object.freeze({
        name: 'modes',
        description: 'The modes of the work: code, auto, ask, plan, chat.',
    }),
    Object.freeze({
        name: 'tools',
        description: 'The tools of the catalog.',
    }),
    Object.freeze({
        name: 'status',
        description: 'What the agent has done in this session.',
    }),
]);

/**
 * The command of a prompt, if the prompt is a command.
 *
 * A command is a text that starts with a slash and a name the house knows. Everything
 * after the name is the argument of the command — and it may be empty.
 *
 * @param {string} text the text of the prompt
 * @returns {{ name: string, argument: string }|null} the command, or null
 * @exports
 * @ai.hint pure
 */
export function acpCommandOf(text) {
    const body = String(text ?? '').trim();
    if (!body.startsWith('/')) return null;
    const head = body.slice(1);
    const space = head.search(/\s/);
    const name = (space < 0 ? head : head.slice(0, space)).trim().toLowerCase();
    if (!name) return null;
    const known = ACP_COMMANDS.some((command) => command.name === name);
    if (!known) return null;
    return {
        name,
        argument: space < 0 ? '' : head.slice(space + 1).trim(),
    };
}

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

/**
 * The bytes of a block, when the block carries them.
 *
 * The data of a block of the protocol is base64. The house checks it before it trusts
 * it: a client that sends a picture that is not a picture must not break the request —
 * the turn goes on without the picture, and the words of the prompt say what was there.
 *
 * @param {string} data the base64 of the block
 * @returns {Buffer|null} the bytes, or null when the data is not base64
 * @ai.hint pure
 */
function acpBytes(data) {
    const text = String(data ?? '').replace(/\s+/g, '');
    if (!text) return null;
    let bytes = null;
    try {
        bytes = Buffer.from(text, 'base64');
    } catch {
        return null;
    }
    if (!bytes.length) return null;
    // The base64 must survive the round trip: otherwise the payload is not base64 at
    // all, and a picture made of such bytes is not a picture.
    const round = bytes.toString('base64').replace(/=+$/, '');
    if (round !== text.replace(/=+$/, '')) return null;
    return bytes;
}

/**
 * The type of the bytes, by the bytes.
 *
 * The claim of the client is a claim; the bytes are the fact. So the type is checked by
 * the signature, and the claim of the client is the fallback.
 *
 * @param {Buffer} bytes
 * @param {string} claimed the type the client named
 * @returns {string}
 * @ai.hint pure
 */
function acpMimeOf(bytes, claimed) {
    const first = bytes.subarray(0, 12);
    if (first.length >= 8
        && first[0] === 0x89 && first[1] === 0x50 && first[2] === 0x4e && first[3] === 0x47) {
        return 'image/png';
    }
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
        return 'image/jpeg';
    }
    if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
        return 'image/gif';
    }
    if (bytes.length >= 12 && first[0] === 0x52 && first[1] === 0x49 && first[2] === 0x46
        && first[3] === 0x46 && first[8] === 0x57 && first[9] === 0x45) {
        return 'image/webp';
    }
    if (bytes.length >= 4 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
    if (bytes.length >= 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44) {
        return 'application/pdf';
    }
    return claimed || 'application/octet-stream';
}

/**
 * A block of the prompt as a part of the request of the model.
 *
 * The protocol and the model speak different languages. The protocol says:
 *
 * ```json
 * { "type": "image", "mimeType": "image/png", "data": "iVBORw0KGgo…" }
 * ```
 *
 * The model wants:
 *
 * ```js
 * { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgo…' }
 * ```
 *
 * This function is the **bridge**: the block of the client becomes the part that the
 * model sees. A picture stays a picture — it does not become a wall of base64 in the
 * text of the prompt.
 *
 * The bridge is **idempotent**: a part that is already in the form of the model passes
 * through as it is. Without that the bridge would be applied twice — the turn builds
 * the parts of the model, and the profile bridges them again — and the second bridge
 * would find no block of the protocol and drop the picture.
 *
 * @param {object} block the block of the prompt
 * @returns {object|null} the part of the request, or null when the block carries nothing
 * @exports
 * @ai.hint pure
 */
export function acpInputPart(block) {
    if (!isRecord(block)) return null;
    const kind = String(block.type ?? 'text');
    // The часть уже в форме модели: она идёт как есть.
    if (kind === 'input_text' || kind === 'output_text') {
        const text = String(block.text ?? '');
        return text ? { type: kind, text } : null;
    }
    if (kind === 'input_image') {
        const url = typeof block.image_url === 'string'
            ? block.image_url
            : (isRecord(block.image_url) ? String(block.image_url.url ?? '') : '');
        return url ? { type: 'input_image', image_url: url } : null;
    }
    if (kind === 'input_file') {
        const data = String(block.file_data ?? '');
        if (!data) return null;
        return { type: 'input_file', filename: String(block.filename ?? 'file'), file_data: data };
    }
    if (kind === 'text') {
        const text = String(block.text ?? '');
        return text ? { type: 'input_text', text } : null;
    }
    if (kind === 'image') {
        const bytes = acpBytes(block.data);
        if (!bytes) return null;
        const claimed = String(block.mimeType ?? block.mime ?? 'image/png').toLowerCase();
        // The claim of the client — и байты. The bytes win: a picture that came as
        // `application/octet-stream` is a picture.
        const mime = acpMimeOf(bytes, claimed);
        return { type: 'input_image', image_url: `data:${mime};base64,${bytes.toString('base64')}` };
    }
    if (kind === 'resource') {
        const resource = isRecord(block.resource) ? block.resource : {};
        const mimeType = String(resource.mimeType ?? block.mimeType ?? 'text/plain').toLowerCase();
        const name = String(resource.uri ?? block.uri ?? '').split('/').pop() || 'resource';
        if (typeof resource.text === 'string') {
            return { type: 'input_text', text: resource.text };
        }
        const bytes = acpBytes(resource.blob);
        if (!bytes) return null;
        if (mimeType.startsWith('image/')) {
            return { type: 'input_image', image_url: `data:${mimeType};base64,${bytes.toString('base64')}` };
        }
        return { type: 'input_file', filename: name, file_data: bytes.toString('base64') };
    }
    // A resource link и всё, чего протокол не знает: это **слова**, а не байты. The
    // model reads them as text — и это честнее, чем молча выбросить.
    if (kind === 'resource_link') {
        return { type: 'input_text', text: `[resource linked: ${String(block.name ?? block.uri ?? '')}]` };
    }
    const text = String(block.text ?? '');
    return text ? { type: 'input_text', text } : null;
}

/**
 * The blocks of the prompt as the parts of the request.
 *
 * The blocks that carry nothing — a picture of broken bytes, an empty text — are
 * dropped: the request goes on without them, and the words of the prompt say what was
 * there.
 *
 * @param {object[]} blocks the blocks of the prompt
 * @returns {object[]} the parts of the request
 * @exports
 * @ai.hint pure
 */
export function acpInputParts(blocks) {
    const out = [];
    for (const block of Array.isArray(blocks) ? blocks : []) {
        const part = acpInputPart(block);
        if (part) out.push(part);
    }
    return out;
}

/**
 * A part of the request as a block of the protocol.
 *
 * The history of a session holds the parts in the form of the model, and the client
 * wants blocks of the protocol. So the part goes back: a text is a text, a picture is a
 * picture with its bytes, a file is a file.
 *
 * The bytes of a picture come back as base64 — так их и положили в историю.
 *
 * @param {object} part the part of the request
 * @returns {object|null} the block of the protocol, or null when the part carries nothing
 * @exports
 * @ai.hint pure
 */
export function acpReplayContent(part) {
    if (!isRecord(part)) return null;
    const kind = String(part.type ?? '');
    if (kind === 'input_text' || kind === 'output_text' || kind === 'text') {
        const text = String(part.text ?? '');
        return text ? { type: 'text', text } : null;
    }
    if (kind === 'input_image') {
        const url = typeof part.image_url === 'string'
            ? part.image_url
            : (isRecord(part.image_url) ? String(part.image_url.url ?? '') : '');
        if (!url.startsWith('data:')) return null;
        const comma = url.indexOf(',');
        if (comma < 0) return null;
        const head = url.slice(5, comma);
        const mime = head.split(';')[0] || 'image/png';
        const data = url.slice(comma + 1);
        return data ? { type: 'image', mimeType: mime, data } : null;
    }
    if (kind === 'input_file') {
        const data = String(part.file_data ?? '');
        if (!data) return null;
        return {
            type: 'resource',
            resource: {
                uri: `file:///${String(part.filename ?? 'file')}`,
                mimeType: 'application/octet-stream',
                blob: data,
            },
        };
    }
    return null;
}
