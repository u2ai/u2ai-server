/**
 * @file src/agent/autocomplete.js
 * @module agent/autocomplete
 * @purpose The Tab-completion: the window of the document around the cursor, the prompt of
 *          the model, and the clean-up of the insertion.
 *
 *   The editor sends the whole file and the cursor. The model gets a window: the whole
 *   file when it is small, and the lines around the cursor when it is not. The window
 *   shrinks further when even it does not fit into the frame.
 *
 *   The answer of the model is not inserted as it is: the fence goes away, and the parts
 *   that the buffer already holds are dropped. What is left is the text to insert.
 *
 * @depends shared/protocol, openai/responses
 * @usedBy server/serve, server/u2ai, cli
 * @exports COMPLETION_INSTRUCTIONS, MAX_LINE_BYTES, AutocompleteError,
 *          buildCompletionContext, completionPrompt, stripCompletion, stripModelTokens,
 *          stripDoubledClosers, stripLeadingEchoOfSuffix, acceptInsertion, fitInsertion,
 *          completeAtCursor, DEFAULT_COMPLETION_MAX_OUTPUT_TOKENS, DEFAULT_COMPLETION_EFFORT,
 *          COMPLETION_CACHE_SIZE, resetCompletionCache
 * @ai.tags completion, autocomplete
 * @ai.hint io
 * @ai.hint legacy-0.2 The window, the prompt and the clean-up of the insertion are
 *         ported from the monolith (`src/complete/*`) of the version 0.2.
 */

import { COMPLETION_WINDOWS, MAX_COMPLETION_CONTEXT_BYTES, MAX_COMPLETION_FRAME_BYTES } from '../shared/protocol.js';
import { parseResponse } from '@u2ai/shared/openai-responses';
import { resolveModelRef } from '@u2ai/shared/model-refs';
import { getModelProfile, maxOutputFor, snapEffort } from '@u2ai/shared/model';

/** A line over this size is not sent to the model: it is usually a blob, not code. */
export const MAX_LINE_BYTES = 512 * 1024;

/**
 * The cap of the answer of one completion, in tokens.
 *
 * A completion is an insertion of a few characters, and the model is paid for every token
 * it writes — the reasoning included. Without a cap a model that "thinks" about a line for
 * a thousand tokens bills a thousand tokens for a ghost text nobody may accept.
 *
 * **The cap does not cut the answer in half.** An insertion that stops in the middle of a
 * line is worse than no insertion at all: the user sees a broken fragment and never accepts
 * it. So the house asks for the whole line it expects (`completion.maxOutputTokens`) and
 * throws the answer away when the cap cut it.
 *
 * The cap is the config's, and this is its default.
 */
export const DEFAULT_COMPLETION_MAX_OUTPUT_TOKENS = 1024;

/** The effort of the completion when the config says nothing: the reasoning is off. */
export const DEFAULT_COMPLETION_EFFORT = 'none';

/** How many answers of the completion the house remembers. */
export const COMPLETION_CACHE_SIZE = 32;

/** The answers of the completion: the prompt is the key, the insertion is the value. */
const completionCache = new Map();

/**
 * Forget the remembered answers of the completion.
 * @returns {void}
 * @exports
 * @ai.hint pure
 */
export function resetCompletionCache() {
    completionCache.clear();
}

/**
 * The answer remembered for a question, or null.
 * @param {string} key
 * @returns {string|null}
 * @ai.hint pure
 */
function cacheGet(key) {
    const hit = completionCache.get(key);
    if (hit === undefined) return null;
    // The answer was used: it moves to the head of the queue.
    completionCache.delete(key);
    completionCache.set(key, hit);
    return hit;
}

/**
 * Remember the answer of a question.
 * @param {string} key
 * @param {string} value
 * @returns {void}
 * @ai.hint pure
 */
function cachePut(key, value) {
    completionCache.delete(key);
    completionCache.set(key, value);
    while (completionCache.size > COMPLETION_CACHE_SIZE) {
        const oldest = completionCache.keys().next().value;
        if (oldest === undefined) break;
        completionCache.delete(oldest);
    }
}

/** The instructions of the completion: the model answers with the insertion and nothing else. */
export const COMPLETION_INSTRUCTIONS = `You are a code completion engine, like an editor inline suggestion.
The user message holds the focused file. Complete it at the | cursor.
Text before | and text after | are already in the buffer. Use the surrounding lines for the names.
Reply with only the characters to insert at |. No plan, no alternatives, no explanation.
Do not add markdown or a code fence.
Both the text before | and the text after | stay in the buffer: the answer must read correctly between them.
When the cursor is in the middle of a line, insert only what belongs between the text before | and the text after |.
Never repeat a character, word, operator, comma, semicolon, quote or closing bracket that already follows |, even when spaces separate them.
Do not add a closing bracket, brace, parenthesis, quote, comma or semicolon when the text after | already has it.
If the line is already complete, reply with an empty answer.
Stop at the natural end of the current expression, statement, or line.
Do not repeat the characters that are already before or after |.
Do not close a bracket, a brace, or a parenthesis that already follows the cursor.
Do not write XML tags, tool markers or special tokens (like </antml> or <|...|>).`;

