/**
 * @file src/acp/turn.js
 * @module acp/turn
 * @purpose The turn of the Agent Client Protocol: the prompt of the user, the work of the
 *          agent and the reason the turn stopped.
 *
 *   A turn is one exchange: the client sends a prompt, the agent streams its work back
 *   with the notifications `session/update` and ends with the reason it stopped.
 *
 *   The work itself is the business of the **profile** — the system knows how it talks to
 *   the model. This module knows only the shape of the protocol: what a block of the
 *   prompt is, what an event of the work becomes, and when the turn may not go on.
 *
 *   The events of the work are the same words the house uses everywhere:
 *
 *   | Событие | Что становится в протоколе |
 *   |---|---|
 *   | `text.delta` | `agent_message_chunk` — кусок ответа агента |
 *   | `reasoning.delta` | `agent_thought_chunk` — кусок размышления |
 *   | `tool.call.start` | `tool_call` — вызов инструмента начался |
 *   | `tool.call.done` | `tool_call_update` — вызов завершён или упал |
 *   | `warning` | `agent_message_chunk` — предупреждение работы |
 *   | `error` | `tool_call_update` со статусом `failed` |
 *
 *   Три правила, которые держит протокол:
 *
 *   1. отменённый ход заканчивается словом `cancelled`, а **не** ошибкой JSON-RPC —
 *      клиент должен уметь отличить отмену от поломки;
 *   2. агент **не** посылает `notice`, `compaction_update` и обновления субагента
 *      клиенту, который не объявил соответствующую возможность;
 *   3. `messageId` один на сообщение: куски одного ответа носят один и тот же.
 *
 * @depends acp/protocol
 * @usedBy acp/server
 * @exports runAcpTurn, acpPromptText, acpMessageId
 * @ai.tags acp, turn
 * @ai.hint io
 */

import {
    ACP_METHODS,
    acpContentBlock,
    acpInputParts,
    acpKindOf,
    acpStopReasonOf,
    acpText,
    acpToolCallContent,
} from '@u2ai/shared/acp-protocol';

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The counter of the messages of the turn: the id of a message is unique.
 */
let messageCounter = 0;

/**
 * The id of a message.
 *
 * The id is opaque and belongs to the agent: the client keys its transcript by it.
 *
 * @param {string} [prefix]
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function acpMessageId(prefix = 'msg') {
    messageCounter += 1;
    return `${prefix}_${Date.now().toString(36)}_${messageCounter}`;
}

/**
 * The text of a prompt: the words the user said.
 *
 * A block that is not text still carries meaning — a picture, a file. So the text of the
 * prompt names it, and the blocks themselves travel beside the text as `parts`: the
 * system decides what to do with them.
 *
 * The `parts` are in the **form of the model**: a picture is `input_image` with a data
 * URL, a text is `input_text`. The protocol and the model speak different languages,
 * and the bridge between them lives in `acp/protocol.js` — здесь только слова и
 * части.
 *
 * @param {object[]} prompt the blocks of the prompt
 * @returns {{ text: string, parts: object[] }}
 * @exports
 * @ai.hint pure
 */
export function acpPromptText(prompt) {
    const blocks = Array.isArray(prompt) ? prompt : [];
    const parts = acpInputParts(blocks);
    const words = [];
    for (const block of blocks) {
        const normalized = acpContentBlock(block);
        if (!normalized) continue;
        if (normalized.type === 'text') {
            if (normalized.text.trim()) words.push(normalized.text);
            continue;
        }
        if (normalized.type === 'image') {
            words.push(`[picture attached: ${normalized.mimeType}]`);
            continue;
        }
        if (normalized.type === 'resource') {
            const resource = normalized.resource ?? {};
            words.push(`[resource attached: ${resource.uri ?? ''}]`);
            continue;
        }
        if (normalized.type === 'resource_link') {
            words.push(`[resource linked: ${normalized.name || normalized.uri}]`);
        }
    }
    return { text: words.join('\n\n'), parts };
}

/**
 * The arguments of a call as the protocol wants them: an object.
 *
 * The house gives the arguments of a call as a text — the model writes them as a JSON
 * text. The protocol wants the value as it is, so the text is read as JSON when it is
 * JSON, and stays a text when it is not.
 *
 * @param {unknown} value
 * @returns {unknown}
 * @ai.hint pure
 */
export function acpRawInput(value) {
    if (value === null || value === undefined) return null;
    if (typeof value !== 'string') return value;
    const text = value.trim();
    if (!text) return null;
    if (text.startsWith('{') || text.startsWith('[')) {
        try {
            return JSON.parse(text);
        } catch { /* the text is not JSON: it stays a text */ }
    }
    return value;
}

