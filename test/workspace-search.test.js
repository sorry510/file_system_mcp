import assert from 'node:assert/strict';
import { link, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { identityOf } from '../src/tool-protocol.js';
import { findRipgrep, matchingRecords } from '../src/workspace-ripgrep.js';
import { searchWorkspace } from '../src/workspace-search.js';
import { createWorkspaceTools } from '../src/workspace.js';

test('ripgrep returns record indexes for validated multiline text', async t => {
    const executable = await findRipgrep({ root: tmpdir(), writable: false });
    if (!executable) return t.skip('ripgrep is optional');
    assert.deepEqual(matchingRecords(executable, '-word', ['start\n-word-word', 'other', '-word\rhere'], 2000), new Set([0, 2]));
    assert.deepEqual(matchingRecords(executable, 'missing', ['safe text'], 2000), new Set());
});

test('recursive text search preserves matches and context with and without ripgrep', async t => {
    const location = await mkdtemp(join(tmpdir(), 'mcp-workspace-search-'));
    const root = await realpath(location);
    const originalDirectory = process.cwd();
    t.after(async () => {
        process.chdir(originalDirectory);
        await rm(location, { recursive: true, force: true });
    });
    for (const [name, body] of Object.entries({
        'text.txt': 'first\r\nNEEDLE needle\rthird\n',
        'unicode.txt': 'Kelvin and needle\n',
        'credential-line.txt': 'before\nAPI_KEY=needle_hidden\nneedle public\n',
        'key.txt': '-----BEGIN OPENSSH PRIVATE KEY-----\nneedle hidden key fixture\n',
        '.env': 'needle hidden environment fixture\n',
        '.gitignore': 'ignored.txt\n',
        'ignored.txt': 'needle hidden ignored fixture\n',
        'hard.txt': 'needle hidden hardlink fixture\n'
    })) await writeFile(join(root, name), body);
    await link(join(root, 'hard.txt'), join(root, 'alias.txt'));
    await symlink('text.txt', join(root, 'symbolic.txt'));
    const workspace = { root, identity: identityOf(await lstat(root, { bigint: true })), writable: true };
    const executable = await findRipgrep(workspace);
    async function search(ripgrep, args) {
        const hits = [];
        const result = await searchWorkspace({ ...workspace, ripgrep }, {
            path: '.', pattern: 'needle', searchType: 'content', filePattern: '*.txt|.env',
            includeHidden: true, contextLines: 1, duration: 3000, ...args
        }, hit => hits.push(hit), () => {});
        return { ...result, hits };
    }
    const expected = await search(undefined, { literalSearch: true });
    assert.equal(expected.outcome, 'completed');
    assert.deepEqual(new Set(expected.hits.filter(hit => !hit.context).map(hit => hit.file)),
        new Set(['text.txt', 'unicode.txt', 'credential-line.txt']));
    assert.ok(expected.hits.every(hit => !hit.match.includes('hidden')));

    assert.deepEqual(await search(join(root, 'missing-rg'), { literalSearch: true }), expected);
    if (executable) {
        assert.deepEqual(await search(executable, { literalSearch: true }), expected);
        const regex = { pattern: '^kelvin', literalSearch: false };
        assert.deepEqual(await search(executable, regex), await search(undefined, regex));
        const limited = { literalSearch: true, contextLines: 0, maxResults: 1 };
        assert.deepEqual(await search(executable, limited), await search(undefined, limited));
    }
});

test('stopping a search also stops its native matcher', { skip: process.platform === 'win32' }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'mcp-cancel-search-'));
    const root = join(directory, 'fixture');
    await mkdir(root);
    const workspace = await createWorkspaceTools({ workspacePath: root });
    t.after(async () => {
        workspace.close();
        await rm(directory, { recursive: true, force: true });
    });
    const executable = join(directory, 'instrumented-rg');
    await writeFile(executable, '#!/bin/sh\nprintf "%s\\n" "$$" > "$0.pid"\nexec /bin/sleep 20\n', { mode: 0o700 });
    await writeFile(join(root, 'file.txt'), 'needle fixture\n');
    workspace.readScope.ripgrep = executable;
    const signal = new AbortController().signal;
    const call = (tool, args) => workspace.call(tool, args, Date.now() + 5000, signal);
    const { sessionId } = await call('start_search', { path: '.', pattern: 'needle', searchType: 'content' });

    let pid;
    const startWait = Date.now() + 3000;
    while (!pid && Date.now() < startWait) {
        try { pid = Number(await readFile(executable + '.pid', 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (!pid) await delay(20);
    }
    assert.ok(pid > 1, 'the native matcher should be running');
    const stopped = await call('stop_search', { sessionId });
    assert.equal(stopped.outcome, 'stopped');
    const stopWait = Date.now() + 3000;
    while (Date.now() < stopWait) {
        try { process.kill(pid, 0); }
        catch (error) { if (error.code === 'ESRCH') return; throw error; }
        await delay(20);
    }
    assert.fail('the native matcher survived cancellation');
});