/**
 * A failure of the completion: the frame is too big, the cursor is not where it may be.
 */
export class AutocompleteError extends Error {
    /**
     * @param {string} code
     * @param {string} message
     */
    constructor(code, message) {
        super(message);
        this.name = 'AutocompleteError';
        this.code = code;
    }
}

/**
 * The text of the editor: the line breaks are LF and the byte-order mark is gone.
 * @param {string} text
 * @returns {string}
 * @ai.hint pure
 */
function normalizeText(text) {
    return String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * The cursor of the editor, clamped to the text.
 * @param {unknown} cursor
 * @param {string[]} lines
 * @returns {{ line: number, character: number }}
 * @ai.hint pure
 */
function readCursor(cursor, lines) {
    const line = Number.isSafeInteger(cursor?.line) && cursor.line >= 0 ? cursor.line : 0;
    const character = Number.isSafeInteger(cursor?.character) && cursor.character >= 0 ? cursor.character : 0;
    const safeLine = Math.min(line, Math.max(0, lines.length - 1));
    const safeCharacter = Math.min(character, lines[safeLine]?.length ?? 0);
    return { line: safeLine, character: safeCharacter };
}

/**
 * The lines of the window around the cursor.
 * @param {string[]} lines
 * @param {number} cursorLine
 * @param {readonly [number, number]} radius the lines above and below the cursor
 * @returns {{ start: number, end: number }}
 * @ai.hint pure
 */
function windowBounds(lines, cursorLine, radius) {
    const [above, below] = radius;
    return {
        start: Math.max(0, cursorLine - above),
        end: Math.min(lines.length - 1, cursorLine + below),
    };
}

/**
 * The marker that stands in a line too big to travel.
 * @param {number} index the index of the line in the document
 * @returns {string}
 * @ai.hint pure
 */
function omittedMarker(index) {
    return `[line ${index + 1} omitted]`;
}

/**
 * The size of a window **as it really travels**.
 *
 * A line bigger than `MAX_LINE_BYTES` never travels: it is replaced by its marker. So it
 * costs a few bytes and not the megabytes it holds, and one such line far from the cursor
 * must not shrink the whole window down to the line of the cursor — a minified bundle open
 * next to the code would leave the model with nothing to look at.
 * @param {string[]} lines
 * @param {number} start the first line of the window
 * @param {number} end the last line of the window
 * @returns {number} the bytes of the rows of the window
 * @ai.hint pure
 */
function windowBytes(lines, start, end) {
    let bytes = 0;
    for (let index = start; index <= end; index += 1) {
        const size = Buffer.byteLength(lines[index] ?? '', 'utf8');
        bytes += size > MAX_LINE_BYTES ? Buffer.byteLength(omittedMarker(index), 'utf8') : size;
        if (index > start) bytes += 1;
    }
    return bytes;
}

/**
 * The window of the document that the model sees.
 *
 * A document of at most `maxContextBytes` goes whole. A bigger one goes as the lines
 * around the cursor — `line-80…line+20` at first, and less when even that does not fit
 * into `maxFrameBytes`.
 *
 * @param {{ content?: string, cursor?: { line: number, character: number }, path?: string,
 *           language?: string, maxContextBytes?: number, maxFrameBytes?: number }} input
 * @returns {{ prompt: string, focus: string, beforeCursor: string, afterCursor: string,
 *           startLine: number, cursorLine: number, truncated: boolean, radius: readonly [number, number],
 *           omittedLines: number[] }}
 * @exports
 * @ai.hint pure
 */
export function buildCompletionContext(input = {}) {
    const text = normalizeText(input.content);
    const lines = text.split('\n');
    const cursor = readCursor(input.cursor, lines);
    const maxContextBytes = Number.isSafeInteger(input.maxContextBytes) ? input.maxContextBytes : MAX_COMPLETION_CONTEXT_BYTES;
    const maxFrameBytes = Number.isSafeInteger(input.maxFrameBytes) ? input.maxFrameBytes : MAX_COMPLETION_FRAME_BYTES;

    const cursorLineText = lines[cursor.line] ?? '';
    if (Buffer.byteLength(cursorLineText, 'utf8') > MAX_LINE_BYTES) {
        throw new AutocompleteError(
            'line_too_long',
            `The line of the cursor is bigger than ${MAX_LINE_BYTES} bytes. The completion is refused.`,
        );
    }

    const whole = Buffer.byteLength(text, 'utf8') <= maxContextBytes;
    let radius = COMPLETION_WINDOWS[0];
    let bounds = whole
        ? { start: 0, end: lines.length - 1 }
        : windowBounds(lines, cursor.line, radius);
    // The window shrinks while **what it sends** does not fit: an oversized line is already
    // counted as its marker, so it never costs the window its radius.
    while (!whole && windowBytes(lines, bounds.start, bounds.end) > maxFrameBytes) {
        const next = COMPLETION_WINDOWS.indexOf(radius) + 1;
        if (next >= COMPLETION_WINDOWS.length) break;
        radius = COMPLETION_WINDOWS[next];
        bounds = windowBounds(lines, cursor.line, radius);
    }

    const omittedLines = [];
    const rows = [];
    for (let index = bounds.start; index <= bounds.end; index += 1) {
        const line = lines[index];
        if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
            omittedLines.push(index);
            rows.push(omittedMarker(index));
            continue;
        }
        if (index === cursor.line) {
            rows.push(`${line.slice(0, cursor.character)}|${line.slice(cursor.character)}`);
            continue;
        }
        rows.push(line);
    }

    const rest = cursorLineText.slice(cursor.character);
    const nextLine = lines[cursor.line + 1] ?? '';
    const beforeCursor = cursorLineText.slice(0, cursor.character);
    const afterCursor = nextLine ? `${rest}\n${nextLine}` : rest;
    const context = {
        focus: rows.join('\n'),
        beforeCursor,
        afterCursor,
        midLine: /\S/.test(rest),
        startLine: bounds.start,
        cursorLine: cursor.line,
        truncated: !whole || bounds.start > 0 || bounds.end < lines.length - 1,
        radius,
        omittedLines,
    };
    context.prompt = completionPrompt(context, input);
    return context;
}

