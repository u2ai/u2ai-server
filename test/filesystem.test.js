/**
 * @file test/filesystem.test.js
 * @module test/filesystem
 * @purpose The tools of the file system: the root of the access, the secrets, the list,
 *          the read, the search, the write, the replace, the delete, the copy, and the
 *          schema of the catalog.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, symlink, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { resolveInside, isInside, isProtectedFileName, isForbiddenDirName, toPosix } from '../src/agent/access.js';
import {
  listFiles,
  readTextFile,
  searchFiles,
  writeTextFile,
  replaceInFile,
  deleteFile,
  makeDirectory,
  copyPath,
} from '../src/tools/filesystem.js';
import {
  TOOL_SPECS,
  TOOL_NAMES,
  toolDefinitions,
  describeTool,
  toolCategory,
  toolRisk,
  toolsByCategory,
  executeTool,
} from '../src/tools/tools.js';
import { formatBytes, formatDuration, truncateText } from '../src/shared/format.js';

/**
 * A fresh project for one test.
 * @returns {Promise<string>}
 */
async function tempProject() {
  return mkdtemp(path.join(os.tmpdir(), 'ai-serve-fs-'));
}

/**
 * A project with a few files.
 * @returns {Promise<string>}
 */
async function sampleProject() {
  const root = await tempProject();
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'README.md'), '# Project\n\nHello.\n', 'utf8');
  await writeFile(path.join(root, 'src', 'index.js'), 'export const answer = 42;\n', 'utf8');
  await writeFile(path.join(root, '.env'), 'SECRET=1\n', 'utf8');
  return root;
}

test('a path inside the root is resolved to an absolute path', async () => {
  const root = await tempProject();
  const out = await resolveInside(root, 'src/index.js');
  assert.equal(out.abs, path.join(root, 'src', 'index.js'));
  assert.equal(out.rel, 'src/index.js');
});

test('a path outside the root is refused', async () => {
  const root = await tempProject();
  await assert.rejects(() => resolveInside(root, '../outside.txt'), /outside/);
  await assert.rejects(() => resolveInside(root, 'a/../../outside.txt'), /outside/);
});

test('an absolute path outside the root is refused', async () => {
  const root = await tempProject();
  await assert.rejects(() => resolveInside(root, path.join(os.tmpdir(), 'other.txt')), /outside/);
});

test('a symbolic link of the root is part of the project', async () => {
  const root = await tempProject();
  const outside = await tempProject();
  await writeFile(path.join(outside, 'outside.txt'), 'x', 'utf8');
  await symlink(outside, path.join(root, 'link'), 'dir');
  // The house keeps its projects beside the workspace and links to them: the link of the
  // root is the project, and a path through it is inside the working directory.
  const inside = await resolveInside(root, 'link/outside.txt');
  assert.equal(inside.rel, 'link/outside.txt');
});

test('a symbolic link deeper than the root that leaves the root is refused', async () => {
  const root = await tempProject();
  const outside = await tempProject();
  await writeFile(path.join(outside, 'outside.txt'), 'x', 'utf8');
  await mkdir(path.join(root, 'sub'), { recursive: true });
  await symlink(outside, path.join(root, 'sub', 'link'), 'dir');
  await assert.rejects(() => resolveInside(root, 'sub/link/outside.txt'), /symbolic link/);
});

test('the secret files are refused', async () => {
  const root = await sampleProject();
  await assert.rejects(() => resolveInside(root, '.env'), /secret/);
  assert.equal(isProtectedFileName('.env.local'), true);
  assert.equal(isProtectedFileName('server.pem'), true);
  assert.equal(isProtectedFileName('README.md'), false);
});

test('the secret directories are refused', async () => {
  const root = await sampleProject();
  await mkdir(path.join(root, '.ssh'), { recursive: true });
  await assert.rejects(() => resolveInside(root, '.ssh/id_rsa'), /denied/);
  assert.equal(isForbiddenDirName('.gnupg'), true);
});

test('isInside knows the root from the outside', () => {
  assert.equal(isInside('/a/b', '/a/b'), true);
  assert.equal(isInside('/a/b', '/a/b/c'), true);
  assert.equal(isInside('/a/b', '/a/bc'), false);
  assert.equal(isInside('/a/b', '/a'), false);
});

