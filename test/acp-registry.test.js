/**
 * @file test/acp-registry.test.js
 * @module test/acp-registry
 * @purpose The record of the agent in the registry of the Agent Client Protocol.
 *
 *   The registry is the way the editors find the agents: a client fetches the list and
 *   offers the agent to the user. The record is a small file with a fixed shape, and the
 *   shape is a contract — so the test holds it.
 *
 *   The rules of the schema that matter here:
 *
 *   - the id is lowercase with hyphens;
 *   - the version is `X.Y.Z`;
 *   - the license and the license url are both there;
 *   - the distribution names the package and the arguments of the command — and the
 *     command of the agent of the protocol is `acp`.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

test('the record of the agent is there and is a json object', async () => {
    const file = path.join(root, 'acp-registry', 'agent.json');
    const record = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(typeof record, 'object');
    assert.ok(record.id);
    assert.ok(record.name);
    assert.ok(record.version);
    assert.ok(record.description);
    assert.ok(record.distribution);
});

test('the id of the record is the shape the registry wants', async () => {
    const record = JSON.parse(await readFile(path.join(root, 'acp-registry', 'agent.json'), 'utf8'));
    assert.match(record.id, /^[a-z][a-z0-9-]*$/);
});

test('the version of the record is the version of the package', async () => {
    const record = JSON.parse(await readFile(path.join(root, 'acp-registry', 'agent.json'), 'utf8'));
    const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
    assert.equal(record.version, pkg.version);
    assert.match(record.version, /^[0-9]+\.[0-9]+\.[0-9]+$/);
});

test('the record names the license and its text', async () => {
    const record = JSON.parse(await readFile(path.join(root, 'acp-registry', 'agent.json'), 'utf8'));
    assert.equal(record.license, 'MIT');
    assert.match(record.license_url, /^https:\/\//);
});

test('the distribution of the record starts the agent of the protocol', async () => {
    const record = JSON.parse(await readFile(path.join(root, 'acp-registry', 'agent.json'), 'utf8'));
    const distribution = record.distribution.npx;
    assert.ok(distribution);
    assert.equal(distribution.package, '@u2ai/server');
    // The command of the protocol: the editor starts the agent with it.
    assert.deepEqual(distribution.args, ['acp']);
});

test('the readme tells about the protocol of the agent', async () => {
    const readme = await readFile(path.join(root, 'README.md'), 'utf8');
    assert.match(readme, /## The Agent Client Protocol/);
    assert.match(readme, /ai-serve acp/);
    // The commands of the protocol, so the reader knows what the agent answers.
    assert.match(readme, /session\/prompt/);
    assert.match(readme, /session\/request_permission/);
});
