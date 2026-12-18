/**
 * @file test/remote.test.js
 * @module test/remote
 * @purpose Tests of the remote stage of the server: the machines it knows, the tools of the
 *          catalog that work on them, and the rules of the transfer. The live part talks to
 *          a real machine only when `U2AI_SSH_TEST_HOST` names one and the guard of the
 *          tests lets the network live (`AI_SSH_NETWORK_TESTS=1`).
 *
 * @depends node:test, node:assert, src/tools/tools, src/agent/remote, src/tools/transfer
 * @ai.tags test, ssh, remote, tools
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TOOL_SPECS, TOOL_NAMES, toolAllowed, executeTool } from '../src/tools/tools.js';
import { remoteTarget, remoteRoot, remoteHosts, openRemote, closeRemote } from '../src/agent/remote.js';
import { transferFile } from '../src/tools/transfer.js';
import { validateConfig } from '../src/config/validate.js';
import { defaults } from '../src/config/defaults.js';

const CONFIG = {
    tools: { remote: true, read: true, write: true, terminal: true, allowWrite: true, allowTerminal: true },
    remotes: [{
        name: 'box',
        host: '10.0.0.5',
        user: 'me',
        port: 2222,
        root: '/srv/app',
        roots: ['/etc/nginx', '/opt/portfolio'],
    }],
};
const REMOTE_TOOLS = ['ssh_hosts', 'ssh_run', 'ssh_read_file', 'ssh_list_files', 'ssh_search_files', 'ssh_write_file',
    'ssh_replace_in_file', 'ssh_delete_file', 'ssh_make_directory', 'ssh_copy_path', 'ssh_transfer', 'ssh_tunnel', 'ssh_mount'];

test('the catalog holds the tools of the remote machines', () => {
    for (const name of REMOTE_TOOLS) {
        assert.ok(TOOL_NAMES.includes(name), name);
        assert.equal(TOOL_SPECS[name].group, 'remote', name);
        assert.ok(TOOL_SPECS[name].description.length > 40, name);
        assert.equal(TOOL_SPECS[name].parameters.type, 'object', name);
        // Every tool works on one machine, and names it; ssh_hosts is the list of them.
        if (name !== 'ssh_hosts') assert.ok('host' in TOOL_SPECS[name].parameters.properties, `${name} names a host`);
    }
    assert.equal(TOOL_SPECS.ssh_run.category, 'exec');
    assert.equal(TOOL_SPECS.ssh_read_file.category, 'read');
    assert.equal(TOOL_SPECS.ssh_write_file.category, 'write');
});

test('the group of the remote tools has a flag of its own', () => {
    for (const name of REMOTE_TOOLS) {
        assert.equal(toolAllowed(name, CONFIG), true, name);
        assert.equal(toolAllowed(name, { tools: { ...CONFIG.tools, remote: false } }), false, name);
    }
    // The local tools do not depend on the flag of the remote machines.
    assert.equal(toolAllowed('read_file', { tools: { remote: false } }), true);
});

test('a host of the configuration is taken by its name and by its address', () => {
    const byName = remoteTarget('box', { config: CONFIG });
    assert.deepEqual(byName.target, { host: '10.0.0.5', user: 'me', port: 2222 });
    assert.equal(byName.root, '/srv/app');
    assert.deepEqual(byName.roots, ['/srv/app', '/etc/nginx', '/opt/portfolio']);
    const byHost = remoteTarget('10.0.0.5', { config: CONFIG });
    assert.equal(byHost.root, '/srv/app');
    // A name that the configuration does not hold is left to ~/.ssh/config.
    const other = remoteTarget('u2re-dev@192.168.0.200', { config: CONFIG });
    assert.deepEqual(other.target, { host: 'u2re-dev@192.168.0.200' });
    assert.equal(other.root, null, 'the root of a host of ~/.ssh/config is its home directory');
    assert.deepEqual(other.roots, []);
    assert.throws(() => remoteTarget('  ', { config: CONFIG }), /host/);
});

test('a tool call picks one of the allowed roots, and refuses any other', async () => {
    assert.equal(remoteRoot('box', { config: CONFIG }), '/srv/app');
    assert.equal(remoteRoot('box', { config: CONFIG, root: '/etc/nginx/' }), '/etc/nginx');
    assert.equal(remoteRoot('box', { config: CONFIG, root: '/opt/portfolio' }), '/opt/portfolio');
    assert.throws(() => remoteRoot('box', { config: CONFIG, root: '/etc/passwd' }), /not allowed for box/);
    // Without named roots only the default root exists; an unknown root is refused before a connection opens.
    const simple = { remotes: [{ name: 'one', host: '10.0.0.6', root: '/srv/one' }] };
    assert.throws(() => remoteRoot('one', { config: simple, root: '/srv/two' }), /not allowed for one/);
    await assert.rejects(
        () => executeTool('ssh_run', { host: 'box', root: '/not-allowed', command: 'uname' }, { root: process.cwd(), config: CONFIG }),
        /not allowed for box/,
    );
    assert.throws(() => remoteRoot('other', { config: simple, root: '/srv/one' }), /not allowed for other/);
});

test('the configuration accepts several roots of a host and refuses a relative one', () => {
    validateConfig({ ...defaults, remotes: CONFIG.remotes });
    assert.throws(
        () => validateConfig({ ...defaults, remotes: [{ name: 'bad', host: '10.0.0.7', roots: ['relative/path'] }] }),
        /remotes\[0\]\.roots\[0\]/,
    );
    assert.throws(
        () => validateConfig({ ...defaults, remotes: [{ name: 'bad', host: '10.0.0.7', roots: '/srv/app' }] }),
        /roots/,
    );
    // When only `roots` is named, the first one is the default root of the host.
    const onlyRoots = { remotes: [{ name: 'multi', host: '10.0.0.8', roots: ['/opt/app', '/etc/app'] }] };
    assert.equal(remoteTarget('multi', { config: onlyRoots }).root, '/opt/app');
    assert.equal(remoteRoot('multi', { config: onlyRoots, root: '/etc/app' }), '/etc/app');
});

test('the list of the hosts names the entries of the configuration first', async () => {
    const found = await remoteHosts({ config: CONFIG });
    assert.equal(found.hosts[0].name, 'box');
    assert.equal(found.hosts[0].source, 'config');
    assert.equal(found.hosts[0].root, '/srv/app');
    assert.deepEqual(found.hosts[0].roots, ['/srv/app', '/etc/nginx', '/opt/portfolio']);
    assert.match(found.text, /box — me@10\.0\.0\.5:2222 root \/srv\/app also: \/etc\/nginx, \/opt\/portfolio/);
});

test('the catalog exposes the root choice and the recursive transfer', () => {
    for (const name of ['ssh_run', 'ssh_read_file', 'ssh_write_file', 'ssh_transfer', 'ssh_copy_path']) {
        assert.ok('root' in TOOL_SPECS[name].parameters.properties, name);
    }
    assert.ok('recursive' in TOOL_SPECS.ssh_transfer.parameters.properties);
    const required = TOOL_SPECS.ssh_transfer.parameters.required ?? [];
    assert.ok(!required.includes('root'));
    assert.ok(!required.includes('recursive'));
});

test('a tool of a remote machine refuses what it cannot do', async () => {
    const root = process.cwd();
    await assert.rejects(() => executeTool('ssh_run', { host: 'box' }, { root, config: CONFIG }), /command/);
    await assert.rejects(() => executeTool('ssh_tunnel', { host: 'box' }, { root, config: CONFIG }), /remote_port/);
    await assert.rejects(() => executeTool('ssh_transfer', { host: 'box', direction: 'sideways', store_path: 'a', remote_path: 'b' }, { root, config: CONFIG }), /direction/);
    await assert.rejects(() => executeTool('ssh_mount', { host: 'box', action: 'lift' }, { root, config: CONFIG }), /action/);
    // The answer of a tool is an answer, not an exception: a host that is not there.
    const out = await executeTool('ssh_run', { host: 'no-such-host.invalid', command: 'uname' }, { root, config: CONFIG })
        .then(() => null)
        .catch((error) => error);
    assert.ok(out instanceof Error, 'a machine that cannot be reached is an error of the tool');
    await closeRemote();
});

test('the transfer needs a direction and the access of a machine', async () => {
    await assert.rejects(() => transferFile({ access: { fs: {}, remote: {} }, direction: 'sideways', localRoot: process.cwd(), local: 'a', remote: 'b' }), /direction/);
    await assert.rejects(() => transferFile({ direction: 'upload', localRoot: process.cwd(), local: 'a', remote: 'b' }), /access/);
});

test('a live machine answers when one is named and the network is allowed', async (t) => {
    const host = process.env.U2AI_SSH_TEST_HOST;
    if (!host || process.env.AI_SSH_NETWORK_TESTS !== '1') {
        t.skip('U2AI_SSH_TEST_HOST and AI_SSH_NETWORK_TESTS=1 are not set');
        return;
    }
    const root = process.cwd();
    const config = { remotes: [{ name: 'live', host, root: process.env.U2AI_SSH_TEST_ROOT ?? null }] };
    const uname = await executeTool('ssh_run', { host: 'live', command: 'uname', args: ['-srm'] }, { root, config });
    assert.match(uname.text, /Linux/);
    const wrote = await executeTool('ssh_write_file', { host: 'live', path: '.ai-serve-remote-test', content: 'ok\n' }, { root, config });
    assert.match(wrote.text, /created|wrote/);
    const read = await executeTool('ssh_read_file', { host: 'live', path: '.ai-serve-remote-test' }, { root, config });
    assert.match(read.text, /1\| ok/);
    await executeTool('ssh_delete_file', { host: 'live', path: '.ai-serve-remote-test' }, { root, config });
    await closeRemote();
});