test('toPosix writes the path with slashes', () => {
  assert.equal(toPosix(path.join('a', 'b', 'c')), 'a/b/c');
});

test('the list shows the files of the root', async () => {
  const root = await sampleProject();
  const out = await listFiles({ root });
  assert.match(out.text, /README\.md/);
  assert.match(out.text, /src\//);
  assert.ok(out.count > 0);
});

test('the list skips the noisy folders', async () => {
  const root = await sampleProject();
  await mkdir(path.join(root, 'node_modules'), { recursive: true });
  const out = await listFiles({ root });
  assert.match(out.text, /node_modules/);
  assert.doesNotMatch(out.text, /node_modules\/.*\./);
});

test('the list of a missing path shows the nearest parent', async () => {
  const root = await sampleProject();
  const out = await listFiles({ root, dir: 'src/does/not/exist' });
  assert.equal(out.missing, 'src/does/not/exist');
  assert.match(out.text, /index\.js/);
});

test('the read returns the numbered lines', async () => {
  const root = await sampleProject();
  const out = await readTextFile({ root, file: 'src/index.js' });
  assert.match(out.text, /1\| export const answer = 42;/);
  assert.equal(out.totalLines, 2);
});

test('the read takes a range of the lines', async () => {
  const root = await sampleProject();
  await writeFile(path.join(root, 'long.txt'), Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n'), 'utf8');
  const out = await readTextFile({ root, file: 'long.txt', startLine: 5, endLine: 7 });
  assert.match(out.text, /5\| line 5/);
  assert.doesNotMatch(out.text, /line 8/);
  assert.equal(out.from, 5);
  assert.equal(out.to, 7);
});

test('the read of a secret is refused', async () => {
  const root = await sampleProject();
  await assert.rejects(() => readTextFile({ root, file: '.env' }), /secret/);
});

test('the read of a missing file fails', async () => {
  const root = await sampleProject();
  await assert.rejects(() => readTextFile({ root, file: 'nope.txt' }), /not found/);
});

test('the search finds the text in the files', async () => {
  const root = await sampleProject();
  const out = await searchFiles({ root, query: 'answer' });
  assert.equal(out.count, 1);
  assert.match(out.text, /src\/index\.js:1/);
});

test('the search works with a regular expression', async () => {
  const root = await sampleProject();
  const out = await searchFiles({ root, query: 'answ\\w+ = \\d+', regex: true });
  assert.equal(out.count, 1);
});

test('the search skips the secret files', async () => {
  const root = await sampleProject();
  const out = await searchFiles({ root, query: 'SECRET' });
  assert.equal(out.count, 0);
});

test('the search of a wrong regular expression fails', async () => {
  const root = await sampleProject();
  await assert.rejects(() => searchFiles({ root, query: '[', regex: true }), /regular expression/);
});

test('the search finds the files by their names', async () => {
  const root = await sampleProject();
  const out = await searchFiles({ root, query: 'index', inContent: false });
  assert.equal(out.count, 1);
  assert.match(out.text, /src\/index\.js/);
});

test('the search of the names takes a glob', async () => {
  const root = await sampleProject();
  const out = await searchFiles({ root, query: 'answer', glob: '*.md' });
  assert.equal(out.count, 0);
  const js = await searchFiles({ root, query: 'answer', glob: '*.js' });
  assert.equal(js.count, 1);
  assert.match(js.text, /src\/index\.js:1/);
});

test('the search reads a file path, glob alternatives and exclusions', async () => {
  const root = await sampleProject();
  await mkdir(path.join(root, 'components'), { recursive: true });
  await writeFile(path.join(root, 'components', 'menu.tsx'), 'export const menu = 1;\n', 'utf8');
  await writeFile(path.join(root, 'components', 'menu.svelte'), '<script>const menu = 2;</script>\n', 'utf8');
  // A file as the directory.
  const file = await searchFiles({ root, query: 'answer', dir: 'src/index.js' });
  assert.equal(file.count, 1);
  assert.match(file.text, /src\/index\.js:1/);
  // Braces, comma lists, exclusions and Windows separators.
  const braces = await searchFiles({ root, query: 'menu', dir: 'components', glob: '*.{tsx,svelte}' });
  assert.equal(braces.count, 2);
  const list = await searchFiles({ root, query: 'menu', dir: 'components', glob: '*.tsx, *.svelte' });
  assert.equal(list.count, 2);
  const excluded = await searchFiles({ root, query: 'menu', dir: '.', glob: '**/*.tsx, !src/**' });
  assert.equal(excluded.count, 1);
  assert.match(excluded.text, /components\/menu\.tsx/);
  const backslash = await searchFiles({ root, query: 'menu', dir: 'components', glob: 'components\\*.tsx' });
  assert.equal(backslash.count, 1);
});

test('the write creates the file and the parents', async () => {
  const root = await tempProject();
  const out = await writeTextFile({ root, file: 'docs/readme.md', content: '# Hi\n' });
  assert.equal(out.created, true);
  assert.equal(out.rel, 'docs/readme.md');
  assert.equal(await readFile(path.join(root, 'docs', 'readme.md'), 'utf8'), '# Hi\n');
});

test('the write refuses to overwrite when overwrite is false', async () => {
  const root = await sampleProject();
  await assert.rejects(
    () => writeTextFile({ root, file: 'README.md', content: 'x', overwrite: false }),
    /already exists/,
  );
});

test('the write keeps the old version in the backup', async () => {
  const root = await sampleProject();
  const backupDir = path.join(root, '.backup');
  const out = await writeTextFile({ root, file: 'README.md', content: '# New\n', backupDir });
  assert.ok(out.backupPath);
  assert.match(await readFile(out.backupPath, 'utf8'), /# Project/);
});

test('the write refuses a secret', async () => {
  const root = await sampleProject();
  await assert.rejects(() => writeTextFile({ root, file: '.env', content: 'X=1' }), /secret/);
});

test('the write outside the root is refused', async () => {
  const root = await tempProject();
  await assert.rejects(() => writeTextFile({ root, file: '../evil.txt', content: 'x' }), /outside/);
});

test('the replace changes one fragment', async () => {
  const root = await sampleProject();
  const out = await replaceInFile({ root, file: 'src/index.js', search: '42', replacement: '43' });
  assert.equal(out.replacements, 1);
  assert.match(await readFile(path.join(root, 'src', 'index.js'), 'utf8'), /43/);
});

test('the replace refuses an ambiguous fragment without all', async () => {
  const root = await sampleProject();
  await writeFile(path.join(root, 'twice.txt'), 'a\na\n', 'utf8');
  await assert.rejects(
    () => replaceInFile({ root, file: 'twice.txt', search: 'a', replacement: 'b' }),
    /occurs/,
  );
});

test('the replace with all changes every occurrence', async () => {
  const root = await sampleProject();
  await writeFile(path.join(root, 'twice.txt'), 'a\na\n', 'utf8');
  const out = await replaceInFile({ root, file: 'twice.txt', search: 'a', replacement: 'b', all: true });
  assert.equal(out.replacements, 2);
  assert.equal(await readFile(path.join(root, 'twice.txt'), 'utf8'), 'b\nb\n');
});

test('the replace of a missing fragment fails', async () => {
  const root = await sampleProject();
  await assert.rejects(
    () => replaceInFile({ root, file: 'src/index.js', search: 'nothing', replacement: 'x' }),
    /not found/,
  );
});

test('the delete removes the file and keeps a backup', async () => {
  const root = await sampleProject();
  const backupDir = path.join(root, '.backup');
  const out = await deleteFile({ root, file: 'src/index.js', backupDir });
  assert.equal(out.rel, 'src/index.js');
  await assert.rejects(() => readFile(path.join(root, 'src', 'index.js')), /ENOENT/);
  assert.ok(out.backupPath);
});

test('the delete refuses a directory', async () => {
  const root = await sampleProject();
  await assert.rejects(() => deleteFile({ root, file: 'src' }), /Only a file/);
});

test('the mkdir creates the tree', async () => {
  const root = await tempProject();
  const out = await makeDirectory({ root, dir: 'a/b/c' });
  assert.equal(out.rel, 'a/b/c');
  assert.equal((await stat(path.join(root, 'a', 'b', 'c'))).isDirectory(), true);
});

test('the copy copies a file', async () => {
  const root = await sampleProject();
  const out = await copyPath({ root, source: 'README.md', destination: 'docs/README.md' });
  assert.equal(out.type, 'file');
  assert.equal(await readFile(path.join(root, 'docs', 'README.md'), 'utf8'), '# Project\n\nHello.\n');
});

test('the copy copies a tree', async () => {
  const root = await sampleProject();
  const out = await copyPath({ root, source: 'src', destination: 'lib' });
  assert.equal(out.type, 'directory');
  assert.match(await readFile(path.join(root, 'lib', 'index.js'), 'utf8'), /answer/);
});

test('the copy refuses a destination that exists', async () => {
  const root = await sampleProject();
  await assert.rejects(
    () => copyPath({ root, source: 'README.md', destination: 'src/index.js' }),
    /already exists/,
  );
});

test('the copy refuses a tree with a secret', async () => {
  const root = await sampleProject();
  await mkdir(path.join(root, 'bundle'), { recursive: true });
  await writeFile(path.join(root, 'bundle', '.env'), 'SECRET=1\n', 'utf8');
  await assert.rejects(
    () => copyPath({ root, source: 'bundle', destination: 'copy' }),
    /secret/,
  );
});

test('the catalog holds the file system tools, the terminal ones and the context ones', () => {
  assert.equal(TOOL_NAMES.length, 57);
  for (const name of TOOL_NAMES) assert.ok(TOOL_SPECS[name], name);
  assert.equal(toolCategory('write_file'), 'write');
  assert.equal(toolCategory('read_file'), 'read');
  assert.equal(toolCategory('run_command'), 'exec');
  assert.equal(toolCategory('scan_workspace'), 'read');
  assert.equal(toolCategory('screenshot'), 'read');
  assert.equal(toolCategory('record_page'), 'read');
  // The search of the web reads the network and writes nothing.
  assert.equal(toolCategory('web_search'), 'read');
  assert.equal(toolRisk('web_search'), 'low');
  // The browser with the port of the debugging reads the machine and writes nothing.
  assert.equal(toolCategory('browser_open'), 'read');
  // The process in the background runs a program: it is an exec.
  assert.equal(toolCategory('run_background'), 'exec');
  // The memory of the project is read, never written.
  assert.equal(toolCategory('call_ai_memory'), 'read');
  assert.equal(toolRisk('call_ai_memory'), 'low');
  // The взгляд на картинку: она читается, а не пишется.
  assert.equal(toolCategory('view_image'), 'read');
  assert.equal(toolRisk('view_image'), 'low');
  // The hand-over to a sub-agent is a read tool of its own group: the flag
  // `tools.subagent` decides whether the run may hand work over at all.
  assert.equal(toolCategory('subagent'), 'read');
  assert.equal(toolRisk('subagent'), 'low');
  // Code Mode is a write: the program calls the tools of the server, and the server
  // writes the files with its own hands.
  assert.equal(toolCategory('code_mode'), 'write');
  assert.equal(toolRisk('code_mode'), 'medium');
  // The pictures are written into the working directory, so the tool is a write.
  assert.equal(toolCategory('ai_image'), 'write');
  assert.equal(toolRisk('ai_image'), 'medium');
  assert.equal(toolRisk('delete_file'), 'high');
  // The machines of the user: the commands run there (exec), the files are read and
  // written there the way they are read and written here.
  assert.equal(toolCategory('fetch_url'), 'read');
  assert.equal(toolCategory('ssh_hosts'), 'read');
  assert.equal(toolCategory('ssh_run'), 'exec');
  assert.equal(toolRisk('ssh_run'), 'high');
  assert.equal(toolCategory('ssh_read_file'), 'read');
  assert.equal(toolCategory('ssh_write_file'), 'write');
  assert.equal(toolRisk('ssh_write_file'), 'medium');
  assert.equal(toolRisk('ssh_delete_file'), 'high');
  assert.equal(toolCategory('ssh_tunnel'), 'exec');
  assert.equal(toolCategory('ssh_mount'), 'exec');
  assert.equal(toolCategory('nope'), null);
  assert.equal(describeTool('nope'), null);
  assert.match(describeTool('list_files').description, /List the files/);
  assert.match(describeTool('screenshot').description, /screenshot/);
  assert.ok(toolsByCategory('read').includes('search_files'));
});

test('the definitions of the tools are ready for the request', () => {
  const defs = toolDefinitions();
  assert.equal(defs.length, 57);
  for (const def of defs) {
    assert.equal(def.type, 'function');
    assert.ok(def.name);
    assert.ok(def.description);
    assert.equal(def.parameters.type, 'object');
    assert.equal(def.parameters.additionalProperties, false);
  }
});

test('the optional fields of the schema are not required', () => {
  assert.deepEqual(TOOL_SPECS.write_file.parameters.required, ['path', 'content']);
  assert.deepEqual(TOOL_SPECS.list_files.parameters.required, ['path']);
});

test('executeTool writes a file', async () => {
  const root = await tempProject();
  const out = await executeTool('write_file', { path: 'a.txt', content: 'hello' }, { root });
  assert.match(out.text, /a\.txt/);
  assert.equal(await readFile(path.join(root, 'a.txt'), 'utf8'), 'hello');
});

test('executeTool reads a file', async () => {
  const root = await sampleProject();
  const out = await executeTool('read_file', { path: 'src/index.js' }, { root });
  assert.match(out.text, /answer = 42/);
});

test('executeTool refuses an unknown tool', async () => {
  const root = await tempProject();
  await assert.rejects(() => executeTool('nope', {}, { root }), /no tool/);
});

test('executeTool refuses an unknown argument', async () => {
  const root = await tempProject();
  await assert.rejects(() => executeTool('read_file', { path: 'a', nope: 1 }, { root }), /no argument/);
});

test('executeTool refuses a missing argument', async () => {
  const root = await tempProject();
  await assert.rejects(() => executeTool('read_file', {}, { root }), /needs the argument/);
});

test('executeTool refuses a wrong type of an argument', async () => {
  const root = await tempProject();
  await assert.rejects(() => executeTool('read_file', { path: 42 }, { root }), /must be string/);
  await assert.rejects(() => executeTool('list_files', { path: '.', depth: 'two' }, { root }), /must be integer/);
});

test('executeTool refuses a path outside the root', async () => {
  const root = await tempProject();
  await assert.rejects(
    () => executeTool('write_file', { path: '../evil.txt', content: 'x' }, { root }),
    /outside/,
  );
});

test('a compressed file is read, edited and packed back in the same format', async () => {
  const root = await tempProject();
  for (const name of ['index.html.gz', 'app.js.br', 'bundle.zip']) {
    const first = await executeTool('write_file', { path: name, content: '<h1>Hello</h1>\n' }, { root });
    assert.match(first.text, /packed as/);
    const read = await executeTool('read_file', { path: name }, { root });
    assert.match(read.text, /<h1>Hello<\/h1>/);
    assert.match(read.text, /unpacked/);
    const edited = await executeTool('replace_in_file', { path: name, search: 'Hello', replacement: 'Bye' }, { root });
    assert.match(edited.text, /edited/);
    const again = await executeTool('read_file', { path: name }, { root });
    assert.match(again.text, /<h1>Bye<\/h1>/);
    const raw = await readFile(path.join(root, name));
    assert.notEqual(raw.toString('utf8'), '<h1>Bye</h1>\n', 'the file stays compressed on the disk');
  }
});

test('a svgz is read and edited as an SVG and stays gzip on the disk', async () => {
  const root = await tempProject();
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4"/></svg>\n';
  const first = await executeTool('write_file', { path: 'icon.svgz', content: svg }, { root });
  assert.match(first.text, /packed as gzip: icon\.svg/);
  const read = await executeTool('read_file', { path: 'icon.svgz' }, { root });
  assert.match(read.text, /gzip: icon\.svg/);
  assert.match(read.text, /<svg/);
  const edited = await executeTool('replace_in_file', { path: 'icon.svgz', search: 'width="4"', replacement: 'width="8"' }, { root });
  assert.match(edited.text, /edited icon\.svgz/);
  const again = await executeTool('read_archive', { path: 'icon.svgz' }, { root });
  assert.match(again.text, /width="8"/);
  const raw = await readFile(path.join(root, 'icon.svgz'));
  assert.equal(raw[0], 0x1f);
  assert.equal(raw[1], 0x8b);
  const viaArchive = await executeTool('write_archive', { path: 'icon.svgz', search: 'width="8"', replacement: 'width="16"' }, { root });
  assert.match(viaArchive.text, /edited icon\.svgz/);
  const finalRead = await executeTool('read_archive', { path: 'icon.svgz' }, { root });
  assert.match(finalRead.text, /width="16"/);
});

test('a bzip2 file is read with the built-in decoder', async () => {
  const root = await tempProject();
  const fixture = Buffer.from('QlpoOTFBWSZTWWvwfyMAAAGZgEAAEAASIVRQIAAxANNNBADTJAHdGKixWSvF3JFOFCQa/B/IwA==', 'base64');
  await writeFile(path.join(root, 'data.bz2'), fixture);
  const out = await executeTool('read_file', { path: 'data.bz2' }, { root });
  assert.match(out.text, /bzip2 inner text/);
  assert.match(out.text, /bzip2/);
});

test('a multi-entry zip needs an entry and keeps the other entries', async () => {
  const root = await tempProject();
  await executeTool('write_archive', { path: 'pack.zip', entry: 'a.txt', content: 'one' }, { root });
  await executeTool('write_archive', { path: 'pack.zip', entry: 'b.txt', content: 'two' }, { root });
  await assert.rejects(() => executeTool('read_archive', { path: 'pack.zip' }, { root }), /Name the entry/);
  const a = await executeTool('read_archive', { path: 'pack.zip', entry: 'a.txt' }, { root });
  assert.match(a.text, /one/);
  const edited = await executeTool('write_archive', { path: 'pack.zip', entry: 'a.txt', search: 'one', replacement: 'ONE' }, { root });
  assert.match(edited.text, /ONE/);
  const b = await executeTool('read_archive', { path: 'pack.zip', entry: 'b.txt' }, { root });
  assert.match(b.text, /two/);
});

test('decode_text decodes URI and base64 text', async () => {
  const root = await tempProject();
  const uri = await executeTool('decode_text', { text: '%D0%BF%D1%80%D0%B8%D0%B2%D0%B5%D1%82' }, { root });
  assert.equal(uri.text, 'привет');
  const b64 = await executeTool('decode_text', { text: 'aGVsbG8=' }, { root });
  assert.equal(b64.text, 'hello');
  const enc = await executeTool('decode_text', { text: 'hello', direction: 'encode', encoding: 'base64' }, { root });
  assert.equal(enc.text, 'aGVsbG8=');
});

test('inline base64 of a file is read and replaced without touching the rest', async () => {
  const root = await tempProject();
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4"/></svg>';
  const encoded = Buffer.from(svg).toString('base64');
  await writeFile(path.join(root, 'icon.js'), `export const icon = 'data:image/svg+xml;base64,${encoded}';\nexport const answer = 42;\n`, 'utf8');
  const read = await executeTool('read_base64', { path: 'icon.js' }, { root });
  assert.match(read.text, /image\/svg\+xml/);
  assert.match(read.text, /<svg/);
  const edited = await executeTool('edit_base64', {
    path: 'icon.js',
    content: '<svg xmlns="http://www.w3.org/2000/svg"><circle r="2"/></svg>',
  }, { root });
  assert.match(edited.text, /Replaced the inline payload/);
  const text = await readFile(path.join(root, 'icon.js'), 'utf8');
  assert.match(text, /export const answer = 42/);
  const again = await executeTool('read_base64', { path: 'icon.js' }, { root });
  assert.match(again.text, /<circle r="2"\/>/);
});

test('the formatters say the size, the time and the cut', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(formatDuration(500), '500 ms');
  assert.equal(formatDuration(1500), '1.5 s');
  assert.equal(formatDuration(65_000), '1 m 05 s');
  assert.equal(truncateText('hello', 100).truncated, false);
  assert.equal(truncateText('hello', 2).text, 'he');
  assert.equal(truncateText('hello', 2).truncated, true);
});

test('the temporary project is cleaned up', async () => {
  const root = await tempProject();
  await rm(root, { recursive: true, force: true });
});