/**
 * The prompt of the completion: the file, the cursor and the rules of the window.
 * @param {object} context the answer of `buildCompletionContext`
 * @param {{ path?: string, language?: string }} [input]
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function completionPrompt(context, input = {}) {
    const rows = [];
    rows.push(input.path ? `Focused file: ${input.path}` : 'Focused file:');
    if (input.language) rows.push(`Language: ${input.language}`);
    rows.push(`Cursor: line ${context.cursorLine + 1}.`);
    rows.push('The | marks the cursor. The text before | and the text after | are already in the buffer.');
    if (context.midLine) {
        // The caret stands before the rest of the line: the answer is inserted between
        // the two halves, and the second half stays. Naming it makes the model stop at it.
        rows.push(`The cursor is in the middle of the line: the text after the cursor on this line is ${JSON.stringify(cursorLineAfter(context.afterCursor))}.`);
        rows.push('Insert only what belongs between the text before | and that text after |. Do not repeat anything that the text after | already starts with (a character, a space, a bracket, a quote, a comma, a semicolon or an operator). If nothing is missing between them, reply with an empty answer.');
    }
    if (context.truncated) rows.push('The lines far from the cursor are not shown.');
    if (context.omittedLines.length) {
        rows.push(`Oversized lines omitted: ${context.omittedLines.map((line) => line + 1).join(', ')}.`);
    }
    rows.push('', context.focus);
    return rows.join('\n');
}

/**
 * Remove one wrapping code fence. The insertion itself, with its indentation, stays.
 * @param {string} text
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function stripCompletion(text) {
    const value = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    const fenced = value.match(/^\s*```[^\n`]*\n([\s\S]*?)\n?```\s*$/);
    return fenced ? fenced[1] : value;
}

/**
 * Remove the special tokens of a model that leaked into the answer.
 *
 * A model sometimes ends its answer with the marker of its chat format (`</antml>`,
 * `<|end|>`, …). The marker is not code: inserted into the buffer it is noise, and the
 * ghost text shows it.
 *
 * @param {string} text
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function stripModelTokens(text) {
    return String(text ?? '')
        // Chat-format markers that models leak into the answer: `</antml>`, `<|end|>`,
        // DeepSeek's full-width `<｜…｜>` / `</｜DSML｜…>`.
        .replace(/<\/?antml[^>\n|]*>?\|?/gi, '')
        .replace(/<\/?[｜|][^>\n]*>?/g, '')
        .replace(/<[｜|][^｜|\n]*[｜|]>/g, '');
}

/**
 * The text of the cursor line before the cursor.
 * @param {string} text
 * @returns {string}
 * @ai.hint pure
 */
