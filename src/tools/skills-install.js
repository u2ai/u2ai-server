/**
 * @file src/tools/skills-install.js
 * @module tools/skills-install
 * @purpose The skills of GitHub: find a pack of skills and put it into the folders the
 *          house reads — without npm, without npx, without a package manager.
 *
 *   A skill is a folder with a `SKILL.md` in it: the knowledge of the house about a thing
 *   (a framework, a workflow, a review). The agent reads the installed ones with
 *   `read_skill`. Until now a skill could only be installed by a person, with a command
 *   of a package manager. The agent itself could not learn a framework it does not know.
 *
 *   This module is the way of the agent:
 *
 *   - **search** — the search of the repositories of GitHub (`api.github.com`): a query,
 *     the best starred first. A token of the environment (`GITHUB_TOKEN`) raises the
 *     limit of the requests when there is one; without it the anonymous limit is enough
 *     for a person who searches by hand.
 *   - **install** — the archive of a repository (`codeload.github.com`) is read into the
 *     memory, unpacked here (gzip of Node.js and a reader of tar of this file) and every
 *     folder with a `SKILL.md` is copied into `.agents/skills` of the project or into
 *     `skills/` of the home of the server.
 *
 *   The archive is **data**: its files are written to the disk and never run. A path of
 *   the archive that leaves the folder of the skill is refused, and the size of what is
 *   written is bounded.
 *
 * @depends node:zlib, node:fs/promises, node:path
 * @usedBy tools/tools
 * @exports GITHUB_API, GITHUB_ARCHIVE, searchSkillPacks, installSkillPack, readTarGz
 * @ai.tags skills, github, install, tools
 * @ai.hint io
 */

import { gunzipSync } from 'node:zlib';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** The search of the repositories. */
export const GITHUB_API = 'https://api.github.com/search/repositories';

/** The archive of a repository: `owner/repo` and a ref. */
export const GITHUB_ARCHIVE = 'https://codeload.github.com';

/** The most files one pack may bring, and the most bytes. */
const MAX_FILES = 2_000;
const MAX_BYTES = 32 * 1024 * 1024;

/** The headers the reader sends. */
const headers = (env) => ({
    accept: 'application/vnd.github+json',
    'user-agent': 'ai-serve/0.3 (+skills)',
    ...(env?.GITHUB_TOKEN ? { authorization: `Bearer ${env.GITHUB_TOKEN}` } : {}),
});

/** The text of a field of tar: it ends at the first zero byte. */
function cString(bytes) {
    const end = bytes.indexOf(0);
    return new TextDecoder('utf-8').decode(bytes.subarray(0, end < 0 ? bytes.length : end));
}

/** The records of a pax header: `length key=value\n`. */
function paxRecords(bytes) {
    const out = {};
    const text = new TextDecoder('utf-8').decode(bytes);
    let at = 0;
    while (at < text.length) {
        const space = text.indexOf(' ', at);
        if (space < 0) break;
        const length = Number.parseInt(text.slice(at, space), 10);
        if (!Number.isFinite(length) || length <= 0) break;
        const record = text.slice(space + 1, at + length - 1);
        const eq = record.indexOf('=');
        if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
        at += length;
    }
    return out;
}

/**
 * The entries of a tar archive: the name, the kind and the bytes of every file.
 *
 * The reader knows the three forms of a long name (the prefix of ustar, the `L` of GNU
 * and the `path` of pax), because an archive of git uses all three.
 *
 * @param {Buffer} buffer the archive, already unpacked from gzip
 * @returns {{ name: string, directory: boolean, data: Buffer }[]}
 * @exports
 * @ai.hint pure
 */
export function readTar(buffer) {
    const entries = [];
    let offset = 0;
    let longName = null;
    let paxPath = null;
    while (offset + 512 <= buffer.length) {
        const header = buffer.subarray(offset, offset + 512);
        let empty = true;
        for (const byte of header) {
            if (byte !== 0) { empty = false; break; }
        }
        if (empty) break;
        const name = cString(header.subarray(0, 100));
        const size = Number.parseInt(cString(header.subarray(124, 136)).trim() || '0', 8) || 0;
        const type = String.fromCharCode(header[156] || 48);
        const prefix = cString(header.subarray(345, 500));
        const start = offset + 512;
        const end = Math.min(start + size, buffer.length);
        if (type === 'L') {
            longName = cString(buffer.subarray(start, end));
        } else if (type === 'x') {
            paxPath = paxRecords(buffer.subarray(start, end)).path ?? null;
        } else if (type === 'g') {
            // The global header of pax carries nothing this reader needs.
        } else {
            const full = paxPath ?? longName ?? (prefix ? `${prefix}/${name}` : name);
            entries.push({ name: full, directory: type === '5', data: type === '0' || type === '\0' ? buffer.subarray(start, end) : Buffer.alloc(0) });
            longName = null;
            paxPath = null;
        }
        offset = start + Math.ceil(size / 512) * 512;
    }
    return entries;
}

