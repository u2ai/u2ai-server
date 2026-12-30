/**
 * @file src/tools/filesystem.js
 * @module tools/filesystem
 * @purpose List, read, search, write, replace, delete, and copy the files of the root.
 *
 *   Every function takes the root of the run and a path relative to it. The path is
 *   resolved by `agent/access`, so no tool of this package can reach outside the root or
 *   touch a secret — the rule lives in one place.
 *
 *   The answers are plain text: the model reads them, not a program. A tool that lists a
 *   tree returns the tree; a tool that reads a file returns numbered lines.
 *
 * @depends node:path, node:fs/promises, agent/access, access/index, shared/format
 * @usedBy tools/tools, agent/roles, server/mcp
 * @exports listFiles, readTextFile, searchFiles, writeTextFile, replaceInFile, deleteFile,
 *          makeDirectory, copyPath, isBinaryFile, globMatcher, globPattern, matchesGlob
 * @ai.tags filesystem, tools
 * @ai.hint io
 * @ai.hint legacy-0.2
 */

import path from 'node:path';
import {
    readFile,
    mkdir,
    stat,
    readdir,
    unlink,
    copyFile,
    open,
} from 'node:fs/promises';
import { resolveInside, isForbiddenDirName, isProtectedFileName, NOISY_DIRS } from '../agent/access.js';
import { createAccess } from '@u2ai/shared/access';
import { checkCode, problemsText } from '@u2ai/shared/code-check';
import { formatBytes } from '../shared/format.js';
import { writeFileAtomic } from '@u2ai/shared/house';
import {
    ARCHIVE_MAX_BYTES,
    archiveFormatOf,
    innerNameOf,
    readArchive,
    writeArchive,
} from '@u2ai/shared/archive';

const utf8 = new TextDecoder('utf-8', { fatal: true });
const isBinaryBuffer = (buffer) => Boolean(buffer && buffer.subarray(0, 8192).includes(0));

/**
 * Whether the file looks binary: the first 8 KiB hold a NUL byte.
 * @param {string} abs
 * @param {number} size
 * @returns {Promise<boolean>}
 * @exports
 * @ai.hint io
 */
export async function isBinaryFile(abs, size) {
    const handle = await open(abs, 'r');
    try {
        const sample = Buffer.alloc(Math.min(8192, size));
        const { bytesRead } = await handle.read(sample, 0, sample.length, 0);
        return sample.subarray(0, bytesRead).includes(0);
    } finally {
        await handle.close();
    }
}

/**
 * Copy the current version of a file into the backup directory before it is changed.
 * @param {string} abs
 * @param {string} rel
 * @param {string|null} backupDir
 * @returns {Promise<string|null>}
 * @ai.hint io
 */
async function backup(abs, rel, backupDir) {
    if (!backupDir) return null;
    const target = path.join(backupDir, ...rel.split('/'));
    await mkdir(path.dirname(target), { recursive: true });
    let destination = target;
    let index = 1;
    while (await stat(destination).catch(() => null)) destination = `${target}.${index++}.bak`;
    await copyFile(abs, destination);
    return destination;
}

/**
 * List a tree of directories, mark the noisy folders, and stop at the limit.
 *
 * A path that does not exist yet lists the nearest existing parent instead of failing:
 * a probe of a directory that `write_file` will create still answers with a tree.
 *
 * The walk itself belongs to the access layer: the tool asks the system for the listing
 * and only keeps the shape the model reads.
 * @param {{ root: string, dir?: string, depth?: number, includeHidden?: boolean, maxEntries?: number }} options
 * @returns {Promise<{ text: string, count: number, truncated: boolean, missing?: string }>}
 * @exports
 * @ai.hint io
 */
export async function listFiles({ root, dir = '.', depth = 2, includeHidden = false, maxEntries = 400 }) {
    const access = createAccess({ root });
    const listing = await access.fs.listFiles(dir, { depth, limit: maxEntries, includeHidden });
    return {
        text: listing.text,
        count: listing.count,
        truncated: listing.truncated,
        ...(listing.missing ? { missing: listing.missing } : {}),
    };
}