/**
 * Run a turn.
 *
 * @param {{ session: object, prompt: object[], signal: AbortSignal|null, profile: object,
 *           ask: Function, hasCapability: Function, update: Function }} request
 * @returns {Promise<object>} the answer of the prompt
 * @exports
 * @ai.hint io
 */
export async function runAcpTurn({
    session,
    prompt = [],
    signal = null,
    profile,
    ask,
    hasCapability,
    requestPermission = null,
    update,
    history = null,
    subagents = null,
    takeInput = null,
} = {}) {
    const { text, parts } = acpPromptText(prompt);
    const messageId = acpMessageId('msg_agent');
    const toolCalls = new Map();
    let answer = '';
    let stopReason = 'end_turn';
    let refusal = '';
    /** Whether the work of the profile already streamed the text of the answer. */
    let streamed = false;

    /**
     * One update of the protocol: `session/update`.
     *
     * @param {object} payload
     * @returns {void}
     * @ai.hint pure
     */
    const notify = (payload) => {
        try {
            update(payload);
        } catch { /* the client is gone: the work goes on */ }
    };

    /**
     * The event of the work becomes the update of the protocol.
     *
     * @param {object} event
     * @returns {void}
     * @ai.hint pure
     */
    const forward = (event) => {
        const kind = String(event?.type ?? '');
        if (kind === 'text.delta') {
            streamed = true;
            notify({
                sessionUpdate: 'agent_message_chunk',
                messageId,
                content: acpText(event.text ?? ''),
            });
            return;
        }
        if (kind === 'reasoning.delta') {
            notify({
                sessionUpdate: 'agent_thought_chunk',
                messageId,
                content: acpText(event.text ?? ''),
            });
            return;
        }
        if (kind === 'plan.updated') {
            // The plan and the progress of the run go to the client as the protocol's
            // plan update: every entry carries its content, priority and status.
            const plan = event.plan && typeof event.plan === 'object' ? event.plan : null;
            const active = plan?.activeId ?? null;
            const entries = Array.isArray(plan?.steps)
                ? plan.steps.map((step) => ({
                    content: String(step.title ?? step.id ?? ''),
                    priority: active && step.id === active ? 0 : 1,
                    status: step.status === 'failed' ? 'failed'
                        : (step.status === 'done' || step.status === 'skipped' ? 'completed' : 'pending'),
                    ...(step.id ? { id: String(step.id) } : {}),
                }))
                : [];
            if (entries.length) {
                notify({ sessionUpdate: 'plan', entries });
            }
            return;
        }
        if (kind === 'tool.call.start') {
            const toolCallId = String(event.callId ?? event.id ?? acpMessageId('call'));
            // The вызов мог быть объявлен уже — из потока модели и из `runTool`. Два
            // объявления одного вызова редактор увидит как два вызова, поэтому второе
            // дополняет первое, а не начинает новое.
            if (toolCalls.has(toolCallId)) {
                if (event.rawInput !== undefined && event.rawInput !== null) {
                    notify({
                        sessionUpdate: 'tool_call_update',
                        toolCallId,
                        rawInput: acpRawInput(event.rawInput),
                    });
                }
                return;
            }
            toolCalls.set(toolCallId, toolCallId);
            notify({
                sessionUpdate: 'tool_call',
                toolCallId,
                ...(event.name ? { name: String(event.name) } : {}),
                title: String(event.title ?? event.name ?? 'a tool'),
                kind: acpKindOf(event.category),
                status: 'pending',
                ...(event.rawInput !== undefined && event.rawInput !== null
                    ? { rawInput: acpRawInput(event.rawInput) }
                    : {}),
            });
            return;
        }
        if (kind === 'tool.args.done') {
            // The аргументы приходят после начала вызова: дополняем его тем, что агент
            // собирается сделать. The редактор показывает это в карточке вызова.
            const toolCallId = String(event.callId ?? '');
            if (!toolCallId) return;
            // The вызов уже объявлен — дополняем его, а не создаём второй.
            if (toolCalls.has(toolCallId)) {
                notify({
                    sessionUpdate: 'tool_call_update',
                    toolCallId,
                    ...(event.arguments !== undefined && event.arguments !== null
                        ? { rawInput: acpRawInput(event.arguments) }
                        : {}),
                });
                return;
            }
            // The вызов не объявлен — значит, поток молчал о нём. Тогда объявляем.
            toolCalls.set(toolCallId, toolCallId);
            notify({
                sessionUpdate: 'tool_call',
                toolCallId,
                ...(event.name ? { name: String(event.name) } : {}),
                title: String(event.name ?? 'a tool'),
                kind: acpKindOf(event.category),
                status: 'pending',
                ...(event.arguments !== undefined && event.arguments !== null
                    ? { rawInput: acpRawInput(event.arguments) }
                    : {}),
            });
            return;
        }
        if (kind === 'tool.call.done') {
            const toolCallId = String(event.callId ?? event.id ?? '');
            if (!toolCallId) return;
            const failed = event.ok === false;
            notify({
                sessionUpdate: 'tool_call_update',
                toolCallId,
                status: failed ? 'failed' : 'completed',
                ...(event.summary || event.output
                    ? { content: [acpToolCallContent(String(event.summary ?? event.output))] }
                    : {}),
                ...(failed && event.error
                    ? { content: [acpToolCallContent(String(event.error))] }
                    : {}),
            });
            return;
        }
        if (kind === 'warning') {
            notify({
                sessionUpdate: 'agent_message_chunk',
                messageId,
                content: acpText(String(event.message ?? '')),
            });
            return;
        }
        if (kind === 'error') {
            notify({
                sessionUpdate: 'agent_message_chunk',
                messageId,
                content: acpText(String(event.message ?? event.error ?? 'the work failed')),
            });
            return;
        }
        // The life of a sub-agent: the house delegates, and the protocol shows the child
        // as a session of its own.
        if (kind === 'subagent.start') {
            if (!subagents) return;
            // The id of the child: роль, имя и время — так ребёнка узнают и его события,
            // и его состояние.
            const childId = String(event.childId ?? event.to ?? '');
            const child = subagents.announce({
                // The `homeId` — id ребёнка в доме: по нему приходят его события и по
                // нему его отменяют.
                id: childId,
                homeId: childId,
                title: String(event.to ?? 'Sub-agent'),
                description: String(event.task ?? ''),
            });
            if (!child) return;
            // The parent told the child what to do: that is a message of the parent, and it
            // goes into the transcript of the child — not as a message of the user.
            subagents.message(child.sessionId, [acpText(String(event.task ?? ''))]);
            return;
        }
        if (kind === 'subagent.done') {
            if (!subagents) return;
            const childId = String(event.childId ?? event.to ?? '');
            const child = subagents.get(subagents.idFor?.(childId) ?? childId);
            if (!child) return;
            subagents.state(child.sessionId, 'idle', event.ok === false ? 'error' : 'end_turn');
        }
    };

    try {
        const outcome = await profile.ask({
            prompt: text,
            parts,
            session,
            signal,
            tools: await profile.tools({ session }),
            // The rights of a tool: the profile asks the client through them.
            requestPermission: typeof requestPermission === 'function' ? requestPermission : null,
            hasCapability: typeof hasCapability === 'function' ? hasCapability : () => false,
            onEvent: forward,
            // The слова оператора, которые пришли, пока агент работал: агент забирает
            // их между ходами, и они попадают в следующий запрос модели.
            takeInput: typeof takeInput === 'function' ? takeInput : () => [],
        });        answer = typeof outcome?.text === 'string' ? outcome.text : '';
        refusal = typeof outcome?.refusal === 'string' ? outcome.refusal : '';
        if (outcome?.stopReason) stopReason = String(outcome.stopReason);
        if (outcome?.usage) {
            notify({
                sessionUpdate: 'usage_update',
                used: Number(outcome.usage.input ?? 0),
                size: Number(outcome.usage.total ?? 0),
            });
        }
    } catch (error) {
        // Отмена — не поломка: клиент должен уметь её отличить.
        if (signal?.aborted || error?.name === 'AbortError') {
            stopReason = 'cancelled';
        } else {
            stopReason = 'end_turn';
            notify({
                sessionUpdate: 'agent_message_chunk',
                messageId,
                content: acpText(error?.message ?? String(error)),
            });
        }
    }

    if (signal?.aborted) stopReason = 'cancelled';
    if (refusal && stopReason === 'end_turn') stopReason = 'refusal';

    // The exchange goes into the history of the session: one line per exchange, so that
    // `session/load` may replay it later without a change of the format.
    if (typeof history === 'function') {
        try {
            await history(session, { role: 'user', content: text, parts });
            await history(session, { role: 'agent', content: answer, stopReason });
        } catch { /* the history is a hint: a failure is never a crash */ }
    }

    // The whole answer goes as the last piece of the message: the client shows the stream
    // and keeps the whole text. But when the work already streamed it, the text came
    // piece by piece — a second copy would be the same words twice.
    if (answer && !streamed) {
        notify({
            sessionUpdate: 'agent_message_chunk',
            messageId,
            content: acpText(answer),
        });
    }

    return { stopReason };
}

export { ACP_METHODS, acpStopReasonOf, isRecord };
