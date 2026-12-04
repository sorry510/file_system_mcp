import { spawn } from 'node:child_process';
import { access, readFile, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { isAbsolute } from 'node:path';
import { approveLocally } from './approval.js';
import { MAX_CONTENT_BYTES, ToolError } from './tool-protocol.js';

const taskNamePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export async function loadTask(configuredPath) {
    if (!configuredPath) return null;
    try {
        if (!isAbsolute(configuredPath) || !(await stat(configuredPath)).isFile()) throw new Error();
        const task = JSON.parse(await readFile(configuredPath, 'utf8'));
        if (typeof task?.name !== 'string' || !taskNamePattern.test(task.name) ||
            typeof task.executable !== 'string' || !isAbsolute(task.executable) ||
            typeof task.cwd !== 'string' || !isAbsolute(task.cwd) || !Array.isArray(task.args) ||
            !task.args.every(arg => typeof arg === 'string' && !arg.includes('\0')) ||
            !Number.isInteger(task.timeout_ms) || task.timeout_ms < 1 || task.timeout_ms > 10_000) {
            throw new Error();
        }
        const executable = await stat(task.executable);
        const directory = await stat(task.cwd);
        if (!executable.isFile() || !directory.isDirectory()) throw new Error();
        await access(task.executable, constants.X_OK);
        return task;
    } catch {
        throw new Error('MAC_MCP_TASK_FILE must be an absolute path to a valid task configuration.');
    }
}

export async function runTask(task, name, deadline, signal) {
    if (!task) throw new ToolError('TASK_DISABLED');
    if (name !== task.name) throw new ToolError('TASK_NOT_FOUND');
    await approveLocally({ tool: 'run_task', name, executable: task.executable, cwd: task.cwd }, deadline, signal);
    const timeout = Math.min(task.timeout_ms, deadline - Date.now() - 250);
    if (timeout <= 0 || signal.aborted) throw new ToolError('CALL_EXPIRED');

    const env = {};
    for (const key of ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'USER', 'LOGNAME']) {
        if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    const child = spawn(task.executable, task.args, {
        cwd: task.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
        shell: false,
        detached: true
    });
    const buffer = Buffer.alloc(MAX_CONTENT_BYTES);
    let length = 0;
    let truncated = false;
    let timedOut = false;
    let startFailed = false;
    const capture = chunk => {
        const copied = chunk.copy(buffer, length, 0, Math.min(chunk.length, buffer.length - length));
        length += copied;
        if (copied < chunk.length) truncated = true;
    };
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);

    const stop = () => {
        if (!child.pid) return;
        try {
            process.kill(-child.pid, 'SIGKILL');
        } catch (error) {
            if (error.code !== 'ESRCH') child.kill('SIGKILL');
        }
        child.stdout.destroy();
        child.stderr.destroy();
    };
    const timer = setTimeout(() => {
        timedOut = true;
        stop();
    }, timeout);
    signal.addEventListener('abort', stop, { once: true });
    return new Promise((resolve, reject) => {
        child.once('error', () => { startFailed = true; });
        child.once('close', code => {
            clearTimeout(timer);
            signal.removeEventListener('abort', stop);
            if (startFailed) {
                reject(new ToolError('TASK_START_FAILED'));
                return;
            }
            let output = '';
            let bytes = 0;
            for (const character of buffer.toString('utf8', 0, length)) {
                bytes += Buffer.byteLength(character);
                if (bytes > MAX_CONTENT_BYTES) {
                    truncated = true;
                    break;
                }
                output += character;
            }
              resolve({ exit_code: timedOut ? null : code, output, timed_out: timedOut, truncated });
        });
    });
}