/**
 * Read a text file and return its numbered lines.
 *
 * A compressed file (`.gz`, `.br`, `.bz`/`.bz2`, `.zip`) is unpacked in memory first: the
 * model reads the inner text, and the file stays compressed on the disk. A zip with one
 * file entry is read as it is; a zip with several entries needs `entry` (the file name
 * inside the archive).
 * @param {{ root: string, file: string, entry?: string|null, startLine?: number|null,
 *           endLine?: number|null, maxBytes?: number }} options
 * @returns {Promise<{ text: string, totalLines: number, from: number, to: number, bytes: number,
 *           truncated: boolean, archive?: object }>}
 * @exports
 * @ai.hint io
 */
export async function readTextFile({ root, file, entry = null, startLine = null, endLine = null, maxBytes = 256 * 1024 }) {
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
                entry,
                maxBytes: Math.max(ARCHIVE_MAX_BYTES, maxBytes),
            });
            buffer = unpacked.bytes;
            archive = {
                format: unpacked.format,
                entry: unpacked.entry,
                innerName: unpacked.innerName,
                entries: unpacked.entries,
                compressedBytes: raw.length,
                unpackedBytes: buffer.length,
            };
        } catch (error) {
            throw new Error(`The compressed file ${rel} cannot be read: ${error?.message ?? error}`);
        }
    }
    if (isBinaryBuffer(buffer)) {
        throw new Error(archive
            ? `The content ${archive.entry} inside ${rel} is binary (${formatBytes(buffer.length)}); a picture needs the tool of the images.`
            : `The file is binary (${formatBytes(info.size)}); a picture needs the tool of the images.`);
    }
    let text;
    try {
        text = utf8.decode(buffer);
    } catch {
        throw new Error(archive ? `The content ${archive.entry} inside ${rel} is not UTF-8.` : `The file ${rel} is not UTF-8.`);
    }
    const lines = text.split(/\r?\n/);
    const total = lines.length;
    const from = Math.max(1, startLine ?? 1);
    let to = Math.min(total, endLine ?? total);
    if (from > total) throw new Error(`The start_line ${from} is bigger than the number of the lines (${total}).`);
    let selected = lines.slice(from - 1, to);
    let bytes = Buffer.byteLength(selected.join('\n'));
    let truncated = false;
    while (bytes > maxBytes && selected.length > 1) {
        selected = selected.slice(0, Math.max(1, Math.floor(selected.length * (maxBytes / bytes) * 0.9)));
        bytes = Buffer.byteLength(selected.join('\n'));
        truncated = true;
        to = from + selected.length - 1;
    }
    const width = String(to).length;
    const numbered = selected.map((line, index) => `${String(from + index).padStart(width)}| ${line}`).join('\n');
    const tail = truncated ? ' (cut by the size; ask for a range)' : '';
    const label = archive
        ? `${rel} (${archive.format}: ${archive.entry}, unpacked ${formatBytes(archive.unpackedBytes)})`
        : rel;
    const header = `# ${label} — the lines ${from}-${to} of ${total}${tail}`;
    return {
        text: `${header}\n${numbered}`,
        totalLines: total,
        from,
        to,
        bytes: buffer.length,
        truncated,
        ...(archive ? { archive } : {}),
    };
}

/**
 * The matcher of a pattern of the names of the files.
 *
 * A pattern is a glob: `*` is any text except the slash, `**` is any text, `?` is one
 * character. A pattern without a slash matches the name of the file, a pattern with a
 * slash matches the path of the file from the root.
 * @param {string} pattern
 * @returns {RegExp|null}
 * @exports
 * @ai.hint pure
 */
export function globMatcher(pattern) {
    const text = String(pattern ?? '').trim();
    if (!text) return null;
    // The `**` is a placeholder first: the replacement of it must not be eaten by the
    // replacement of the single `*`.
    const body = text
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*/g, '\u0000')
        .replace(/\*/g, '[^/]*')
        .replace(/\?/g, '[^/]')
        .replace(/\u0000/g, '.*');
    // The pattern is not anchored at the start: the `**` of it may be empty, and the
    // pattern must find the file by its path — `src/components/menu/menu.tsx`.
    const head = body.startsWith('.*') ? `^${body}` : `^(?:.*/)?${body}`;
    return new RegExp(`${head}(?:/.*)?$`, 'i');
}

