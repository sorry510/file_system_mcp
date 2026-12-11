import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createWorkspaceTools } from '../src/workspace.js';

test('the local read worker resets its directory and recovers from cancellation', async t => {
    const root = await mkdtemp(join(tmpdir(), 'mcp-workspace-reader-'));
    const workspace = await createWorkspaceTools({ workspacePath: root });
    t.after(async () => {
        workspace.close();
        await rm(root, { recursive: true, force: true });
    });
    const neverAborted = new AbortController().signal;
    const call = (tool, args, signal = neverAborted) => workspace.call(tool, args, Date.now() + 5000, signal);

    await mkdir(join(root, 'nested'));
    await writeFile(join(root, 'nested', 'note.txt'), 'nested\n');
    await writeFile(join(root, 'note.txt'), 'root\n');
    await call('list_directory', { path: 'nested' });
    const paths = ['nested/note.txt', 'nested', 'nested/note.txt', 'note.txt', 'missing.txt'];
    const { files } = await call('read_multiple_files', { paths });
    assert.deepEqual(files.map(file => file.path), paths);
    assert.equal(files[0].content, 'nested\n');
    assert.equal(files[1].format, 'directory');
    assert.equal(files[2].content, 'nested\n');
    assert.equal(files[3].content, 'root\n');
    assert.equal(files[4].error, 'PATH_NOT_FOUND');

    await writeFile(join(root, 'note.txt'), 'new document text\n');
    await assert.rejects(call('read_file', { path: 'note.txt', revision: files[3].revision }), { message: 'PATH_CHANGED' });
    const controller = new AbortController();
    const inFlight = call('read_file', { path: 'note.txt' }, controller.signal);
    await assert.rejects(call('read_file', { path: 'nested/note.txt' }), { message: 'DEVICE_BUSY' });
    controller.abort();
    await assert.rejects(inFlight, { message: 'CALL_EXPIRED' });

    const read = await call('read_file', { path: 'note.txt' });
    assert.equal(read.content, 'new document text\n');
    workspace.disconnect();
    assert.equal((await call('read_file', { path: 'nested/note.txt' })).content, 'nested\n');
});
