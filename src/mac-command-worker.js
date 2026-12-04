import { spawn } from 'node:child_process';
import { closeSync } from 'node:fs';
import { constants } from 'node:os';
import { planMacCommand } from './mac-command-policy.js';
import { pathParts, ToolError } from './tool-protocol.js';
import { checkWorkspace, enterWorkspace, fileErrorCode, inspect, openRegularFile, sameVersion } from './workspace-fs.js';

function stopOwnGroup() {
    try { process.kill(-process.pid, 'SIGKILL'); } catch { process.exit(1); }
}

function finish(code, reply) {
    process.exitCode = code;
    const disconnect = () => {
        process.removeListener('disconnect', stopOwnGroup);
        if (process.connected) process.disconnect();
    };
    if (reply) process.send(reply, disconnect);
    else disconnect();
}

process.once('disconnect', stopOwnGroup);
process.once('message', ({ command, workspace }) => {
    let fd;
    try {
        const plan = planMacCommand(command);
        if (plan.file || plan.directory) {
            if (!workspace) throw new ToolError('WORKSPACE_DISABLED');
            if (plan.file) {
                const parts = pathParts(plan.file, false);
                const name = parts.pop();
                enterWorkspace(workspace, parts);
                const input = openRegularFile(name);
                fd = input.fd;
                checkWorkspace(workspace);
                if (!sameVersion(input.opened, inspect(name))) throw new ToolError('PATH_CHANGED');
            } else {
                enterWorkspace(workspace, pathParts(plan.directory, true));
            }
        }
        const child = spawn(plan.executable, plan.args, {
            env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
            stdio: [fd ?? (plan.interactive ? 0 : 'ignore'), 1, 2], shell: false
        });
        let failed = false;
        child.once('spawn', () => process.send({ ready: true, interactive: plan.interactive === true }));
        child.once('error', () => {
            failed = true;
            finish(1, { error: 'COMMAND_START_FAILED' });
        });
        child.once('close', (code, signal) => {
            if (!failed) finish(code ?? (128 + (constants.signals[signal] ?? 0)));
        });
    } catch (error) {
        finish(1, { error: fileErrorCode(error) });
    } finally {
        if (fd !== undefined) closeSync(fd);
    }
});
