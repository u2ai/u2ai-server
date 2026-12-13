/**
 * @file src/tools/fetch.js
 * @module tools/fetch
 * @purpose Read one address of the web: the text of a page, a JSON document, a plain file.
 *
 *   The agent has a search (`web_search`), but a search answers with links, and the page
 *   behind a link was out of reach: the browser tools take a picture of it or open it for
 *   the debugging port, and neither gives the text. So the agent could not read the
 *   documentation of a framework it does not know, nor a page of a registry of skills —
 *   it could only ask the user.
 *
 *   This tool closes that hole. It reads **one address** and answers with the text of it:
 *   the HTML is cut down to its text, a JSON document is printed as it is, a binary file
 *   is refused with a word about it. The answer is bounded (512 KiB by default) and has a
 *   deadline, so a page that never ends cannot hold a run.
 *
 * @depends none
 * @usedBy tools/tools
 * @exports FETCH_LIMIT, fetchUrl
 * @ai.tags http, fetch, docs, tools
 * @ai.hint io
 */

import { Buffer } from 'node:buffer';

/** The most bytes one answer carries. */
export const FETCH_LIMIT = 512 * 1024;

/** How long one address may take. */
const TIMEOUT_MS = 20_000;

/**
 * The text of an HTML page: without the scripts, the styles and the tags.
 * @param {string} html
 * @returns {string}
 */
function textOfHtml(html) {
    return String(html ?? '')
        .replace(/<script\b[\s\S]*?<\/script\s*>/gi, ' ')
        .replace(/<style\b[\s\S]*?<\/style\s*>/gi, ' ')
        .replace(/<noscript\b[\s\S]*?<\/noscript\s*>/gi, ' ')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<\/(p|div|h[1-6]|li|tr|section|article|br)\s*>/gi, '\n')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        .replace(/[ \t\f\v]+/g, ' ')
        .replace(/\n\s*\n\s*\n+/g, '\n\n')
        .trim();
}

/**
 * Read one address and answer with the text of it.
 *
 * @param {{ url: string, maxBytes?: number, timeoutMs?: number, fetchImpl?: Function }} options
 * @returns {Promise<{ ok: boolean, url: string, status: number, type: string, text: string,
 *   bytes: number, truncated: boolean, error: string|null }>}
 * @exports
 * @ai.hint io
 */
export async function fetchUrl({ url, maxBytes = FETCH_LIMIT, timeoutMs = TIMEOUT_MS, fetchImpl = globalThis.fetch } = {}) {
    const wanted = String(url ?? '').trim();
    const fail = (error) => ({ ok: false, url: wanted, status: 0, type: '', text: '', bytes: 0, truncated: false, error });
    if (!wanted) return fail('The address is missing.');
    let parsed;
    try {
        parsed = new URL(wanted);
    } catch {
        return fail(`It is not an address: ${wanted}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return fail(`Only http and https are read: ${parsed.protocol}`);
    }
    if (typeof fetchImpl !== 'function') return fail('This runtime has no fetch.');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1_000, Number(timeoutMs) || TIMEOUT_MS));
    timer.unref?.();
    try {
        const answer = await fetchImpl(parsed.toString(), {
            method: 'GET',
            redirect: 'follow',
            signal: controller.signal,
            headers: { accept: 'text/html,application/json;q=0.9,text/plain;q=0.8,*/*;q=0.5', 'user-agent': 'ai-serve/0.3 (+fetch_url)' },
        });
        const type = String(answer.headers?.get?.('content-type') ?? '');
        const status = Number(answer.status) || 0;
        if (!answer.ok) {
            return { ok: false, url: answer.url || parsed.toString(), status, type, text: '', bytes: 0, truncated: false, error: `The address answered ${status}.` };
        }
        const raw = Buffer.from(await answer.arrayBuffer());
        const limit = Math.max(1_024, Number(maxBytes) || FETCH_LIMIT);
        const cut = raw.byteLength > limit;
        const bytes = cut ? raw.subarray(0, limit) : raw;
        // A binary file is not text: the answer says what it is, and carries no bytes.
        if (/^(image|audio|video|font)\//i.test(type) || /\b(octet-stream|zip|pdf)\b/i.test(type)) {
            return { ok: false, url: answer.url || parsed.toString(), status, type, text: '', bytes: raw.byteLength, truncated: false, error: `It is not a text (${type}); a picture needs view_image.` };
        }
        let text = bytes.toString('utf8');
        if (/json/i.test(type)) {
            try {
                text = JSON.stringify(JSON.parse(text), null, 2);
            } catch {
                // It is not JSON after all: the text as it is.
            }
        } else if (/html|xml/i.test(type) || /^\s*<!doctype html/i.test(text) || /^\s*<html/i.test(text)) {
            text = textOfHtml(text);
        }
        return {
            ok: true,
            url: answer.url || parsed.toString(),
            status,
            type,
            text: cut ? `${text}\n… (the answer is cut at ${limit} bytes)` : text,
            bytes: raw.byteLength,
            truncated: cut,
            error: null,
        };
    } catch (error) {
        const reason = error?.name === 'AbortError' ? `The address did not answer in ${timeoutMs} ms.` : (error?.message ?? String(error));
        return fail(reason);
    } finally {
        clearTimeout(timer);
    }
}
