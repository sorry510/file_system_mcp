import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planMacCommand } from '../src/mac-command-policy.js';

test('runs reviewed shell text as written using a system shell', async () => {
    const command = 'cd "sample folder" && python3 script.py | sort > output.txt';
    assert.deepEqual(await planMacCommand(command, 'bash'), {
        executable: '/bin/bash', args: ['--noprofile', '--norc', '-c', command]
    });
    const quoted = 'printf "%s\\n" "rm is data"';
    assert.deepEqual(await planMacCommand(quoted, '/bin/zsh'), {
        executable: '/bin/zsh', args: ['-f', '-c', quoted]
    });
    for (const script of ['bash run.sh', `sh -c 'printf hello | wc -c'`, 'env LANG=C python3 sample.py',
        'source .venv/bin/activate && python sample.py', 'find . -type f -exec wc -l {} +',
        `printf 'line\\0' | xargs -0 echo`]) {
        assert.equal((await planMacCommand(script, 'sh')).args.at(-1), script);
    }
    await assert.rejects(planMacCommand('pwd', '/tmp/untrusted-shell'), { message: 'SHELL_UNSUPPORTED' });
});

test('blocks direct and nested dangerous programs and unreadable shell text', async () => {
    for (const command of ['rm fixture', 'sudo uname', 'echo ok | /bin/rm fixture',
        'echo "$(rm fixture)"', 'command rm fixture', 'env rm fixture',
        `sh -c 'printf hello && rm fixture'`, 'find . -exec rm {} +', 'exec rm fixture', 'printf "incomplete']) {
        await assert.rejects(planMacCommand(command, 'sh'), { message: 'COMMAND_DENIED' });
    }
});