function cursorLineBefore(text) {
    const value = String(text ?? '');
    const at = value.lastIndexOf('\n');
    return at === -1 ? value : value.slice(at + 1);
}

/**
 * The text of the cursor line after the cursor, without the next line.
 * @param {string} text
 * @returns {string}
 * @ai.hint pure
 */
function cursorLineAfter(text) {
    const value = String(text ?? '');
    const at = value.indexOf('\n');
    return at === -1 ? value : value.slice(0, at);
}

/**
 * Drop a closing brace, bracket, or parenthesis that the buffer already holds after the
 * cursor.
 * @param {string} insertion
 * @param {string} afterCursor
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function stripDoubledClosers(insertion, afterCursor) {
    const after = String(afterCursor ?? '').replace(/^\s+/, '');
    let value = String(insertion ?? '').replace(/\r\n/g, '\n');
    if (!after) return value;
    for (const closer of ['}', ')', ']', ';', ',']) {
        if (!after.startsWith(closer)) continue;
        const escaped = closer.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const doubled = `${closer}\n${closer}`;
        while (value.includes(doubled)) value = value.replace(doubled, closer);
        const rows = value.replace(/\n+$/, '').split('\n');
        while (rows.length > 0 && rows.at(-1).trim() === closer) rows.pop();
        if (rows.length > 0) {
            const last = rows.at(-1);
            const stripped = last.replace(new RegExp(`${escaped}[ \\t]*$`), '');
            if (stripped !== last) rows[rows.length - 1] = stripped.replace(/[ \t]+$/, '');
        }
        value = rows.join('\n');
    }
    return value;
}

/**
 * The start of the unfinished group at the end of the line before the cursor.
 *
 * `console.log(message` holds the open call `(message`; `const msg = "Hello` holds the
 * open string `"Hello`. A model that repeats that group in its answer (`(message, value)`)
 * is echoing the buffer, and the group is dropped.
 *
 * @param {string} linePrefix the text of the cursor line before the cursor
 * @returns {string} the unfinished group, or an empty string
 * @ai.hint pure
 */
function openGroupOf(linePrefix) {
    const text = String(linePrefix ?? '');
    let depth = 0;
    let quote = '';
    for (let index = text.length - 1; index >= 0; index -= 1) {
        const char = text[index];
        if (quote) {
            if (char === quote && text[index - 1] !== '\\') return text.slice(index);
            continue;
        }
        if (char === '"' || char === "'" || char === '`') {
            // A quote closes the group when it opens backwards: `"Hello` has an odd count
            // of quotes, and the scan from the end finds the opening one.
            let count = 0;
            for (let cursor = index; cursor >= 0; cursor -= 1) {
                if (text[cursor] === char && text[cursor - 1] !== '\\') count += 1;
            }
            if (count % 2 === 1) return text.slice(index);
            continue;
        }
        if (char === ')' || char === ']' || char === '}') {
            depth += 1;
            continue;
        }
        if (char === '(' || char === '[' || char === '{') {
            if (depth === 0) return text.slice(index);
            depth -= 1;
            continue;
        }
    }
    return '';
}

/**
 * Drop the copy of the current line, or of the word or punctuation the cursor is on.
 * @param {string} value
 * @param {string} linePrefix
 * @returns {string}
 * @ai.hint pure
 * @ai.hint legacy-0.2
 */
