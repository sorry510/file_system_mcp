import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readTaskOutput } from '../src/process-job-store.js';
import { createProcessOutput } from '../src/process-output.js';

test('reads new terminal bytes once, including partial lines and split UTF-8', () => {
    const terminal = createProcessOutput();
    const content = Buffer.from('你好\nPrompt: ');
    terminal.push(content.subarray(0, 2));
    assert.equal(terminal.page({}, true).output, '');
    terminal.push(Buffer.from('stderr\n'), 'stderr');
    assert.equal(terminal.page({}, true).output, 'stderr\n');
    terminal.push(content.subarray(2));
    const first = terminal.page({}, true);
    assert.equal(first.output, '你好\nPrompt: ');
    assert.equal(first.next_cursor, content.length + Buffer.byteLength('stderr\n'));
    assert.equal(terminal.page({}, true).output, '');
    terminal.push(Buffer.from('answer\r\nlast\n'));
    assert.equal(terminal.page({}, true).output, 'answer\r\nlast\n');
    assert.equal(terminal.page({ offset: 2, length: 1 }).output, 'Prompt: answer\r\n');
    assert.equal(terminal.page({ offset: -1 }).output, 'last\n');
    assert.equal(terminal.page({ cursor: first.next_cursor }).output, 'answer\r\nlast\n');
});

test('bounds output history and pages without cutting UTF-8 characters', () => {
    const terminal = createProcessOutput();
    assert.equal(terminal.page({ offset: -1 }).cursor, 0);
    terminal.push(Buffer.from('\n'));
    assert.equal(terminal.page({ offset: -1 }).output, '\n');
    terminal.push(Buffer.from('界'.repeat(50_000)));
    const page = terminal.page({ cursor: 0 });
    assert.ok(page.truncated);
    assert.ok(page.has_more);
    assert.equal(page.output.replaceAll('界', ''), '');
    assert.ok(Buffer.byteLength(page.output) <= 8192);
    assert.equal(page.next_cursor - page.cursor, Buffer.byteLength(page.output));
    const tail = terminal.page({ offset: -1 });
    assert.equal(tail.output.replaceAll('界', ''), '');
    assert.equal(tail.next_cursor, terminal.total);
    assert.equal(tail.has_more, false);
});

test('pages the full persisted output by byte cursor and line offset', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'mac-mcp-output-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const lines = Array.from({ length: 25 }, (_, i) => `${i} ${'界'.repeat(2300)}\n`);
    const full = lines.join('');
    const state = { output_bytes: Buffer.byteLength(full), total_lines: lines.length };
    await writeFile(join(directory, 'output.log'), full);
    assert.equal((await readTaskOutput(directory, state, { offset: 19, length: 1 })).output, lines[19]);
    assert.equal((await readTaskOutput(directory, state, { offset: -1 })).output, lines.at(-1));
    const first = await readTaskOutput(directory, state, {}, undefined, true);
    const next = await readTaskOutput(directory, state, {}, undefined, true);
    assert.equal(next.cursor, first.next_cursor);
    let text = first.output + next.output;
    let page = next;
    while (page.has_more) {
        const previous = page.next_cursor;
        page = await readTaskOutput(directory, state, { cursor: previous });
        assert.ok(page.next_cursor > previous);
        assert.ok(Buffer.byteLength(page.output) <= 8192);
        text += page.output;
    }
    assert.equal(text, full);
});
