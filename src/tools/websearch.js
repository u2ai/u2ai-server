/**
 * @file src/tools/websearch.js
 * @module tools/websearch
 * @purpose The search of the web: the links, the titles and the snippets of an engine.
 *
 *   The model knows a lot, and it knows it wrongly sometimes: the version of a library, the
 *   name of an API, the way of doing something in a framework. The project cannot answer
 *   that — the project is the truth about itself, and the network is the truth about the
 *   world.
 *
 *   The engine is Bing, and the answer is the plain text of the results: the title, the
 *   address and the snippet. The model reads the text, not a program.
 *
 *   **The engine answers with a redirect.** Bing wraps every address in its own, and the
 *   true address is in the `u` parameter of it — base64 of the address of the page. The
 *   parser unwraps it, because a model that gets the address of the redirect follows it
 *   once and wastes a round trip on it.
 *
 *   The search is **bounded**: the time of the answer and the size of the page are capped,
 *   and the network is never waited for forever. A search that hangs is worse than a search
 *   that says nothing.
 *
 * @depends none
 * @usedBy tools/tools
 * @exports searchWeb, parseBingHtml, parseSearchHtml, formatResults, stripTags
 * @ai.tags web, search, tools
 * @ai.hint io
 * @changed 2026-12-10 Поиск по вебу: модель спрашивает, что она не знает.
 */

/** The agent the engine answers to. A request without one is a request of a bot. */
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

/** The largest page of the engine that is read. */
const PAGE_CAP = 512 * 1024;

/**
 * The text of a piece of HTML: the tags are cut, the entities are decoded.
 * @param {string} html
 * @returns {string}
 * @ai.hint pure
 */
export function stripTags(html) {
    return String(html ?? '')
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code) || 32))
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * The true address of a result of Bing.
 *
 * The engine wraps every address in its own redirect, and the true address is the `u`
 * parameter of it: the base64 of the address, with the marker `a1` in front of it.
 * @param {string} href
 * @returns {string}
 * @ai.hint pure
 */
export function realUrl(href) {
    const raw = String(href ?? '').trim();
    if (!raw) return '';
    // The address of the engine comes with the entities of the HTML: `&amp;u=a1...`.
    // The entities are decoded first, or the parameter of the address is never found.
    const plain = raw.replace(/&amp;/gi, '&').replace(/&quot;/gi, '"');
    const match = /[?&]u=a1([^&]+)/.exec(plain);
    if (!match) {
        if (plain.startsWith('//')) return `https:${plain}`;
        return plain;
    }
    try {
        const decoded = Buffer.from(match[1], 'base64url').toString('utf8');
        return /^https?:\/\//i.test(decoded) ? decoded : plain;
    } catch {
        return plain;
    }
}

/**
 * The results of the page of the engine.
 * @param {string} html
 * @param {number} limit
 * @returns {Array<{ title: string, url: string, snippet: string }>}
 * @ai.hint pure
 */
export function parseBingHtml(html, limit = 8) {
    const text = String(html ?? '');
    const out = [];
    const blocks = text.split(/<li\b[^>]*class="[^"]*\bb_algo\b[^"]*"/i);
    for (const block of blocks.slice(1)) {
        const link = /<h2>\s*<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
        if (!link) continue;
        const url = realUrl(link[1]);
        if (!/^https?:\/\//i.test(url)) continue;
        const title = stripTags(link[2]);
        const snippetMatch = /<div class="b_caption">[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/i.exec(block);
        const snippet = snippetMatch ? stripTags(snippetMatch[1]) : '';
        out.push({ title: title || url, url, snippet });
        if (out.length >= Math.max(1, limit)) break;
    }
    return out;
}

/**
 * The results of the lite page of DuckDuckGo — the second engine, when the first is silent.
 * @param {string} html
 * @param {number} limit
 * @returns {Array<{ title: string, url: string, snippet: string }>}
 * @ai.hint pure
 */
export function parseSearchHtml(html, limit = 8) {
    const text = String(html ?? '');
    const out = [];
    for (const row of text.split(/<tr[\s>]/i)) {
        const link = /<a\b[^>]*href=["']([^"']+)["'][^>]*class=["'][^"']*result-link[^"']*["'][^>]*>([\s\S]*?)<\/a>/i.exec(row)
            ?? /<a\b[^>]*class=["'][^"']*result-link[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i.exec(row);
        if (!link) continue;
        const url = realUrl(link[1]);
        if (!/^https?:\/\//i.test(url)) continue;
        const snippetMatch = /class=["'][^"']*result-snippet[^"']*["'][^>]*>([\s\S]*?)<\/td>/i.exec(row);
        out.push({
            title: stripTags(link[2]) || url,
            url,
            snippet: snippetMatch ? stripTags(snippetMatch[1]) : '',
        });
        if (out.length >= Math.max(1, limit)) break;
    }
    return out;
}

/**
 * The answer of the search: the plain text of the results.
 * @param {Array<{ title: string, url: string, snippet: string }>} results
 * @returns {string}
 * @ai.hint pure
 */
export function formatResults(results) {
    const list = Array.isArray(results) ? results : [];
    if (!list.length) return 'Nothing found.';
    return list
        .map((item, index) => {
            const lines = [`${index + 1}. ${item.title}`];
            lines.push(`   ${item.url}`);
            if (item.snippet) { lines.push(`   ${item.snippet}`); }
            return lines.join('\n');
        })
        .join('\n');
}

/**
 * Search the web.
 *
 * The first engine is Bing, and the second is the lite page of DuckDuckGo: the engine that
 * answers is not the engine that always answers.
 *
 * @param {string} query the question of the search
 * @param {{ limit?: number, timeoutMs?: number, fetchImpl?: Function|null }} [options]
 * @returns {Promise<{ ok: boolean, text: string, results: object[], error: string|null }>}
 * @ai.hint io
 */
export async function searchWeb(query, { limit = 8, timeoutMs = 20_000, fetchImpl = null } = {}) {
    const wanted = String(query ?? '').trim();
    if (!wanted) {
        return { ok: false, text: 'The search needs a question.', results: [], error: 'empty-query' };
    }
    const ask = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
    if (typeof ask !== 'function') {
        return { ok: false, text: 'The machine has no fetch: the search is not possible.', results: [], error: 'no-fetch' };
    }
    const engines = [
        {
            url: `https://www.bing.com/search?q=${encodeURIComponent(wanted)}&count=${Math.max(1, limit)}`,
            parse: parseBingHtml,
        },
        {
            url: `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(wanted)}`,
            parse: parseSearchHtml,
        },
    ];

    let lastError = null;
    for (const engine of engines) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), Math.max(1000, timeoutMs));
        try {
            const response = await ask(engine.url, {
                headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml' },
                signal: controller.signal,
            });
            if (!response?.ok) {
                lastError = `http-${response?.status ?? 0}`;
                continue;
            }
            const html = (await response.text()).slice(0, PAGE_CAP);
            const results = engine.parse(html, limit);
            if (!results.length) {
                lastError = 'empty';
                continue;
            }
            return { ok: true, text: formatResults(results), results, error: null };
        } catch (error) {
            lastError = error?.name === 'AbortError' ? 'timeout' : (error?.message ?? String(error));
        } finally {
            clearTimeout(timer);
        }
    }
    const message = lastError === 'timeout'
        ? 'The search took too long and was stopped.'
        : `The search found nothing (${lastError ?? 'no answer'}).`;
    return { ok: false, text: message, results: [], error: lastError };
}