function stripEchoedPrefix(value, linePrefix) {
    if (!value || !linePrefix) return value;
    if (value.startsWith(linePrefix)) {
        const rest = value.slice(linePrefix.length);
        // The model echoed the cursor marker itself: `const total = a| + b;`.
        return rest.startsWith('|') ? rest.slice(1) : rest;
    }
    const code = linePrefix.trimStart();
    if (code && value.startsWith(code)) {
        const rest = value.slice(code.length);
        return rest.startsWith('|') && rest.slice(1).startsWith(linePrefix.slice(code.length).trimEnd() || '') ? rest.slice(1) : rest;
    }
    // The first line of the answer is the tail of the line before the cursor: the model
    // re-wrote the statement from a point inside it (`= getValue()` after `const value = getValue()`).
    const splitAt = value.indexOf('\n');
    const head = (splitAt === -1 ? value : value.slice(0, splitAt)).trim();
    const rest = splitAt === -1 ? '' : value.slice(splitAt);
    if (head.length >= 2 && linePrefix.trimEnd().endsWith(head) && head !== linePrefix.trimEnd()) {
        return rest;
    }
    // The unfinished group of the line (`(message` after `log`, `"Hello` after `=`):
    // the model repeated the call or the string from its start.
    const group = openGroupOf(linePrefix);
    if (group && group.length >= 2 && value.startsWith(group)) return value.slice(group.length);
    const word = linePrefix.match(/[\w$]+$/);
    if (word && value.startsWith(word[0])) return value.slice(word[0].length);
    // The model repeated the member access of the last word: `.message` after `log(message`.
    if (word && value.startsWith(`.${word[0]}`)) return value.slice(word[0].length + 1);
    // `.` and the opening brackets are echoes. `+`, `=` and `|` stay: `++` and `||` are
    // still valid insertions.
    const punct = linePrefix.match(/[.,([{'"`]+$/);
    if (!punct) return value;
    const mark = punct[0];
    const max = Math.min(mark.length, value.length);
    for (let size = max; size > 0; size -= 1) {
        const echoed = mark.slice(-size);
        if (!value.startsWith(echoed)) continue;
        const next = value[size];
        if (next && echoed.endsWith(next)) continue;
        return value.slice(size);
    }
    return value;
}

/** The operators that may legitimately double (`+=`, `||`, `&&`, `==`, `=>`). */
const DOUBLING = /[=+|&<>!?:-]/;

/** The two-character operators that are one token, not two. */
const TWO_CHAR = new Set(['+=', '-=', '*=', '/=', '||', '&&', '==', '!=', '<=', '>=', '=>', '??', '++', '--', '|=', '&=', '^=']);

/**
 * Whether the end of the insertion is one half of an operator the buffer already holds.
 * ` |` after `value` and before ` || other` is the start of `||`, not an echo of `|`.
 *
 * @param {string} head the first line of the insertion
 * @param {string} suffix the text after the cursor (without the leading spaces)
 * @returns {boolean}
 * @ai.hint pure
 */
function continuesOperator(head, suffix) {
    const last = head[head.length - 1];
    if (!DOUBLING.test(last)) return false;
    const before = head[head.length - 2] ?? '';
    const next = suffix[1] ?? '';
    if (before && TWO_CHAR.has(before + last)) {
        // `+=` in the insertion would become `+= +` when the buffer starts with `+`.
        return true;
    }
    if (next && TWO_CHAR.has(last + next)) {
        // `a| || b`: the insertion ` |` would start the `||` of the buffer.
        return true;
    }
    return false;
}

/**
 * Drop the part at the end of the insertion that duplicates the beginning of the text
 * after the cursor.
 *
 * A completion in the middle of a line is an insertion **between** the text before the
 * cursor and the text after it: `a| + b;` needs nothing before `+`, `getValue()|;` needs
 * nothing before `;`, `string| | number;` needs nothing before `|`. The model often repeats
 * the punctuation that already follows the cursor — with or without the space the buffer
 * has — and the editor would show `a+ + b;`. The part of the end of the insertion that
 * equals the beginning of the suffix (spaces ignored) is removed, as long as the text after
 * the cursor has real content: the trailing spaces of the end of a line are not a suffix
 * the insertion should stop before.
 *
 * @param {string} value the insertion
 * @param {string} lineSuffix the text of the cursor line after the cursor
 * @returns {string}
 * @ai.hint pure
 * @exports
 */
export function stripLeadingEchoOfSuffix(value, lineSuffix) {
    if (!value || !lineSuffix) return value;
    const suffix = String(lineSuffix);
    if (!/\S/.test(suffix)) return value;
    const splitAt = value.indexOf('\n');
    const head = splitAt === -1 ? value : value.slice(0, splitAt);
    const rest = splitAt === -1 ? '' : value.slice(splitAt);
    const headCore = head.replace(/[ \t]+$/, '');
    if (!headCore) return value;
    const suffixTrim = suffix.replace(/^\s+/, '');
    const max = Math.min(headCore.length, suffixTrim.length);
    for (let size = max; size >= 1; size -= 1) {
        const tail = headCore.slice(-size);
        const prefix = suffixTrim.slice(0, size);
        if (tail !== prefix) continue;
        if (size === 1 && continuesOperator(headCore, suffixTrim)) continue;
        return headCore.slice(0, headCore.length - size).replace(/[ \t]+$/, '') + rest;
    }
    return value;
}

/**
 * Drop the start of the suffix of the line when the insertion already ends with it, and
 * the echo of the whole suffix when the insertion holds it.
 *
 * @param {string} value
 * @param {string} lineSuffix
 * @returns {string}
 * @ai.hint pure
 */
function stripEchoedSuffix(value, lineSuffix) {
    if (!value || !lineSuffix) return value;
    const suffix = String(lineSuffix);
    if (!/\S/.test(suffix)) return value;
    const splitAt = value.indexOf('\n');
    const head = splitAt === -1 ? value : value.slice(0, splitAt);
    const rest = splitAt === -1 ? '' : value.slice(splitAt);
    const suffixTrim = suffix.replace(/^\s+/, '');
    // The insertion holds the whole suffix: `a = 1;` for `a| = 1;` after the prefix echo.
    if (suffixTrim.length >= 2) {
        const at = head.lastIndexOf(suffixTrim);
        if (at >= 0 && at + suffixTrim.length === head.replace(/[ \t]+$/, '').length) {
            return head.slice(0, at).replace(/[ \t]+$/, '') + rest;
        }
        const compact = suffixTrim.replace(/\s+/g, '');
        const withoutEnd = compact.replace(/[;,)\]}]+$/, '');
        const compactHead = head.replace(/\s+/g, '');
        if (withoutEnd.length >= 2 && compactHead.endsWith(withoutEnd)) {
            // Remove the echoed group from the head by its compact length.
            let seen = 0;
            let index = head.length;
            for (; index > 0 && seen < withoutEnd.length; index -= 1) {
                if (!/\s/.test(head[index - 1])) seen += 1;
            }
            if (seen >= withoutEnd.length) return head.slice(0, index).replace(/[ \t]+$/, '') + rest;
        }
    }
    return stripLeadingEchoOfSuffix(value, lineSuffix);
}

/**
 * Drop a planning paragraph. A completion is the insertion, not an explanation of it.
 *
 * The indentation of a good insertion stays. An empty string means that nothing is shown.
 *
 * @param {string} text the text after the fence is stripped
 * @returns {string}
 * @exports
 * @ai.hint pure
 * @ai.hint legacy-0.2
 */
export function acceptInsertion(text, { language = '' } = {}) {
    const value = String(text ?? '');
    const sample = value.trim();
    if (!sample) return '';
    const words = sample.split(/\s+/);
    const markers = sample.match(/\b(need|likely|perhaps|should|want|infer|suggest|determine|probably)\b/gi) ?? [];
    if (markers.length >= 2 && words.length > 15) return '';
    if (/^(we|they|i|need|since|best|but|cursor)\b/i.test(sample) && words.length > 12) return '';
    if (/\bfs:(?:read|write|list)\b/.test(sample)) return '';
    // A note about the completion is a note in code, but a sentence in prose: the file
    // of plain text or markdown may legitimately be completed with sentences.
    const prose = /^(?:markdown|md|plaintext|text|txt|tex|latex|rst|asciidoc|restructuredtext|html|htm|xml)$/i.test(String(language ?? '').trim());
    if (!prose && looksLikeProse(sample, words)) return '';
    return value;
}

/**
 * Whether the answer is a sentence about the completion instead of the completion.
 *
 * A model asked for "the characters to insert" sometimes replies with a note: "Nothing to
 * insert.", "Empty answer.", "The text already has ...". Such a note is not code: it would
 * be inserted into the buffer as text.
 *
 * @param {string} sample the trimmed answer
 * @param {string[]} words the words of the answer
 * @returns {boolean}
 * @ai.hint pure
 */
function looksLikeProse(sample, words) {
    if (!/\s/.test(sample)) {
        // A bare filler word is a note, not code.
        return /^(?:empty|none|null|nothing|no|n\/a|nil|skip|ok)$/i.test(sample);
    }
    const oneLine = !sample.includes('\n');
    const sentence = /^(?:nothing|empty|no\s+(?:change|insertion|completion|answer)|there\s+is\s+nothing|the\s+(?:text|line|cursor|code|statement|expression|answer|completion|snippet|rest)\b|this\s+(?:is|line|code)\b|i\s+(?:cannot|can't|would|should|will)\b|already\s+(?:complete|present|there)\b|leave\s+it\b|no\s+need\b|it\s+is\s+already\b)/i.test(sample);
    if (sentence) return true;
    if (oneLine && words.length >= 3 && /[.!]$/.test(sample) && /[a-z]{3,}/.test(sample)) {
        // A one-line sentence of several words that ends with a full stop and names the
        // act of completion or the buffer: a note, not an insertion.
        if (/\b(insert|complet\w*|cursor|already|nothing|missing|answer|text|line|statement|expression)\b/i.test(sample)) return true;
    }
    return false;
}

/**
 * The bracket and quote balance of one line: whether it has a closer without an opener or
 * an odd number of quotes.
 *
 * @param {string} line
 * @returns {{ ok: boolean, depth: number }}
 * @ai.hint pure
 */
function lineBalance(line) {
    const pairs = { ')': '(', ']': '[', '}': '{' };
    const stack = [];
    let single = 0;
    let double = 0;
    let back = 0;
    const text = String(line ?? '');
    for (let index = 0; index < text.length; index += 1) {
        const char = text[index];
        if (char === '\\') {
            index += 1;
            continue;
        }
        if (char === "'") single += 1;
        else if (char === '"') double += 1;
        else if (char === '`') back += 1;
        else if (char === '(' || char === '[' || char === '{') stack.push(char);
        else if (pairs[char]) {
            if (!stack.length || stack[stack.length - 1] !== pairs[char]) return { ok: false, depth: -1 };
            stack.pop();
        }
    }
    return { ok: single % 2 === 0 && double % 2 === 0 && back % 2 === 0, depth: stack.length };
}

/**
 * Whether the insertion keeps the line as valid as it was without it.
 *
 * The text before the cursor and the text after it already belong to the buffer: an
 * insertion that closes a bracket the rest of the line already closes (`);` before
 * `, value);`) or opens a quote the line does not close (`: '` before ` : two;`) makes
 * the line invalid — such an answer is dropped.
 *
 * @param {string} insertion
 * @param {string} beforeCursor
 * @param {string} afterCursor
 * @returns {boolean}
 * @ai.hint pure
 */
function keepsLineBalance(insertion, beforeCursor, afterCursor) {
    const before = cursorLineBefore(beforeCursor);
    const rest = cursorLineAfter(afterCursor);
    // The end of a line is not a closed context: a completion there may open a group the
    // next lines close. The check applies where the caret stands before the rest of the
    // line, between two halves that both stay in the buffer.
    if (!/\S/.test(rest)) return true;
    const original = lineBalance(before + rest);
    if (!original.ok) return true;
    const combined = lineBalance(before + insertion + rest);
    if (!combined.ok) return false;
    if (combined.depth !== original.depth) return false;
    // `one| : two` is a ternary that already has its colon: an answer ending in `?` or
    // `??` before the colon would produce `one?? : two`. `??` is a nullish coalescing
    // operator that may legitimately come before a ternary; only a lone `?` is refused.
    if (/(?:^|[^?])\?\s*$/.test(insertion) && /^[\s]*:/.test(rest)) return false;
    if (/:\s*$/.test(insertion) && /^[\s]*:/.test(rest)) return false;
    return true;
}

/**
 * Keep only the characters that the buffer does not hold yet.
 *
 * An empty string means that nothing is shown.
 *
 * @param {string} insertion
 * @param {string} beforeCursor the text of the cursor line before the cursor
 * @param {string} afterCursor the text after the cursor, with the next line
 * @returns {string}
 * @exports
 * @ai.hint pure
 * @ai.hint legacy-0.2
 */
export function fitInsertion(insertion, beforeCursor, afterCursor) {
    let value = String(insertion ?? '').replace(/\r\n/g, '\n');
    if (!value) return '';
    value = stripModelTokens(value);
    if (!value) return '';
    // The model echoed the `|` cursor marker itself and nothing else: nothing to insert.
    if (value.trim() === '|') return '';
    value = stripEchoedPrefix(value, cursorLineBefore(beforeCursor));
    value = stripEchoedSuffix(value, cursorLineAfter(afterCursor));
    value = stripDoubledClosers(value, afterCursor);
    if (!value.trim()) return '';
    if (!keepsLineBalance(value, beforeCursor, afterCursor)) return '';
    return value;
}

/**
 * Whether the question is worth the money.
 *
 * A completion is asked on every pause of the typing, and a place where there is nothing
 * to continue is a place where the model invents something nobody asked for. The house does
 * not pay for that: the answer is empty and no request goes out.
 *
 * The cursor must stand **after** something: after a letter, a bracket, a quote, a dot or a
 * space. A cursor at the very start of a line under blank lines is not a place where
 * anything can be completed.
 *
 * @param {object} context the answer of `buildCompletionContext`
 * @returns {boolean}
 * @ai.hint pure
 */
function worthAsking(context) {
    const before = String(context?.beforeCursor ?? '');
    if (before.trim()) return true;
    // A new line under code is a place where a completion is expected — the closing brace,
    // the next statement. Only a place with nothing above it is not asked about.
    const rows = String(context?.focus ?? '').split('\n');
    const at = Number(context?.cursorLine ?? 0) - Number(context?.startLine ?? 0);
    for (let index = at - 1; index >= 0 && index >= at - 2; index -= 1) {
        if (String(rows[index] ?? '').trim()) return true;
    }
    return false;
}

/**
 * The completion of one frame of the editor.
 *
 * The frame holds the file and the cursor: `{ id, content, cursor: { line, character } }`.
 * The frame may also name the **model** of the completion: the editor knows the model
 * the user wants for the ghost text, and the model of the completion of the house is
 * the model of the agent when the frame says nothing.
 *
 * **The completion is the most expensive small thing the house does**: it is asked on
 * every pause of the typing, so every token is paid for hundreds of times a day. Four
 * things keep the bill small:
 *
 *   - the window is small (see `MAX_COMPLETION_CONTEXT_BYTES` and `COMPLETION_WINDOWS`);
 *   - the answer is capped (`completion.maxOutputTokens`) — the reasoning included;
 *   - the effort is off by default, and pulled to what the model really takes;
 *   - the same question asked twice is answered from the memory of the house, for free.
 *
 * @param {{ client: object, config?: object|null, frame: object, signal?: AbortSignal|null }} options
 * @returns {Promise<{ id: string|null, text: string, context: object, raw: object|null, cached?: boolean, skipped?: boolean }>}
 * @exports
 * @ai.hint io
 */
export async function completeAtCursor({ client, config = null, frame = {}, signal = null } = {}) {
    if (!client?.responses?.create) throw new Error('The completion needs an API client.');
    const sizes = {};
    if (Number.isSafeInteger(config?.completion?.maxContextBytes) && config.completion.maxContextBytes > 0) {
        sizes.maxContextBytes = config.completion.maxContextBytes;
    }
    if (Number.isSafeInteger(config?.completion?.maxFrameBytes) && config.completion.maxFrameBytes > 0) {
        sizes.maxFrameBytes = config.completion.maxFrameBytes;
    }
    const context = buildCompletionContext({
        content: frame.content,
        cursor: frame.cursor,
        path: frame.path,
        language: frame.language,
        ...sizes,
    });
    const id = typeof frame.id === 'string' ? frame.id : null;
    // Nothing to continue: the answer is empty, and no request goes out.
    if (!worthAsking(context)) {
        return { id, text: '', context, raw: null, skipped: true };
    }
    // The model of the frame wins over the model of the house: the editor asks for the
    // model the user named, and the completion of the house is the model of the agent
    // when the frame says nothing.
    const asked = typeof frame.model === 'string' && frame.model.trim() ? frame.model.trim() : null;
    const wantedEffort = config?.completion?.effort ?? DEFAULT_COMPLETION_EFFORT;
    const model = resolveModelRef(asked ?? config?.completion?.model ?? config?.model ?? null, config, {
        effort: wantedEffort,
    });
    // The effort the card of the model says it takes. The house asks for the cheapest one
    // first — a host that refuses it and names the field loses the field of the reasoning
    // altogether, which is even cheaper — and falls back to this one when the host refuses
    // it without naming anything.
    const fallbackEffort = snapEffort(wantedEffort, getModelProfile(model, config)) ?? wantedEffort;
    // The same question was asked a moment ago: the house remembers the answer.
    const key = `${model}\u0000${wantedEffort}\u0000${context.prompt}`;
    const remembered = cacheGet(key);
    if (remembered !== null) {
        return { id, text: remembered, context, raw: null, cached: true };
    }
    const wanted = Number.isSafeInteger(config?.completion?.maxOutputTokens) && config.completion.maxOutputTokens > 0
        ? config.completion.maxOutputTokens
        : DEFAULT_COMPLETION_MAX_OUTPUT_TOKENS;
    const ask = (effort) => client.responses.create({
        model,
        instructions: COMPLETION_INSTRUCTIONS,
        input: context.prompt,
        effort,
        // The ghost text may live on another gateway than the agent: the pool of the
        // completion (`completionBackends`) is asked when the config names one.
        kind: 'completion',
        // The cap of the answer: an insertion is a few characters, and the reasoning is
        // billed as the answer.
        maxOutputTokens: maxOutputFor(model, config, wanted),
        signal,
    });
    let raw;
    try {
        raw = await ask(wantedEffort);
    } catch (error) {
        // The host refused the cheapest effort and named nothing, so the client could not
        // drop the field. A refusal is not billed: the house asks again with the effort the
        // card of the model says it takes.
        if (fallbackEffort === wantedEffort || signal?.aborted) throw error;
        raw = await ask(fallbackEffort);
    }
    const parsed = parseResponse(raw);
    // The answer was cut by the cap: a half-written insertion is worse than nothing. The
    // model wrote the whole line and the cap stopped it in the middle — the user sees a
    // broken fragment, and accepts it never.
    if (parsed.status === 'incomplete' || parsed.status === 'failed') {
        return { id, text: '', context, raw, skipped: true };
    }
    const insertion = fitInsertion(
        acceptInsertion(stripModelTokens(stripCompletion(parsed.text)), { language: frame.language }),
        context.beforeCursor,
        context.afterCursor,
    );
    // Nothing but spaces or newlines is not an insertion: a leak of the chat format or a
    // blank line of an empty answer would only add noise at the caret.
    const text = insertion.trim() ? insertion : '';
    cachePut(key, text);
    return {
        id,
        text,
        context,
        raw,
    };
}