/**
 * The glob of a tool request: braces, comma lists, `!` exclusions and backslashes.
 *
 * A model writes `*.{ts,svelte}`, `*.ts, *.tsx`, `!tests/**` or `src\lib\*.ts`; the
 * plain `globMatcher` treated the braces and the commas as literals and found nothing.
 * @param {string} pattern
 * @returns {{ include: RegExp[], exclude: RegExp[], empty: boolean }}
 * @exports
 * @ai.hint pure
 */
export function globPattern(pattern) {
    const text = String(pattern ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!text) return { include: [], exclude: [], empty: true };
    const include = [];
    const exclude = [];
    for (const piece of splitGlobList(text)) {
        const part = piece.trim();
        if (!part) continue;
        const negated = part.startsWith('!');
        const body = negated ? part.slice(1) : part;
        for (const variant of expandBraces(body)) {
            const compiled = globMatcher(variant);
            if (!compiled) continue;
            (negated ? exclude : include).push(compiled);
        }
    }
    return { include, exclude, empty: !include.length && !exclude.length };
}

/**
 * Split a list of glob patterns on the commas outside `{a,b}` groups.
 * @param {string} text
 * @returns {string[]}
 * @ai.hint pure
 */
function splitGlobList(text) {
    const out = [];
    let depth = 0;
    let current = '';
    for (const character of text) {
        if (character === '{') depth += 1;
        else if (character === '}') depth = Math.max(0, depth - 1);
        if (character === ',' && depth === 0) {
            out.push(current);
            current = '';
            continue;
        }
        current += character;
    }
    out.push(current);
    return out;
}

/**
 * Expand `*.{ts,svelte}` → `*.ts`, `*.svelte`.
 * @param {string} pattern
 * @returns {string[]}
 * @ai.hint pure
 */
function expandBraces(pattern) {
    const text = String(pattern ?? '');
    const open = text.indexOf('{');
    if (open < 0) return [text];
    let depth = 0;
    let close = -1;
    for (let index = open; index < text.length; index += 1) {
        if (text[index] === '{') depth += 1;
        else if (text[index] === '}') {
            depth -= 1;
            if (depth === 0) { close = index; break; }
        }
    }
    if (close < 0) return [text];
    const head = text.slice(0, open);
    const tail = text.slice(close + 1);
    const options = [];
    let current = '';
    depth = 0;
    for (const character of text.slice(open + 1, close)) {
        if (character === '{') depth += 1;
        if (character === '}') depth -= 1;
        if (character === ',' && depth === 0) { options.push(current); current = ''; continue; }
        current += character;
    }
    options.push(current);
    const out = [];
    for (const option of options) {
        for (const rest of expandBraces(`${head}${option}${tail}`)) out.push(rest);
    }
    return out;
}

/**
 * Whether a name or a path matches the glob of the tool request.
 * @param {{ include: RegExp[], exclude: RegExp[], empty: boolean }} glob
 * @param {string} relative
 * @param {string} name
 * @returns {boolean}
 * @ai.hint pure
 */
export function matchesGlob(glob, relative, name) {
    if (!glob || glob.empty) return true;
    if (glob.exclude.some((item) => item.test(name) || item.test(relative))) return false;
    if (glob.include.length && !glob.include.some((item) => item.test(name) || item.test(relative))) return false;
    return true;
}

/**
 * Find a text in the files of the root.
 *
 * With `inContent` the query is a grep over the text of the files and the hits are
 * `path:line: text`. Without it the query is matched against the paths of the files and
 * the hits are the paths themselves. `glob` limits the files by their name.
 * @param {{ root: string, query: string, dir?: string; regex?: boolean; inContent?: boolean;
 *           glob?: string; maxResults?: number; maxFileBytes?: number; includeNoisy?: boolean }} options
 * @returns {Promise<{ text: string, count: number, scanned: number, truncated: boolean }>}
 * @exports
 * @ai.hint io
 */