/**
 * The entries of a `.tar.gz` archive.
 * @param {Buffer|Uint8Array} bytes
 * @returns {{ name: string, directory: boolean, data: Buffer }[]}
 * @exports
 * @ai.hint pure
 */
export function readTarGz(bytes) {
    return readTar(gunzipSync(Buffer.from(bytes)));
}

/**
 * The owner and the repository out of what the model wrote.
 * @param {string} source `owner/repo`, a URL of GitHub, or `owner/repo#ref`
 * @returns {{ owner: string, repo: string, ref: string|null }|null}
 */
function parseSource(source) {
    let text = String(source ?? '').trim();
    if (!text) return null;
    text = text.replace(/^git\+/, '').replace(/\.git$/, '');
    let ref = null;
    const hash = text.indexOf('#');
    if (hash >= 0) {
        ref = text.slice(hash + 1).trim() || null;
        text = text.slice(0, hash);
    }
    const tree = /\/(?:tree|blob)\/([^/]+)(?:\/|$)/.exec(text);
    if (tree) {
        ref = ref ?? decodeURIComponent(tree[1]);
        text = text.slice(0, tree.index);
    }
    text = text.replace(/^https?:\/\/(?:www\.)?github\.com\//i, '').replace(/^github\.com\//i, '').replace(/\/+$/, '');
    const parts = text.split('/').filter(Boolean);
    if (parts.length < 2) return null;
    const [owner, repo] = parts;
    if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo)) return null;
    return { owner, repo, ref };
}

/**
 * Find the packs of skills on GitHub.
 *
 * @param {{ query: string, limit?: number, env?: object, fetchImpl?: Function }} options
 * @returns {Promise<{ ok: boolean, items: object[], error: string|null }>}
 * @exports
 * @ai.hint io
 */
export async function searchSkillPacks({ query, limit = 8, env = process.env, fetchImpl = globalThis.fetch } = {}) {
    const text = String(query ?? '').trim();
    if (!text) return { ok: false, items: [], error: 'The query of the search is empty.' };
    if (typeof fetchImpl !== 'function') return { ok: false, items: [], error: 'This runtime has no fetch.' };
    const url = `${GITHUB_API}?q=${encodeURIComponent(text)}&sort=stars&order=desc&per_page=${Math.max(1, Math.min(30, Number(limit) || 8))}`;
    try {
        const answer = await fetchImpl(url, { headers: headers(env), redirect: 'follow' });
        if (!answer.ok) {
            const body = await answer.text().catch(() => '');
            return { ok: false, items: [], error: `GitHub answered ${answer.status}${body ? `: ${body.slice(0, 200)}` : ''}` };
        }
        const data = await answer.json();
        const items = (Array.isArray(data?.items) ? data.items : []).slice(0, 30).map((item) => ({
            name: String(item?.name ?? ''),
            fullName: String(item?.full_name ?? ''),
            description: String(item?.description ?? ''),
            stars: Number(item?.stargazers_count ?? 0) || 0,
            url: String(item?.html_url ?? ''),
            branch: String(item?.default_branch ?? 'main'),
            updatedAt: String(item?.updated_at ?? ''),
            topics: Array.isArray(item?.topics) ? item.topics.slice(0, 8).map(String) : [],
        }));
        return { ok: true, items, error: null };
    } catch (error) {
        return { ok: false, items: [], error: error?.message ?? String(error) };
    }
}

/**
 * Install the skills of a repository of GitHub.
 *
 * @param {{ source: string, ref?: string|null, skills?: string[], scope?: 'project'|'home',
 *           root: string, home?: string|null, env?: object, fetchImpl?: Function }} options
 *   `scope` — `project` puts the skills into `<root>/.agents/skills` (the default), `home`
 *   into `<home>/skills` (the home of the server).
 * @returns {Promise<{ ok: boolean, installed: object[], skipped: string[], error: string|null }>}
 * @exports
 * @ai.hint io
 */
