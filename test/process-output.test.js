import assert from 'node:assert/strict';
import { test } from 'node:test';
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