export async function searchFiles({
    root,
    query,
    dir = '.',
    regex = false,
    inContent = true,
    glob = '',
    maxResults = 60,
    maxFileBytes = 1024 * 1024,
    includeNoisy = false,
}) {
    if (typeof query !== 'string' || !query) throw new Error('The query of the search is empty.');
    const { abs, rel } = await resolveInside(root, dir);
    const globs = globPattern(glob);
    const names = globs.empty ? null : globs;
    let matcher = null;
    if (regex) {
        try {
            matcher = new RegExp(query, 'i');
        } catch (error) {
            throw new Error(`The regular expression is wrong: ${error.message}`);
        }
    }
    const results = [];
    let scanned = 0;
    let truncated = false;
    const byName = !inContent;
    const targetInfo = await stat(abs).catch(() => null);
    const oneFile = Boolean(targetInfo && targetInfo.isFile());
    /**
     * Look at one file: the glob cuts it before the text is read.
     * @param {string} full
     * @param {string} relative
     * @param {string} name
     * @returns {Promise<void>}
     * @ai.hint io
     */
    async function lookAt(full, relative, name) {
        if (truncated) return;
        if (names && !matchesGlob(names, relative, name)) return;
        if (byName) {
            const hit = matcher ? matcher.test(relative) : relative.toLowerCase().includes(query.toLowerCase());
            if (!hit) return;
            scanned += 1;
            results.push(relative);
            if (results.length >= maxResults) truncated = true;
            return;
        }
        const info = await stat(full).catch(() => null);
        if (!info || info.size > maxFileBytes) return;
        const buffer = await readFile(full);
        let inner = buffer;
        const format = archiveFormatOf(name, buffer);
        if (format) {
            try {
                inner = readArchive(buffer, { name, maxBytes: maxFileBytes }).bytes;
            } catch {
                return;
            }
        }
        if (isBinaryBuffer(inner)) return;
        let text;
        try {
            text = utf8.decode(inner);
        } catch {
            return;
        }
        scanned += 1;
        const lines = text.split(/\r?\n/);
        for (const [index, line] of lines.entries()) {
            const hit = matcher ? matcher.test(line) : line.toLowerCase().includes(query.toLowerCase());
            if (!hit) continue;
            results.push(`${relative}:${index + 1}: ${line.trim().slice(0, 240)}`);
            if (results.length >= maxResults) {
                truncated = true;
                break;
            }
        }
    }

    /**
     * Scan the text files under this directory until the limit of the results.
     * @param {string} current
     * @param {string} prefix
     * @returns {Promise<void>}
     * @ai.hint io
     */
    async function walk(current, prefix) {
        if (truncated) return;
        let entries;
        try {
            entries = await readdir(current, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            if (truncated) return;
            const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
            if (entry.isDirectory()) {
                if (entry.name === '.git') continue;
                if (includeNoisy ? entry.name === 'node_modules' : NOISY_DIRS.test(entry.name)) continue;
                if (isForbiddenDirName(entry.name)) continue;
                await walk(path.join(current, entry.name), relative);
            } else if (entry.isSymbolicLink() && !prefix) {
                // **The links of the root are the projects of the house.** The house keeps
                // its projects beside the workspace and links to them, and the search has to
                // reach them — otherwise the agent cannot find anything in the projects of
                // the house. The link is followed only when it is directly under the root of
                // the walk: a link deeper may lead anywhere.
                const link = path.join(current, entry.name);
                const info = await stat(link).catch(() => null);
                if (info?.isDirectory()) {
                    await walk(link, relative);
                }
            } else if (entry.isFile()) {
                if (isProtectedFileName(entry.name)) continue;
                await lookAt(path.join(current, entry.name), relative, entry.name);
            }
        }
    }

    if (oneFile) {
        if (isProtectedFileName(path.basename(abs))) throw new Error(`The file ${rel} is protected.`);
        await lookAt(abs, rel, path.basename(abs));
    } else {
        await walk(abs, rel === '.' ? '' : rel);
    }
    const note = truncated ? `\n…the results are cut (${maxResults})` : '';
    return {
        text: results.length
            ? `${results.join('\n')}${note}`
            : `Nothing was found (the files scanned: ${scanned}).`,
        count: results.length,
        scanned,
        truncated,
    };
}

/**
 * Create or overwrite a UTF-8 file, keeping the old bytes in the backup directory.
 *
 * The write is atomic: the bytes go to a file next to the target and the target is replaced
 * by a rename. A reader never sees half of a file, and a run that dies in the middle leaves
 * the old file and not a broken one.
 *
 * A compressed file (`.gz`, `.br`, `.bz`/`.bz2`, `.zip`) is written as text into the inner
 * content and packed back into the same format; the other entries of a zip stay untouched.
 * @param {{ root: string, file: string, content: string, entry?: string|null, overwrite?: boolean,
 *           maxBytes?: number, backupDir?: string|null, force?: boolean }} options
 *   `force` writes the text without the check of the code (a fixture, a generated file).
 * @returns {Promise<{ rel: string, bytes: number, created: boolean, backupPath: string|null,
 *           archive?: object }>}
 * @exports
 * @ai.hint io
 */
export async function writeTextFile({
    root,
    file,
    content,
    entry = null,
    overwrite = true,
    maxBytes = 4 * 1024 * 1024,
    backupDir = null,
    force = false,
}) {
    if (typeof content !== 'string') throw new Error('The content must be a string.');
    if (Buffer.byteLength(content) > maxBytes) throw new Error(`The content is bigger than the limit ${formatBytes(maxBytes)}.`);
    const { abs, rel } = await resolveInside(root, file, { forWrite: true, allowRoot: false });
    const existing = await stat(abs).catch(() => null);
    if (existing?.isDirectory()) throw new Error(`There is a directory on this path: ${rel}`);
    if (existing && !overwrite) throw new Error(`The file already exists: ${rel} (overwrite=false).`);
    const existingBytes = existing?.isFile() ? await readFile(abs) : null;
    const format = archiveFormatOf(path.basename(abs), existingBytes);
    // **The check at the door.** A file that does not parse — a broken JSON, an unclosed
    // bracket, a string without an end, an `@use` of an ordinary CSS file — must not reach
    // the disk: the build fails on it later, and a turn of the agent is spent on it.
    // `force` writes the text as it is (a generated file, a fixture of a test).
    if (force !== true) {
        const checked = checkCode(format ? (entry || innerNameOf(rel)) : rel, content);
        if (checked.problems.length) {
            throw new Error(`The file ${rel} is not written: the text has ${checked.problems.length} problem(s) (${checked.kind}).\n${problemsText(checked.problems)}\nFix the text and write it again — or write it with force=true when the text is not meant to be parsed.`);
        }
    }
    let backupPath = null;
    if (existing?.isFile()) backupPath = await backup(abs, rel, backupDir);
    if (format) {
        const packed = writeArchive(Buffer.from(content, 'utf8'), {
            name: path.basename(abs),
            format,
            entry,
            original: existingBytes,
            maxBytes: Math.max(ARCHIVE_MAX_BYTES, maxBytes),
        });
        await writeFileAtomic(abs, packed.bytes);
        return {
            rel,
            bytes: Buffer.byteLength(content),
            created: !existing,
            backupPath,
            archive: {
                format: packed.format,
                entry: packed.entry,
                innerName: packed.innerName,
                packedBytes: packed.bytes.length,
            },
        };
    }
    await writeFileAtomic(abs, content);
    return { rel, bytes: Buffer.byteLength(content), created: !existing, backupPath };
}

/**
 * Replace a fragment of a file: once, or everywhere when `all` is set.
 *
 * A compressed file is edited inside: the archive is unpacked in memory, the fragment is
 * replaced in the inner text, and the file is packed back into the same format.
 * @param {{ root: string, file: string, search: string, replacement: string, entry?: string|null,
 *           all?: boolean, maxBytes?: number, backupDir?: string|null }} options
 * @returns {Promise<{ rel: string, replacements: number, bytes: number, backupPath: string|null,
 *           archive?: object }>}
 * @exports
 * @ai.hint io
 */
export async function replaceInFile({
    root,
    file,
    search,
    replacement,
    entry = null,
    all = false,
    maxBytes = 4 * 1024 * 1024,
    backupDir = null,
}) {
    if (typeof search !== 'string' || !search) throw new Error('The search must be a non-empty string.');
    if (typeof replacement !== 'string') throw new Error('The replacement must be a string.');
    const { abs, rel } = await resolveInside(root, file, { forWrite: true, allowRoot: false });
    const info = await stat(abs).catch(() => null);
    if (!info?.isFile()) throw new Error(`The file is not found: ${file}`);
    if (info.size > maxBytes) throw new Error(`The file is bigger than the limit ${formatBytes(maxBytes)}.`);
    const raw = await readFile(abs);
    const format = archiveFormatOf(path.basename(abs), raw);
    let buffer = raw;
    let archive = null;
    if (format) {
        try {
            const unpacked = readArchive(raw, {
                name: path.basename(abs),
                entry,
                maxBytes: Math.max(ARCHIVE_MAX_BYTES, maxBytes),
            });
            buffer = unpacked.bytes;
            archive = {
                format: unpacked.format,
                entry: unpacked.entry,
                innerName: unpacked.innerName,
            };
        } catch (error) {
            throw new Error(`The compressed file ${rel} cannot be read: ${error?.message ?? error}`);
        }
        if (buffer.length > maxBytes) throw new Error(`The content ${archive.entry} inside ${rel} is bigger than the limit ${formatBytes(maxBytes)}.`);
    }
    let text;
    try {
        text = utf8.decode(buffer);
    } catch {
        throw new Error(archive ? `The content ${archive.entry} inside ${rel} is not UTF-8.` : `The file ${rel} is not UTF-8.`);
    }
    let needle = search;
    let next = replacement;
    const countIn = (haystack, part) => {
        let found = 0;
        for (let index = haystack.indexOf(part); index !== -1; index = haystack.indexOf(part, index + part.length)) found += 1;
        return found;
    };
    let count = countIn(text, needle);
    if (count === 0) {
        // The line endings of the file, or a search written without the indentation of the
        // lines: the exact fragment stays the first choice, the equivalent form is used
        // when it is unambiguous, and the file keeps its endings.
        const eol = text.includes('\r\n') ? '\r\n' : '\n';
        const normalized = text.replaceAll('\r\n', '\n');
        const asked = search.replaceAll('\r\n', '\n');
        const alternatives = [];
        const tried = new Set([needle]);
        const add = (candidate, replacementText) => {
            if (!candidate || tried.has(candidate)) return;
            tried.add(candidate);
            const found = countIn(text, candidate);
            if (found > 0) alternatives.push({ candidate, replacementText, found });
        };
        if (eol === '\r\n' && !asked.includes('\r\n') && asked.includes('\n')) {
            add(asked.replaceAll('\n', '\r\n'), next.replaceAll('\r\n', '\n').replaceAll('\n', '\r\n'));
        }
        if (eol === '\n' && asked.includes('\r\n')) {
            add(asked, next.replaceAll('\r\n', '\n'));
        }
        const searchLines = asked.split('\n').map((line) => line.trim());
        const lines = text.split(/\r?\n/);
        if (searchLines.some(Boolean)) {
            for (let start = 0; start + searchLines.length <= lines.length; start += 1) {
                let fits = true;
                for (let offset = 0; offset < searchLines.length; offset += 1) {
                    if (lines[start + offset].trim() !== searchLines[offset]) {
                        fits = false;
                        break;
                    }
                }
                if (fits) {
                    const actual = lines.slice(start, start + searchLines.length).join(eol);
                    const fileIndent = /^[ \t]*/.exec(lines[start])?.[0] ?? '';
                    const baseIndent = /^[ \t]*/.exec(asked.split('\n')[0] ?? '')?.[0] ?? '';
                    const aligned = next.split(/\r?\n/).map((line) => {
                        if (!line.trim()) return '';
                        if (baseIndent && line.startsWith(baseIndent)) {
                            return `${fileIndent}${line.slice(baseIndent.length)}`;
                        }
                        return `${fileIndent}${line.replace(/^[ \t]*/, '')}`;
                    }).join(eol);
                    add(actual, aligned);
                    break;
                }
            }
        }
        if (
            alternatives.length
            && alternatives.every((item) => item.candidate === alternatives[0].candidate && item.found === alternatives[0].found)
        ) {
            needle = alternatives[0].candidate;
            next = alternatives[0].replacementText;
            count = alternatives[0].found;
        } else {
            const normalizedCount = countIn(normalized, asked);
            const firstLine = searchLines.find(Boolean) ?? '';
            const near = firstLine
                ? lines.findIndex((line) => line.trim() === firstLine || line.includes(firstLine))
                : -1;
            const nearText = near >= 0 ? ` The closest line ${near + 1}: ${lines[near].trim().slice(0, 200)}` : '';
            throw new Error(normalizedCount > 0
                ? `The fragment is not found because of the line endings (CRLF/LF); read the file again and use the exact text.${nearText}`
                : `The fragment is not found in the file; read it and use the exact text.${nearText}`);
        }
    }
    if (count > 1 && !all) throw new Error(`The fragment occurs ${count} times; narrow the context or set all=true.`);
    const updated = all ? text.split(needle).join(next) : text.replace(needle, () => next);
    if (Buffer.byteLength(updated) > maxBytes) throw new Error(`The content is bigger than the limit ${formatBytes(maxBytes)}.`);
    const backupPath = await backup(abs, rel, backupDir);
    if (format && archive) {
        const packed = writeArchive(Buffer.from(updated, 'utf8'), {
            name: path.basename(abs),
            format: archive.format,
            entry: archive.entry,
            original: raw,
            maxBytes: Math.max(ARCHIVE_MAX_BYTES, maxBytes),
        });
        await writeFileAtomic(abs, packed.bytes);
        return {
            rel,
            replacements: all ? count : 1,
            bytes: Buffer.byteLength(updated),
            backupPath,
            archive: {
                format: packed.format,
                entry: packed.entry,
                innerName: packed.innerName,
                packedBytes: packed.bytes.length,
            },
        };
    }
    await writeFileAtomic(abs, updated);
    return { rel, replacements: all ? count : 1, bytes: Buffer.byteLength(updated), backupPath };
}

/**
 * Copy a file into the backup directory, then delete it.
 * @param {{ root: string, file: string, backupDir?: string|null }} options
 * @returns {Promise<{ rel: string, backupPath: string|null }>}
 * @exports
 * @ai.hint io
 */
export async function deleteFile({ root, file, backupDir = null }) {
    const { abs, rel } = await resolveInside(root, file, { forWrite: true, allowRoot: false });
    const info = await stat(abs).catch(() => null);
    if (!info) throw new Error(`The file is not found: ${file}`);
    if (!info.isFile()) throw new Error('Only a file can be deleted, not a directory.');
    const backupPath = await backup(abs, rel, backupDir);
    await unlink(abs);
    return { rel, backupPath };
}

/**
 * Create a directory and the missing parents.
 * @param {{ root: string, dir: string }} options
 * @returns {Promise<{ rel: string }>}
 * @exports
 * @ai.hint io
 */
export async function makeDirectory({ root, dir }) {
    const { abs, rel } = await resolveInside(root, dir, { forWrite: true, allowRoot: false });
    await mkdir(abs, { recursive: true });
    return { rel };
}

/**
 * Copy a file or a tree, without touching the content.
 *
 * The copy belongs to the access layer: the rules of the paths (no secret, no symbolic
 * link, no directory into itself) are the rules of the system, and the tool only asks.
 * @param {{ root: string, source: string, destination: string }} options
 * @returns {Promise<{ source: string, destination: string, type: 'file'|'directory' }>}
 * @exports
 * @ai.hint io
 */
export async function copyPath({ root, source, destination }) {
    const access = createAccess({ root });
    return await access.fs.copy(source, destination);
}