export async function installSkillPack({
    source,
    ref = null,
    skills = [],
    scope = 'project',
    root,
    home = null,
    env = process.env,
    fetchImpl = globalThis.fetch,
} = {}) {
    const parsed = parseSource(source);
    if (!parsed) return { ok: false, installed: [], skipped: [], error: `It is not a repository of GitHub: ${source}` };
    if (typeof fetchImpl !== 'function') return { ok: false, installed: [], skipped: [], error: 'This runtime has no fetch.' };
    const wanted = (Array.isArray(skills) ? skills : []).map((item) => String(item).trim()).filter(Boolean);
    const target = scope === 'home'
        ? (home ? path.join(home, 'skills') : null)
        : path.join(String(root ?? ''), '.agents', 'skills');
    if (!target) return { ok: false, installed: [], skipped: [], error: 'The home of the server is not known.' };

    const url = `${GITHUB_ARCHIVE}/${parsed.owner}/${parsed.repo}/tar.gz/${encodeURIComponent(ref || parsed.ref || 'HEAD')}`;
    let entries;
    try {
        const answer = await fetchImpl(url, { headers: headers(env), redirect: 'follow' });
        if (!answer.ok) return { ok: false, installed: [], skipped: [], error: `The archive of ${parsed.owner}/${parsed.repo} answered ${answer.status}.` };
        entries = readTarGz(Buffer.from(await answer.arrayBuffer()));
    } catch (error) {
        return { ok: false, installed: [], skipped: [], error: `The archive was not read: ${error?.message ?? error}` };
    }

    // The folders with a SKILL.md are the skills; the top folder of the archive is not a
    // part of their name. A file belongs to the deepest skill folder above it.
    const files = entries.filter((entry) => !entry.directory && entry.name && !entry.name.includes('..') && !entry.name.startsWith('/'));
    const partsOf = (name) => name.replace(/\\/g, '/').split('/').filter(Boolean);
    const skillDirs = new Set();
    for (const entry of files) {
        const parts = partsOf(entry.name);
        if (parts.length >= 2 && parts[parts.length - 1].toLowerCase() === 'skill.md') {
            skillDirs.add(parts.slice(0, -1).join('/'));
        }
    }
    const byDir = new Map();
    for (const entry of files) {
        const parts = partsOf(entry.name);
        let owner = null;
        for (let depth = parts.length - 1; depth >= 1; depth -= 1) {
            const dir = parts.slice(0, depth).join('/');
            if (skillDirs.has(dir)) {
                owner = dir;
                break;
            }
        }
        if (!owner) continue;
        const list = byDir.get(owner) ?? [];
        list.push({ rel: parts.slice(owner.split('/').length).join('/'), data: entry.data });
        byDir.set(owner, list);
    }
    if (!byDir.size) {
        return { ok: false, installed: [], skipped: [], error: `There is no SKILL.md in ${parsed.owner}/${parsed.repo}: it is not a pack of skills.` };
    }

    const installed = [];
    const skipped = [];
    let filesWritten = 0;
    let bytesWritten = 0;
    for (const [dir, list] of byDir) {
        const name = dir.split('/').filter(Boolean).pop() ?? 'skill';
        const safe = name.replace(/[^\w.-]+/g, '-').replace(/^\.+/, '') || 'skill';
        if (wanted.length && !wanted.includes(name) && !wanted.includes(safe)) {
            skipped.push(name);
            continue;
        }
        const into = path.join(target, safe);
        // The folder is replaced as a whole: the pack is the truth of the skill.
        await rm(into, { recursive: true, force: true }).catch(() => {});
        for (const file of list) {
            if (filesWritten >= MAX_FILES || bytesWritten + file.data.length > MAX_BYTES) {
                return { ok: false, installed, skipped, error: `The pack is too big: more than ${MAX_FILES} files or ${MAX_BYTES} bytes.` };
            }
            const to = path.join(into, ...file.rel.split('/'));
            if (!to.startsWith(into)) continue;
            await mkdir(path.dirname(to), { recursive: true });
            await writeFile(to, file.data);
            filesWritten += 1;
            bytesWritten += file.data.length;
        }
        installed.push({ name: safe, path: into, files: list.length, bytes: list.reduce((sum, file) => sum + file.data.length, 0) });
    }
    return { ok: installed.length > 0, installed, skipped, error: installed.length ? null : 'Nothing was installed: the names of the skills did not match.' };
}
