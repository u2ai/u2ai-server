/**
 * @file test/websearch.test.js
 * @module test/websearch
 * @purpose The search of the web: the parser of the engine, the text of the answer and the
 *          bound of the search.
 *
 *   The tests of the package stay offline: the engine is a stub here, and the parser is
 *   checked against the shape of the page of the engine.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { searchWeb, parseBingHtml, formatResults, realUrl, stripTags } from '../src/tools/websearch.js';

/** The address of the page, the way the engine wraps it. */
function wrapped(url) {
    return `https://www.bing.com/ck/a?!&amp;&amp;p=1&amp;u=a1${Buffer.from(url).toString('base64url')}&amp;ntb=1`;
}

/** A page of the engine with two results. */
function enginePage() {
    return `<!doctype html><html><body><ol id="b_results">
        <li class="b_algo" data-id="1">
            <h2><a target="_blank" href="${wrapped('https://github.com/WordPress/agent-skills')}"><strong>Agent</strong> Skills for WordPress</a></h2>
            <div class="b_caption"><p class="b_lineclamp2">Expert-level WordPress knowledge for AI coding assistants.</p></div>
        </li>
        <li class="b_algo" data-id="2">
            <h2><a target="_blank" href="${wrapped('https://developer.wordpress.org/')}">WordPress Developer Resources</a></h2>
            <div class="b_caption"><p>Everything a developer needs.</p></div>
        </li>
    </ol></body></html>`;
}

test('the address of the engine is unwrapped', () => {
    assert.equal(realUrl(wrapped('https://github.com/WordPress/agent-skills')), 'https://github.com/WordPress/agent-skills');
    assert.equal(realUrl('https://example.com/page'), 'https://example.com/page');
    assert.equal(realUrl('//example.com/page'), 'https://example.com/page');
});

test('the results of the engine are read', () => {
    const results = parseBingHtml(enginePage(), 8);
    assert.equal(results.length, 2);
    assert.equal(results[0].title, 'Agent Skills for WordPress');
    assert.equal(results[0].url, 'https://github.com/WordPress/agent-skills');
    assert.match(results[0].snippet, /Expert-level WordPress knowledge/);
    assert.equal(results[1].url, 'https://developer.wordpress.org/');
});

test('the limit of the results is the limit of the answer', () => {
    assert.equal(parseBingHtml(enginePage(), 1).length, 1);
});

test('the answer is the plain text of the results', () => {
    const text = formatResults(parseBingHtml(enginePage(), 8));
    assert.match(text, /^1\. Agent Skills for WordPress/);
    assert.match(text, /https:\/\/github\.com\/WordPress\/agent-skills/);
    assert.match(text, /Expert-level WordPress knowledge/);
    assert.equal(formatResults([]), 'Nothing found.');
});

test('the tags are cut and the entities are decoded', () => {
    assert.equal(stripTags('<b>Word</b> &amp; Press'), 'Word & Press');
});

test('the search asks the engine and answers with the results', async () => {
    const asked = [];
    const answer = await searchWeb('wordpress agent skills', {
        limit: 3,
        fetchImpl: async (url) => {
            asked.push(url);
            return { ok: true, status: 200, text: async () => enginePage() };
        },
    });
    assert.equal(answer.ok, true);
    assert.equal(answer.results.length, 2);
    assert.match(asked[0], /bing\.com\/search\?q=wordpress(%20|\+)agent(%20|\+)skills/);
    assert.match(answer.text, /github\.com\/WordPress\/agent-skills/);
});

test('an empty question is not a search', async () => {
    const answer = await searchWeb('   ', { fetchImpl: async () => { throw new Error('must not be called'); } });
    assert.equal(answer.ok, false);
    assert.equal(answer.error, 'empty-query');
});

test('a silent engine is not a crash', async () => {
    const answer = await searchWeb('nothing', {
        fetchImpl: async () => ({ ok: true, status: 200, text: async () => '<html><body>nothing here</body></html>' }),
    });
    assert.equal(answer.ok, false);
    assert.match(answer.text, /found nothing/);
});
