import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { fileURLToPath } from 'node:url';
import { enterWorkspace, fileErrorCode } from './workspace-fs.js';

function stopOwnGroup() {
    try { process.kill(-process.pid, 'SIGKILL'); } catch { process.exit(1); }
}

function fail(code) {
    process.exitCode = 1;
    process.send({ error: code }, () => {
        process.removeListener('disconnect', stopOwnGroup);
        if (process.connected) process.disconnect();
    });
}

process.on('SIGINT', () => {});
process.once('disconnect', stopOwnGroup);
process.once('message', ({ plan, workspace }) => {
    try {
        const cwd = plan.node ? fileURLToPath(new URL('../', import.meta.url)) :
            workspace ? enterWorkspace(workspace, []) : process.cwd();
        const child = spawn(plan.executable, plan.args, {
            cwd, stdio: [0, 1, 2], shell: false
        });
        let failed = false;
        child.once('spawn', () => process.send({ pid: child.pid }));
        child.once('error', () => {
            failed = true;
            fail('COMMAND_START_FAILED');
        });
        child.once('close', (code, signal) => {
            if (!failed) process.send({ exit_code: code ?? 128 + (constants.signals[signal] ?? 0) });
        });
    } catch (error) {
        fail(fileErrorCode(error));
    }
});
