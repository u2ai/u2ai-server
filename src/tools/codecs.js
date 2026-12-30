/**
 * @file src/tools/codecs.js
 * @module tools/codecs
 * @purpose The tools that read and change encoded content: URI/URL/base64 text, inline
 *          base64 assets (data URLs, SVG icons) and compressed archives.
 *
 *   The model reads and writes text. A wall of `%D0%BF`, a `data:image/svg+xml;base64,…`
 *   or an `index.html.gz` is not text it can work with. These helpers turn the encoded
 *   content into text and back, keeping the file format and the code around it.
 *
 * @depends node:fs/promises, agent/access, tools/filesystem, shared/archive,
 *          shared/text-codec, shared/inline-base64, shared/format
 * @usedBy tools/tools
 * @exports decodeTextTool, readBase64Tool, editBase64Tool, readArchiveTextTool
 * @ai.tags tools, codec, base64, archive
 * @ai.hint io
 */

import path from 'node:path';
import { readFile, stat } from 'node:fs/promises';
import { resolveInside } from '../agent/access.js';
import { readTextFile, writeTextFile } from './filesystem.js';
import { archiveFormatOf, readArchive, ARCHIVE_MAX_BYTES } from '@u2ai/shared/archive';
import { decodeText, encodeText } from '@u2ai/shared/text-codec';
import {
    findBase64Payloads,
    pickBase64Payload,
    readBase64Payload,
    replaceBase64Payload,
} from '@u2ai/shared/inline-base64';
import { formatBytes } from '../shared/format.js';

/**
 * Read the text of a file, unpacking it in memory when it is a compressed file.
 * @param {{ root: string, file: string, maxBytes?: number }} options
 * @returns {Promise<{ rel: string, text: string, archive: object|null }>}
 * @ai.hint io
 */
async function readSourceText({ root, file, maxBytes = 4 * 1024 * 1024 }) {
    const { abs, rel } = await resolveInside(root, file, { allowRoot: false });
    const info = await stat(abs).catch(() => null);
    if (!info) throw new Error(`The file is not found: ${file}`);
    if (!info.isFile()) throw new Error(`It is not a file: ${file}`);
    const raw = await readFile(abs);
    let buffer = raw;
    let archive = null;
    const format = archiveFormatOf(path.basename(abs), raw);
    if (format) {
        try {
            const unpacked = readArchive(raw, {
                name: path.basename(abs),
                maxBytes: Math.max(ARCHIVE_MAX_BYTES, maxBytes),
            });
            buffer = unpacked.bytes;
            archive = { format: unpacked.format, entry: unpacked.entry, innerName: unpacked.innerName };
        } catch (error) {
            throw new Error(`The compressed file ${rel} cannot be read: ${error?.message ?? error}`);
        }
    }
    if (buffer.length > maxBytes) {
        throw new Error(`The file ${rel} is bigger than the limit ${formatBytes(maxBytes)}.`);
    }
    if (buffer.subarray(0, 8192).includes(0)) {
        throw new Error(`The file ${rel} is binary; it is not a text file.`);
    }
    try {
        return { rel, text: new TextDecoder('utf-8', { fatal: true }).decode(buffer), archive };
    } catch {
        throw new Error(`The file ${rel} is not UTF-8.`);
    }
}

/**
 * Decode or encode a text: URI/URL percent-encoding, base64/base64url, hex, HTML entities.
 * @param {{ text: string, encoding?: string, direction?: 'decode'|'encode' }} args
 * @returns {{ text: string, data: object }}
 * @exports
 * @ai.hint pure
 */
export function decodeTextTool({ text, encoding = 'auto', direction = 'decode' }) {
    if (typeof text !== 'string') throw new Error('The text must be a string.');
    if (Buffer.byteLength(text, 'utf8') > 1024 * 1024) throw new Error('The text is bigger than the limit (1 MB).');
    const mode = String(direction ?? 'decode').trim().toLowerCase();
    if (mode === 'encode') {
        const encoded = encodeText(text, { encoding: encoding || 'uri_component' });
        return {
            text: encoded.text,
            data: { direction: 'encode', encoding: encoded.encoding, bytes: Buffer.byteLength(encoded.text, 'utf8') },
        };
    }
    if (mode !== 'decode') throw new Error('The direction must be decode or encode.');
    const decoded = decodeText(text, { encoding });
    if (decoded.binary) {
        const hex = decoded.hex ?? '';
        return {
            text: `The decoded bytes are binary (${decoded.bytes ?? 0} bytes; ${decoded.encoding}). First bytes in hex: ${hex}`,
            data: {
                direction: 'decode',
                encoding: decoded.encoding,
                binary: true,
                bytes: decoded.bytes ?? 0,
                hex,
            },
        };
    }
    return {
        text: decoded.encoding === 'none' ? `Nothing was decoded (the text is not encoded or the encoding is not known):\n${decoded.text}` : decoded.text,
        data: {
            direction: 'decode',
            encoding: decoded.encoding,
            binary: false,
            bytes: decoded.bytes ?? null,
        },
    };
}

/**
 * Read the base64 payloads of a text file (data URLs and long quoted base64 literals).
 * @param {{ root: string, file: string, index?: number|null, line?: number|null, mime?: string|null }} args
 * @returns {Promise<{ text: string, data: object }>}
 * @exports
 * @ai.hint io
 */
