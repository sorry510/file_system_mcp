import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planMacCommand } from '../src/mac-command-policy.js';

test('resolves native utilities with predefined argument shapes', () => {
    assert.deepEqual(planMacCommand('/usr/bin/uname -s'), { executable: '/usr/bin/uname', args: ['-s'] });
    assert.deepEqual(planMacCommand('ls -la "project files"'), { executable: '/bin/ls', args: ['-la'], directory: 'project files' });
    assert.deepEqual(planMacCommand('tail -n 20 -f "service log.txt"'), {
        executable: '/usr/bin/tail', args: ['-n', '20', '-f'], file: 'service log.txt'
    });
    assert.deepEqual(planMacCommand('cat'), { executable: '/bin/cat', args: [], interactive: true });
});

test('rejects unsupported executables, flags, shell syntax and out-of-scope file paths', () => {
    for (const command of ['rm fixture', 'sudo uname', 'sh -c uname', 'python3 sample.py', '/tmp/uname -s',
        'uname -s | cat', 'ls ../outside', 'ls -R', 'tail -F service.log', 'head -n 1001 sample.txt', 'sleep 1801']) {
        assert.throws(() => planMacCommand(command), /COMMAND_DENIED|INVALID_PATH/);
    }
    assert.throws(() => planMacCommand('cat /some/absolute/path'), { message: 'INVALID_PATH' });
});