export async function readBase64Tool({ root, file, index = null, line = null, mime = null }) {
    const source = await readSourceText({ root, file });
    const payloads = findBase64Payloads(source.text);
    if (!payloads.length) {
        return {
            text: `The file ${source.rel} has no inline base64 payload: no data:…;base64 and no quoted base64 literal.`,
            data: { rel: source.rel, count: 0, payloads: [] },
        };
    }
    const selected = Number.isInteger(index) || Number.isInteger(line) || (mime && String(mime).trim());
    if (selected) {
        const chosen = pickBase64Payload(payloads, { index, line, mime });
        return {
            text: `The inline payload of ${source.rel}:\n${readBase64Payload(chosen, { detail: true })}`,
            data: {
                rel: source.rel,
                count: payloads.length,
                selected: {
                    index: chosen.index,
                    line: chosen.line,
                    source: chosen.source,
                    mime: chosen.mime,
                    size: chosen.bytes.length,
                    textKind: chosen.kind,
                },
            },
        };
    }
    const single = payloads.length === 1;
    const lines = payloads.map((payload) => readBase64Payload(payload, { detail: single }));
    const note = single
        ? 'The file has one inline payload; its decoded content is above. Use edit_base64 with `content` to change it.'
        : `Use read_base64 with index / line / mime to see the decoded content of one payload, and edit_base64 to change it.`;
    return {
        text: `The inline base64 payloads of ${source.rel} (${payloads.length}):\n${lines.join('\n')}\n\n${note}`,
        data: {
            rel: source.rel,
            count: payloads.length,
            payloads: payloads.map((payload) => ({
                index: payload.index,
                line: payload.line,
                source: payload.source,
                mime: payload.mime,
                size: payload.bytes.length,
                textKind: payload.kind,
            })),
        },
    };
}

/**
 * Replace one inline base64 payload of a text file with new decoded content or bytes.
 * @param {{ root: string, file: string, index?: number|null, line?: number|null, mime?: string|null,
 *           content?: string|null, base64?: string|null, sourceFile?: string|null, newMime?: string|null,
 *           force?: boolean, backupDir?: string|null, maxBytes?: number }} args
 * @returns {Promise<{ text: string, data: object }>}
 * @exports
 * @ai.hint io
 */
export async function editBase64Tool({
    root,
    file,
    index = null,
    line = null,
    mime = null,
    content = null,
    base64 = null,
    sourceFile = null,
    newMime = null,
    force = false,
    backupDir = null,
    maxBytes = 4 * 1024 * 1024,
}) {
    const source = await readSourceText({ root, file, maxBytes });
    let sourceBytes = null;
    if (typeof sourceFile === 'string' && sourceFile.trim()) {
        const inside = await resolveInside(root, sourceFile, { allowRoot: false });
        if (inside.rel === source.rel) throw new Error('The source_file must be another file, not the file being edited.');
        const info = await stat(inside.abs).catch(() => null);
        if (!info?.isFile()) throw new Error(`The source file is not found: ${sourceFile}`);
        if (info.size > maxBytes) throw new Error(`The source file is bigger than the limit ${formatBytes(maxBytes)}.`);
        sourceBytes = await readFile(inside.abs);
    }
    const replaced = replaceBase64Payload(source.text, {
        index,
        line,
        mime,
        content,
        base64,
        sourceBytes,
        newMime,
        maxBytes,
    });
    const written = await writeTextFile({
        root,
        file,
        content: replaced.text,
        entry: source.archive?.entry ?? null,
        overwrite: true,
        maxBytes,
        backupDir,
        force: force === true,
    });
    const where = `#${replaced.payload.index} (line ${replaced.payload.line}, ${replaced.payload.mime})`;
    return {
        text: `Replaced the inline payload ${where} of ${written.rel} (${formatBytes(replaced.oldSize)} → ${formatBytes(replaced.size)})`
            + `${written.archive ? ` and packed the ${written.archive.format} file back (${formatBytes(written.archive.packedBytes)})` : ''}.`,
        data: {
            rel: written.rel,
            index: replaced.payload.index,
            line: replaced.payload.line,
            mime: replaced.mime,
            oldSize: replaced.oldSize,
            size: replaced.size,
            archive: written.archive ?? null,
        },
    };
}

/**
 * Read a compressed file (`.gz`, `.br`, `.bz`/`.bz2`, `.zip`) by unpacking it in memory.
 * @param {{ root: string, file: string, entry?: string|null, startLine?: number|null,
 *           endLine?: number|null, maxBytes?: number }} args
 * @returns {Promise<{ text: string, data: object }>}
 * @exports
 * @ai.hint io
 */
export async function readArchiveTextTool({ root, file, entry = null, startLine = null, endLine = null, maxBytes = 256 * 1024 }) {
    const out = await readTextFile({ root, file, entry, startLine, endLine, maxBytes });
    return {
        text: out.text,
        data: {
            rel: file,
            totalLines: out.totalLines,
            from: out.from,
            to: out.to,
            bytes: out.bytes,
            truncated: out.truncated,
            archive: out.archive ?? null,
        },
    };
}
